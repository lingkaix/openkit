import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  auditStorageOperations,
  listServerAuditEvents,
  listWorkspaceAuditEvents,
} from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAppUpdateModule } from '../composition/app-update.js';
import type { CoreServices } from '../composition/core-module.js';
import { createDiagnosticsModule } from '../composition/diagnostics.js';
import { createGatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  createVaultProviderCredentialResolver,
  revokeVaultProviderCredential,
} from '../providers/vault-credential-resolver.js';
import { getGate, respondGate } from '../runtime/gate.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread } from '../runtime/work-history-writes.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerVault,
  shutdownFileWorker,
} from '../storage/file-worker-client.js';
import { ensureConfigTemplateSurface, userDbPath } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { vaultCredentialWriterOf } from '../storage/vault-native-codecs.js';
import { userTarget, workspaceTarget } from '../storage/workspace-target.js';
import { rotateSecret } from '../test-support/vault-files.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { archiveWorkspaceOffMain } from '../workspace-lifecycle-service.js';
import {
  captureWorkspaceBackupOffMain,
  restoreWorkspaceBackupOffMain,
} from '../workspace-snapshot-service.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import { recordVaultAdminAuditEvent } from './vault-admin-audit-events.js';
import {
  VaultChangeUnpublishedError,
  type VaultEntryMetadata,
  vaultOwnerOf,
  vaultSecretMaterialToString,
} from './vault-backend.js';
import { createEncryptedFileVaultBackend } from './vault-encrypted-file-backend.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import type { VaultReferenceRecord } from './vault-references.js';
import type { VaultStep } from './vault-steps.js';
import * as vaultStorage from './vault-storage.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  listVaultGrantsOffMain,
  listVaultReferencesOffMain,
  vaultStorageOperations,
} from './vault-storage.js';
import { createVaultUnlockState, vaultStoreDir } from './vault-unlock-state.js';

vi.mock('../storage/file-worker-client.js', { spy: true });
vi.mock('./vault-storage.js', { spy: true });
vi.mock('./vault-admin-audit-events.js', { spy: true });

/*
 * What Core stores about a secret decides each change of it, and the encrypted files only follow. The
 * anchors are A-VLT-7 and A-VLT-13 in docs/core/vault.md and the evidence of a change in
 * docs/core/evidence.md. The storage, its worker threads, the files and the operations are real. Only the
 * answers of the threads are lost here, as they are when a thread ends.
 */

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
  ensureConfigTemplateSurface(dataRoot);
  vault = createVaultUnlockState({ backendKind: 'encrypted-file', dataRoot });
  await vault.unlock({ masterKey: MASTER_KEY });
  context = {
    kind: 'public',
    modelRole: null,
    actor: { kind: 'local', userId },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: true },
    scope: { kind: 'workspace', workspaceId },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fileWorkerVault).mockReset();
  vi.mocked(recordVaultAdminAuditEvent).mockReset();
  await shutdownFileWorker();
  await fixture.close();
});

const operations = () => {
  const { dataRoot } = fixture;
  return createVaultOperationImplementations({
    coreDb: { dataRoot },
    dataRoot,
    vaultUnlockState: vault,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf: async (ids) => new Map(ids.map((id) => [id, 'proved' as const])),
    closeMcpCredentialGrants: async () => {},
  });
};

/** The file worker does the next step of this kind, and its answer is lost. */
async function loseFileAnswer(kind: VaultStep['kind']): Promise<void> {
  const { fileWorkerVault: ask } = await vi.importActual<
    typeof import('../storage/file-worker-client.js')
  >('../storage/file-worker-client.js');
  let isLost = false;
  vi.mocked(fileWorkerVault).mockImplementation(async (step, secrets) => {
    const answer = await ask(step, secrets);
    if (step.kind !== kind || isLost) return answer;
    isLost = true;
    throw new FileWorkerError('recovery_required', 'The answer is lost.');
  });
}

/** The next steps of this kind do nothing: the file worker cannot do them. */
async function failFileStep(kind: VaultStep['kind'], times = 1): Promise<void> {
  const { fileWorkerVault: ask } = await vi.importActual<
    typeof import('../storage/file-worker-client.js')
  >('../storage/file-worker-client.js');
  let failures = 0;
  vi.mocked(fileWorkerVault).mockImplementation(async (step, secrets) => {
    if (step.kind !== kind || failures === times) return ask(step, secrets);
    failures += 1;
    throw new FileWorkerError('recovery_required', 'The file step was not made.');
  });
}

/** The steps that store each kind of change, with the function around the write. */
const WRITES = {
  referenceCreate: 'createVaultReferenceOffMain',
  referenceAdvance: 'advanceVaultReferenceOffMain',
  referenceRevoke: 'revokeVaultReferenceOffMain',
  referenceRebind: 'rebindWorkspaceVaultReferenceOffMain',
  referenceLoginState: 'setVaultLoginStateOffMain',
  grantCreate: 'createVaultGrantOffMain',
  grantCreateCommand: 'createVaultGrantCommandOffMain',
  grantRevoke: 'revokeVaultGrantOffMain',
  grantNarrow: 'narrowVaultGrantOffMain',
  grantNarrowCommand: 'narrowVaultGrantCommandOffMain',
} as const;
type VaultWrite = keyof typeof WRITES;
const lostAnswer = () => new ControlStoreWorkerError('commit-unknown', 'unknown');

/** The answer of the next write of this kind is lost. Core can read afterwards whether it was made. */
function loseStorageAnswer(write: VaultWrite, isMade: boolean): void {
  const client = getCoreStorageClient(fixture.dataRoot);
  const real = client.write.bind(client) as (...input: unknown[]) => Promise<never>;
  let isLost = false;
  vi.spyOn(client, 'write').mockImplementation(async (...input: unknown[]) => {
    if (isLost || (input[1] as { readonly op: string }).op !== ops[write].op) return real(...input);
    isLost = true;
    if (isMade) await real(...input);
    throw lostAnswer();
  });
}

/** The next write of this kind is made. Its answer is lost, and Core cannot read whether it was made. */
async function loseStorage(write: VaultWrite): Promise<void> {
  type Write = (...input: never[]) => Promise<unknown>;
  const name = WRITES[write];
  const real = await vi.importActual<Record<typeof name, Write>>('./vault-storage.js');
  const spies: Record<typeof name, unknown> = vaultStorage;
  vi.mocked(spies[name] as Write).mockImplementationOnce(async (...input) => {
    await real[name](...input);
    throw lostAnswer();
  });
}

const filesOf = (referenceId: string): string[] => {
  const place = join(vaultStoreDir(fixture.dataRoot), 'entries', referenceId);
  return existsSync(place) ? readdirSync(place).sort() : [];
};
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
  for (const { referenceId, status, currentVersion: version } of await references())
    seen[referenceId] =
      status !== 'active'
        ? status
        : await vault
            .backend()
            .resolve({ referenceId, version })
            .then(vaultSecretMaterialToString, (error: { code: string }) => error.code);
  return seen;
}

/** Every file of every secret. */
const allFiles = (): Record<string, string[]> => {
  const entries = join(vaultStoreDir(fixture.dataRoot), 'entries');
  return existsSync(entries)
    ? Object.fromEntries(readdirSync(entries).map((id) => [id, filesOf(id)]))
    : {};
};

/** Core starts again and unlocks the Vault. */
async function restart(): Promise<void> {
  vault.lock();
  vault = createVaultUnlockState({ backendKind: 'encrypted-file', dataRoot: fixture.dataRoot });
  await vault.unlock({ masterKey: MASTER_KEY });
}

/** The files say exactly what Core stored: one usable version of an active secret, and no other material. */
async function expectSettledFiles(): Promise<void> {
  const known = await references();
  const files = allFiles();
  for (const { referenceId, status, currentVersion } of known) {
    const left = files[referenceId] ?? [];
    if (status === 'active') {
      expect(left).toContain('state.json');
      expect(left).toContain(`${currentVersion}.enc`);
      expect(left).not.toContain(`${currentVersion + 1}.enc`);
    } else expect(left.filter((name) => name.endsWith('.enc'))).toEqual([]);
  }
  const ids = new Set(known.map(({ referenceId }) => referenceId));
  expect(Object.keys(files).filter((id) => !ids.has(id))).toEqual([]);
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

/** The owner of a Login asks to share it with the Workspace, and approves that. */
async function approveGrant(asked: {
  readonly threadId: string;
  readonly approvalRequestId: string;
  readonly login: string;
}): Promise<void> {
  const { dataRoot, workspaceId } = fixture;
  const { threadId, approvalRequestId, login } = asked;
  await openThread(threadId);
  const { raisingTurnId } = await operations()['vault.grant-request'](
    {
      workspaceId,
      threadId,
      requestId: approvalRequestId,
      terms: {
        referenceId: login,
        ownerScope: 'workspace',
        lifetime: 'workspace',
        injectionPath: 'runtime-token',
      },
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

/** Captures and restores the Workspace, which leaves its Vault references imported and unbound. */
async function restoreWorkspaceWithImportedVault(): Promise<void> {
  const { dataRoot, workspaceId } = fixture;
  const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: true };
  const backupId = allocateEntityId('wsbak');
  await captureWorkspaceBackupOffMain(dataRoot, {
    caller,
    workspaceId,
    backupId,
    purpose: 'backup',
    requestId: randomUUID(),
  });
  await archiveWorkspaceOffMain(dataRoot, {
    caller,
    workspaceId,
    requestId: randomUUID(),
    modelRole: null,
  });
  await restoreWorkspaceBackupOffMain(dataRoot, {
    caller,
    workspaceId,
    backupId,
    requestId: randomUUID(),
    acknowledgeLostSafety: true,
  });
}

/** Makes what the change needs. `target` is the reference that it changes, when it changes one. */
async function prepareChange(
  operation: VaultChangeCase
): Promise<{ readonly change: () => Promise<unknown>; readonly target: string }> {
  const { dataRoot, workspaceId } = fixture;
  const vaultOps = operations();
  const mcpOps = createServerMcpVaultOperationImplementations({
    dataRoot,
    vaultUnlockState: vault,
    closeMcpCredentialGrants: async () => {},
  });
  const personal: AdmittedOperationContext = {
    ...context,
    delivery: 'human',
    recheckAdmission: async () => {},
  };
  const material = SECOND;
  if (operation.startsWith('server-mcp-')) {
    const requestId = randomUUID;
    const { referenceId } = await mcpOps['vault.server-mcp-secret-create'](
      { requestId: requestId(), material: FIRST },
      context
    );
    const { grantId } = await mcpOps['vault.server-mcp-grant-create'](
      { requestId: requestId(), referenceId },
      context
    );
    const changes: Partial<Record<VaultChangeCase, () => unknown>> = {
      'server-mcp-secret-create': () =>
        mcpOps['vault.server-mcp-secret-create']({ requestId: requestId(), material }, context),
      'server-mcp-secret-rotate': () =>
        mcpOps['vault.server-mcp-secret-rotate'](
          { requestId: requestId(), referenceId, material },
          context
        ),
      'server-mcp-secret-revoke': () =>
        mcpOps['vault.server-mcp-secret-revoke']({ requestId: requestId(), referenceId }, context),
      'server-mcp-grant-create': () =>
        mcpOps['vault.server-mcp-grant-create']({ requestId: requestId(), referenceId }, context),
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

  // An imported Workspace knows its secret and has no material for it. Capture and restore make
  // exactly that shape, because a portable backup omits the material of the Vault.
  const unbound = allocateEntityId('vault');
  if (operation === 'reference-rebind') {
    await createVaultReferenceOffMain(dataRoot, {
      referenceId: unbound,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Imported secret',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${unbound}`,
    });
    await restoreWorkspaceWithImportedVault();
  }

  const secret = { workspaceId, secretKind: 'api-key', material: FIRST } as const;
  const { referenceId } = await vaultOps['vault.secret-create'](secret, context);
  const asked = { workspaceId, referenceId };
  const { grantId } = await vaultOps['vault.grant-create'](asked, context);
  const setKey = (apiKey: string) =>
    vaultOps['vault.provider-api-key-set']({ providerId: 'openai', apiKey }, context);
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
      async () => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          referenceId: login,
          ownerScope: 'user',
          userId,
          displayName: 'Codex harness Login',
          secretKind: 'codex-auth-json',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://user/${userId}/vault/${login}`,
          login: { provider: 'codex', accountId: 'FAKE-account', quarantined: false },
        });
        return created.reference;
      }
    );
  const shared = allocateEntityId('grant');
  await createVaultGrantOffMain(dataRoot, {
    grantId: shared,
    vaultReferenceId: login,
    ownerScope: 'workspace',
    workspaceId,
    allowedInjectionPaths: ['runtime-file'],
    lifetime: 'workspace',
    subjectSummary: 'Shared Login',
  });
  const approvalRequestId = allocateEntityId('ar');
  const threadId = allocateEntityId('th');
  if (operation === 'grant-issue') await approveGrant({ threadId, approvalRequestId, login });
  if (operation === 'login-release')
    await vaultOps['vault.login-quarantine']({ referenceId: login }, personal);

  const changes: Partial<Record<VaultChangeCase, () => unknown>> = {
    'secret-create': () => vaultOps['vault.secret-create']({ ...secret, material }, context),
    'secret-rotate': () => vaultOps['vault.secret-rotate']({ ...asked, material }, context),
    'secret-revoke': () => vaultOps['vault.secret-revoke'](asked, context),
    'grant-create': () => vaultOps['vault.grant-create'](asked, context),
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
    'grant-withdraw': () =>
      vaultOps['vault.grant-withdraw']({ workspaceId, grantId: shared }, personal),
    'login-quarantine': () => vaultOps['vault.login-quarantine']({ referenceId: login }, personal),
    'login-release': () => vaultOps['vault.login-release']({ referenceId: login }, personal),
  };
  return { change: async () => changes[operation]!(), target };
}

/** What a change does with a secret. A change of a grant or of a login fence leaves every secret as it is. */
type Effect = 'creates' | 'replaces' | 'withdraws' | 'keeps';
/**
 * Where the Audit event of a change is written: after the change, in its transaction, or in its
 * transaction with an event of its own for a failure. An event in the transaction exists only when the
 * change does, so it also tells the end of a change that the caller does not know.
 */
type Audited = 'after' | 'inside' | 'inside, failures after';

describe.each<[operation: VaultChangeCase, write: VaultWrite, effect: Effect, audited: Audited]>([
  ['secret-create', 'referenceCreate', 'creates', 'after'],
  ['secret-rotate', 'referenceAdvance', 'replaces', 'after'],
  ['secret-revoke', 'referenceRevoke', 'withdraws', 'after'],
  ['grant-create', 'grantCreate', 'keeps', 'after'],
  ['grant-revoke', 'grantRevoke', 'keeps', 'after'],
  ['grant-narrow', 'grantNarrow', 'keeps', 'inside'],
  ['provider-api-key-set', 'referenceCreate', 'creates', 'after'],
  ['provider-api-key-set again', 'referenceAdvance', 'replaces', 'after'],
  ['reference-rebind', 'referenceRebind', 'creates', 'after'],
  ['grant-issue', 'grantCreate', 'keeps', 'inside, failures after'],
  ['grant-withdraw', 'grantRevoke', 'keeps', 'after'],
  ['login-quarantine', 'referenceLoginState', 'keeps', 'after'],
  ['login-release', 'referenceLoginState', 'keeps', 'after'],
  ['server-mcp-secret-create', 'referenceCreate', 'creates', 'inside, failures after'],
  ['server-mcp-secret-rotate', 'referenceAdvance', 'replaces', 'inside, failures after'],
  ['server-mcp-secret-revoke', 'referenceRevoke', 'withdraws', 'inside'],
  ['server-mcp-grant-create', 'grantCreateCommand', 'keeps', 'inside'],
  ['server-mcp-grant-revoke', 'grantRevoke', 'keeps', 'inside'],
  ['server-mcp-grant-narrow', 'grantNarrowCommand', 'keeps', 'inside'],
])('%s', (operation, write, effect, audited) => {
  /** Runs the change and gives back what ended it, and what the Audit says about it. */
  const run = async (disturb: () => unknown) => {
    const { change, target } = await prepareChange(operation);
    const [before, files] = [await secrets(), allFiles()];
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
    const primaryEvents = added.filter(({ action }) => action !== 'vault.holders-stopped');
    for (const { action } of primaryEvents) expect(action).toBe(primaryAction);
    if (operation !== 'login-quarantine') expect(holderEvents).toEqual([]);
    else if (failure === null) expect(holderEvents).toMatchObject([{ outcome: 'succeeded' }]);
    const recorded = primaryEvents.map(({ outcome }) => outcome).sort();
    return { target, before, files, failure, recorded };
  };
  /** The change is made: it did its effect, and nothing else. */
  const expectMade = async (before: Record<string, string>, target: string, given = SECOND) => {
    const now = await secrets();
    const isNew = ([id, seen]: [string, string]) => before[id] !== seen;
    const changed = Object.entries(now).filter(isNew);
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
    expect(recorded).toEqual(audited === 'inside' ? [] : ['failed']);
  };

  it('is made when Core reads it after a lost answer', () =>
    asAdministrator(async () => {
      const { before, target, failure, recorded } = await run(() => loseStorageAnswer(write, true));
      expect(failure).toBeNull();
      expect(recorded).toEqual(['succeeded']);
      await expectMade(before, target);
      await expectSettledFiles();
    }));

  it('changes nothing for anybody when Core did not store it', () =>
    asAdministrator(async () => {
      const { before, files, failure, recorded } = await run(() => loseStorageAnswer(write, false));
      expectRefusal(failure, recorded);
      expect(await secrets()).toEqual(before);
      expect(allFiles()).toEqual(files);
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
      else expect(recorded).toEqual([audited === 'after' ? 'unknown' : 'succeeded']);
      // It was stored, so nobody gets the old secret, and the next unlock finishes its files.
      await expectMade(before, target, 'unlock-required');
      await restart();
      await expectMade(before, target);
      await expectSettledFiles();
    }));

  if (effect === 'creates' || effect === 'replaces')
    it('changes nothing for anybody when its material cannot be prepared', () =>
      asAdministrator(async () => {
        const { before, failure, recorded } = await run(() => loseFileAnswer('prepare'));
        expectRefusal(failure, recorded);
        expect(await secrets()).toEqual(before);
        await restart();
        expect(await secrets()).toEqual(before);
        await expectSettledFiles();
      }));

  if (effect === 'creates' || effect === 'replaces') {
    it('says that it is made and waits for an unlock when its files cannot follow', () =>
      asAdministrator(async () => {
        const { before, target, failure, recorded } = await run(() =>
          failFileStep('publish', Number.POSITIVE_INFINITY)
        );
        expect(failure).toMatchObject({
          code: 'vault_unlock_required',
          status: 409,
          message: expect.stringMatching(/was made.*unlocked again/),
        });
        expect(recorded).toEqual(['succeeded']);
        await expectMade(before, target, 'unlock-required');
        // The files can be written again. Only an unlock finishes them.
        vi.mocked(fileWorkerVault).mockReset();
        await expectMade(before, target, 'unlock-required');
        await vault.unlock({ masterKey: MASTER_KEY });
        await expectMade(before, target);
        await expectSettledFiles();
      }));

    it('is made at once when the answer of its files is lost', () =>
      asAdministrator(async () => {
        const { before, target, failure } = await run(() => loseFileAnswer('publish'));
        expect(failure).toBeNull();
        await expectMade(before, target);
        await expectSettledFiles();
      }));
  }

  if (effect !== 'keeps')
    it('is made also when the work on its files fails once', () =>
      asAdministrator(async () => {
        const { before, target, failure, recorded } = await run(() =>
          failFileStep(effect === 'withdraws' ? 'erase' : 'publish')
        );
        expect(failure).toBeNull();
        expect(recorded).toEqual(['succeeded']);
        await expectMade(before, target);
        await restart();
        await expectMade(before, target);
        await expectSettledFiles();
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
  const nothing = async () => {};
  const failPublication = () => failFileStep('publish', Number.POSITIVE_INFINITY);
  const replace = async (reference: VaultReferenceRecord) => {
    await failPublication();
    await vault.backend().rotate({ reference, material: SECOND }, (currentVersion) =>
      advanceVaultReferenceOffMain(fixture.dataRoot, {
        owner: vaultOwnerOf(reference),
        referenceId: reference.referenceId,
        currentVersion,
        expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
      })
    );
  };
  const loseMaterial = async ({ referenceId }: VaultReferenceRecord) =>
    rmSync(join(vaultStoreDir(fixture.dataRoot), 'entries', referenceId, '1.enc'));

  type GrantCase = [
    name: string,
    before: () => Promise<void>,
    after: (reference: VaultReferenceRecord) => Promise<void>,
    code: string | null,
  ];
  // Only the Worker of a Login replaces its secret.
  const replaced: GrantCase[] =
    owner === 'user'
      ? []
      : [['names the unlock that a new version needs', nothing, replace, 'vault_unlock_required']];
  it.each<GrantCase>([
    ['is given', nothing, nothing, null],
    ['names the unlock that a new secret needs', failPublication, nothing, 'vault_unlock_required'],
    ...replaced,
    ['is refused when the material is missing', nothing, loseMaterial, inspect],
  ])('%s', (_name, before, after, code) =>
    asAdministrator(async () => {
      const { dataRoot, workspaceId } = fixture;
      const referenceId = allocateEntityId('vault');
      const [own, place] = {
        workspace: [{ ownerScope: 'workspace', workspaceId } as const, `workspace/${workspaceId}`],
        server: [{ ownerScope: 'server' } as const, 'server'],
        user: [{ ownerScope: 'user', userId } as const, `user/${userId}`],
      }[owner] as [VaultEntryMetadata, string];
      await before();
      /** A change that waits for an unlock says so, and it is made. */
      const settle = <T>(change: Promise<T>) =>
        change.catch((error: unknown) => {
          if (!(error instanceof VaultChangeUnpublishedError)) throw error;
          return error.reference;
        });
      const reference = await settle(
        vault.backend().store({ referenceId, material: FIRST, metadata: own }, async () => {
          const created = await createVaultReferenceOffMain(dataRoot, {
            ...own,
            referenceId,
            displayName: 'A secret',
            secretKind: { workspace: 'api-key', server: 'mcp-credential', user: 'codex-auth-json' }[
              owner
            ],
            backendKind: 'encrypted-file',
            backendLocator: `encrypted-file://${place}/vault/${referenceId}`,
            ...(owner === 'user'
              ? { login: { provider: 'codex', accountId: 'FAKE-account', quarantined: false } }
              : {}),
          });
          return created.reference;
        })
      );
      const threadId = allocateEntityId('th');
      await openThread(threadId);
      await settle(after(reference));

      const vaultOps = operations();
      const give = {
        'vault.grant-create': () =>
          vaultOps['vault.grant-create']({ workspaceId, referenceId }, context),
        'vault.server-mcp-grant-create': () =>
          createServerMcpVaultOperationImplementations({
            dataRoot,
            vaultUnlockState: vault,
          })['vault.server-mcp-grant-create']({ requestId: randomUUID(), referenceId }, context),
        'vault.grant-request': () =>
          vaultOps['vault.grant-request'](
            {
              workspaceId,
              threadId,
              requestId: allocateEntityId('ar'),
              terms: {
                referenceId,
                ownerScope: owner === 'server' ? 'server' : 'workspace',
                lifetime: owner === 'server' ? 'server' : 'workspace',
                injectionPath: owner === 'user' ? 'runtime-token' : 'gateway-only',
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
    await loseStorage('referenceCreate');
    vi.mocked(recordVaultAdminAuditEvent).mockRejectedValueOnce(unrecorded);
    const failure = await change().then(
      () => null,
      (error: unknown) => error as Error
    );
    expect(failure).toMatchObject({ code: 'recovery_required', status: 409 });
    const { errors } = (failure as Error).cause as AggregateError;
    expect(errors).toHaveLength(2);
    expect(errors[1]).toBe(unrecorded);
  }));

describe('the key of a provider', () => {
  const setKey = (apiKey: string) =>
    operations()['vault.provider-api-key-set']({ providerId: 'openai', apiKey }, context);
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
  /** The files of the Vault while Core does not run. */
  const files = () =>
    createEncryptedFileVaultBackend({
      masterKey: new Uint8Array(MASTER_KEY),
      storeDir: vaultStoreDir(fixture.dataRoot),
    });

  it.each([
    ['is withdrawn when its file cannot be erased', () => failFileStep('erase'), null],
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
      await disturb();
      const remove = () =>
        revokeVaultProviderCredential(
          { coreDb: { dataRoot: fixture.dataRoot }, vaultBackend: () => vault.backend() },
          `vault://${referenceId}`
        );
      if (code) await expect(remove()).rejects.toMatchObject({ code, status: 409 });
      else await remove();
      expect(await use(referenceId)).toBe('reference-revoked');
      // The same request completes the removal.
      await remove();
      expect(await use(referenceId)).toBe('reference-revoked');
      await expectSettledFiles();
    })
  );

  /** A Core that runs: its configuration, its Gateway and what it tells an administrator. */
  const runningCore = () => {
    const { dataRoot } = fixture;
    writeFileSync(
      join(dataRoot, 'config', 'gateway.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        requiredFeatures: ['gateway.routing.v1'],
        defaultLogicalModelId: 'core',
        logicalModels: [
          {
            id: 'core',
            displayName: 'Core',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [{ id: 'primary', providerProfileId: 'openai', providerModel: 'gpt-6-luna' }],
          },
        ],
      })
    );
    const services = {
      dataRoot,
      mode: 'server',
      vault,
      releaseIdentity: { releaseTag: null, sourceCommit: 'a'.repeat(40) },
      runtimeConfig: createRuntimeConfigManager({
        dataRoot,
        providerCredentialConfigured: (...asked) => gateway.providerCredentialConfigured(...asked),
      }),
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
        const { gateway } = await ask!['diagnostics.app']!({}, context);
        const route = gateway.models
          .flatMap(({ routes }) => routes ?? [])
          .find((route) => 'providerProfileId' in route && route.providerProfileId === 'openai')!;
        return route.available ? 'available' : route.unavailableReason;
      },
      /** What an administrator reads about the configuration that is on the disk now. */
      planned: async () => {
        const { plan } = await services.runtimeConfig.reload({ dryRun: true, mode: 'safe' });
        const providers = [...plan.applied, ...plan.requiresRestart].find(
          ({ path }) => path === 'providers'
        );
        return providers?.action;
      },
    };
  };
  const profile = () => {
    const file = join(fixture.dataRoot, 'config/providers/openai-default.provider.jsonc');
    const authored = readFileSync(file, 'utf8');
    return {
      write: () => writeFileSync(file, authored),
      writeWithoutVault: () =>
        writeFileSync(file, authored.replace(/vault:\/\/[^"]+/, 'env:OPENKIT_TEST_NO_KEY')),
      remove: () => rmSync(file),
    };
  };

  it('is shown to an administrator as a use finds it, and reading it repairs nothing', () =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const { referenceId } = await key();
      const core = runningCore();
      expect(await core.shown()).toBe('available');
      await failFileStep('publish', Number.POSITIVE_INFINITY);
      await expect(setKey(SECOND)).rejects.toMatchObject({ code: 'vault_unlock_required' });
      expect(await core.shown()).toBe('provider_api_key_missing');
      expect(await use(referenceId)).toBe('unlock-required');
      // The files can be written again. Only an unlock finishes them.
      vi.mocked(fileWorkerVault).mockReset();
      expect(await core.shown()).toBe('provider_api_key_missing');
      expect(await use(referenceId)).toBe('unlock-required');
      await vault.unlock({ masterKey: MASTER_KEY });
      expect(await core.shown()).toBe('available');
      expect(await use(referenceId)).toBe(SECOND);
    }));

  it('takes over from another credential only when it can be used', () =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const openai = profile();
      openai.writeWithoutVault();
      const core = runningCore();
      openai.write();
      expect(await core.planned()).toBe('applied');
      await failFileStep('publish', Number.POSITIVE_INFINITY);
      await expect(setKey(SECOND)).rejects.toMatchObject({ code: 'vault_unlock_required' });
      expect(await core.planned()).toBe('requires-restart');
      vi.mocked(fileWorkerVault).mockReset();
      await vault.unlock({ masterKey: MASTER_KEY });
      expect(await core.planned()).toBe('applied');
    }));

  it.each<[when: string, disturb: (core: ReturnType<typeof runningCore>) => Promise<unknown>]>([
    [
      'it waits for an unlock',
      async () => {
        await failFileStep('publish', Number.POSITIVE_INFINITY);
        await expect(setKey(SECOND)).rejects.toMatchObject({ code: 'vault_unlock_required' });
      },
    ],
    ['the Vault is locked', async () => vault.lock()],
    [
      'the secrets cannot be checked',
      async (core) => {
        await failFileStep('check-all', Number.POSITIVE_INFINITY);
        expect(await core.shown()).toBe('provider_api_key_missing');
      },
    ],
  ])('has to be withdrawn before its profile is removed, also while %s', (_when, disturb) =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const { referenceId } = await key();
      const core = runningCore();
      await disturb(core);
      profile().remove();
      expect(await core.planned()).toBe('requires-restart');
      vi.mocked(fileWorkerVault).mockReset();
      await vault.unlock({ masterKey: MASTER_KEY });
      expect(await core.planned()).toBe('requires-restart');
      await revokeVaultProviderCredential(
        { coreDb: { dataRoot: fixture.dataRoot }, vaultBackend: () => vault.backend() },
        `vault://${referenceId}`
      );
      expect(await core.planned()).toBe('applied');
    })
  );

  it('works from a store of v0.2.0-rc.4, and stays closed only when a fault put its file ahead', () =>
    asAdministrator(async () => {
      await setKey(FIRST);
      const reference = await key();
      const { referenceId } = reference;
      // That release replaced the file first and then stored the version, in one request.
      rotateSecret(files(), { referenceId, material: SECOND });
      await advanceVaultReferenceOffMain(fixture.dataRoot, {
        referenceId,
        currentVersion: 2,
        expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
      });
      await restart();
      expect(await use(referenceId)).toBe(SECOND);

      // It ended between the two steps, so nothing proves which key the person meant.
      rotateSecret(files(), { referenceId, material: 'FAKE-unproven' });
      await restart();
      expect(await use(referenceId)).toBe('version-expired');
      await setKey('FAKE-third');
      expect(await use(referenceId)).toBe('FAKE-third');
      await expectSettledFiles();
    }));
});
