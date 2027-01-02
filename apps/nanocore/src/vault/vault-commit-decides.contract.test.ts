import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../app.js';
import {
  auditStorageOperations,
  listServerAuditEvents,
  listWorkspaceAuditEvents,
} from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { createAppUpdateModule } from '../composition/app-update.js';
import { composeCore } from '../composition/compose.js';
import type { CoreServices } from '../composition/core-module.js';
import { createDiagnosticsModule } from '../composition/diagnostics.js';
import { createGatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { getGate, respondGate } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  createVaultProviderCredentialResolver,
  revokeVaultProviderCredential,
} from '../providers/vault-credential-resolver.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { ensureLayout, readDataRootLayoutMarker, userDbPath } from '../storage/fs-layout.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { userTarget, workspaceTarget } from '../storage/workspace-target.js';
import { openRuntimeConfig, reviewConfigWrite } from '../test-support/runtime-config.js';
import { fixtureMaterial, installWorkspaceMoveCopy } from '../test-support/vault-values.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import { recordVaultAdminAuditEvent } from './vault-admin-audit-events.js';
import {
  type VaultEntryMetadata,
  vaultOwnerOf,
  vaultSecretMaterialToString,
} from './vault-backend.js';

import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import type { VaultReferenceRecord } from './vault-references.js';
import * as vaultStorage from './vault-storage.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  listVaultGrantsOffMain,
  listVaultReferencesOffMain,
  readServerProviderKeyHeadOffMain,
  revokeVaultReferenceOffMain,
  vaultStorageOperations,
} from './vault-storage.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

vi.mock('./vault-storage.js', { spy: true });
vi.mock('./vault-admin-audit-events.js', { spy: true });

/*
 * The owner stores a change to a secret and its encrypted value together. The
 * anchors are A-VLT-7 and A-VLT-13 in docs/core/vault.md and the evidence of a change in
 * docs/core/evidence.md. The storage, its worker threads, the files and the operations are real. Only the
 * answers of the threads are lost here, as they are when a thread ends.
 */

function providerApplyText(
  document: Record<string, unknown>,
  credentialSource: Record<string, unknown>
): string {
  return JSON.stringify({
    schemaVersion: document.schemaVersion,
    id: document.id,
    kind: document.kind,
    displayName: document.displayName,
    models: document.models,
    credentialSource,
    ...(document.vendor !== undefined ? { vendor: document.vendor } : {}),
    ...(document.category !== undefined ? { category: document.category } : {}),
    ...(document.baseUrl !== undefined ? { baseUrl: document.baseUrl } : {}),
    ...(document.defaultModel !== undefined ? { defaultModel: document.defaultModel } : {}),
    ...(document.modelMetadata !== undefined ? { modelMetadata: document.modelMetadata } : {}),
    ...(document.requiredFeatures !== undefined
      ? { requiredFeatures: document.requiredFeatures }
      : {}),
    ...(document.extensions !== undefined ? { extensions: document.extensions } : {}),
  });
}

const FIRST = 'FAKE-first';
const SECOND = 'FAKE-second';
const MASTER_KEY = Buffer.alloc(32, 7);
let userId: string;
const { ops } = vaultStorageOperations;

let fixture: WorkspaceFixture;
let vault: ReturnType<typeof createVaultUnlockState>;
let context: AdmittedOperationContext;

/** Runs a case with the authority that Core reads for the request of an administrator. */
const asAdministrator = (run: () => Promise<void>) =>
  withWorkerWorkspaceMembership(
    { dataRoot: fixture.dataRoot },
    { mode: 'all', actor: { kind: 'local', userId } },
    run
  );

beforeEach(async () => {
  fixture = await createLocalWorkspaceFixture();
  userId = fixture.memberIds[0]!;
  const { dataRoot, workspaceId } = fixture;
  ensureLayout(dataRoot);
  vault = createVaultUnlockState({ dataRoot });
  await vault.unlock({ masterKey: MASTER_KEY });
  context = {
    kind: 'public',
    modelRole: null,
    actor: { kind: 'local', userId },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: true, closed: EMPTY_CLOSED_THREADS },
    scope: { kind: 'workspace', workspaceId },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(recordVaultAdminAuditEvent).mockReset();
  await shutdownFileWorker();
  await fixture.close();
});

async function currentRuntimeConfig() {
  return openRuntimeConfig({
    dataRoot: fixture.dataRoot,
    mode: 'local',
  });
}

const operations = () => {
  const { dataRoot } = fixture;
  const startup = loadStartupBootAndConfig({ dataRoot, env: { OPENKIT_CORE_MODE: 'local' } });
  return createVaultOperationImplementations({
    runtimeConfigManager: startup.runtimeConfig,
    coreDb: { dataRoot },
    dataRoot,
    vaultUnlockState: vault,
    policyInterception: new PolicyInterception(),
    stopWorkersOf: async (ids) => new Map(ids.map((id) => [id, 'proved' as const])),
    closeMcpCredentialGrants: async () => {},
  });
};

/** The steps that store each kind of change, with the function around the write. */
const WRITES = {
  referenceCreate: 'createVaultReferenceOffMain',
  referenceCreateCommand: 'runReferenceCommand',
  referenceAdvance: 'advanceVaultReferenceOffMain',
  serverRotationCommand: 'advanceVaultReferenceOffMain',
  referenceRevoke: 'revokeVaultReferenceOffMain',
  referenceRebind: 'rebindWorkspaceVaultReferenceOffMain',
  referenceLoginState: 'setVaultLoginStateOffMain',
  grantCreate: 'createVaultGrantOffMain',
  grantCreateCommand: 'createVaultGrantCommandOffMain',
  grantRevoke: 'revokeVaultGrantOffMain',
  grantNarrow: 'narrowVaultGrantOffMain',
  grantNarrowCommand: 'narrowVaultGrantCommandOffMain',
  shareRevoke: 'revokeVaultShareOffMain',
} as const;
type VaultWrite = keyof typeof WRITES;
const lostAnswer = () => new ControlStoreWorkerError('commit-unknown', 'unknown');

/** Storage operation name of a deciding write. Share ending is required by the share contract. */
function storageOp(write: VaultWrite): string {
  const known = ops as Record<string, { readonly op: string } | undefined>;
  const found = known[write]?.op;
  if (found) return found;
  if (write === 'shareRevoke') return 'vault.share.revoke';
  throw new Error(`missing storage op ${write}`);
}

/** The answer of the next write of this kind is lost. Core can read afterwards whether it was made. */
function loseStorageAnswer(write: VaultWrite, isMade: boolean): void {
  const client = getCoreStorageClient(fixture.dataRoot);
  const real = client.write.bind(client) as (...input: unknown[]) => Promise<never>;
  let isLost = false;
  // A case whose change never made this write would prove nothing about a lost answer.
  onTestFinished(() => {
    expect(isLost).toBe(true);
  });
  vi.spyOn(client, 'write').mockImplementation(async (...input: unknown[]) => {
    if (isLost || (input[1] as { readonly op: string }).op !== storageOp(write))
      return real(...input);
    isLost = true;
    if (isMade) await real(...input);
    throw lostAnswer();
  });
}

/** The next write of this kind is made. Its answer is lost, and Core cannot read whether it was made. */
async function loseStorage(write: VaultWrite): Promise<void> {
  type Write = (...input: never[]) => Promise<unknown>;
  const name = WRITES[write];
  const real = await vi.importActual<Record<string, Write>>('./vault-storage.js');
  const spies = vaultStorage as Record<string, unknown>;
  const current = spies[name];
  const runWrite = real[name];
  if (typeof current !== 'function' || typeof runWrite !== 'function')
    throw new Error(`missing owner write ${name}`);
  if (write === 'referenceCreateCommand')
    vi.mocked(current as Write).mockImplementationOnce(async (...input) => {
      expect(input).toHaveLength(2);
      return runWrite(...input);
    });
  vi.mocked(current as Write).mockImplementationOnce(async (...input) => {
    if (write === 'referenceCreateCommand') expect(input).toHaveLength(3);
    await runWrite(...input);
    throw lostAnswer();
  });
}

const references = async (): Promise<VaultReferenceRecord[]> => {
  const { dataRoot, workspaceId } = fixture;
  return [
    ...(await listVaultReferencesOffMain(dataRoot, { ownerScope: 'server' })),
    ...(await listVaultReferencesOffMain(dataRoot, { ownerScope: 'workspace', workspaceId })),
    ...(existsSync(userDbPath(dataRoot, userId))
      ? await listVaultReferencesOffMain(dataRoot, { ownerScope: 'user', userId })
      : []),
  ];
};

/** What each reference gives to a use: its secret, or why there is none. */
async function secrets(): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  for (const reference of await references()) {
    const { referenceId, status, currentVersion: version } = reference;
    seen[referenceId] =
      status !== 'active'
        ? status
        : await vault
            .backend()
            .resolve({ referenceId, version, owner: vaultOwnerOf(reference) })
            .then(vaultSecretMaterialToString, (error: { code: string }) => error.code);
  }
  return seen;
}

/** Core starts again and unlocks the Vault. */
async function restart(): Promise<void> {
  vault.lock();
  vault = createVaultUnlockState({ dataRoot: fixture.dataRoot });
  await vault.unlock({ masterKey: MASTER_KEY });
}

async function auditEvents() {
  const { dataRoot, workspaceId } = fixture;
  const target = userTarget(dataRoot, userId);
  const personal = existsSync(userDbPath(dataRoot, userId))
    ? await getCoreStorageClient(dataRoot).read(target, auditStorageOperations.ops.list, {
        dbKey: target.dbKey,
        caller: CORE_CALLER,
      })
    : [];
  return [
    ...(await listServerAuditEvents(dataRoot, CORE_CALLER)),
    ...(await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)),
    // The Policy decision of a personal operation has a record of its own.
    ...personal.filter(({ action }) => action !== 'permission.decision'),
  ];
}

type VaultChangeCase =
  | 'secret-create'
  | 'secret-rotate'
  | 'secret-revoke'
  | 'grant-create'
  | 'grant-revoke'
  | 'grant-narrow'
  | 'provider-api-key-set'
  | 'provider-api-key-set again'
  | 'reference-rebind'
  | 'grant-issue'
  | 'grant-withdraw'
  | 'login-quarantine'
  | 'login-release'
  | `server-mcp-${'secret-create' | 'secret-rotate' | 'secret-revoke' | 'grant-create' | 'grant-revoke' | 'grant-narrow'}`;

/** The action that the Audit names for a change. */
const auditActionOf = (operation: VaultChangeCase): string => {
  const named: Partial<Record<VaultChangeCase, string>> = {
    'secret-create': 'vault.workspace_create',
    'secret-rotate': 'vault.workspace_rotate',
    'secret-revoke': 'vault.workspace_revoke',
    'grant-create': 'vault.workspace_grant',
    'grant-revoke': 'vault.workspace_revoke-grant',
    'grant-narrow': 'vault.workspace_narrow-grant',
    'provider-api-key-set': 'vault.set_provider_api_key',
    'provider-api-key-set again': 'vault.set_provider_api_key',
    'reference-rebind': 'vault.rebind_workspace_reference',
  };
  return named[operation] ?? `vault.${operation}`;
};

async function openThread(threadId: string): Promise<void> {
  const { dataRoot, workspaceId } = fixture;
  const now = new Date().toISOString();
  await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
    id: threadId,
    owner: { kind: 'workspace', workspaceId },
    name: 'Asks for a grant',
    preview: 'Asks for a grant',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: now,
    updatedAt: now,
  });
}

function personalContext(): AdmittedOperationContext {
  return { ...context, delivery: 'human', recheckAdmission: async () => {} };
}

/** A-VLT-34: the Workspace grant must name this consent, not just the Login. */
async function shareLogin(vaultOps: ReturnType<typeof operations>, referenceId: string) {
  const shareCreate = (
    vaultOps as typeof vaultOps & {
      'vault.share-create': (
        input: {
          readonly referenceId: string;
          readonly workspaceId: string;
          readonly audience: 'own-work';
          readonly workersMayHold: false;
        },
        context: AdmittedOperationContext
      ) => Promise<{ readonly shareId: string }>;
    }
  )['vault.share-create'];
  const { shareId } = await shareCreate(
    { referenceId, workspaceId: fixture.workspaceId, audience: 'own-work', workersMayHold: false },
    { ...personalContext(), publicRequestId: randomUUID() }
  );
  return { shareId };
}

it.each([false, true])(
  'keeps the successful consent outcome when only the status read times out (lost write answer: %s, A-EVD-8, A-VLT-34)',
  async (lost) => {
    const { dataRoot, workspaceId } = fixture;
    const referenceId = allocateEntityId('vault');
    const owner = { ownerScope: 'user' as const, userId };
    await createVaultReferenceOffMain(dataRoot, {
      ...owner,
      referenceId,
      secretKind: 'api-key',
      displayName: 'Share',
      actor: context.actorRef,
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    const client = getCoreStorageClient(dataRoot);
    const read = client.read.bind(client);
    const write = client.write.bind(client) as (...args: unknown[]) => Promise<never>;
    let stored = 0,
      failedRead = 0;
    vi.spyOn(client, 'write').mockImplementation(async (...args: unknown[]) => {
      const result = await write(...args);
      if ((args[1] as { op: string }).op === ops.shareCreate.op) {
        stored++;
        if (lost) throw lostAnswer();
      }
      return result;
    });
    const prior = vi.spyOn(client, 'findReplay');
    vi.spyOn(client, 'read').mockImplementation(async (target, op, input, options) => {
      if (op === ops.shareList && stored === 1 && failedRead === 0) {
        failedRead++;
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
      return read(target, op, input, options);
    });
    const requestId = randomUUID();
    const create = operations()['vault.share-create'] as unknown as (
      input: object,
      ctx: AdmittedOperationContext
    ) => Promise<{ shareId: string; status: string }>;
    const send = () =>
      create(
        { referenceId, workspaceId, audience: 'own-work', workersMayHold: false },
        { ...personalContext(), publicRequestId: requestId }
      );
    const failure = await send().then(
      () => null,
      (error: unknown) => error
    );
    expect(failedRead).toBe(1);
    expect(stored).toBe(1);
    expect(prior.mock.calls.filter(([, op]) => op === ops.shareCreate)).toHaveLength(lost ? 2 : 1);
    expect.soft(failure).toMatchObject({ code: 'recovery_required', status: 409 });
    const outcomes = async () =>
      (await auditEvents())
        .filter((event) => event.requestId === requestId && event.action === 'vault.share-create')
        .map((event) => event.outcome)
        .sort();
    expect.soft(await outcomes()).toEqual(['succeeded', 'unknown']);
    const again = await send();
    expect(again.status).toBe('active');
    const shares = await vaultStorage.listVaultSharesOffMain(dataRoot, userId, workspaceId);
    expect(shares.map((row) => row.shareId)).toEqual([again.shareId]);
    expect(stored).toBe(1);
    expect.soft(await outcomes()).toEqual(['succeeded', 'unknown']);
  }
);

/** The owner of a Login asks for a Workspace grant and approves it. */
async function approveGrant(asked: {
  readonly threadId: string;
  readonly approvalRequestId: string;
  readonly login: string;
  readonly shareId: string;
}): Promise<void> {
  const { dataRoot, workspaceId } = fixture;
  const { threadId, approvalRequestId, login } = asked;
  await openThread(threadId);
  const terms = {
    referenceId: login,
    ownerScope: 'workspace' as const,
    lifetime: 'workspace' as const,
    injectionPath: 'runtime-token' as const,
    shareId: asked.shareId,
  };
  const { raisingTurnId } = await operations()['vault.grant-request'](
    {
      workspaceId,
      threadId,
      requestId: approvalRequestId,
      terms,
    },
    context
  );
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const actorAuthority = {
    isDeploymentAdministrator: true,
    policyPermits: true,
    policyVersionId: 'vault-test',
  };
  const gate = await getGate(dataRoot, target, approvalRequestId, {
    actorId: userId,
    actorAuthority,
  });
  await respondGate(dataRoot, target, {
    approvalRequestId,
    workspaceId,
    threadId,
    turnId: raisingTurnId,
    decision: 'granted',
    actorId: userId,
    actorAuthority,
    decidingCredential: { kind: 'local' },
    requestId: allocateEntityId('cap'),
    expectedUpdatedAt: gate!.updatedAt,
    expectedGeneration: target.generation,
    expectedTurnRevision: 1,
  });
}

/** Makes what the change needs. `target` is the reference that it changes, when it changes one. */
async function prepareChange(operation: VaultChangeCase): Promise<{
  readonly change: () => Promise<unknown>;
  readonly target: string;
  readonly shareId?: string;
}> {
  const { dataRoot, workspaceId } = fixture;
  const vaultOps = operations();
  const mcpOps = createServerMcpVaultOperationImplementations({
    dataRoot,
    vaultUnlockState: vault,
    closeMcpCredentialGrants: async () => {},
  });
  const personal = personalContext();
  const material = SECOND;
  if (operation.startsWith('server-mcp-')) {
    const requestId = randomUUID;
    const { referenceId, currentVersion } = await mcpOps['vault.server-mcp-secret-create'](
      { requestId: requestId(), material: FIRST },
      context
    );
    const { grantId } = await mcpOps['vault.server-mcp-grant-create'](
      { requestId: requestId(), referenceId, destination: 'https://tool.example.test' },
      context
    );
    const changes: Partial<Record<VaultChangeCase, () => unknown>> = {
      'server-mcp-secret-create': () =>
        mcpOps['vault.server-mcp-secret-create']({ requestId: requestId(), material }, context),
      'server-mcp-secret-rotate': () =>
        mcpOps['vault.server-mcp-secret-rotate'](
          { requestId: requestId(), referenceId, expectedVersion: currentVersion, material },
          context
        ),
      'server-mcp-secret-revoke': () =>
        mcpOps['vault.server-mcp-secret-revoke']({ requestId: requestId(), referenceId }, context),
      'server-mcp-grant-create': () =>
        mcpOps['vault.server-mcp-grant-create'](
          { requestId: requestId(), referenceId, destination: 'https://tool.example.test' },
          context
        ),
      'server-mcp-grant-revoke': () =>
        mcpOps['vault.server-mcp-grant-revoke']({ requestId: requestId(), grantId }, context),
      'server-mcp-grant-narrow': () =>
        mcpOps['vault.server-mcp-grant-narrow'](
          {
            requestId: requestId(),
            grantId,
            constraints: { targetCapabilityId: 'mcp.list-tools' },
          },
          context
        ),
    };
    return { change: async () => changes[operation]!(), target: referenceId };
  }

  let unbound = '';
  if (operation === 'reference-rebind') {
    unbound = (
      await vaultOps['vault.secret-create'](
        { workspaceId, secretKind: 'api-key', material: FIRST },
        { ...context, publicRequestId: randomUUID() }
      )
    ).referenceId;
    await shutdownCoreStorageClient(dataRoot);
    installWorkspaceMoveCopy(dataRoot, workspaceId);
    expect((await secrets())[unbound]).toBe('unbound');
  }

  const secret = { workspaceId, secretKind: 'api-key', material: FIRST } as const;
  const { referenceId } = await vaultOps['vault.secret-create'](secret, {
    ...context,
    publicRequestId: randomUUID(),
  });
  const asked = { workspaceId, referenceId };
  const { grantId } = await vaultOps['vault.grant-create'](
    { ...asked, destination: 'https://tool.example.test' },
    { ...context, publicRequestId: randomUUID() }
  );
  const setKey = async (apiKey: string) =>
    vaultOps['vault.provider-api-key-set'](
      { providerId: 'openai', expectedSecretRef: await openaiSecretRef(), apiKey },
      context
    );
  let target = referenceId;
  if (operation === 'provider-api-key-set again') {
    await setKey(FIRST);
    target = (await references()).find(
      ({ secretKind }) => secretKind === 'provider-api-key'
    )!.referenceId;
  }

  const login = allocateEntityId('vault');
  await vault
    .backend()
    .store(
      { referenceId: login, material: FIRST, metadata: { ownerScope: 'user', userId } },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          actor: context.actorRef,
          sealed,
          referenceId: login,
          ownerScope: 'user',
          userId,
          displayName: 'Codex harness Login',
          secretKind: 'codex-auth-json',
          login: { provider: 'codex', accountId: 'FAKE-account', quarantined: false },
        });
        return created.reference;
      }
    );
  if (operation === 'grant-withdraw') {
    const share = await shareLogin(vaultOps, login);
    const shared = allocateEntityId('grant');
    await createVaultGrantOffMain(dataRoot, {
      grantId: shared,
      vaultReferenceId: login,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['runtime-token'],
      lifetime: 'workspace',
      subjectSummary: 'Shared Login',
      ...share,
    });
    return {
      change: () => vaultOps['vault.grant-withdraw']({ workspaceId, grantId: shared }, personal),
      target,
      ...share,
    };
  }
  const approvalRequestId = allocateEntityId('ar');
  const threadId = allocateEntityId('th');
  if (operation === 'grant-issue') {
    const share = await shareLogin(vaultOps, login);
    await approveGrant({ threadId, approvalRequestId, login, ...share });
  }
  if (operation === 'login-release')
    await vaultOps['vault.login-quarantine']({ referenceId: login }, personal);

  const changes: Partial<Record<VaultChangeCase, () => unknown>> = {
    'secret-create': () =>
      vaultOps['vault.secret-create'](
        { ...secret, material },
        { ...context, publicRequestId: randomUUID() }
      ),
    'secret-rotate': () => vaultOps['vault.secret-rotate']({ ...asked, material }, context),
    'secret-revoke': () => vaultOps['vault.secret-revoke'](asked, context),
    'grant-create': () =>
      vaultOps['vault.grant-create'](
        { ...asked, destination: 'https://tool.example.test' },
        { ...context, publicRequestId: randomUUID() }
      ),
    'grant-revoke': () => vaultOps['vault.grant-revoke']({ workspaceId, grantId }, context),
    'grant-narrow': () =>
      vaultOps['vault.grant-narrow'](
        { workspaceId, grantId, constraints: { targetCapabilityId: 'mcp.list-tools' } },
        context
      ),
    'provider-api-key-set': () => setKey(material),
    'provider-api-key-set again': () => setKey(material),
    'reference-rebind': () =>
      vaultOps['vault.reference-rebind'](
        {
          workspaceId,
          referenceId: unbound,
          materialBase64: Buffer.from(material).toString('base64'),
        },
        context
      ),
    'grant-issue': () =>
      vaultOps['vault.grant-issue']({ workspaceId, threadId, approvalRequestId }, personal),
    'login-quarantine': () => vaultOps['vault.login-quarantine']({ referenceId: login }, personal),
    'login-release': () => vaultOps['vault.login-release']({ referenceId: login }, personal),
  };
  return { change: async () => changes[operation]!(), target: unbound || target };
}

/** What a change does with a secret. A change of a grant or of a login fence leaves every secret as it is. */
type Effect = 'creates' | 'replaces' | 'withdraws' | 'keeps';
/**
 * Where the Audit event of a change is written: after the change, in its transaction, or in its
 * transaction with an event of its own for a failure. An event in the transaction exists only when the
 * change does, so it also tells the end of a change that the caller does not know.
 */
type Audited = 'after' | 'inside' | 'inside, failures after' | 'paired';

describe.each<[operation: VaultChangeCase, write: VaultWrite, effect: Effect, audited: Audited]>([
  ['secret-create', 'referenceCreateCommand', 'creates', 'after'],
  ['secret-rotate', 'referenceAdvance', 'replaces', 'after'],
  ['secret-revoke', 'referenceRevoke', 'withdraws', 'after'],
  ['grant-create', 'grantCreateCommand', 'keeps', 'after'],
  ['grant-revoke', 'grantRevoke', 'keeps', 'after'],
  ['grant-narrow', 'grantNarrow', 'keeps', 'inside'],
  ['provider-api-key-set', 'referenceCreate', 'creates', 'after'],
  ['provider-api-key-set again', 'referenceAdvance', 'replaces', 'after'],
  ['reference-rebind', 'referenceRebind', 'creates', 'after'],
  ['grant-issue', 'grantCreate', 'keeps', 'inside, failures after'],
  ['grant-withdraw', 'shareRevoke', 'keeps', 'paired'],
  ['login-quarantine', 'referenceLoginState', 'keeps', 'after'],
  ['login-release', 'referenceLoginState', 'keeps', 'after'],
  ['server-mcp-secret-create', 'referenceCreateCommand', 'creates', 'inside, failures after'],
  ['server-mcp-secret-rotate', 'serverRotationCommand', 'replaces', 'inside, failures after'],
  ['server-mcp-secret-revoke', 'referenceRevoke', 'withdraws', 'inside'],
  ['server-mcp-grant-create', 'grantCreateCommand', 'keeps', 'inside'],
  ['server-mcp-grant-revoke', 'grantRevoke', 'keeps', 'inside'],
  ['server-mcp-grant-narrow', 'grantNarrowCommand', 'keeps', 'inside'],
])('%s', (operation, write, effect, audited) => {
  /** Runs the change and gives back what ended it, and what the Audit says about it. */
  const run = async (disturb: () => unknown) => {
    const { change, target, shareId } = await prepareChange(operation);
    const before = await secrets();
    const old = new Set((await auditEvents()).map(({ id }) => id));
    await disturb();
    const failure = await change().then(
      () => null,
      (error: unknown) => error as Error
    );
    expect(String(failure)).not.toContain('FAKE-');
    const added = (await auditEvents()).filter(({ id }) => !old.has(id));
    const primaryAction = auditActionOf(operation);
    const holderEvents = added.filter(({ action }) => action === 'vault.holders-stopped');
    let primaryEvents = added.filter(({ action }) => action !== 'vault.holders-stopped');
    if (operation === 'grant-issue') {
      // A-EVD-1: the Workspace records its permission decision separately from the grant outcome.
      const decision = primaryEvents.find(({ action }) => action === 'permission.decision');
      expect(decision).toMatchObject({
        workspaceId: fixture.workspaceId,
        resource: 'permission:vault.admin',
        permissionDecisionId: expect.any(String),
      });
      primaryEvents = primaryEvents.filter((event) => event !== decision);
      for (const event of primaryEvents) {
        if (event.outcome === 'succeeded')
          expect(event.permissionDecisionId).toBe(decision?.permissionDecisionId);
      }
    }
    for (const { action } of primaryEvents) expect(action).toBe(primaryAction);
    if (operation !== 'login-quarantine') expect(holderEvents).toEqual([]);
    else if (failure === null) expect(holderEvents).toMatchObject([{ outcome: 'succeeded' }]);
    if (operation === 'grant-withdraw') {
      expect(shareId).toEqual(expect.any(String));
      expect(primaryEvents).toHaveLength(2);
      const requestIds = new Set(primaryEvents.map(({ requestId }) => requestId));
      expect(requestIds.size).toBe(1);
      expect([...requestIds][0]).toEqual(expect.any(String));
      for (const event of primaryEvents) expect(event.resource).toBe(`vault-share:${shareId}`);
      expect(primaryEvents.some(({ outcome }) => outcome === 'unknown')).toBe(true);
    }
    const recorded = primaryEvents.map(({ outcome }) => outcome).sort();
    return { target, before, failure, recorded };
  };
  /** The change is made: it did its effect, and nothing else. */
  const expectMade = async (before: Record<string, string>, target: string, given = SECOND) => {
    const now = await secrets();
    const isNew = ([id, seen]: [string, string]) => before[id] !== seen;
    const changed = Object.entries(now).filter(isNew);
    if (operation === 'reference-rebind') {
      expect(now[target]).toBe('unbound');
      expect(changed.map(([id]) => id)).not.toContain(target);
    }
    if (effect === 'creates') expect(changed.map(([, seen]) => seen)).toEqual([given]);
    else if (effect === 'replaces') expect(changed).toEqual([[target, given]]);
    else if (effect === 'withdraws') expect(changed).toEqual([[target, 'revoked']]);
    else expect(changed).toEqual([]);
  };

  const expectRefusal = (failure: Error | null, recorded: readonly string[]) => {
    expect(failure).not.toBeNull();
    // The Server MCP operations ask for an inspection after every failure.
    if (!operation.startsWith('server-mcp-'))
      expect(failure).toMatchObject({ code: expect.not.stringContaining('recovery_required') });
    expect(recorded).toEqual(
      audited === 'inside' ? [] : audited === 'paired' ? ['failed', 'unknown'] : ['failed']
    );
  };

  it('is made when Core reads it after a lost answer', () =>
    asAdministrator(async () => {
      const { before, target, failure, recorded } = await run(() => loseStorageAnswer(write, true));
      expect(failure).toBeNull();
      expect(recorded).toEqual(audited === 'paired' ? ['succeeded', 'unknown'] : ['succeeded']);
      await expectMade(before, target);
    }));

  it('changes nothing for anybody when Core did not store it', () =>
    asAdministrator(async () => {
      const { before, failure, recorded } = await run(() => loseStorageAnswer(write, false));
      expectRefusal(failure, recorded);
      expect(await secrets()).toEqual(before);
    }));

  it('has an unknown end when Core cannot read whether it is stored', () =>
    asAdministrator(async () => {
      const { before, target, failure, recorded } = await run(() => loseStorage(write));
      expect(failure).toMatchObject({
        code: operation.startsWith('provider-api-key-set')
          ? 'provider_api_key_recovery_required'
          : 'recovery_required',
        status: 409,
      });
      // A person who withdraws a credential learns that the same request makes sure of it.
      if (/^(secret|grant)-(revoke|withdraw)|quarantine/.test(operation))
        expect(String(failure)).toContain('Send the same request again');
      // A grant is stored with its record in the Workspace. The person has a database of their own, and
      // it says that they got no answer.
      if (operation === 'grant-issue') expect(recorded).toEqual(['succeeded', 'unknown']);
      else if (audited === 'paired') expect(recorded).toEqual(['unknown', 'unknown']);
      else expect(recorded).toEqual([audited === 'after' ? 'unknown' : 'succeeded']);
      // The commit also decides a use before the restart.
      const expectStored = async () => {
        await expectMade(before, target);
        if (operation.startsWith('login-')) {
          const login = (await references()).find(
            ({ secretKind }) => secretKind === 'codex-auth-json'
          );
          expect(login?.login?.quarantined).toBe(operation === 'login-quarantine');
        }
      };
      await expectStored();
      await restart();
      await expectStored();
    }));
});

// A-VLT-7 and A-VLT-15: nobody gets a new grant for a secret that nobody can use, and the answer names
// the way out.
describe.each<[asked: string, owner: 'workspace' | 'server' | 'user', inspect: string]>([
  ['vault.grant-create', 'workspace', 'vault_recovery_required'],
  ['vault.server-mcp-grant-create', 'server', 'recovery_required'],
  ['vault.grant-request', 'workspace', 'vault_recovery_required'],
  ['vault.grant-request', 'server', 'vault_reference_not_active'],
  ['vault.grant-request', 'user', 'vault_reference_not_active'],
])('%s for a secret of the %s', (asked, owner, inspect) => {
  it.each([
    ['is given', null],
    ['is refused when the value is missing', inspect],
  ] as const)('%s', (_name, code) =>
    asAdministrator(async () => {
      const { dataRoot, workspaceId } = fixture;
      const referenceId = allocateEntityId('vault');
      const own: VaultEntryMetadata =
        owner === 'server'
          ? { ownerScope: 'server' }
          : owner === 'workspace'
            ? { ownerScope: 'workspace', workspaceId }
            : { ownerScope: 'user', userId };
      await vault
        .backend()
        .store({ referenceId, material: FIRST, metadata: own }, async (_version, sealed) => {
          const created = await createVaultReferenceOffMain(dataRoot, {
            ...own,
            actor: context.actorRef,
            sealed,
            referenceId,
            displayName: 'A secret',
            secretKind: { workspace: 'api-key', server: 'mcp-credential', user: 'codex-auth-json' }[
              owner
            ],
            ...(owner === 'user'
              ? { login: { provider: 'codex', accountId: 'FAKE-account', quarantined: false } }
              : {}),
          });
          return created.reference;
        });
      const vaultOps = operations();
      const approvalRequestId = allocateEntityId('ar');
      const terms =
        owner === 'user'
          ? await shareLogin(vaultOps, referenceId)
          : { destination: 'https://tool.example.test' };
      const threadId = allocateEntityId('th');
      await openThread(threadId);
      if (code) {
        const client = getCoreStorageClient(dataRoot);
        const read = client.read.bind(client);
        vi.spyOn(client, 'read').mockImplementation(async (target, op, input, options) =>
          op === ops.materialRead ? [] : read(target, op, input, options)
        );
      }

      const give = {
        'vault.grant-create': () =>
          vaultOps['vault.grant-create'](
            { workspaceId, referenceId, destination: 'https://tool.example.test' },
            { ...context, publicRequestId: randomUUID() }
          ),
        'vault.server-mcp-grant-create': () =>
          createServerMcpVaultOperationImplementations({
            dataRoot,
            vaultUnlockState: vault,
          })['vault.server-mcp-grant-create'](
            { requestId: randomUUID(), referenceId, destination: 'https://tool.example.test' },
            context
          ),
        'vault.grant-request': () =>
          vaultOps['vault.grant-request'](
            {
              workspaceId,
              threadId,
              requestId: approvalRequestId,
              terms: {
                referenceId,
                ownerScope: owner === 'server' ? 'server' : 'workspace',
                lifetime: owner === 'server' ? 'server' : 'workspace',
                injectionPath: owner === 'user' ? 'runtime-token' : 'gateway-only',
                ...terms,
              },
            },
            context
          ),
      }[asked]!;
      const answer = await Promise.resolve(give()).then(
        () => null,
        (error: { readonly code: string }) => error.code
      );
      expect(answer).toBe(code);
      const grants = [
        ...(await listVaultGrantsOffMain(dataRoot, { ownerScope: 'server' })),
        ...(await listVaultGrantsOffMain(dataRoot, { ownerScope: 'workspace', workspaceId })),
      ];
      expect(grants).toHaveLength(code === null && asked !== 'vault.grant-request' ? 1 : 0);
      if (asked === 'vault.grant-request') {
        const { items } = await vaultOps['vault.grant-request-list'](
          { workspaceId, threadId },
          context
        );
        expect(items).toMatchObject(code === null ? [{ approvalRequestId, state: 'pending' }] : []);
      }
      const succeeded = (await auditEvents()).filter(
        ({ action, outcome }) => /grant/.test(action) && outcome === 'succeeded'
      );
      if (code !== null) expect(succeeded).toEqual([]);
    })
  );
});

it('keeps one record of a change whose last record may be missing, and says that it is made', () =>
  asAdministrator(async () => {
    const { change } = await prepareChange('secret-create');
    const real = await vi.importActual<typeof import('./vault-admin-audit-events.js')>(
      './vault-admin-audit-events.js'
    );
    vi.mocked(recordVaultAdminAuditEvent).mockImplementationOnce(async (event) => {
      await real.recordVaultAdminAuditEvent(event);
      throw lostAnswer();
    });
    const old = new Set((await auditEvents()).map(({ id }) => id));
    await expect(change()).rejects.toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('was made'),
    });
    const added = (await auditEvents()).filter(({ id }) => !old.has(id));
    expect(added).toMatchObject([{ action: 'vault.workspace_create', outcome: 'succeeded' }]);
  }));

it('keeps both causes for the operator when an unknown change cannot be recorded either', () =>
  asAdministrator(async () => {
    const { change } = await prepareChange('secret-create');
    const unrecorded = new Error('The Audit cannot be written.');
    await loseStorage('referenceCreateCommand');
    vi.mocked(recordVaultAdminAuditEvent).mockRejectedValueOnce(unrecorded);
    const failure = await change().then(
      () => null,
      (error: unknown) => error as Error
    );
    expect(failure).toMatchObject({ code: 'recovery_required', status: 409 });
    const { errors } = (failure as Error).cause as AggregateError;
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({ code: 'commit-unknown', commit: 'unknown' });
    expect(errors[1]).toBe(unrecorded);
  }));

async function openaiSecretRef(): Promise<string> {
  const head = await readServerProviderKeyHeadOffMain(fixture.dataRoot, 'openai');
  if (!head?.secretRef) throw new Error('Expected shipped openai provider vault-key head.');
  return head.secretRef;
}

const OPENAI_PROVIDER_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'provider' as const,
  instanceId: 'openai',
};

async function standingCore() {
  const { dataRoot } = fixture;
  const bootId = createBootId();
  const stopping = new AbortController();
  const runtimeConfig = await currentRuntimeConfig();
  const composition = composeCore(
    {
      dataRoot,
      deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      mode: 'local',
      bootId,
      releaseIdentity: readBootReleaseIdentity().build,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      runtimeConfig,
      vault,
      fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
      readiness: () => computeBootReadinessSnapshot({ bootId }),
      listenerPosture: () => ({
        app: {
          bindHost: '127.0.0.1',
          port: 0,
          loopback: true,
          tlsEnabled: false,
          certificateNotAfter: null,
        },
        nanoHost: null,
      }),
      shutdown: stopping.signal,
    },
    {}
  );
  for (const mod of composition.modules) await mod.recover?.();
  const app = createApp({ composition, localUserId: userId });
  const client = createCoreClient({
    baseUrl: 'http://localhost',
    fetch: async (input, init) => app.fetch(new Request(input, init)),
  });
  return {
    client,
    runtimeConfig,
    stop: async () => {
      stopping.abort();
      for (const mod of [...composition.modules].reverse()) await mod.stop?.();
    },
  };
}

describe('the key of a provider', () => {
  const setKey = async (apiKey: string) =>
    operations()['vault.provider-api-key-set'](
      { providerId: 'openai', expectedSecretRef: await openaiSecretRef(), apiKey },
      context
    );
  const key = async () =>
    (await references()).find(({ secretKind }) => secretKind === 'provider-api-key')!;
  /** What a model call gets: the key, or why there is none. */
  const use = async (referenceId: string): Promise<string | null> => {
    const resolve = createVaultProviderCredentialResolver({
      coreDb: { dataRoot: fixture.dataRoot },
      vaultBackend: () => vault.backend(),
    })!;
    try {
      return await resolve(`vault://${referenceId}`);
    } catch (error) {
      return (error as { readonly code: string }).code;
    }
  };
  it.each([
    [
      'is withdrawn even when both checkpoint attempts fail',
      () =>
        vi
          .spyOn(getCoreStorageClient(fixture.dataRoot), 'checkpoint')
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false),
      null,
    ],
    [
      'can be withdrawn when nobody knows whether it was',
      () => loseStorage('referenceRevoke'),
      'recovery_required',
    ],
  ] as const)('%s', (_name, disturb, code) =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const { referenceId } = await key();
      expect(await use(referenceId)).toBe(FIRST);
      const checkpoint = await disturb();
      const remove = () =>
        revokeVaultProviderCredential(
          { coreDb: { dataRoot: fixture.dataRoot }, vaultBackend: () => vault.backend() },
          `vault://${referenceId}`,
          context.actorRef
        );
      if (code) await expect(remove()).rejects.toMatchObject({ code, status: 409 });
      else {
        await remove();
        expect(checkpoint).toHaveBeenCalledTimes(2);
      }
      expect(await use(referenceId)).toBe('reference-revoked');
      // The same request completes the removal.
      await remove();
      expect(await use(referenceId)).toBe('reference-revoked');
    })
  );

  /** A Core that runs: its configuration, its Gateway and what it tells an administrator. */
  const runningCore = async () => {
    const { dataRoot } = fixture;
    const runtimeConfig = await currentRuntimeConfig();
    const services = {
      dataRoot,
      mode: 'server',
      vault,
      releaseIdentity: { releaseTag: null, sourceCommit: 'a'.repeat(40) },
      runtimeConfig,
      readInFlightCommandCount: () => 0,
      readiness: () => ({ overall: 'ready', subsystems: {} }),
    } as unknown as CoreServices;
    const gateway = createGatewayModule(services);
    const { operations: ask } = createDiagnosticsModule(
      services,
      gateway,
      {} as HostsCoreModule,
      createAppUpdateModule(services)
    );
    return {
      /** What the diagnostics say of the first model that needs the key. */
      shown: async () => {
        await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
        const { gateway } = await ask!['diagnostics.app']!({}, context);
        const route = gateway.models
          .flatMap(({ routes }) => routes ?? [])
          .find((route) => 'providerProfileId' in route && route.providerProfileId === 'openai');
        if (!route) return 'unavailable';
        return route.available ? 'available' : route.unavailableReason;
      },
    };
  };
  const profile = async () => {
    const standing = await standingCore();
    const read = () => standing.client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
    return {
      write: async (id?: string) => {
        const current = await read();
        const document = { ...(current.document as Record<string, unknown>) };
        const secretRef = id ? `vault://${id}` : await openaiSecretRef();
        await standing.client.operations['config.apply'](
          await reviewConfigWrite(standing.client.operations, {
            key: OPENAI_PROVIDER_KEY,
            expectedReadSet: current.readSet,
            text: providerApplyText(document, { kind: 'vault-key', secretRef }),
            remove: false,
            reason: 'Point openai at the reviewed vault key.',
            requestId: randomUUID(),
          })
        );
      },
      writeWithoutVault: async () => {
        const current = await read();
        const document = { ...(current.document as Record<string, unknown>) };
        await standing.client.operations['config.apply'](
          await reviewConfigWrite(standing.client.operations, {
            key: OPENAI_PROVIDER_KEY,
            expectedReadSet: current.readSet,
            text: providerApplyText(document, { kind: 'none' }),
            remove: false,
            reason: 'Clear the openai vault key.',
            requestId: randomUUID(),
          })
        );
      },
      remove: async () => {
        const current = await read();
        await standing.client.operations['config.apply'](
          await reviewConfigWrite(standing.client.operations, {
            key: OPENAI_PROVIDER_KEY,
            expectedReadSet: current.readSet,
            text: null,
            remove: true,
            reason: 'Remove the openai provider.',
            requestId: randomUUID(),
            ...(current.providerKeyBinding
              ? { expectedProviderKey: current.providerKeyBinding }
              : {}),
          })
        );
      },
      stop: standing.stop,
    };
  };

  it('is shown to an administrator as a use finds it, and reading it repairs nothing', () =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const { referenceId } = await key();
      const core = await runningCore();
      expect(await core.shown()).toBe('available');
      await setKey(SECOND);
      expect(await core.shown()).toBe('available');
      expect(await use(referenceId)).toBe(SECOND);
      // The key is withdrawn while Core runs.
      await revokeVaultReferenceOffMain(fixture.dataRoot, {
        owner: { ownerScope: 'server' },
        referenceId,
        actor: { kind: 'user', id: userId },
      });
      const before = await references();
      expect(await core.shown()).not.toBe('available');
      expect(await use(referenceId)).toBe('reference-revoked');
      expect(await references()).toEqual(before);
    }));

  it('takes over from another credential only when it can be used', () =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const openai = await profile();
      const secretRef = await openaiSecretRef();
      const referenceId = secretRef.replace(/^vault:\/\//, '');
      try {
        await openai.writeWithoutVault();
        const core = await runningCore();
        expect(await core.shown()).not.toBe('available');
        await openai.write(referenceId);
        expect(await core.shown()).toBe('available');
        vault.lock();
        expect(await core.shown()).not.toBe('available');
        await vault.unlock({ masterKey: MASTER_KEY });
        expect(await core.shown()).toBe('available');
      } finally {
        await openai.stop();
      }
    }));

  it.each<[when: string, disturb: () => Promise<unknown>]>([
    ['the Vault is locked', async () => vault.lock()],
  ])('withdraws its bound key when its profile is removed, also while %s', (_when, disturb) =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const { referenceId } = await key();
      const openai = await profile();
      try {
        await disturb();
        await openai.remove();
        expect(await readServerProviderKeyHeadOffMain(fixture.dataRoot, 'openai')).toBeNull();
        await vault.unlock({ masterKey: MASTER_KEY });
        expect(await use(referenceId)).toBe('reference-revoked');
      } finally {
        await openai.stop();
      }
    })
  );
});
