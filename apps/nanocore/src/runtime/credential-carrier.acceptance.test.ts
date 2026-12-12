import { randomBytes, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatWithOptions } from 'node:util';
import {
  CreateWorkspaceVaultGrantRequestSchema,
  type OperationId,
  VAULT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  AgentEnvironmentCredentialDeclarationSchema,
  WorkerCredentialBindingsSchema,
  type WorkerCredentialFileBinding,
  WorkerCredentialFileBindingSchema,
  WorkerCredentialProtectionSchema,
  type WorkerCredentialReceipt,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import { deriveEntityId, isRecord, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { createApp as createProductionApp } from '../app.js';
import { listServerAuditEvents, listWorkspaceAuditEvents } from '../audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { currentWorkspaceAuthority } from '../auth/operation-authorizer.js';
import { loadOpenKitConfig } from '../config/openkit-config.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { createTaskKnowledgePreparation } from '../knowledge-operations.js';
import { commandRequestExpiresAt, commandRequestKey } from '../lib/store.js';
import { OperationError } from '../operation-error-core.js';
import * as operationRoutes from '../operation-json-routes.js';
import { createGoalDomainPolicyService } from '../policy/goal-domains.js';
import { PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { copyColdDataRoot } from '../storage/data-root-backup.js';
import {
  createVerifiedWorkspaceExport,
  existingWorkspaceExportRoot,
} from '../storage/workspace-transfer-routes.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createVaultGrant,
  getVaultGrant,
  listVaultGrants,
  revokeVaultGrant,
} from '../vault/vault-grants.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import { createVaultReference, getVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import * as receipts from '../vault-injection-receipts.js';
import { readRuntimeCleanupView } from './administrator-cleanup-view.js';
import {
  type ResolvedAgentEnvironmentRuntimeFileCredential,
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadata,
} from './agent-environment.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { requireExecutionCredentialReceipts } from './execution-backend.js';
import { executeGoalOperation } from './goal-owner.js';
import { readGoalTaskPolicyContext } from './goal-task-policy-context.js';
import { commandInputHash, runIdempotentCommand } from './idempotent-command.js';
import { observeResidentWorker } from './nanohost-attempt-records.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import { startProductTurn } from './product-turn-start.js';
import * as dispatch from './scheduler-dispatch-loop.js';
import { getWorkerBackendSession } from './worker-backend-sessions.js';
import { WorkerGovernanceCapacityUnavailableError } from './worker-governance-backend.js';
import { getWorkerStorageBindingForSandbox } from './worker-storage-bindings.js';
import { runWorkerTurnLoop } from './worker-turn-loop.js';

// Authority: credential-design/ruling.md, accepted Step 1 and change 1; Worker Credential
// Access Declarations / Shared Resolution Rules, Runtime File Visibility, Public Surface Rules;
// Core Vault / Lifecycle And Failure Semantics 3–7. These tests qualify Core, not kernel mounts.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Creates only synthetic material and reaches valid lineage through existing owners. */
async function fixture(
  allowedInjectionPaths: string[] = ['runtime-file'],
  ownerScope: 'server' | 'workspace' = 'server',
  options: { helper?: boolean; skipDefaultAttempt?: boolean } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-carrier-acceptance-'));
  const coreDb = createTestCoreDb(root);
  const userId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot: root });
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId: DEMO_WORKSPACE_ID });
  const material = randomBytes(48).toString('base64url');
  const targetPath = `/sandbox/${randomUUID()}/${randomUUID()}`;
  const referenceId = testEntityId('vault', randomUUID());
  const grantId = testEntityId('grant', randomUUID());
  const agentSessionId = testEntityId('as', randomUUID());
  const vault = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(root, 'vault'),
  });
  vault.unlock({ masterKey: randomBytes(32) });
  vault.backend().store({
    referenceId,
    material: options.helper
      ? JSON.stringify({ username: 'synthetic-user', password: material })
      : material,
    metadata: {
      ownerScope,
      ...(ownerScope === 'workspace' ? { workspaceId: DEMO_WORKSPACE_ID } : {}),
    },
  });
  await createVaultReference(coreDb, {
    referenceId,
    ownerScope,
    ...(ownerScope === 'workspace' ? { workspaceId: DEMO_WORKSPACE_ID } : {}),
    displayName: 'Synthetic static file',
    secretKind: 'opaque',
    backendKind: 'encrypted-file',
    backendLocator: `encrypted-file://${ownerScope}/vault/${referenceId}`,
  });
  await createVaultGrant(coreDb, {
    grantId,
    vaultReferenceId: referenceId,
    ownerScope,
    ...(ownerScope === 'workspace' ? { workspaceId: DEMO_WORKSPACE_ID } : {}),
    lifetime: 'agent-session',
    targetAgentSessionId: agentSessionId,
    allowedInjectionPaths,
  });
  let turn: Awaited<ReturnType<typeof store.createTurn>>;
  let entry: ReturnType<typeof createSchedulerAdmissionEntry>;
  if (options.helper) {
    const requestId = randomUUID();
    const turnId = deriveEntityId('tu', [
      JSON.stringify({ kind: 'user', id: userId }),
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      requestId,
      null,
    ]);
    const turnInput = 'Use synthetic file';
    entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${turnId}`,
      requestedAgentId: 'agent_codex_host',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId,
      text: turnInput,
      triggerActor: { kind: 'user', id: userId },
      requestId,
    });
    if (!entry.requestId) throw new Error('Canonical admission omitted its original request id.');
    const createdAt = new Date().toISOString();
    const scope = { workspaceId: entry.workspaceId, threadId: entry.threadId };
    turn = await store.createTurn(
      entry.workspaceId,
      entry.threadId,
      turnInput,
      entry.triggerActor,
      undefined,
      {
        turnId: entry.turnId,
        status: 'pending',
        agentId: entry.requestedAgentId,
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        commandReceipt: {
          key: commandRequestKey('turn.start', entry.requestId, scope),
          command: 'turn.start',
          requestId: entry.requestId,
          scope,
          inputHash: commandInputHash({
            ...scope,
            requestId: entry.requestId,
            input: turnInput,
          }),
          responseKind: 'turn',
          createdAt,
          expiresAt: commandRequestExpiresAt(createdAt),
        },
      }
    );
  } else {
    const requestId = randomUUID();
    const scope = { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID };
    turn = await runIdempotentCommand({
      store,
      inflightCommands: new WeakMap(),
      command: 'turn.start',
      requestId,
      scope,
      input: { ...scope, requestId, input: 'Use synthetic file' },
      responseKind: 'turn',
      replay: (record) => store.getTurn(scope.workspaceId, scope.threadId, record.response.id),
      responseId: (created) => created.id,
      execute: async (commandReceipt) =>
        await store.createTurn(
          DEMO_WORKSPACE_ID,
          DEMO_THREAD_ID,
          'Use synthetic file',
          { kind: 'user', id: userId },
          undefined,
          {
            commandReceipt,
            turnId: deriveEntityId('tu', [
              JSON.stringify({ kind: 'user', id: userId }),
              DEMO_WORKSPACE_ID,
              DEMO_THREAD_ID,
              requestId,
              null,
            ]),
            status: 'pending',
            agentId: 'agent_codex_host',
            executorKind: 'worker',
            triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
          }
        ),
    });
    entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${turn.id}`,
      requestedAgentId: 'agent_codex_host',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: turn.threadId,
      turnId: turn.id,
      text: 'Use synthetic file',
      triggerActor: turn.triggerActor,
      requestId,
    });
  }
  const attemptId = testEntityId('attempt', randomUUID());
  const sandboxBindingRef = `binding:${randomUUID()}`;
  if (!options.helper && !options.skipDefaultAttempt)
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      agentSessionId,
      inputRef: `aepsnap_${turn.id}_${agentSessionId}`,
      bindingRef: sandboxBindingRef,
      sessionCompatibilityKey: 'synthetic-static-file',
      now: () => new Date().toISOString(),
    });
  const agentSetup = createTestAgentSetup({
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: ['trusted-worker-inference-relay'],
    credentialDeclarations: options.helper
      ? [
          {
            id: 'native_helper',
            requirementId: 'native_helper',
            vaultGrantId: grantId,
            visibility: 'runtime-token',
            consumer: 'credential-helper',
            helper: { protocol: 'git', scheme: 'https', host: 'fixture.invalid', path: 'scope' },
          },
        ]
      : [
          {
            id: 'static_file',
            ...(ownerScope === 'workspace' ? { requirementId: 'static_file' } : {}),
            vaultGrantId: grantId,
            visibility: 'runtime-file',
            targetPath,
          },
        ],
  });
  await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  cleanup.push(async () => {
    vault.lock();
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  const pending: ResolvedAgentEnvironmentRuntimeFileCredential[] = [];
  const resolve = async (
    sink = (credential: ResolvedAgentEnvironmentRuntimeFileCredential) => {
      pending.push(credential);
    }
  ) =>
    await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      coreDb,
      agentSetup,
      agentSessionId,
      backend: { kind: 'openshell' },
      turn,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
      vaultBackend: () => vault.backend(),
      runtimeFileCredentialSink: sink,
      // The callback is a preparation candidate, not a forged successful receipt.
      credentialReceiptSink: () => {},
    });
  return {
    coreDb,
    store,
    helper: options.helper === true,
    material,
    targetPath,
    referenceId,
    grantId,
    agentSessionId,
    vault,
    turn,
    entry,
    attemptId,
    sandboxBindingRef,
    agentSetup,
    pending,
    resolve,
  };
}

/** Checks prohibited material with a boolean so assertion output cannot print it. */
function safe(value: unknown, material: string): void {
  const encoded = JSON.stringify(value) ?? '';
  expect(encoded.includes(material), 'secret material reached a retained or public surface').toBe(
    false
  );
}

/** Examines every actual file in a fixture-owned export or backup without printing names or bytes. */
function assertTreeHasNoMaterial(root: string, material: string): void {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    expect(stat.isSymbolicLink(), 'retained evidence unexpectedly links outside its root').toBe(
      false
    );
    if (stat.isDirectory()) assertTreeHasNoMaterial(path, material);
    else
      expect(
        readFileSync(path).includes(Buffer.from(material)),
        'retained file contains credential bytes'
      ).toBe(false);
  }
}

/** Compares an owned refusal code without letting a private exception reach assertion output. */
async function throwsWithCode(action: () => unknown, code: string): Promise<boolean> {
  try {
    await action();
    return false;
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
  }
}

/** Starts the real Core executor against the existing external NanoHost peer fixture. */
async function start(
  f: Awaited<ReturnType<typeof fixture>> & { readonly turnInput?: string },
  fault?: 'mount' | 'import',
  runtimeOptions: Pick<
    NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[2]>,
    'readRuntimeConfig' | 'policyInterception'
  > & { stockBoot?: boolean } = {}
) {
  const effects: NanoHostSessionEffectRequest[] = [];
  let crossedFault = false;
  const push = effects.push.bind(effects);
  vi.spyOn(effects, 'push').mockImplementation((...requests) => {
    for (const request of requests) {
      if (
        (fault === 'mount' && request.kind === 'sandbox.create') ||
        (fault === 'import' &&
          request.kind === 'reference.import' &&
          request.input.slot === 'runtime-credential')
      ) {
        crossedFault = true;
        expect(
          receipts.listVaultInjectionReceipts(f.coreDb).length,
          'receipt preceded carrier completion'
        ).toBe(0);
        throw new Error('Synthetic carrier acknowledgement failure.');
      }
    }
    return push(...requests);
  });
  const outside: NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[3]> = {
    bindings: new Map(),
    integrationBindingRef: undefined,
    transcripts: new Map(),
    effects,
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined,
      failSandboxDelete: false,
      failedExportPaths: [],
    },
  };
  const interception = runtimeOptions.stockBoot
    ? null
    : (runtimeOptions.policyInterception?.() ?? new PolicyInterception());
  const readRuntimeConfig =
    runtimeOptions.readRuntimeConfig ?? (() => loadRuntimeConfig(f.coreDb.dataRoot));
  const native = await createNativeTaskAdmissionFixture(
    f.coreDb,
    f.store,
    {
      vaultBackend: () => f.vault.backend(),
      ...(interception ? { policyInterception: () => interception } : {}),
      readRuntimeConfig,
    },
    outside
  );
  if (runtimeOptions.stockBoot) {
    const configuration = readRuntimeConfig();
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot: f.coreDb.dataRoot,
      captureCoverage: f.store,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...configuration,
        dataRoot: f.coreDb.dataRoot,
        agentManifests: [f.agentSetup.manifest],
      }),
    });
    createProductionApp({
      coreDb: f.coreDb,
      dataRoot: f.coreDb.dataRoot,
      store: f.store,
      vaultUnlockState: f.vault,
      fileAdmission: native.fileAdmission,
      workerControlGateway: native.workerControlGateway,
      workerLifecycleRuntime: native.runtime,
      runtimeConfigManager,
      agentManifests: [f.agentSetup.manifest],
    });
  }
  let execution: Promise<void> | undefined;
  let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
  cleanup.push(async () => {
    native.executionFor(f.turn.id).completion.resolve();
    await execution?.catch(() => {});
    await admitted?.cleanup();
    await native.restore();
  });
  if (f.helper) {
    admitted = await native.admitTurn(f.entry, {
      attemptId: f.attemptId,
      agentSessionId: f.agentSessionId,
      candidateAgentSessionId: f.agentSessionId,
    });
    execution = admitted.execution;
  } else {
    execution = native.executor.startTurn(f.store, f.turn.id, f.turnInput ?? 'Use synthetic file', {
      agentSetup: f.agentSetup,
      agentSessionId: f.agentSessionId,
      attemptId: f.attemptId,
      sandboxBindingRef: f.sandboxBindingRef,
      triggerActor: f.turn.triggerActor,
      requestId: f.entry.requestId,
      workspaceRoots: [],
    });
  }
  void execution.catch(() => {});
  return {
    native,
    execution,
    ready: native.executionFor(f.turn.id).launched.promise,
    environmentPackage: admitted?.pkg,
    crossedFault: () => crossedFault,
  };
}

/** Independent required protection from the ruling; no native realization detail belongs here. */
function neutralBinding(referenceId: string, path: string): WorkerCredentialFileBinding {
  return {
    declarationId: 'static_file',
    planId: 'plan_fixture',
    receiptId: 'receipt_fixture',
    material: { referenceId, version: 1, format: 'utf8' },
    target: { kind: 'file', path },
    access: 'read-only',
    requiredProtection: {
      ephemeral: true,
      outsideRetainedStorage: true,
      excludedFromCapture: true,
      excludedFromExport: true,
    },
  };
}

/** Exercises malformed placement evidence without printing private input in an assertion diff. */
function acceptsPlacementReceipt(binding: WorkerCredentialFileBinding, value: unknown): boolean {
  try {
    requireExecutionCredentialReceipts([binding], value as WorkerCredentialReceipt[] | undefined);
    return true;
  } catch {
    return false;
  }
}

/** Rejects native implementation terms in the credential contract, including nested metadata. */
function assertNeutralCredentialShape(value: unknown): void {
  const forbidden = /nanohost|openshell|tmpfs|mountflags|driver_?config|epochroot|epoch_root/i;
  expect(
    forbidden.test(JSON.stringify(value)),
    'credential contract contains placement implementation details'
  ).toBe(false);
}

describe('credential carrier slice 1: Core acceptance', () => {
  it('carries material references, target, access and required protection in the neutral binding', () => {
    const binding = neutralBinding(testEntityId('vault', randomUUID()), `/sandbox/${randomUUID()}`);
    expect(WorkerCredentialFileBindingSchema.safeParse(binding).success).toBe(true);
    expect(WorkerCredentialBindingsSchema.safeParse([binding]).success).toBe(true);
    assertNeutralCredentialShape(binding);
    for (const field of ['credentialValue', 'hostPath', 'driverConfig', 'epochRoot']) {
      expect(
        WorkerCredentialFileBindingSchema.safeParse({ ...binding, [field]: randomUUID() }).success,
        'caller supplied material or placement authority'
      ).toBe(false);
    }
  });

  it('refuses every omitted or weakened required protection and implicit access', () => {
    const binding = neutralBinding(testEntityId('vault', randomUUID()), `/sandbox/${randomUUID()}`);
    for (const field of [
      'ephemeral',
      'outsideRetainedStorage',
      'excludedFromCapture',
      'excludedFromExport',
    ] as const) {
      for (const value of [false, null, 'true', undefined]) {
        const changed = structuredClone(binding);
        const protection = changed.requiredProtection as Record<string, unknown>;
        if (value === undefined) delete protection[field];
        else protection[field] = value;
        expect(
          WorkerCredentialFileBindingSchema.safeParse(changed).success,
          'required protection silently downgraded'
        ).toBe(false);
      }
    }
    for (const access of [undefined, null, 'read-write'])
      expect(
        WorkerCredentialFileBindingSchema.safeParse({ ...binding, access }).success,
        'file access silently downgraded'
      ).toBe(false);
  });

  it('requires exact correlated actual-protection evidence before a placement receipt is usable', () => {
    const binding = neutralBinding(testEntityId('vault', randomUUID()), `/sandbox/${randomUUID()}`);
    const exact: WorkerCredentialReceipt = {
      declarationId: binding.declarationId,
      planId: binding.planId,
      receiptId: binding.receiptId,
      materialVersion: 1,
      access: 'read-only',
      realizedProtection: {
        ephemeral: true,
        outsideRetainedStorage: true,
        excludedFromCapture: true,
        excludedFromExport: true,
      },
    };
    expect(acceptsPlacementReceipt(binding, [exact])).toBe(true);
    assertNeutralCredentialShape(exact);
    for (const absent of [undefined, [], [{}], [exact, exact]])
      expect(
        acceptsPlacementReceipt(binding, absent),
        'missing or surplus protection evidence admitted'
      ).toBe(false);
    for (const field of [
      'credentialValue',
      'hostPath',
      'mountFlags',
      'driverConfig',
      'epochRoot',
    ]) {
      expect(
        acceptsPlacementReceipt(binding, [{ ...exact, [field]: randomUUID() }]),
        'unexpected placement authority entered an attestation'
      ).toBe(false);
    }
    for (const field of [
      'declarationId',
      'planId',
      'receiptId',
      'materialVersion',
      'access',
    ] as const) {
      const changed: Record<string, unknown> = { ...exact };
      changed[field] =
        field === 'materialVersion' ? 2 : field === 'access' ? 'read-write' : randomUUID();
      expect(
        acceptsPlacementReceipt(binding, [changed]),
        'stale or unrelated placement evidence admitted'
      ).toBe(false);
    }
    for (const field of [
      'ephemeral',
      'outsideRetainedStorage',
      'excludedFromCapture',
      'excludedFromExport',
    ] as const) {
      for (const value of [false, undefined]) {
        const changed = structuredClone(exact);
        const protection = changed.realizedProtection as Record<string, unknown>;
        if (value === undefined) delete protection[field];
        else protection[field] = value;
        expect(
          acceptsPlacementReceipt(binding, [changed]),
          'actual protection falls below required protection'
        ).toBe(false);
      }
    }
  });

  it.each(['vault.binding-deliver', 'vault.binding-replace', 'vault.binding-revoke'] as const)(
    'uses the unified reference-only Vault operation contract (%s)',
    (operation) => {
      const definition = VAULT_OPERATION_DEFINITIONS[operation];
      const input = {
        workspaceId: DEMO_WORKSPACE_ID,
        bindingThreadId: DEMO_THREAD_ID,
        planId: randomUUID(),
        requestId: randomUUID(),
        ...(operation === 'vault.binding-deliver'
          ? { receiptId: randomUUID(), materialVersion: 1 }
          : { expectedReceiptId: randomUUID() }),
        ...(operation === 'vault.binding-replace' ? { materialVersion: 2 } : {}),
      };
      expect(definition.inputSchema.safeParse(input).success).toBe(true);
      expect(
        definition.credentials.includes('worker-package') &&
          definition.credentials.includes('coordinator'),
        'generic lifecycle action is missing from authorized agent invocation'
      ).toBe(true);
      expect(definition.returnsOneTimeSecret).toBe(false);
      expect(definition.mutating).toBe(true);
      expect(definition.policyOperation).toBe('vault.use');
      for (const field of [
        'material',
        'credentialValue',
        'hostPath',
        'targetPath',
        'policyDecisionId',
        'realizedProtection',
      ]) {
        expect(
          definition.inputSchema.safeParse({ ...input, [field]: randomUUID() }).success,
          'operation accepted caller material or fabricated authority'
        ).toBe(false);
      }
      assertNeutralCredentialShape(input);
    }
  );

  it('admits an explicitly selected static runtime-file grant on the existing grant request', () => {
    // Ruling: raw static runtime-file is an explicit high-risk grant, like runtime-env.
    const admitted = CreateWorkspaceVaultGrantRequestSchema.safeParse({
      referenceId: testEntityId('vault', randomUUID()),
      injectionPath: 'runtime-file',
    });
    expect(
      admitted.success,
      'the public issuer must admit the explicit worker-visible choice'
    ).toBe(true);
    if (admitted.success) expect(admitted.data.injectionPath).toBe('runtime-file');
  });

  it('admits both metadata lists for a current Workspace read-only token and refuses mutation', async () => {
    const f = await fixture(['runtime-file'], 'workspace');
    await f.resolve();
    const prepared = f.pending[0]!;
    expect(prepared !== undefined).toBe(true);
    const resolve = vi.spyOn(f.vault.backend(), 'resolve');
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: ensureLocalUser(f.coreDb),
      scope: 'workspace-readonly',
      workspaceIds: [DEMO_WORKSPACE_ID],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const interception = new PolicyInterception();
    const app = createApp({
      coreDb: f.coreDb,
      dataRoot: f.coreDb.dataRoot,
      store: f.store,
      vaultUnlockState: f.vault,
      policyInterception: interception,
      agentManifests: [f.agentSetup.manifest],
      mode: 'server',
      auth: {
        api: { getSession: async () => null },
        handler: async () => Response.json({ status: 'signed-out' }),
      },
    });
    const send = (operation: OperationId, input: Record<string, unknown>) =>
      app.request(
        ...operationRequest(
          operation,
          {},
          {
            method: 'POST',
            headers: { authorization: `Bearer ${token.secret}` },
            body: JSON.stringify(input),
          }
        )
      );
    for (const operation of [
      'vault.injection-plan-list',
      'vault.injection-receipt-list',
    ] as const) {
      const response = await send(operation, { workspaceId: DEMO_WORKSPACE_ID });
      expect(response.status, 'current read-only token lost metadata disclosure authority').toBe(
        200
      );
      const body = await response.json();
      expect(Array.isArray(body.items)).toBe(true);
      if (operation === 'vault.injection-plan-list')
        expect(body.items.some((item: { planId: string }) => item.planId === prepared.planId)).toBe(
          true
        );
      else expect(body.items).toEqual([]);
      safe(body, f.material);
    }
    const db = createTestWorkspaceDb(f.coreDb.dataRoot, DEMO_WORKSPACE_ID);
    try {
      const decisions = listExportableWorkspacePermissionDecisions(db, DEMO_WORKSPACE_ID);
      for (const operation of ['vault.injection-plan-list', 'vault.injection-receipt-list']) {
        const row = decisions.find((value) => value.enforcementPoint === `${operation}@decide`);
        expect(row?.action === 'vault.admin' && row.result === 'allow').toBe(true);
        expect(
          listWorkspaceAuditEvents(db, DEMO_WORKSPACE_ID).some(
            (event) => event.id === row?.auditEventId
          )
        ).toBe(true);
      }
    } finally {
      closeTestCoreDb(db);
    }
    const refused = await send('vault.binding-deliver', {
      workspaceId: DEMO_WORKSPACE_ID,
      bindingThreadId: f.turn.threadId,
      planId: prepared.planId,
      receiptId: prepared.receiptId,
      materialVersion: 1,
      requestId: randomUUID(),
    });
    expect(refused.status, 'read-only token admitted a binding mutation').toBe(403);
    expect(receipts.listVaultInjectionReceipts(f.coreDb)).toEqual([]);
    expect(listVaultUseRecords(f.coreDb)).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    revokeOpenKitAccessTokenRecord(f.coreDb, token.tokenId);
    for (const operation of ['vault.injection-plan-list', 'vault.injection-receipt-list'] as const)
      expect(
        (await send(operation, { workspaceId: DEMO_WORKSPACE_ID })).status,
        'revoked read token remained usable'
      ).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('issues only the exact runtime-file grant after public request, late review and current Policy', async () => {
    const f = await fixture();
    const app = createApp({
      coreDb: f.coreDb,
      dataRoot: f.coreDb.dataRoot,
      store: f.store,
      vaultUnlockState: f.vault,
      agentManifests: [f.agentSetup.manifest],
    });
    const send = (operation: OperationId, body: Record<string, unknown>) =>
      app.request(
        ...operationRequest(
          operation,
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        )
      );
    const thread = await send('thread.create', {
      workspaceId: DEMO_WORKSPACE_ID,
      name: 'Synthetic static file review',
      visibility: 'private',
      requestId: randomUUID(),
    });
    expect(thread.status, 'public review Thread setup failed').toBe(200);
    const threadId = (await thread.json()).id as string;
    const referenceId = testEntityId('vault', randomUUID());
    f.vault.backend().store({
      referenceId,
      material: f.material,
      metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
    });
    await createVaultReference(f.coreDb, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId: DEMO_WORKSPACE_ID,
      displayName: 'Synthetic static file review',
      secretKind: 'opaque',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${DEMO_WORKSPACE_ID}/vault/${referenceId}`,
    });
    const count = () => listVaultGrants(f.coreDb).length;
    const before = count();
    const terms = {
      referenceId,
      ownerScope: 'workspace',
      lifetime: 'workspace',
      injectionPath: 'runtime-file',
      targetAgentId: f.agentSetup.manifest.id,
      expiresAt: '2099-01-01T00:00:00.000Z',
    };
    const raised = await send('vault.grant-request', {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId,
      requestId: randomUUID(),
      terms,
    });
    expect(raised.status, 'explicit static-file request refused').toBe(200);
    const request = await raised.json();
    expect(f.store.getTurnById(request.raisingTurnId).status, 'review was not late').toBe(
      'completed'
    );
    expect(request.terms, 'requested terms changed').toEqual(terms);
    expect(count(), 'request itself issued secret-use authority').toBe(before);
    const issueInput = {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId,
      approvalRequestId: request.approvalRequestId,
    };
    expect(
      (await send('vault.grant-issue', issueInput)).status,
      'unreviewed request issued permission'
    ).toBe(409);
    const reviewed = await send('approval.respond', {
      ...issueInput,
      turnId: request.raisingTurnId,
      decision: 'granted',
      requestId: randomUUID(),
    });
    expect(reviewed.status, 'late review failed').toBe(200);
    expect(count(), 'approval itself issued secret-use authority').toBe(before);
    const widened = await send('vault.grant-issue', {
      ...issueInput,
      terms: { ...terms, injectionPath: 'runtime-env' },
    });
    expect(widened.status, 'issuer accepted replacement caller terms').toBe(400);
    expect(count()).toBe(before);
    const issued = await send('vault.grant-issue', issueInput);
    expect(issued.status, 'reviewed runtime-file issuance failed').toBe(200);
    const result = await issued.json();
    const grant = getVaultGrant(f.coreDb, result.grantId);
    expect(grant !== null && grant !== undefined, 'issued grant missing').toBe(true);
    expect(
      grant?.vaultReferenceId === referenceId &&
        grant.ownerScope === 'workspace' &&
        grant.workspaceId === DEMO_WORKSPACE_ID &&
        grant.lifetime === 'workspace' &&
        grant.targetAgentId === terms.targetAgentId &&
        grant.targetCapabilityId === null &&
        grant.approvalId === request.approvalRequestId &&
        grant.status === 'active',
      'issued authority differs from reviewed lineage or target'
    ).toBe(true);
    expect(grant?.allowedInjectionPaths).toEqual(['runtime-file']);
    expect(count()).toBe(before + 1);
    const db = createTestWorkspaceDb(f.coreDb.dataRoot, DEMO_WORKSPACE_ID);
    let policy: unknown;
    try {
      const row = listExportableWorkspacePermissionDecisions(db, DEMO_WORKSPACE_ID).find(
        (value) => value.decisionId === grant!.policyDecisionId
      );
      policy = row;
      expect(row !== undefined, 'issued grant Policy decision missing').toBe(true);
      expect(
        row?.result === 'allow' &&
          row.action === 'vault.admin' &&
          row.approvalId === request.approvalRequestId,
        'issued grant lacks the exact reviewed Policy decision'
      ).toBe(true);
      expect(
        listWorkspaceAuditEvents(db, DEMO_WORKSPACE_ID).some(
          (event) => event.id === row?.auditEventId
        ),
        'issued grant decision lost linked Audit'
      ).toBe(true);
    } finally {
      closeTestCoreDb(db);
    }
    const audit = listServerAuditEvents(f.coreDb).filter(
      (event) => event.action === 'vault.grant-issue' && event.vaultGrantId === result.grantId
    );
    expect(audit.length, 'issuer did not record canonical Audit').toBe(1);
    expect(
      audit[0]?.resource === `approval:${request.approvalRequestId}` &&
        audit[0]?.actor?.id === result.decidingActorId,
      'issuer Audit lost exact request or decider'
    ).toBe(true);
    const replay = await send('vault.grant-issue', issueInput);
    expect(replay.status).toBe(200);
    expect(
      (await replay.json()).grantId === result.grantId,
      'issuance replay minted different authority'
    ).toBe(true);
    expect(count()).toBe(before + 1);
    expect(
      receipts.listVaultInjectionReceipts(f.coreDb).length,
      'grant issue fabricated delivery'
    ).toBe(0);
    safe([request, await reviewed.json(), result, grant, policy, audit], f.material);
  });

  it.each(['gateway-only', 'runtime-env'])(
    'refuses a file without exact runtime-file authority (%s)',
    async (path) => {
      const f = await fixture([path]);
      const resolve = vi.spyOn(f.vault.backend(), 'resolve');
      expect(
        await throwsWithCode(async () => await f.resolve(), 'credential_visibility_not_allowed')
      ).toBe(true);
      expect(resolve).not.toHaveBeenCalled();
      expect(f.pending.length).toBe(0);
      expect(listVaultInjectionPlans(f.coreDb).length).toBe(0);
      expect(receipts.listVaultInjectionReceipts(f.coreDb).length).toBe(0);
    }
  );

  it('prepares only reference lineage before deciding Policy without resolving material', async () => {
    const f = await fixture();
    const resolveMaterial = vi.spyOn(f.vault.backend(), 'resolve');
    const pkg = await f.resolve();
    expect(f.pending.length).toBe(1);
    expect(
      f.pending[0] !== undefined && !Object.hasOwn(f.pending[0], 'credentialValue'),
      'preparation must not resolve material before deciding Policy'
    ).toBe(true);
    expect(f.pending[0]?.targetPath === f.targetPath).toBe(true);
    expect(resolveMaterial).not.toHaveBeenCalled();
    safe(f.pending, f.material);
    expect(
      receipts.listVaultInjectionReceipts(f.coreDb).length,
      'preparation is not import and mount proof'
    ).toBe(0);
    const plans = listVaultInjectionPlans(f.coreDb);
    expect(plans.length).toBe(1);
    const requirement = JSON.parse(plans[0]!.backendCapabilityRequirement);
    expect(
      WorkerCredentialProtectionSchema.safeParse(requirement.requiredProtection).success,
      'retained plan lost required protection'
    ).toBe(true);
    expect(requirement.access === 'read-only' && requirement.format === 'utf8').toBe(true);
    assertNeutralCredentialShape([
      pkg.credentials,
      plans,
      getVaultGrant(f.coreDb, f.grantId),
      getVaultReference(f.coreDb, f.referenceId),
    ]);
    expect(listVaultUseRecords(f.coreDb)).toEqual([]);
    safe([pkg, listVaultInjectionPlans(f.coreDb), listVaultUseRecords(f.coreDb)], f.material);
  });

  it('keeps prepared file material out of actual Workspace export, stopped Core backup and diagnostics', async () => {
    const f = await fixture();
    const logs = ['debug', 'info', 'log', 'warn', 'error'].map((level) =>
      vi.spyOn(console, level as 'log').mockImplementation(() => {})
    );
    await f.resolve();
    const userId = ensureLocalUser(f.coreDb);
    const exported = await createVerifiedWorkspaceExport({
      authorityUserId: userId,
      authorityActor: { kind: 'user', id: userId },
      coreDb: f.coreDb,
      dataRoot: f.coreDb.dataRoot,
      store: f.store,
      workspaceId: DEMO_WORKSPACE_ID,
      fileAdmission: new FileStorageAdmission(f.coreDb.dataRoot, () => 1_000_000_000n),
      repositoryWorkspaceDb: (workspaceId) => createTestWorkspaceDb(f.coreDb.dataRoot, workspaceId),
    });
    const exportedRoot = existingWorkspaceExportRoot(
      f.coreDb.dataRoot,
      DEMO_WORKSPACE_ID,
      exported.verified.manifest.id
    );
    assertTreeHasNoMaterial(exportedRoot, f.material);
    safe(exported.response, f.material);
    f.vault.lock();
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(f.coreDb);
    const backupParent = mkdtempSync(join(tmpdir(), 'openkit-carrier-backup-'));
    cleanup.push(async () => rmSync(backupParent, { recursive: true, force: true }));
    const backupRoot = join(backupParent, 'stopped-copy');
    copyColdDataRoot({ dataRoot: f.coreDb.dataRoot, backupRoot });
    assertTreeHasNoMaterial(backupRoot, f.material);
    for (const log of logs) {
      for (const call of log.mock.calls)
        safe(formatWithOptions({ colors: false }, ...call), f.material);
    }
  });

  it('retains no receipt or secret diagnostic after a private sink fails', async () => {
    const f = await fixture();
    const resolveMaterial = vi.spyOn(f.vault.backend(), 'resolve');
    let failure: unknown;
    try {
      await f.resolve(() => {
        throw new Error(f.material);
      });
    } catch (error) {
      failure = error;
    }
    expect(
      typeof failure === 'object' &&
        failure !== null &&
        'code' in failure &&
        failure.code === 'credential_materialization_failed'
    ).toBe(true);
    expect(resolveMaterial).not.toHaveBeenCalled();
    // Errors can retain a private cause; the public message and records cannot expose it.
    safe(
      [
        failure instanceof Error ? failure.message : failure,
        listVaultInjectionPlans(f.coreDb),
        listVaultUseRecords(f.coreDb),
      ],
      f.material
    );
    expect(receipts.listVaultInjectionReceipts(f.coreDb).length).toBe(0);
  });

  it('refuses a revoked grant before material resolution or a second sink call', async () => {
    const f = await fixture();
    await f.resolve();
    await revokeVaultGrant(f.coreDb, { grantId: f.grantId });
    const resolve = vi.spyOn(f.vault.backend(), 'resolve');
    expect(await throwsWithCode(async () => await f.resolve(), 'vault_grant_inactive')).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(f.pending.length).toBe(1);
    expect(receipts.listVaultInjectionReceipts(f.coreDb).length).toBe(0);
  });

  it('adds the actual helper reply scalar to subsequent collection checks and refuses an absent owner', async () => {
    const f = await fixture(['runtime-token'], 'workspace', { helper: true });
    const gatewayConfig = createTestGatewayConfig();
    const configuration = loadRuntimeConfig(f.coreDb.dataRoot);
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot: f.coreDb.dataRoot,
      captureCoverage: f.store,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...configuration,
        dataRoot: f.coreDb.dataRoot,
        openKitConfig: loadOpenKitConfig(f.coreDb.dataRoot),
        agentManifests: [f.agentSetup.manifest],
        workspaceConfigs: [
          ...configuration.workspaceConfigs.filter(
            (entry) => entry.workspaceId !== DEMO_WORKSPACE_ID
          ),
          {
            workspaceId: DEMO_WORKSPACE_ID,
            path: join(f.coreDb.dataRoot, 'workspaces', DEMO_WORKSPACE_ID, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Synthetic helper comparison',
                agents: [
                  {
                    agentId: f.agentSetup.manifest.id,
                    credentialBindings: [
                      { requirementId: 'native_helper', vaultGrantId: f.grantId },
                    ],
                  },
                ],
              },
            }),
          },
        ],
        gatewayConfig,
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Synthetic helper discovery only',
            kind: 'local',
            baseUrl: 'http://127.0.0.1:0/v1',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });
    const policy = new PolicyInterception();
    const launched = await start(f, undefined, {
      readRuntimeConfig: () => runtimeConfigManager.current(),
      policyInterception: () => policy,
    });
    await launched.ready;
    const lineage = launched.native.executor.nativeLineage;
    const token = launched.native.executionFor(f.turn.id).workerControlToken;
    const pkg = launched.environmentPackage;
    if (!lineage || !token || !pkg || lineage.packageSnapshotId !== pkg.snapshotId)
      throw new Error('Actual native admission omitted its package lineage or control credential.');
    const dependencies = {
      coreDb: f.coreDb,
      dataRoot: f.coreDb.dataRoot,
      store: f.store,
      vaultUnlockState: f.vault,
      policyInterception: policy,
      runtimeConfigManager,
      gatewayConfig,
      agentManifests: [f.agentSetup.manifest],
      turnExecutor: launched.native.executor,
      workerControlGateway: launched.native.workerControlGateway,
    };
    const app = createApp({
      ...dependencies,
      workerLifecycleRuntime: launched.native.runtime,
    });
    const input = {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        lineage,
        declarationId: 'native_helper',
        request: {
          protocol: 'git',
          operation: 'get',
          attributes: { protocol: 'https', host: 'fixture.invalid', path: 'scope' },
        },
      }),
    };
    const response = await app.request('/api/worker-control/credential-helper', input);
    expect(response.status).toBe(200);
    const reply: unknown = await response.json();
    if (
      !isRecord(reply) ||
      !isRecord(reply.credential) ||
      typeof reply.credential.password !== 'string'
    )
      throw new Error('Actual Core helper omitted its validated private reply.');
    const password = reply.credential.password;
    expect(password === f.material).toBe(true);
    const afterExposure = launched.native.effects.length;
    const exportsBefore = launched.native.effects.filter(
      (effect) => effect.kind === 'file.export'
    ).length;
    // Deliberately absent comparison owner; all authority/transport/configuration owners are real.
    // Save only booleans/counts now, so OLD is decided by the subsequent real collection vector.
    const missingOwnerApp = createApp(dependencies);
    const missingOwner = await missingOwnerApp.request(
      '/api/worker-control/credential-helper',
      input
    );
    const missingOwnerRefused = missingOwner.status >= 400;
    const missingOwnerContainsPrivate = (await missingOwner.text()).includes(password);
    const missingOwnerAddedExport =
      launched.native.effects.filter((effect) => effect.kind === 'file.export').length !==
      exportsBefore;
    launched.native.executionFor(f.turn.id).completion.resolve();
    await launched.execution;
    const collects = launched.native.effects
      .slice(afterExposure)
      .filter((effect) => effect.kind === 'workspace.collect');
    expect(collects.length).toBeGreaterThan(0);
    // A serialized Vault JSON string is NOT a complete comparison for the actual returned scalar.
    expect(
      collects.every((effect) => {
        const checks = effect.input.checkValues;
        return (
          isRecord(checks) &&
          Array.isArray(checks.runtimeEnv) &&
          checks.runtimeEnv.includes(password)
        );
      }),
      'actual helper reply scalar absent from the private collection exclusion vector'
    ).toBe(true);
    expect(missingOwnerRefused).toBe(true);
    expect(missingOwnerContainsPrivate).toBe(false);
    expect(missingOwnerAddedExport).toBe(false);
    safe(
      [
        listVaultInjectionPlans(f.coreDb),
        receipts.listVaultInjectionReceipts(f.coreDb),
        listVaultUseRecords(f.coreDb),
      ],
      password
    );
  }, 60_000);

  it('launches a persistent Worker with a transient binding and receipts after the create/import acknowledgements', async () => {
    const f = await fixture();
    const observed: boolean[] = [];
    const client = getControlStoreWorkerClient();
    const write = client.vault.bind(client);
    const observation = vi
      .spyOn(client, 'vault')
      .mockImplementation((db, kind, input, beforeSubmit) => {
        if (db === f.coreDb && kind === 'receipt-create') {
          const effects = launched.native.effects;
          observed.push(
            effects.some((effect) => effect.kind === 'sandbox.create') &&
              effects.some(
                (effect) =>
                  effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
              )
          );
        }
        return write(db, kind, input, beforeSubmit);
      });
    // The callback runs after asynchronous launch; the fixture owns all outside acknowledgements.
    const launched = await start(f);
    await launched.ready;
    // Peer turn.start is earlier than Core's receipt commit after submission readback.
    await vi.waitFor(() => expect(receipts.listVaultInjectionReceipts(f.coreDb)).toHaveLength(1));
    const creates = launched.native.effects.filter((effect) => effect.kind === 'sandbox.create');
    expect(creates.length).toBe(1);
    expect(
      Array.isArray(creates[0]?.input.credentialBindings),
      'missing transient create binding'
    ).toBe(true);
    const bindings = creates[0]!.input.credentialBindings;
    expect(Array.isArray(bindings) ? bindings.length : -1).toBe(1);
    const parsed = WorkerCredentialBindingsSchema.safeParse(bindings);
    expect(parsed.success, 'native translation lost the neutral binding contract').toBe(true);
    if (parsed.success) {
      const binding = parsed.data[0]!;
      expect(binding.material.referenceId === f.referenceId && binding.material.version === 1).toBe(
        true
      );
      expect(binding.target.path === f.targetPath && binding.access === 'read-only').toBe(true);
      assertNeutralCredentialShape(binding);
    }
    expect(observed).toEqual([true]);
    const retainedReceipts = receipts.listVaultInjectionReceipts(f.coreDb);
    expect(retainedReceipts.length).toBe(1);
    const proof: unknown = JSON.parse(retainedReceipts[0]!.backendSummary);
    expect(
      parsed.success && acceptsPlacementReceipt(parsed.data[0]!, [proof]),
      'durable receipt lacks exact actual-protection evidence'
    ).toBe(true);
    assertNeutralCredentialShape(proof);
    safe(
      [
        listVaultInjectionPlans(f.coreDb),
        receipts.listVaultInjectionReceipts(f.coreDb),
        listVaultUseRecords(f.coreDb),
      ],
      f.material
    );
    observation.mockRestore();
    launched.native.executionFor(f.turn.id).completion.resolve();
    await launched.execution;
    // Collection needs the same memory-only comparison material to refuse copied plaintext.
    const exposure = launched.native.effects.findIndex(
      (effect) => effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
    );
    expect(exposure).toBeGreaterThanOrEqual(0);
    // Baseline precedes admitted import. Every collection after actual exposure needs the check.
    const collects = launched.native.effects
      .slice(exposure + 1)
      .filter((effect) => effect.kind === 'workspace.collect');
    expect(collects.length).toBeGreaterThan(0);
    expect(
      collects.every((effect) => JSON.stringify(effect.input.checkValues).includes(f.material)),
      'capture lacks comparison proof for the exposed file generation'
    ).toBe(true);
  });

  it('delivers one approved runtime-file credential through the shipped boot composition', async () => {
    const f = await fixture();
    expect(getVaultGrant(f.coreDb, f.grantId)?.status, 'approved authority is not active').toBe(
      'active'
    );
    const launched = await start(f, undefined, { stockBoot: true });
    await launched.ready;
    await vi.waitFor(() => expect(receipts.listVaultInjectionReceipts(f.coreDb)).toHaveLength(1));
    const creates = launched.native.effects.filter((effect) => effect.kind === 'sandbox.create');
    expect(creates.length).toBe(1);
    const bindings = creates[0]!.input.credentialBindings;
    const parsed = WorkerCredentialBindingsSchema.safeParse(bindings);
    expect(parsed.success, 'stock boot lost the neutral runtime-file binding').toBe(true);
    const retainedReceipts = receipts.listVaultInjectionReceipts(f.coreDb);
    expect(retainedReceipts.length).toBe(1);
    expect(retainedReceipts[0]?.grantId === f.grantId).toBe(true);
    expect(
      retainedReceipts[0]?.agentSessionId === f.agentSessionId &&
        retainedReceipts[0]?.attemptId === f.attemptId,
      'receipt does not retain the exact approved authority and consuming attempt'
    ).toBe(true);
    const proof: unknown = JSON.parse(retainedReceipts[0]!.backendSummary);
    expect(
      parsed.success && acceptsPlacementReceipt(parsed.data[0]!, [proof]),
      'stock boot receipt lacks exact carrier protection evidence'
    ).toBe(true);
    expect(
      launched.native.effects.some(
        (effect) => effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
      ),
      'stock boot never delivered the approved file material to its native sink'
    ).toBe(true);
    safe(
      [
        listVaultInjectionPlans(f.coreDb),
        receipts.listVaultInjectionReceipts(f.coreDb),
        listVaultUseRecords(f.coreDb),
      ],
      f.material
    );
    launched.native.executionFor(f.turn.id).completion.resolve();
    await launched.execution;
  }, 60_000);

  it('delivers one approved runtime-file credential for a goal-linked Worker turn through the shipped boot composition', async () => {
    const f = await fixture(['runtime-file'], 'workspace', { skipDefaultAttempt: true });
    const userId = ensureLocalUser(f.coreDb);
    const actor = { kind: 'local' as const, userId };
    const db = createTestWorkspaceDb(f.coreDb.dataRoot, DEMO_WORKSPACE_ID);
    cleanup.push(async () => closeTestCoreDb(db));
    mkdirSync(join(f.coreDb.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(f.coreDb.dataRoot, 'config/server.jsonc'),
      JSON.stringify({ schemaVersion: 1 })
    );
    const manager = createRuntimeConfigManager({ dataRoot: f.coreDb.dataRoot });
    const files = new RuntimeConfigFileService({
      dataRoot: f.coreDb.dataRoot,
      userId,
      workspaceIds: [DEMO_WORKSPACE_ID],
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
    });
    const domains = createGoalDomainPolicyService({
      coreDb: f.coreDb,
      store: f.store,
      repositoryWorkspaceDb: () => db,
      files,
      currentPolicy: () => manager.current().openKitConfig.policy?.mediation,
      reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
    });
    const services = {
      coreDb: f.coreDb,
      goalDomain: {
        forActor: () => domains,
        currentRevision: () =>
          policyDigest(manager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT),
      },
    };
    const goal = (
      await executeGoalOperation(
        'goal.create',
        { workspaceId: DEMO_WORKSPACE_ID, requestId: randomUUID(), intent: 'Deliver runtime file' },
        { actor },
        f.store,
        db,
        services
      )
    ).goal!;
    const scope = { workspaceId: DEMO_WORKSPACE_ID, threadId: goal.threadId, goalId: goal.goalId };
    const coordinator = await f.store.createTurn(
      DEMO_WORKSPACE_ID,
      goal.threadId,
      'Coordinate',
      { kind: 'user', id: userId },
      null,
      { executorKind: 'coordinator', agentId: 'goal-coordinator' }
    );
    const coordinatorContext = { actor, coordinatorTurnId: coordinator.id };
    const cards = await executeGoalOperation(
      'goal.card.create',
      { ...scope, requestId: randomUUID(), description: 'Deliver approved file', priority: 1 },
      { actor },
      f.store,
      db,
      services
    );
    const card = cards.cards[0]!;
    const workspaceResource = {
      kind: 'container' as const,
      container: {
        owner: { kind: 'workspace' as const, workspaceId: DEMO_WORKSPACE_ID },
        kind: 'workspace',
        id: DEMO_WORKSPACE_ID,
      },
    };
    const proposed = await executeGoalOperation(
      'goal.plan.propose',
      {
        ...scope,
        requestId: randomUUID(),
        expectedRevision: cards.goal!.changeRevision,
        commitment: {
          intentBasis: { revision: 0, intent: goal.intent },
          cards: [
            {
              cardId: card.cardId,
              revision: card.revision,
              description: card.description,
              priority: card.priority,
            },
          ],
          permittedAdjustments: 'Refine delivery only',
          completionEvidence: ['Delivered runtime file'],
          boundaries: 'Bounded workspace credential',
        },
        goalDomain: {
          id: 'goal-runtime-file-domain',
          scope: {
            subjects: [{ kind: 'agent', id: f.agentSetup.manifest.id }],
            actions: ['vault.use'],
            resources: [workspaceResource],
          },
          lifetime: {
            anchor: {
              owner: { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
              kind: 'goal',
              id: goal.goalId,
            },
          },
        },
      },
      coordinatorContext,
      f.store,
      db,
      services
    );
    const plan = proposed.versions[0]!;
    const approval = {
      ...scope,
      pendingRequestId: plan.pendingRequestId,
      decision: 'granted' as const,
    };
    await executeGoalOperation(
      'goal.plan.approve',
      { ...approval, requestId: randomUUID() },
      { actor },
      f.store,
      db,
      services
    );
    await executeGoalOperation(
      'goal.plan.approve',
      { ...approval, requestId: randomUUID() },
      coordinatorContext,
      f.store,
      db,
      services
    );
    expect(domains.read(scope)).not.toBeNull();
    const { reporting: _coreReporting, ...delegationRequest } =
      createStructuredWorkerDelegationRequest({
        objective: 'Deliver runtime file',
        acceptanceCriteria: ['Deliver runtime file'],
        contextRefs: [{ kind: 'workspace', id: DEMO_WORKSPACE_ID }],
        resources: [
          {
            kind: 'policy',
            resource: workspaceResource,
            reason: 'Deliver the approved workspace runtime file',
          },
        ],
        expectedArtifacts: [],
        constraints: { maxContextTokens: 1000, maxWorkerIterations: 1 },
        verification: [{ kind: 'manual', description: 'Verify delivery receipt' }],
        reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect receipt' },
        escalationConditions: [],
        reviewContext: null,
      });
    const taskRequestId = randomUUID();
    const taskThread = await f.store.createThread(
      DEMO_WORKSPACE_ID,
      'Goal-linked runtime file task',
      deriveEntityId('th', ['task', taskRequestId]),
      'conversation',
      { visibility: 'workspace', threadSource: 'worker' }
    );
    const prompt = serializeStructuredWorkerDelegationRequest(delegationRequest);
    const taskTurnId = deriveEntityId('tu', {
      command: 'task.start',
      actorId: userId,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: taskThread.id,
      requestId: taskRequestId,
    });
    const taskTurn = await f.store.createTurn(
      DEMO_WORKSPACE_ID,
      taskThread.id,
      prompt,
      { kind: 'user', id: userId },
      null,
      {
        turnId: taskTurnId,
        status: 'pending',
        executorKind: 'worker',
        agentId: f.agentSetup.manifest.id,
      }
    );
    const taskEntry = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${taskTurn.id}`,
      requestedAgentId: f.agentSetup.manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: taskThread.id,
      turnId: taskTurn.id,
      text: prompt,
      triggerActor: taskTurn.triggerActor,
      requestId: taskRequestId,
    });
    const taskAttemptId = testEntityId('attempt', randomUUID());
    recordTestExecutionAttempt(f.coreDb, {
      entry: taskEntry,
      attemptId: taskAttemptId,
      agentSessionId: f.agentSessionId,
      inputRef: `aepsnap_${taskTurn.id}_${f.agentSessionId}`,
      bindingRef: f.sandboxBindingRef,
      sessionCompatibilityKey: 'synthetic-static-file',
      now: () => new Date().toISOString(),
    });
    await getControlStoreWorkerClient().workspaceCapability(db, {
      kind: 'checkpoint',
      input: {
        kind: 'reserve',
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: taskThread.id,
        turnId: taskTurn.id,
        goalId: goal.goalId,
        taskId: card.cardId,
        requestId: taskRequestId,
        requestInputHash: commandInputHash({ input: prompt }),
        contextDigest: commandInputHash(delegationRequest),
        diagnosticsSummary: null,
        now: new Date().toISOString(),
        goalTaskCitation: {
          goalId: goal.goalId,
          cardId: card.cardId,
          cardRevision: card.revision,
          intentRevision: 0,
          planVersionId: plan.planVersionId,
          withinCurrentIntent: true,
          withinPermittedAdjustments: true,
          rationale: 'Deliver approved runtime file',
        },
      },
    });
    expect(getVaultGrant(f.coreDb, f.grantId)?.status, 'approved authority is not active').toBe(
      'active'
    );
    const launched = await start(
      {
        ...f,
        turn: taskTurn,
        entry: taskEntry,
        attemptId: taskAttemptId,
        turnInput: prompt,
      },
      undefined,
      { stockBoot: true, readRuntimeConfig: () => manager.current() }
    );
    await launched.ready;
    await vi.waitFor(() => expect(receipts.listVaultInjectionReceipts(f.coreDb)).toHaveLength(1));
    const creates = launched.native.effects.filter((effect) => effect.kind === 'sandbox.create');
    expect(creates.length).toBe(1);
    const parsed = WorkerCredentialBindingsSchema.safeParse(creates[0]!.input.credentialBindings);
    expect(parsed.success, 'goal-linked stock boot lost the neutral runtime-file binding').toBe(
      true
    );
    const retainedReceipts = receipts.listVaultInjectionReceipts(f.coreDb);
    expect(retainedReceipts.length).toBe(1);
    expect(retainedReceipts[0]?.grantId === f.grantId).toBe(true);
    expect(
      retainedReceipts[0]?.agentSessionId === f.agentSessionId &&
        retainedReceipts[0]?.attemptId === taskAttemptId,
      'receipt does not retain the exact approved authority and consuming goal-linked attempt'
    ).toBe(true);
    const proof: unknown = JSON.parse(retainedReceipts[0]!.backendSummary);
    expect(
      parsed.success && acceptsPlacementReceipt(parsed.data[0]!, [proof]),
      'goal-linked stock boot receipt lacks exact carrier protection evidence'
    ).toBe(true);
    expect(
      launched.native.effects.some(
        (effect) => effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
      ),
      'goal-linked stock boot never delivered the approved file material to its native sink'
    ).toBe(true);
    safe(
      [
        listVaultInjectionPlans(f.coreDb),
        receipts.listVaultInjectionReceipts(f.coreDb),
        listVaultUseRecords(f.coreDb),
      ],
      f.material
    );
    launched.native.executionFor(taskTurn.id).completion.resolve();
    await launched.execution;
  }, 60_000);

  it('keeps shipped-boot runtime-file delivery failed closed while Server Policy is unadmitted', async () => {
    const f = await fixture();
    const userId = ensureLocalUser(f.coreDb);
    const workspace = {
      owner: { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
      kind: 'workspace',
      id: DEMO_WORKSPACE_ID,
    } as const;
    const unadmittedPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'unadmitted-tool-prohibit-policy',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: userId },
          authority: { kind: 'human', userId },
          authoredAt: '2026-10-18T00:00:00Z',
          scope: {
            subjects: [{ kind: 'human', id: userId }],
            actions: ['tool.use'],
            resources: [
              {
                kind: 'mcp-tool',
                workspaceId: DEMO_WORKSPACE_ID,
                serverId: 'issues',
                toolName: 'read',
              },
            ],
          },
          lifetime: { anchor: workspace },
          grant: { kind: 'ordinary' },
        },
      ],
    };
    const loaded = loadRuntimeConfig(f.coreDb.dataRoot);
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loaded,
      dataRoot: f.coreDb.dataRoot,
      openKitConfig: {
        ...loaded.openKitConfig,
        policy: { ...loaded.openKitConfig.policy, mediation: unadmittedPolicy },
      },
    });
    const launched = await start(f, undefined, {
      stockBoot: true,
      readRuntimeConfig: () => configuration,
    });
    const refusal = await launched.ready.then(
      () => null,
      (error: unknown) => error
    );
    const primary = refusal instanceof AggregateError ? refusal.cause : refusal;
    expect(primary).toBeInstanceOf(OperationError);
    expect((primary as OperationError).code).toBe('recovery_required');
    expect((primary as OperationError).cause).toBeInstanceOf(Error);
    expect(((primary as OperationError).cause as Error).message).toBe(
      'Loaded Policy revision has no admitted native Policy change.'
    );
    expect(receipts.listVaultInjectionReceipts(f.coreDb)).toEqual([]);
    expect(listVaultUseRecords(f.coreDb)).toEqual([]);
    expect(
      launched.native.effects.some(
        (effect) => effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
      ),
      'unadmitted Policy still reached the native credential sink'
    ).toBe(false);
    safe([listVaultInjectionPlans(f.coreDb), launched.native.effects], f.material);
  }, 60_000);

  it.each(['mount', 'import'] as const)(
    'issues no receipt when %s acknowledgement is unavailable',
    async (fault) => {
      const f = await fixture();
      const launched = await start(f, fault);
      expect(
        await launched.ready.then(
          () => false,
          (error: unknown) => error instanceof Error
        )
      ).toBe(true);
      expect(launched.crossedFault(), 'launch did not reach the intended carrier fault').toBe(true);
      expect(receipts.listVaultInjectionReceipts(f.coreDb).length).toBe(0);
      safe([listVaultInjectionPlans(f.coreDb), listVaultUseRecords(f.coreDb)], f.material);
    }
  );

  it.each([false, true])(
    'revocation closes the binding and fences an unproved removal (removal fails: %s)',
    async (fails) => {
      const f = await fixture();
      const { native, execution, ready } = await start(f);
      await ready;
      // Revoke an actually delivered binding, after its existing receipt owner commits.
      await vi.waitFor(() => expect(receipts.listVaultInjectionReceipts(f.coreDb)).toHaveLength(1));
      expect(
        native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          {
            tokenFamily: 'capability',
          }
        ).scope.agentSessionId === f.agentSessionId,
        'precondition: original binding must authorize its own route'
      ).toBe(true);
      native.peerFaults.failSandboxDelete = fails;
      await revokeVaultGrant(f.coreDb, { grantId: f.grantId });
      const close = closeRevokedCredentialBindings(
        {
          coreDb: f.coreDb,
          store: f.store,
          turnExecutor: native.executor,
        },
        { grantId: f.grantId }
      );
      if (fails)
        expect(
          await close.then(
            () => false,
            (error: unknown) =>
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'recovery_required'
          )
        ).toBe(true);
      else await close;
      await execution.catch(() => {});
      const deletes = native.effects.filter((effect) => effect.kind === 'sandbox.delete');
      expect(deletes).toHaveLength(1);
      const created = native.effects.find((effect) => effect.kind === 'sandbox.create');
      expect(created?.input.sandboxId).toEqual(expect.any(String));
      expect(deletes[0]).toMatchObject({
        requestId: expect.stringMatching(/^[0-9a-f]{64}$/),
        input: { sandboxId: created!.input.sandboxId, incarnationId: created!.input.incarnationId },
      });
      expect(
        () =>
          native.workerControlGateway.authenticatePackageToken(
            `Bearer ${native.executor.capabilityToken}`,
            {
              tokenFamily: 'capability',
            }
          ),
        'revoked binding retained a usable route token'
      ).toThrowError();
      const retired = observeResidentWorker(f.coreDb, {
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: f.turn.threadId,
      });
      expect(f.store.getTurnLineage(f.turn)?.launchId).toBe(f.agentSessionId);
      // S5-7-NO-FINAL-EXIT: an unproved whole Stop revokes routing, not the Turn's outcome.
      if (fails) {
        expect(f.store.getTurnById(f.turn.id)).toMatchObject({ status: 'running' });
        expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
          phase: 'closing',
          fenceRef: null,
          outcomeRef: null,
        });
      } else {
        expect(retired).toBeNull();
      }
      expect(
        receipts.listVaultInjectionReceipts(f.coreDb).map((receipt) => receipt.revocationStatus)
      ).toEqual(['stale-session']);
      // This peer models lost Core result delivery, not physical H2/Epoch invalidation.
      // Read the existing affected-domain owners and exercise actual next admission.
      const actorId = ensureLocalUser(f.coreDb);
      // The App passes its admitted NanoHost owner for every physical observation.
      const nanoHostCleanupOwner = currentAdmittedTestNanoHostOwner(f.coreDb);
      if (!nanoHostCleanupOwner) throw new Error('Fixture has no admitted NanoHost owner.');
      const view = () =>
        readRuntimeCleanupView({
          coreDb: f.coreDb,
          nanoHostCleanupOwner: { state: 'ready', value: nanoHostCleanupOwner },
          actor: { kind: 'local', userId: actorId },
          now: new Date(),
          maxEntries: 64,
          maxBytes: 64 * 1024,
        });
      const affected = view();
      // The admin view intentionally withholds contributed storage audience; its dedicated
      // storage owner below reads the exact already-authorized association instead.
      expect(affected.sources.find((source) => source.source === 'sandbox-runtime')).toEqual({
        source: 'sandbox-runtime',
        availability: 'available',
        incomplete: false,
        reasons: [],
      });
      const sandboxes = affected.items.filter((item) => item.source === 'sandbox-runtime');
      const anchored = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, f.attemptId)
      )!;
      const readStorage = () =>
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          getWorkerStorageBindingForSandbox(
            { sqlite },
            { sandboxBindingRef: anchored.sandboxBindingRef }
          )
        );
      const storage = readStorage();
      const priorAttempt = requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
      expect(sandboxes).toHaveLength(1);
      expect(sandboxes[0]!.target).toMatchObject({
        sandboxRuntimeId: created!.input.incarnationId,
      });
      // S12 keeps the original row. Before S12 or S13 the physical slot and writer stay held.
      expect(sandboxes[0]!.state).toMatchObject({
        lifecycleState: fails ? expect.stringMatching(/^(closing|lost)$/) : 'stopped',
        drainState: 'draining',
        physicalEpochRelation: 'same',
      });
      expect(sandboxes[0]!.evidence.kind).toBe('unknown');
      if (fails) {
        expect.soft(storage).toMatchObject({
          state: 'attached',
          currentSandboxBindingRef: anchored.sandboxBindingRef,
        });
        expect(anchored.sandboxBindingRef).toBe(f.sandboxBindingRef);
      } else {
        expect(sandboxes[0]!.state).toMatchObject({
          healthState: 'unknown',
          cleanupState: 'clean',
        });
        expect(storage).toBeNull();
      }
      const nextAgentSessionId = testEntityId('as', randomUUID());
      const nextGrantId = testEntityId('grant', randomUUID());
      await createVaultGrant(f.coreDb, {
        grantId: nextGrantId,
        vaultReferenceId: f.referenceId,
        ownerScope: 'server',
        lifetime: 'agent-session',
        targetAgentSessionId: nextAgentSessionId,
        allowedInjectionPaths: ['runtime-file'],
      });
      const nextThread = await f.store.createThread(
        DEMO_WORKSPACE_ID,
        'Current authorized successor'
      );
      const nextTurn = await f.store.createTurn(
        DEMO_WORKSPACE_ID,
        nextThread.id,
        'Use synthetic file',
        { kind: 'user', id: actorId }
      );
      expect(
        currentWorkspaceAuthority(
          f.coreDb,
          DEMO_WORKSPACE_ID,
          nextTurn.triggerActor,
          'vault.use',
          true
        )
      ).not.toBeNull();
      expect(getVaultGrant(f.coreDb, nextGrantId)?.status).toBe('active');
      const nextSetup = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
        credentialDeclarations: [
          {
            id: 'static_file',
            vaultGrantId: nextGrantId,
            visibility: 'runtime-file',
            targetPath: f.targetPath,
          },
        ],
      });
      const nextRequestId = randomUUID();
      await createTestQueueEntry(f.coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${nextTurn.id}`,
        requestId: nextRequestId,
        requestedAgentId: nextSetup.manifest.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: nextThread.id,
        turnId: nextTurn.id,
        text: 'Use synthetic file',
        triggerActor: nextTurn.triggerActor,
      });
      const beforeEffects = native.effects.length;
      const resolve = vi.spyOn(f.vault.backend(), 'resolve');
      const preparation = native.executor.prepareAgentSessionForTurn!(f.store, {
        agentSetup: nextSetup,
        freshAgentSessionId: nextAgentSessionId,
        requestId: nextRequestId,
        turn: nextTurn,
        turnInput: 'Use synthetic file',
        workspaceRoots: [],
        workspaceCwd: null,
      });
      if (fails) {
        await expect(preparation).rejects.toBeInstanceOf(WorkerGovernanceCapacityUnavailableError);
        expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toEqual(priorAttempt);
        expect(readStorage()).toEqual(storage);
        expect(
          view()
            .items.filter((item) => item.source === 'sandbox-runtime')
            .map((item) => item.state)
        ).toEqual(sandboxes.map((item) => item.state));
      } else
        await expect(preparation).resolves.toMatchObject({ agentSessionId: nextAgentSessionId });
      expect(native.effects.length).toBe(beforeEffects);
      expect(resolve).not.toHaveBeenCalled();
      expect(receipts.listVaultInjectionReceipts(f.coreDb)).toHaveLength(1);
      expect(
        observeResidentWorker(f.coreDb, { workspaceId: DEMO_WORKSPACE_ID, threadId: nextThread.id })
      ).toBeNull();
      expect(f.store.getTurnLineage(nextTurn)?.launchId).toBeNull();
      safe(
        [f.store.getTurnById(f.turn.id), receipts.listVaultInjectionReceipts(f.coreDb)],
        f.material
      );
    }
  );
});

describe('typed native helper admission owner boundaries', () => {
  it.each([
    { label: 'grant-bound helper', bound: true },
    { label: 'unbound helper', bound: false },
  ])(
    'validates $label at the actual native owner',
    async ({ bound }) => {
      const f = await fixture(['runtime-token'], 'workspace', { helper: true });
      const native = await createNativeTaskAdmissionFixture(f.coreDb, f.store, {
        vaultBackend: () => f.vault.backend(),
      });
      try {
        const backend = native.executor.executionBackend;
        if (
          !backend ||
          !('validatePackage' in backend) ||
          typeof backend.validatePackage !== 'function'
        )
          throw new Error('Actual native package validation is unavailable.');
        const preview = resolveAgentEnvironmentPackageMetadata({
          coreDb: f.coreDb,
          agentSetup: f.agentSetup,
          agentSessionId: f.agentSessionId,
          backend: { kind: 'openshell' },
          turn: f.turn,
          triggerActor: f.turn.triggerActor,
          requestId: f.entry.requestId,
          workspaceRoots: [],
        });
        expect(preview.schemaVersion).toBe(1);
        expect(
          preview.credentials.declarations.some(
            (entry) => entry.id === 'native_helper' && entry.vaultGrantId === f.grantId
          )
        ).toBe(true);
        expect(getVaultGrant(f.coreDb, f.grantId)?.status === 'active').toBe(true);
        // Only the unbound branch is an explicit non-stored fault-input clone.
        // Its actual grant remains; no revocation or fabricated canonical package is used.
        const input = bound
          ? preview
          : {
              ...preview,
              credentials: {
                ...preview.credentials,
                declarations: preview.credentials.declarations.map((entry) => {
                  if (entry.id !== 'native_helper') return entry;
                  const { vaultGrantId, ...unbound } = entry;
                  expect(vaultGrantId === f.grantId).toBe(true);
                  return unbound;
                }),
              },
            };
        const diagnostics = await backend.validatePackage(input);
        expect(Array.isArray(diagnostics)).toBe(true);
        expect(Array.isArray(diagnostics) && diagnostics.length === 0).toBe(bound);
        expect(getVaultGrant(f.coreDb, f.grantId)?.status === 'active').toBe(true);
        expect(listVaultUseRecords(f.coreDb).length).toBe(0);
        expect(receipts.listVaultInjectionReceipts(f.coreDb).length).toBe(0);
      } finally {
        await native.restore();
      }
    },
    30_000
  );

  it('refuses an unknown helper consumer at the actual closed declaration schema', async () => {
    const f = await fixture(['runtime-token'], 'workspace', { helper: true });
    const declaration = f.agentSetup.manifest.sandbox?.credentialDeclarations?.[0];
    if (!declaration) throw new Error('Actual fixture omitted its helper declaration.');
    expect(
      AgentEnvironmentCredentialDeclarationSchema.safeParse({
        ...declaration,
        consumer: 'unknown-consumer',
      }).success
    ).toBe(false);
    expect(getVaultGrant(f.coreDb, f.grantId)?.status === 'active').toBe(true);
    expect(listVaultUseRecords(f.coreDb).length).toBe(0);
  }, 30_000);

  it('keeps Codex Login behind the actual default App readiness gate', async () => {
    const f = await fixture(['runtime-token'], 'workspace', { helper: true });
    const registration = vi.spyOn(operationRoutes, 'registerOperationJsonRoutes');
    const gatewayConfig = createTestGatewayConfig();
    createProductionApp({
      coreDb: f.coreDb,
      dataRoot: f.coreDb.dataRoot,
      store: f.store,
      openKitConfig: {},
      agentManifests: [f.agentSetup.manifest],
      gatewayConfig,
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Dormant admission discovery only',
          kind: 'local',
          baseUrl: 'http://127.0.0.1:0/v1',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    expect(registration.mock.calls.length).toBe(1);
    const supply = registration.mock.calls[0]?.[0].turnStartServices;
    if (!supply) throw new Error('Actual App omitted its default admission services.');
    if (!('supportedRequiredFeatures' in supply))
      throw new Error('Actual App omitted its public feature capability projection.');
    const supportedFeatures = supply.supportedRequiredFeatures;
    expect(Array.isArray(supportedFeatures) && supportedFeatures.length === 0).toBe(true);
    const verifiedSupportedFeatures = z.array(z.string()).parse(supportedFeatures);
    const privateRoute = { providerProfileId: 'native-metadata', providerModel: 'gpt-5.1-codex' };
    const login = createTestAgentSetup({
      privateRoute,
      credentialDeclarations: [
        {
          id: 'codex-subscription',
          requirementId: 'codex-subscription',
          vaultGrantId: f.grantId,
          visibility: 'runtime-token',
          consumer: 'codex-login',
        },
      ],
    }).manifest;
    expect((login.requiredFeatures ?? []).includes('worker.harness-login.v1')).toBe(false);
    const result = resolveAgentSetup(login, {
      ...supply,
      supportedRequiredFeatures: verifiedSupportedFeatures,
      gatewayConfig: createTestGatewayConfig({ privateRoute }),
      providerRegistry: new ProviderRegistry([
        {
          id: 'native-metadata',
          displayName: 'Codex admission metadata only',
          kind: 'oauth',
          vendor: 'openai-codex',
          models: [privateRoute.providerModel],
          modelMetadata: {
            [privateRoute.providerModel]: {
              family: 'codex-metadata-fixture',
              limit: { context: 128_000, output: 16_000 },
              modalities: { input: ['text'], output: ['text'] },
              reasoning: true,
              tool_call: true,
            },
          },
        },
      ]),
      subscriptionAccounts: {
        gatewayUnavailableReason: () => {
          throw new Error('Dormant Login must not consult Server account readiness.');
        },
      },
      providerCredentialConfigured: () => {
        throw new Error('Dormant Login must not consult Server key readiness.');
      },
    });
    expect(result.setup === null).toBe(true);
    expect(
      result.diagnostics.some(
        (entry) =>
          entry.code === 'agent_setup.unsupported_required_feature' &&
          entry.message.includes('worker.harness-login.v1')
      )
    ).toBe(true);
    expect(listVaultUseRecords(f.coreDb).length).toBe(0);
  }, 30_000);
});

it.each(['other', 'empty', 'vault'] as const)(
  'checks the native standalone Task Vault selection before helper materialization (%s)',
  { timeout: 60_000 },
  async (selection) => {
    const selected = selection === 'vault';
    const root = mkdtempSync(join(tmpdir(), 'openkit-task-vault-'));
    const coreDb = createTestCoreDb(root);
    const userId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: root });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId: DEMO_WORKSPACE_ID });
    const agentSessionId = testEntityId('as', randomUUID());
    const referenceId = testEntityId('vault', randomUUID());
    const grantId = testEntityId('grant', randomUUID());
    const vault = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(root, 'vault'),
    });
    vault.unlock({ masterKey: randomBytes(32) });
    let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
    let loop: ReturnType<typeof runWorkerTurnLoop> | undefined;
    let execution: ReturnType<NonNullable<typeof native>['executionFor']> | undefined;
    try {
      const material = randomBytes(32).toString('base64url');
      vault.backend().store({
        referenceId,
        material: JSON.stringify({ username: 'synthetic', password: material }),
        metadata: { ownerScope: 'server' },
      });
      await createVaultReference(coreDb, {
        referenceId,
        ownerScope: 'server',
        displayName: 'Synthetic Task helper',
        secretKind: 'opaque',
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://server/vault/${referenceId}`,
      });
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
        credentialDeclarations: [
          {
            id: 'task_helper',
            vaultGrantId: grantId,
            visibility: 'runtime-token',
            consumer: 'credential-helper',
            helper: { protocol: 'git', scheme: 'https', host: 'fixture.invalid', path: 'scope' },
          },
        ],
      });
      await createVaultGrant(coreDb, {
        grantId,
        vaultReferenceId: referenceId,
        ownerScope: 'server',
        targetAgentId: setup.manifest.id,
        targetAgentSessionId: agentSessionId,
        lifetime: 'agent-session',
        allowedInjectionPaths: ['runtime-token'],
      });
      const readRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot: root,
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Synthetic Task',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
          agentManifests: [setup.manifest],
          workspaceConfigs: loadRuntimeConfig(root).workspaceConfigs,
        });
      const interception = new PolicyInterception();
      native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig,
        policyInterception: () => interception,
        vaultBackend: () => vault.backend(),
      });
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const run = dispatch.runSchedulerDispatchLoop;
      vi.spyOn(dispatch, 'runSchedulerDispatchLoop').mockImplementation((input) =>
        run({ ...input, createAgentSessionId: () => agentSessionId })
      );
      const manager = createRuntimeConfigManager({
        dataRoot: root,
        initialSnapshot: readRuntimeConfig(),
      });
      const app = createApp({
        nanoHostStorage,
        coreDb,
        store,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        workerLifecycleRuntime: native.runtime,
        runtimeConfigManager: manager,
        policyInterception: interception,
        vaultUnlockState: vault,
      });
      const requestId = randomUUID();
      const turnId = deriveEntityId('tu', {
        command: 'task.start',
        actorId: userId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        requestId,
      });
      const resource = selected
        ? {
            kind: 'container' as const,
            container: {
              kind: 'workspace',
              id: DEMO_WORKSPACE_ID,
              owner: { kind: 'workspace' as const, workspaceId: DEMO_WORKSPACE_ID },
            },
          }
        : {
            kind: 'mcp-tool' as const,
            workspaceId: DEMO_WORKSPACE_ID,
            // A genuine different resource in this native environment's finite Tool manifest.
            serverId: 'openkit-work',
            toolName: 'work_peer_list',
          };
      const request = createStructuredWorkerDelegationRequest({
        objective: 'Use only the selected synthetic resource.',
        acceptanceCriteria: ['Stay inside selection'],
        contextRefs: [
          { kind: 'workspace', id: DEMO_WORKSPACE_ID },
          { kind: 'thread', id: DEMO_THREAD_ID },
        ],
        resources:
          selection === 'empty'
            ? []
            : [{ kind: 'policy', resource, reason: 'Exact native Task selection' }],
        expectedArtifacts: [],
        constraints: { maxContextTokens: 12_000, maxWorkerIterations: 1 },
        verification: [{ kind: 'manual', description: 'Inspect bounded result' }],
        reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect result' },
        escalationConditions: [],
        reviewContext: null,
      });
      const prompt = serializeStructuredWorkerDelegationRequest(request);
      const accepted = Promise.withResolvers<ReturnType<typeof store.getTurnById>>();
      // Existing Task, command, scheduler and Worker owners publish every durable fact.
      // Only the outside peer and scheduler identity factory are supplied by the fixture.
      await runIdempotentCommand({
        store,
        inflightCommands: new WeakMap(),
        command: 'task.start',
        requestId,
        scope: { actorId: userId, workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID },
        input: { input: prompt },
        responseKind: 'turn',
        responseId: (turn) => turn.id,
        replay: () => {
          throw new Error('A fresh Task cannot replay.');
        },
        execute: async (commandReceipt) => {
          loop = runWorkerTurnLoop({
            store,
            coreDb,
            triggerActor: { kind: 'user', id: userId },
            requestActor: { kind: 'local', userId },
            workspaceDb: { dataRoot: root, workspaceId: DEMO_WORKSPACE_ID },
            workspaceId: DEMO_WORKSPACE_ID,
            threadId: DEMO_THREAD_ID,
            reservedTurnId: turnId,
            requestId,
            requestInputHash: commandInputHash({ input: prompt }),
            reviewRequired: false,
            prepare: async () => ({
              delegationRequest: request,
              contextPackageDigest: commandInputHash(request),
              knowledgeSelectionInput: await createTaskKnowledgePreparation({
                coreDb,
                store,
                repositoryWorkspaceDb: (id) => createTestWorkspaceDb(root, id),
              })(
                { workspaceId: DEMO_WORKSPACE_ID, query: request.objective },
                {
                  actor: { kind: 'local', userId },
                  traceId: deriveEntityId('krt', requestId),
                  threadId: DEMO_THREAD_ID,
                }
              ),
            }),
            reserveTurn: () => ({ turnId }),
            startWorker: async ({ onAdmitted }) => {
              await startProductTurn({
                coreDb,
                store,
                commandReceipt,
                snapshot: readRuntimeConfig(),
                turnExecutor: native!.executor,
                triggerActor: { kind: 'user', id: userId },
                requestActor: { kind: 'local', userId },
                providerCredentialResolver: () => null,
                workerPlacement: 'local',
                reservedTurnId: turnId,
                input: {
                  workspaceId: DEMO_WORKSPACE_ID,
                  threadId: DEMO_THREAD_ID,
                  requestId,
                  input: prompt,
                  agentId: setup.manifest.id,
                },
                onTurnCreated: async (turn, sessionId) => {
                  await onAdmitted(turn, sessionId);
                  accepted.resolve(turn);
                },
              });
              execution = native!.executionFor(turnId);
              await execution.execution;
              return { workerSessionId: agentSessionId };
            },
            awaitWorker: () => ({ stopReason: 'completed' }),
          });
          void loop.catch(accepted.reject);
          return accepted.promise;
        },
      });
      execution = native.executionFor(turnId);
      await execution.launched.promise;
      await native.waitForStartup(turnId);
      const pkg = native.workerControlGateway.authenticatePackageToken(
        `Bearer ${native.executor.capabilityToken}`,
        { tokenFamily: 'capability' }
      );
      expect(pkg.scope).toMatchObject({ turnId, threadId: DEMO_THREAD_ID, agentSessionId });
      const plan = listVaultInjectionPlans(coreDb).find(
        (value) => value.packageSnapshotId === pkg.snapshotId && value.grantId === grantId
      );
      expect(plan).toBeDefined();
      expect(receipts.listVaultInjectionReceipts(coreDb)).toEqual([]);
      const contextDb = createTestWorkspaceDb(root, DEMO_WORKSPACE_ID);
      try {
        expect(
          readGoalTaskPolicyContext({
            coreDb,
            store,
            db: contextDb,
            lineage: { ...pkg.scope, packageSnapshotId: pkg.snapshotId },
          })
        ).toMatchObject({
          goalId: null,
          resources: request.resources.flatMap((value) =>
            value.kind === 'policy' ? [value.resource] : []
          ),
        });
      } finally {
        closeTestCoreDb(contextDb);
      }
      const resolve = vi.spyOn(vault.backend(), 'resolve');
      const usesBefore = listVaultUseRecords(coreDb).length;
      const effectsBefore = native.effects.length;
      const response = await app.request('/api/worker-control/credential-helper', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${native.executionFor(turnId).workerControlToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          lineage: native.executor.nativeLineage,
          declarationId: 'task_helper',
          request: {
            protocol: 'git',
            operation: 'get',
            attributes: { protocol: 'https', host: 'fixture.invalid', path: 'scope' },
          },
        }),
      });
      if (selected) {
        expect(response.status).toBe(200);
        const reply = (await response.json()) as { credential?: { password?: string } };
        expect(reply.credential?.password === material).toBe(true);
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(listVaultUseRecords(coreDb).length).toBe(usesBefore + 1);
        expect(receipts.listVaultInjectionReceipts(coreDb)).toEqual([
          expect.objectContaining({ planId: plan!.planId, grantId, agentSessionId }),
        ]);
      } else {
        expect(response.status).toBe(403);
        expect((await response.text()).includes(material)).toBe(false);
        const db = createTestWorkspaceDb(root, DEMO_WORKSPACE_ID);
        try {
          expect(listExportableWorkspacePermissionDecisions(db, DEMO_WORKSPACE_ID)).toContainEqual(
            expect.objectContaining({
              enforcementPoint: 'vault.binding-deliver@decide',
              action: 'vault.use',
              result: 'deny',
              mediation: expect.objectContaining({
                role: 'final',
                kernel: expect.objectContaining({ effect: 'deny' }),
              }),
            })
          );
        } finally {
          closeTestCoreDb(db);
        }
        expect(resolve).not.toHaveBeenCalled();
        expect(listVaultUseRecords(coreDb).length).toBe(usesBefore);
        expect(receipts.listVaultInjectionReceipts(coreDb)).toEqual([]);
        expect(native.effects.length).toBe(effectsBefore);
      }
    } finally {
      execution?.completion.resolve();
      await execution?.execution.catch(() => undefined);
      await loop?.catch(() => undefined);
      await native?.restore();
      vault.lock();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(root, { recursive: true, force: true });
    }
  }
);
