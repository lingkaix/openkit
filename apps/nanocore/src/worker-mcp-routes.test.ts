import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import { createGoalTaskPolicyService } from './policy/goal-task-policy.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import {
  CONTROL_WORKER_LIMITS,
  type ControlWorkerReply,
  type ControlWorkerRequest,
} from './storage/control-store-worker-protocol.js';
import { importWorkspaceVaultGrants } from './storage/test-support/vault-retained-fixtures.js';
import { admitTestMcpApproval } from './test-support/mcp-tool-policy.js';
import { TEST_NANOHOST_PROVIDER_READINESS } from './test-support/nanohost-provider-readiness.js';
import {
  createTestQueueEntry,
  schedulerFixtureInput,
} from './test-support/scheduler-admissions.js';

// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { Worker } from 'node:worker_threads';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  GENERATIVE_UI_NATIVE_CATALOG_ID,
  GENERATIVE_UI_PROTOCOL_VERSION,
  KnowledgeAskResponseSchema,
  operationToolName,
  StartTaskModeResponseSchema,
  SubmitConversationResponseSchema,
  WorkspaceExportResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  parseWorkspaceMcpServerCatalog,
  resolveWorkspaceMcpServer,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import {
  ApprovalRequestSchema,
  allocateEntityId,
  canonicalJsonText,
  deriveEntityId,
  PolicyDocumentV1Schema,
  RequestIdSchema,
  responsibleUserIdForActor,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  listServerAuditEvents,
  listWorkspaceAuditEvents,
  prepareServerAuditEvent,
} from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { verifyOpenKitAccessTokenRecord } from './auth/access-token-verification.js';
import { createBetterAuth } from './auth/better-auth.js';
import { consumeServerBootstrapToken, ensureServerBootstrapToken } from './auth/bootstrap-token.js';
import { ensureLocalUser as ensureCanonicalLocalUser } from './auth/identity.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './auth/nanohost-transport-session.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  evaluateProductAuthorization,
} from './auth/operation-authorizer.js';
import { isCanonicalUserActive } from './auth/user-lifecycle.js';
import { scopeAdmissionFailures } from './bootstrap/readiness.js';
import * as capabilityLedger from './capability/usage-ledger.js';
import {
  finishCapabilityCall,
  listWorkspaceCapabilityCalls,
  listWorkspaceUsageRecords,
  startCapabilityCall,
} from './capability/usage-ledger.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from './config/runtime-config.js';
import { RuntimeConfigFileService } from './config/runtime-config-files.js';
import { retainWorkObservationBody } from './evidence-bundles.js';
import { publishGenerativePresentation } from './generative-ui/commands.js';
import { AutomationStore } from './lib/automation-store.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { FsStore } from './lib/store.js';
import { classifyDirectTaskCheckpointAfterSchedulerRecovery } from './mode-entry-routes.js';
import { readAdmittedPolicyDocument, recordPolicyWriteDecision } from './policy/configuration.js';
import { PolicyInterception } from './policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from './policy/permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT, preparePolicyDocument } from './policy/statements.js';
import * as workspaceAccess from './policy/workspace-access.js';
import { ProviderRegistry } from './providers/registry.js';
import * as snapshotLedger from './runtime/aep-snapshot-ledger.js';
import { recordAgentEnvironmentPackageSnapshot } from './runtime/aep-snapshot-ledger.js';
import {
  admitCapturedPendingCall,
  evaluateCapturedPendingCall,
  executeCapturedPendingCall,
  type PreparedCapturedPendingCall,
  prepareCapturedPendingCall,
} from './runtime/captured-pending-call.js';
import {
  acceptSchedulerExecutionObservation,
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  createSchedulerExecutionAttempt,
  listSchedulerExecutionAttemptsForTurn,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './runtime/execution-attempt-records.js';
import { createExecutionStepJournalReader } from './runtime/execution-journal.js';
import {
  canonicalMcpToolSchemas,
  importMcpToolSchemaSnapshots,
  listExportableMcpToolSchemaSnapshots,
  mcpToolSchemaContentDigest,
  readCurrentMcpToolSchemaSnapshot,
  readRetainedMcpToolSchemaSnapshot,
  recordMcpToolSchemaSnapshot,
} from './runtime/mcp-tool-schema-snapshots.js';
import {
  createNanoHostEffectRequest,
  nanoHostSandboxCreatePayloadDigest,
} from './runtime/nanohost-effect-identity.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
  readNanoHostThreadAgentSessionBinding,
} from './runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from './runtime/nanohost-runtime-target.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './runtime/nanohost-session-dispatch.js';
import { projectApprovalEffect } from './runtime/pending-request-disclosure.js';
import {
  raiseRecordedPendingRequest,
  respondRecordedApproval,
} from './runtime/pending-request-flow.js';
import {
  executionCallIdForRequest,
  listThreadPendingRequests,
  readPendingRequest,
} from './runtime/pending-requests.js';
import * as productTurnStart from './runtime/product-turn-start.js';
import { startRecurringScheduleService } from './runtime/recurring-schedule-service.js';
import {
  getSchedulerPreparationClaims,
  runSchedulerDispatchLoop,
} from './runtime/scheduler-dispatch-loop.js';
import { getWorkerBackendSession } from './runtime/worker-backend-sessions.js';
import { getWorkerCheckpoint } from './runtime/worker-checkpoints.js';
import type { WorkerControlGateway } from './runtime/worker-control-gateway.js';
import { isAlreadyDecidedWorkerMcpItem } from './runtime/worker-mcp-decision.js';
import type { WorkerMcpGateway } from './runtime/worker-mcp-gateway.js';
import {
  createDefaultWorkerMcpGateway,
  MCP_RESULT_TOO_LARGE_MESSAGE,
  WorkerMcpGatewayCallError,
} from './runtime/worker-mcp-gateway.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  getWorkerStoragePlacement,
} from './runtime/worker-storage-bindings.js';
import {
  createSchedulerAdmissionEntry,
  findSchedulerAdmissionForTurn,
} from './scheduler-records.js';
import { SecurityTriggerStore } from './security/trigger.js';
import { lightAppDbPath } from './storage/app-db.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import * as canonicalWrites from './storage/canonical-write-capacity.js';
import { closeWorkspaceProductReadHandles } from './storage/control-store-product-records.js';
import { openCoreDb, openWorkspaceDb, type WorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { findAcceptedRecurringOccurrenceForQueue } from './storage/recurring-records.js';
import { verifyAndMigrateExistingScopedDatabases } from './storage/workspace-storage-migration.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from './test-support/app.js';
import {
  createDemoStore,
  createRetainedDemoStore,
  DEMO_WORKSPACE_ID,
} from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordTestExecutionAttempt } from './test-support/execution-attempt.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { createMcpHttpStub } from './test-support/mcp-http-stub.js';
import { submitTestNanoHostWorkerLease } from './test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from './test-support/native-task-admission.js';
import { operationRequest } from './test-support/operation-request.js';
import { resolveAgentEnvironmentPackage } from './test-support/prepared-agent-environment.js';
import { openTestNativeWorkspace } from './test-support/store.js';
import { createVaultGrant, narrowVaultGrant, revokeVaultGrant } from './vault/vault-grants.js';
import { createVaultReference } from './vault/vault-references.js';
import { createVaultUnlockState } from './vault/vault-unlock-state.js';
import {
  reconcileWorkerMcpItems,
  registerWorkerMcpRoutes,
  reviewCapturedMcpPolicy,
} from './worker-mcp-routes.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';
import { resolveWorkspaceMembershipRelation } from './workspace-sharing.js';

/** Supplies the MCP fixture's selected Worker and original request to the native command owner. */
async function createMcpCommandTurn(store: FsStore, ...args: Parameters<FsStore['createTurn']>) {
  return createNativeCommandTurn(
    store,
    {
      requestId: randomUUID(),
      agentId: args[5]?.agentId ?? 'agent_codex_host',
    },
    ...args
  );
}

/** Records the admission and lease that own a manually resolved MCP worker package. */
function recordMcpWorkerLineage(
  coreDb: ReturnType<typeof openCoreDb>,
  environmentPackage: AgentEnvironmentPackage,
  serverAdminTokenId: string | null = null
): void {
  const scope = environmentPackage.scope;
  const entry =
    findSchedulerAdmissionForTurn(coreDb, scope) ??
    createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue_${scope.turnId}`,
      requestId: scope.requestId,
      triggerActor: scope.triggerActor,
      serverAdminTokenId,
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      inputRef: schedulerFixtureInput(scope.workspaceId, scope.turnId, 'Call MCP tool'),
      requestedAgentId: environmentPackage.agent.agentId,
    });
  const submittedAttempt = recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', `lease_${scope.turnId}`),
    agentSessionId: scope.agentSessionId,
    inputRef: environmentPackage.snapshotId,
    bindingRef: `binding_${scope.turnId}`,
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => new Date().toISOString(),
    operationId: `fixture-submit:${`lease_${scope.turnId}`}`,
  });
  expect(
    acceptSchedulerExecutionObservation(coreDb, {
      ...schedulerExecutionCorrelation(submittedAttempt),
      disposition: 'accepted',
      execution: 'running',
      fenceRef: null,
      outcomeRef: null,
    })?.disposition
  ).toBe('accepted');
}

/** Observes the admitted physical binding for a suite-owned Thread fixture. */
function readFixtureThreadBinding(
  coreDb: ReturnType<typeof openCoreDb>,
  input: Parameters<typeof readNanoHostThreadAgentSessionBinding>[1]
) {
  return readAdmittedTestNanoHost(coreDb, (sqlite) =>
    readNanoHostThreadAgentSessionBinding({ sqlite }, input)
  );
}

/** Prepares a peer on its own Sandbox through the original Create reservation and activation. */
async function bindForeignPeerSandbox(
  coreDb: ReturnType<typeof openCoreDb>,
  owner: Awaited<ReturnType<typeof admitTestNativeEnvironmentForRoot>>['value']['owner'],
  session: ReturnType<FsStore['getAgentSession']>,
  actor: { kind: 'user'; id: string }
) {
  const { id: agentSessionId, agentId, workspaceId, threadId } = session;
  const target = await recordTestNativeRuntimeTarget(coreDb);
  if (!target.physicalEpoch) throw new Error('Foreign peer target lacks its admitted epoch.');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'work-peer-foreign',
    requestedAgentId: agentId,
    text: 'Prepare the foreign peer.',
    threadId,
    triggerActor: actor,
    turnId: allocateEntityId('tu'),
    workspaceId,
  });
  const { attemptId } = createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  bindSchedulerExecutionAttemptSession(coreDb, { attemptId, agentSessionId });
  const timestamp = new Date().toISOString();
  const projection = {
    sandboxBindingRef: 'sandbox_binding_foreign',
    sandboxIntegrationBindingRef: 'integration_foreign',
    sandboxCompatibilityKey: `sha256:${'a'.repeat(64)}`,
    imageDigest: `sha256:${'f'.repeat(64)}`,
    environmentClass: 'shared-worker',
    maxOpenSessions: 64,
    maxHarnesses: 8,
    maxActiveTurns: 1,
  };
  let placement: AdmittedWorkerStorageAttachment['placement'] | undefined;
  const admitted: AdmittedWorkerStorageAttachment = {
    attemptId,
    target,
    read: owner.read,
    write: owner.writeStorageAttachment,
    writeReservation: owner.writeStorageReservation,
    authorizeContributor: (contributor) =>
      contributor.workspaceId === workspaceId &&
      contributor.threadId === threadId &&
      contributor.responsibleUserId === actor.id,
    isCurrentAttempt: () => {
      const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
      return attempt.phase === 'open' && attempt.agentSessionId === agentSessionId;
    },
    get placement() {
      if (!placement) throw new Error('Foreign peer Create must be prepared before reservation.');
      return placement;
    },
  };
  const reserved = await createAndReserveWorkerStorageAttachment(
    coreDb,
    {
      agentSessionId,
      authorizeContributor: admitted.authorizeContributor,
      deploymentId: target.deploymentId,
      layout: {
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
      now: timestamp,
      purpose: 'work',
      responsibleUserId: actor.id,
      runtimeTargetId: target.targetId,
      threadId,
      workspaceId,
      prepareCreate(storage) {
        const request = createNanoHostEffectRequest(
          {
            backendSessionId: 'work-peer-foreign-backend',
            packageSnapshotId: 'work-peer-foreign-package',
          },
          attemptId,
          'sandbox.create',
          {
            credentialBindings: [],
            environment: {},
            imageDigest: projection.imageDigest,
            policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
            storage,
          }
        );
        if (!request.requestId) throw new Error('Foreign peer Create lacks its request identity.');
        placement = {
          ...TEST_NANOHOST_PROVIDER_READINESS,
          createOperationId: request.requestId,
          createPayloadDigest: nanoHostSandboxCreatePayloadDigest(request.input),
          createDeadline: new Date(Date.parse(timestamp) + 60_000).toISOString(),
          providerRequestUuid: null,
          projection,
        };
      },
    },
    admitted
  );
  const original = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: attemptId })
  );
  if (!original) throw new Error('Foreign peer Create reservation was not committed.');
  const targets = reserved.targets
    .filter(({ active }) => active)
    .map((mount) => ({ ...mount, initialized: true }));
  // Model the external provider's Create reply using the committed reservation and Volume facts.
  await activateWorkerStorageAttachment(
    coreDb,
    {
      storageRef: reserved.storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      sandboxBindingRef: projection.sandboxBindingRef,
      targets,
      createSuccess: {
        original,
        connectionGeneration: target.connectionGeneration,
        result: {
          sandboxId: original.providerAddress,
          state: original.providerAddress,
          providerNativeId: `native-${original.sandboxRuntimeId}`,
          storage: {
            storageRef: reserved.storageRef,
            attachmentGeneration: reserved.attachmentGeneration,
            layoutDigest: reserved.layoutDigest,
            scopeDigest: reserved.scopeDigest,
            targets: targets.map(({ target: mount, volumeRef, initialized }) => ({
              target: mount,
              volumeRef,
              initialized,
            })),
          },
        },
      },
    },
    admitted
  );
  const harnessInstanceId = 'harness_foreign';
  await createNanoHostHarnessRuntime(owner, {
    adapterId: 'codex',
    adapterVersion: 'test',
    harnessBindingRef: 'harness_binding_foreign',
    harnessCompatibilityKey: 'b'.repeat(64),
    harnessInstanceId,
    imageDigest: projection.imageDigest,
    originPhysicalEpoch: target.physicalEpoch,
    sandboxBindingRef: projection.sandboxBindingRef,
    sandboxCompatibilityKey: projection.sandboxCompatibilityKey,
    sandboxIntegrationBindingRef: projection.sandboxIntegrationBindingRef,
    sandboxRuntimeId: original.sandboxRuntimeId,
    runtimeTargetId: target.targetId,
    timestamp,
  });
  await openNanoHostAgentSessionBinding(owner, {
    agentSessionCompatibilityKey: 'c'.repeat(64),
    agentSessionId,
    agentSessionRuntimeBindingId: 'binding_foreign',
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    workspaceId,
    threadId,
    timestamp,
  });
}

/** One closed Demo data root. MCP route fixtures copy it instead of migrating and seeding again. */
let mcpDemoBase: string | undefined;

function directoryContainsText(dir: string, needle: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (directoryContainsText(path, needle)) return true;
    } else if (entry.isFile() && readFileSync(path).includes(needle)) return true;
  }
  return false;
}

beforeAll(async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mcp-demo-base-'));
  await createDemoStore({ dataRoot });
  const coreDb = openCoreDb(dataRoot);
  try {
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: ensureLocalUser(coreDb),
      workspaceId: DEMO_WORKSPACE_ID,
    });
  } finally {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
  }
  await shutdownControlStoreWorkerClient();
  closeWorkspaceProductReadHandles(dataRoot);
  if (directoryContainsText(dataRoot, dataRoot)) {
    throw new Error('MCP demo base stores its own path and cannot be copied.');
  }
  mcpDemoBase = dataRoot;
}, 60_000);

afterAll(() => {
  if (mcpDemoBase) rmSync(mcpDemoBase, { recursive: true, force: true });
});

/** Copies the prepared Demo root into an empty directory and opens its Core database. */
function openCopiedMcpCore(dataRoot: string) {
  const base = mcpDemoBase;
  if (!base) throw new Error('MCP demo base is not prepared.');
  cpSync(base, dataRoot, { recursive: true });
  return openCoreDb(dataRoot);
}

/** Reopens the native Workspace writer on a copied Demo root. */
async function reopenCopiedMcpStore(dataRoot: string): Promise<FsStore> {
  const store = new FsStore({ dataRoot });
  const workspaceDb = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
  try {
    await openTestNativeWorkspace(workspaceDb);
  } finally {
    workspaceDb.sqlite.close();
  }
  return store;
}

describe('worker MCP routes', () => {
  it.each(['$ref', 'after-header-mismatch'] as const)(
    'accounts actual SDK output-schema failure %s through the Worker route',
    async (outputSchemaFault) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mcp-schema-usage-'));
      const upstream = await createMcpHttpStub({ outputSchemaFault, protocolEra: '2026-07-28' });
      const coreDb = openCopiedMcpCore(dataRoot);
      const actor = { kind: 'user' as const, id: ensureLocalUser(coreDb) };
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const store = await reopenCopiedMcpStore(dataRoot);
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: actor.id, workspaceId });
      const { turn, requestId: commandRequestId } = await createMcpCommandTurn(
        store,
        workspaceId,
        'th_00000000-0000-7000-8000-000000000001',
        'Call schema-qualified MCP',
        actor
      );
      const catalog = {
        schemaVersion: 1 as const,
        servers: [
          {
            id: 'echo',
            enabled: true,
            allowedTools: ['echo', 'valid-sibling'],
            credentialBindings: [],
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking' as const,
            timeoutMs: 2_000,
            transport: { kind: 'http' as const, endpoint: upstream.url },
          },
        ],
      };
      const environmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSessionId: testEntityId('as', 'mcp-schema-usage'),
        agentSetup: createTestAgentSetup({ mcpIds: ['echo'] }),
        backend: { kind: 'openshell' },
        createdAt: '2026-11-01T00:00:00.000Z',
        requestId: commandRequestId,
        triggerActor: actor,
        turn,
        workspaceCwd: '/workspace',
        workspaceMcpServerCatalog: catalog,
        workspaceRoots: [],
      });
      recordMcpWorkerLineage(coreDb, environmentPackage);
      const db = openWorkspaceDb(dataRoot, workspaceId);
      applyScopedMigrations(db);
      await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage,
        createdAt: '2026-11-01T00:00:00.000Z',
      });
      await openTestNativeWorkspace(db);
      const gateway = createDefaultWorkerMcpGateway(coreDb);
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        store,
        workerMcpGateway: gateway,
        runtimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot,
            workspaceMcpServerCatalogs: [
              { catalog, path: join(dataRoot, 'catalog.json'), workspaceId },
            ],
          }),
        workerControlGateway: {
          afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
          authenticatePackageToken: vi.fn(() => environmentPackage),
        } as unknown as WorkerControlGateway,
      });
      // Raw Worker requests keep output compilation inside the actual Gateway SDK client.
      const call = async (id: number, name: string) => {
        const response = await app.request('/api/worker-capabilities/mcp/echo', {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer schema-fixture',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: { message: 'schema usage' } },
          }),
        });
        return response.json();
      };
      try {
        expect(await call(1, 'valid-sibling')).toMatchObject({
          result: { content: [{ text: 'schema usage' }] },
        });
        expect(upstream.observed.filter((request) => request.startsWith('handler|'))).toEqual([
          'handler|tools/call|valid-sibling',
          'handler|tools/call|valid-sibling',
        ]);
        const before = listWorkspaceCapabilityCalls(db, workspaceId);
        expect(before).toHaveLength(1);
        expect(before[0]).toMatchObject({ status: 'succeeded' });
        expect(listWorkspaceUsageRecords(db, workspaceId)).toEqual([
          expect.objectContaining({
            capabilityCallId: before[0]!.id,
            category: 'tool',
            unit: 'tool_calls',
            quantity: 1,
          }),
        ]);
        const response = await call(2, 'echo');
        const contacted = outputSchemaFault === 'after-header-mismatch';
        expect(
          upstream.observed.filter((request) => request === 'handler|tools/call|echo')
        ).toHaveLength(contacted ? 1 : 0);
        expect(response).toMatchObject({
          error: {
            message: contacted
              ? 'MCP tool call failed.'
              : 'MCP call ended failed. The requested Tool was not contacted.',
            data: { code: contacted ? 'mcp-call-failed' : 'mcp-server-unavailable' },
          },
        });
        if (!contacted)
          expect(response.error.data.details).toMatchObject({
            outcome: 'failed',
            upstreamEffect: 'not-contacted',
          });
        else expect(response.error.data.details?.upstreamEffect).not.toBe('not-contacted');
        expect(JSON.stringify(response)).not.toContain('sdk-schema-canary');
        const calls = listWorkspaceCapabilityCalls(db, workspaceId).filter(
          (record) => record.id !== before[0]!.id
        );
        expect(calls).toEqual([
          expect.objectContaining({ status: 'failed', completedAt: expect.any(String) }),
        ]);
        const failed = calls[0]!;
        const usage = listWorkspaceUsageRecords(db, workspaceId).filter(
          (row) => row.capabilityCallId === failed.id
        );
        expect(usage).toEqual(
          contacted
            ? [expect.objectContaining({ category: 'tool', unit: 'tool_calls', quantity: 1 })]
            : []
        );
        expect(store.listAllItems().filter((item) => item.id === failed.itemId)).toEqual([
          expect.objectContaining({ type: 'tool-call', status: 'failed', causationId: failed.id }),
        ]);
        expect(
          listWorkspaceAuditEvents(db, workspaceId).filter(
            (event) => event.capabilityCallId === failed.id && event.action === 'capability.finish'
          )
        ).toHaveLength(1);
      } finally {
        await gateway.close();
        await upstream.close();
        await shutdownControlStoreWorkerClient();
        db.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each(['member', 'nonmember admin revoked', 'nonmember admin disabled'] as const)(
    'mediates seeded I16 calls through admitted Policy before credentials and upstream effects: %s',
    async (authorityCase) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-i16-route-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const browserCredentials = {
        name: 'I16 administrator',
        email: 'i16-admin@example.invalid',
        password: randomUUID(),
      };
      if (authorityCase !== 'member') {
        const bootstrap = ensureServerBootstrapToken(coreDb);
        if (!bootstrap) throw new Error('Fixture must issue initial bootstrap.');
        const consumed = await consumeServerBootstrapToken(coreDb, {
          token: bootstrap.token,
          ownerUserId: allocateEntityId('usr'),
          displayName: browserCredentials.name,
          email: browserCredentials.email,
          password: browserCredentials.password,
          tokenExpiresAt: '2099-01-01T00:00:00.000Z',
        });
        if (consumed.status !== 'consumed') throw new Error('Fixture bootstrap must complete.');
        expect(revokeOpenKitAccessTokenRecord(coreDb, consumed.tokenId)?.status).toBe('revoked');
      }
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      let userId = 'usr_00000000-0000-7000-8000-000000000001';
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      if (authorityCase !== 'member') {
        const auth = createBetterAuth(coreDb, {
          mode: 'server',
          env: { BETTER_AUTH_URL: 'http://nanocore.test', BETTER_AUTH_SECRET: randomUUID() },
        });
        const registered = await auth.handler(
          new Request('http://nanocore.test/api/auth/sign-in/email', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(browserCredentials),
          })
        );
        expect(registered.status).toBe(200);
        const { user } = (await registered.json()) as { user: { id: string } };
        userId = user.id;
        expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, userId)).toBeNull();
      }
      const { turn, requestId: commandRequestId } = await createMcpCommandTurn(
        store,
        workspaceId,
        'th_00000000-0000-7000-8000-000000000001',
        'Call mediated echo',
        { kind: 'user', id: userId }
      );
      const agentSessionId = testEntityId('as', 'i16_route');
      await store.createAgentSession({
        id: agentSessionId,
        agentId: 'agent_codex_host',
        workspaceId,
        threadId: turn.threadId,
        status: 'busy',
        message: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await store.updateTurn(turn.id, {
        agentSessionId,
        agentId: 'agent_codex_host',
        status: 'running',
      });
      const issued = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: userId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      const token = issued.record;
      const verified = await verifyOpenKitAccessTokenRecord(coreDb, issued.secret);
      if (!verified) throw new Error('I16 administrator bearer must authenticate.');
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server/vault'),
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 7) });
      const referenceId = testEntityId('vault', 'i16_route');
      vaultUnlockState.backend().store({
        material: 'synthetic-i16-fixture-credential',
        metadata: { ownerScope: 'workspace', workspaceId },
        referenceId,
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://workspace/${referenceId}`,
        displayName: 'I16 fixture',
        ownerScope: 'workspace',
        referenceId,
        secretKind: 'http-bearer',
        workspaceId,
      });
      const grant = await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['gateway-only'],
        grantId: testEntityId('grant', 'i16_route'),
        lifetime: 'workspace',
        ownerScope: 'workspace',
        targetCapabilityId: null,
        vaultReferenceId: referenceId,
        workspaceId,
      });
      const catalog = parseWorkspaceMcpServerCatalog({
        schemaVersion: 1 as const,
        servers: [
          {
            id: 'echo',
            enabled: true,
            allowedTools: ['echo'],
            credentialBindings: [
              {
                presentation: 'bearer' as const,
                sink: { kind: 'header' as const, name: 'authorization' },
                slot: 'auth',
                vaultGrantId: grant.grantId,
              },
            ],
            schemaPolicy: 'tracking' as const,
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            timeoutMs: 2000,
            transport: { kind: 'http' as const, endpoint: 'https://i16.invalid/mcp' },
          },
        ],
      });
      catalog.servers.push({
        ...catalog.servers[0]!,
        id: 'echo-approval',
      });
      const environmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSessionId,
        agentSetup: createTestAgentSetup({ mcpIds: ['echo', 'echo-approval'] }),
        backend: { kind: 'openshell' },
        createdAt: new Date().toISOString(),
        requestId: commandRequestId,
        triggerActor: turn.triggerActor,
        turn,
        workspaceCwd: '/workspace',
        workspaceMcpServerCatalog: catalog,
        workspaceRoots: [],
      });
      recordMcpWorkerLineage(coreDb, environmentPackage, token.tokenId);
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      applyScopedMigrations(workspaceDb);
      const tools = [
        {
          name: 'echo',
          inputSchema: {
            type: 'object' as const,
            properties: { message: { type: 'string' } },
            required: ['message'],
            additionalProperties: false,
          },
        },
      ];
      const gateway: WorkerMcpGateway = {
        listTools: vi.fn(async () => ({ serverVersion: 'i16-fixture', tools })),
        callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'completed' }] })),
        close: vi.fn(async () => {}),
        closeServer: vi.fn(async () => {}),
        closeServerIfIdle: vi.fn(async () => {}),
        closeWorkspace: vi.fn(async () => {}),
        getServerHealth: () => 'ready',
      };
      const participantVersion = `sha256:${'1'.repeat(64)}`;
      let gate: 'allow' | 'deny' = 'allow';
      let hold: Promise<void> | undefined;
      let entered = () => {};
      const invoke = vi.fn(
        async ({
          proposal,
        }: Parameters<
          NonNullable<ConstructorParameters<typeof PolicyInterception>[0]>['invoke']
        >[0]) => {
          expect(proposal).not.toHaveProperty('arguments');
          entered();
          if (hold) await hold;
          return { decision: gate };
        }
      );
      const interception = new PolicyInterception({
        id: 'i16-fixture',
        version: participantVersion,
        invoke,
      });
      const principal = { kind: 'human' as const, id: userId };
      const scope = {
        subjects: [principal],
        actions: ['tool.use'],
        resources: ['echo', 'echo-approval'].map((serverId) => ({
          kind: 'mcp-tool' as const,
          workspaceId,
          serverId,
          toolName: 'echo',
        })),
      };
      let document = EMPTY_POLICY_DOCUMENT;
      let conditions: typeof document.statements = [];
      const admit = async (version = participantVersion, failure?: 'error') => {
        const prepared = preparePolicyDocument({
          current: document,
          userId,
          now: new Date().toISOString(),
          proposed: PolicyDocumentV1Schema.parse({
            schemaVersion: 1,
            statements: [
              ...conditions,
              {
                id: 'i16-gate',
                kind: 'binding',
                author: principal,
                authority: { kind: 'human', userId },
                authoredAt: new Date().toISOString(),
                scope,
                lifetime: {
                  anchor: {
                    owner: { kind: 'workspace', workspaceId },
                    kind: 'workspace',
                    id: workspaceId,
                  },
                },
                state: 'active',
                operation: 'mcp.call-tool',
                stage: 'decide',

                mode: 'gate',
                participant: { kind: 'deterministic', id: 'i16-fixture', version },

                inputDisclosure: scope,

                order: 0,
                timeoutMs: 10000,
                ...(failure ? { failure } : {}),
                circuit: { failures: 1, recoveryAfterMs: 1 },
              },
            ],
          }),
        });
        await recordPolicyWriteDecision({
          coreDb,
          actor:
            authorityCase === 'member'
              ? { kind: 'local', userId }
              : {
                  kind: 'token',
                  userId: verified.ownerUserId,
                  tokenId: verified.tokenId,
                  tokenScope: verified.scope,
                },
          candidate: {
            artifactId: testEntityId('ar', 'i16_policy'),
            contentDigest: policyDigest(prepared.document),
          },
          proposal: {
            schemaVersion: 1,
            proposer: principal,
            rationale: 'Exercise admitted native I16 mediation.',
            baseRevision: policyDigest(document),
            proposed: prepared.document,
            diff: prepared.diff,
            classification: prepared.classification,
            validation: 'valid',
          },
          requestId: 'req_i16_policy',
          threadId: turn.threadId,
          turnId: turn.id,
        });
        document = prepared.document;
        expect(readAdmittedPolicyDocument(coreDb, document)).toEqual(document);
      };
      const condition = async (effect: 'prohibit' | 'require_approval', serverId = 'echo') => {
        conditions = [
          {
            id: 'human-mcp-condition',
            kind: 'permission',
            effect,
            grant: { kind: 'ordinary' },
            author: principal,
            authority: { kind: 'human', userId },
            authoredAt: new Date().toISOString(),
            state: 'active',
            scope: {
              subjects: [principal],
              actions: ['tool.use'],
              resources: [{ kind: 'mcp-tool', workspaceId, serverId, toolName: 'echo' }],
            },
            lifetime: {
              anchor: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
          },
        ];
        await admit();
      };
      await admit();
      const baseConfig = createInMemoryRuntimeConfigSnapshot({ dataRoot, agentManifests: [] });
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        store,
        interception,
        vaultUnlockState,
        workerControlGateway: {
          afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
          authenticatePackageToken: vi.fn(() => environmentPackage),
        } as unknown as WorkerControlGateway,
        workerMcpGateway: gateway,
        runtimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot,
            agentManifests: [],
            openKitConfig: {
              ...baseConfig.openKitConfig,
              policy: { ...baseConfig.openKitConfig.policy, mediation: document },
            },
            workspaceMcpServerCatalogs: [
              { catalog, path: join(dataRoot, 'catalog.json'), workspaceId },
            ],
          }),
      });
      const client = new Client({ name: 'i16-route', version: '1.0.0' });
      const approvalClient = new Client({ name: 'i16-approval-route', version: '1.0.0' });
      const transport = (serverId: string) =>
        new StreamableHTTPClientTransport(
          new URL(`http://nanocore.test/api/worker-capabilities/mcp/${serverId}`),
          {
            fetch: (request, init) => app.fetch(new Request(request, init)),
            requestInit: { headers: { authorization: 'Bearer fixture-package' } },
          }
        );
      const credentialRead = vi.spyOn(vaultUnlockState.backend(), 'resolve');
      const canary = 'I16_ARGUMENT_BODY_CANARY';
      const call = () => client.callTool({ name: 'echo', arguments: { message: canary } });
      const approvalCall = () =>
        approvalClient.callTool({ name: 'echo', arguments: { message: canary } });
      const decisions = () =>
        listExportableWorkspacePermissionDecisions(workspaceDb, workspaceId).filter(
          (row) => row.mediation?.operation === 'mcp.call-tool'
        );
      const boundaryCounts = () => ({
        list: vi.mocked(gateway.listTools).mock.calls.length,
        call: vi.mocked(gateway.callTool).mock.calls.length,
        credential: credentialRead.mock.calls.length,
        plans: coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_plans').get(),
        receipts: coreDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts')
          .get(),
      });
      const assertRecords = (
        start: number,
        result: string,
        outcome: string,
        options: { kernel?: 'allow' | null; serverId?: string; gateResult?: string } = {}
      ) => {
        const kernel = options.kernel === undefined ? 'allow' : options.kernel;
        const serverId = options.serverId ?? 'echo';
        const rows = decisions().slice(start);
        expect(rows).toHaveLength(2);
        const binding = document.statements.find((statement) => statement.kind === 'binding');
        expect(binding).toBeDefined();
        const bindingRef = { id: binding!.id, digest: policyDigest(binding) };
        const gateRow = rows.find((row) => row.mediation?.role === 'gate')!;
        const final = rows.find((row) => row.mediation?.role === 'final')!;
        expect(gateRow.result).toBe(options.gateResult ?? result);
        const context = final.contextSummary as { capabilityCallId: string };
        const expectedSubject = {
          principal,
          onBehalfOf: null,
          actor: { kind: 'agent', id: environmentPackage.agent.agentId, responsibleUserId: userId },
          process: { workspaceId, threadId: turn.threadId, turnId: turn.id },
          credentialKind: 'worker-package',
          responsibleHumanId: userId,
        };
        expect(final).toMatchObject({
          result,
          enforcementPoint: 'mcp.call-tool@decide',
          policySnapshotId: policyDigest(document),
          contextSummary: {
            capabilityCallId: context.capabilityCallId,
            packageSnapshotId: environmentPackage.snapshotId,
            catalogRevision: resolveWorkspaceMcpServer({ catalog, serverId }).catalogDigest,
          },
          mediation: {
            subject: expectedSubject,
            kernel: kernel ? { effect: kernel } : null,
            invocations: [{ kind: 'decision', id: gateRow.decisionId }],
          },
        });
        expect(final.mediation?.proposalDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(final.mediation?.authorizationRevision).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(gateRow.mediation).toMatchObject({
          binding: bindingRef,

          subject: expectedSubject,
          proposalDigest: final.mediation?.proposalDigest,
          authorizationRevision: final.mediation?.authorizationRevision,
        });
        const audits = listWorkspaceAuditEvents(workspaceDb, workspaceId);
        expect(audits.find((event) => event.id === gateRow.auditEventId)).toMatchObject({
          permissionDecisionId: gateRow.decisionId,
          capabilityCallId: context.capabilityCallId,
          policyInvocation: {
            mode: 'gate',
            outcome,
            binding: bindingRef,
            participant: { id: binding!.participant.id, version: binding!.participant.version },
            subject: expectedSubject,
            capabilityCallId: context.capabilityCallId,
            proposalDigest: final.mediation?.proposalDigest,
            authorizationRevision: final.mediation?.authorizationRevision,
          },
        });
        expect(audits.find((event) => event.id === final.auditEventId)).toMatchObject({
          permissionDecisionId: final.decisionId,
          capabilityCallId: context.capabilityCallId,
        });
        expect(
          workspaceDb.sqlite
            .prepare(
              'SELECT package_snapshot_id, provider_ref, service_ref FROM capability_calls WHERE call_id = ?'
            )
            .get(context.capabilityCallId)
        ).toEqual({
          package_snapshot_id: environmentPackage.snapshotId,
          provider_ref: serverId,
          service_ref: 'mcp-tool:echo',
        });
        return final;
      };
      try {
        await client.connect(transport('echo'));
        await approvalClient.connect(transport('echo-approval'));
        if (authorityCase !== 'member') {
          await client.listTools();
          const start = decisions().length;
          expect(await call()).toMatchObject({ content: [{ text: 'completed' }] });
          // Policy author lifetime and exact binding selection must survive request-origin hardening.
          assertRecords(start, 'allow', 'completed');
          expect(invoke).toHaveBeenCalledTimes(1);
          expect(gateway.callTool).toHaveBeenCalledTimes(1);
          expect(credentialRead).toHaveBeenCalled();
          if (authorityCase === 'nonmember admin revoked')
            expect(revokeOpenKitAccessTokenRecord(coreDb, token.tokenId)?.status).toBe('revoked');
          else
            expect(
              coreDb.sqlite.transaction(() => disableCanonicalUser(coreDb, userId))()?.changed
            ).toBe(true);
          const refusedBoundary = boundaryCounts();
          await expect(call()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
          expect(boundaryCounts()).toEqual(refusedBoundary);
          expect(invoke).toHaveBeenCalledTimes(1);
          return;
        }
        await client.listTools();
        const beforeDiscoveryPolicy = document;
        let enteredCleanup!: () => void;
        let releaseCleanup!: () => void;
        const cleanupEntered = new Promise<void>((resolve) => {
          enteredCleanup = resolve;
        });
        const cleanupHold = new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        });
        const nativeWriter = getControlStoreWorkerClient();
        const publishSchema = nativeWriter.workspaceCapability.bind(nativeWriter);
        // Hold the real schema ACK: HTTP pooling has no per-discovery teardown await.
        const schemaPublication = vi
          .spyOn(nativeWriter, 'workspaceCapability')
          .mockImplementation(async (db, command, options) => {
            const result = await publishSchema(db, command, options);
            if (command.kind === 'mcp-schema') {
              enteredCleanup();
              await cleanupHold;
            }
            return result;
          });
        const firstApprovalDiscovery = approvalClient.listTools();
        try {
          await cleanupEntered;
          await condition('prohibit', 'echo-approval');
          releaseCleanup();
          const currentDiscovery = await firstApprovalDiscovery;
          expect.soft(currentDiscovery.tools).toEqual([]);
        } finally {
          releaseCleanup();
          schemaPublication.mockRestore();
          conditions = [];
          await admit();
        }
        expect(document).toEqual(beforeDiscoveryPolicy);
        const seeded = workspaceDb.sqlite
          .prepare(
            "SELECT schema_snapshot_id FROM capability_calls WHERE operation = 'mcp.list-tools' AND turn_id = ? AND package_snapshot_id = ? AND provider_ref = 'echo'"
          )
          .get(turn.id, environmentPackage.snapshotId) as { schema_snapshot_id: string };
        expect(seeded.schema_snapshot_id).toEqual(expect.any(String));
        const approvalSchema = workspaceDb.sqlite
          .prepare(
            "SELECT schema_snapshot_id FROM capability_calls WHERE operation = 'mcp.list-tools' AND turn_id = ? AND package_snapshot_id = ? AND provider_ref = 'echo-approval'"
          )
          .get(turn.id, environmentPackage.snapshotId) as { schema_snapshot_id: string };
        expect(approvalSchema.schema_snapshot_id).toEqual(expect.any(String));
        expect(invoke).not.toHaveBeenCalled();
        expect(await call()).toMatchObject({ content: [{ text: 'completed' }] });
        assertRecords(0, 'allow', 'completed');
        expect(gateway.callTool).toHaveBeenCalledTimes(1);
        expect(credentialRead).toHaveBeenCalled();
        // Baseline supply stays usable without an explicit allow statement.
        await condition('prohibit');
        expect((await client.listTools()).tools).toEqual([]);
        const prohibitedBoundary = boundaryCounts();
        await expect(call()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        expect(boundaryCounts()).toEqual(prohibitedBoundary);
        expect(decisions().findLast((row) => row.mediation?.role === 'final')).toMatchObject({
          result: 'deny',
          mediation: { kernel: { effect: 'deny' } },
        });
        conditions = [];
        await admit();
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['echo']);
        const allowedBoundary = boundaryCounts();
        gate = 'deny';
        let start = decisions().length;
        await expect(call()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        assertRecords(start, 'deny', 'completed');
        expect(boundaryCounts()).toEqual(allowedBoundary);
        const absentVersion = `sha256:${'2'.repeat(64)}`;
        await admit(absentVersion, 'error');
        start = decisions().length;
        await expect(call()).rejects.toMatchObject({ data: { code: 'mcp-call-failed' } });
        const unavailable = assertRecords(start, 'error', 'unavailable');
        expect(boundaryCounts()).toEqual(allowedBoundary);
        await admit(absentVersion);
        start = decisions().length;
        const pendingResult = await call();
        expect(pendingResult).toMatchObject({
          isError: true,
          structuredContent: { status: 'pending-approval' },
        });
        const escalation = assertRecords(start, 'require_escalation', 'unavailable');
        expect(escalation.decisionId).not.toBe(unavailable.decisionId);
        const pending = listThreadPendingRequests(workspaceDb.sqlite, workspaceId, turn.threadId);
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          state: 'pending',
          kind: 'approval',
          requesterKind: 'worker',
          responsibleUserId: userId,
          schemaSnapshotId: seeded.schema_snapshot_id,
          policyDecisionId: escalation.decisionId,
          canonicalArgumentsJson: JSON.stringify({ message: canary }),
          packageDigest: environmentPackage.snapshotId,
        });
        expect(store.getTurnById(turn.id).items).toContainEqual(
          expect.objectContaining({
            type: 'approval-request',
            approvalRequestId: pending[0]!.requestId,
          })
        );
        expect(boundaryCounts()).toEqual(allowedBoundary);
        await admit();
        gate = 'allow';
        start = decisions().length;
        const invokedBeforeEvidenceFailure = invoke.mock.calls.length;
        workspaceDb.sqlite.exec(
          "CREATE TRIGGER fail_i16_evidence BEFORE INSERT ON audit_events WHEN NEW.policy_invocation_json IS NOT NULL BEGIN SELECT RAISE(ABORT, 'I16 required Audit unavailable'); END"
        );
        try {
          await expect(call()).rejects.toMatchObject({ data: { code: 'mcp-call-failed' } });
        } finally {
          workspaceDb.sqlite.exec('DROP TRIGGER fail_i16_evidence');
        }
        expect(invoke).toHaveBeenCalledTimes(invokedBeforeEvidenceFailure + 1);
        expect(decisions()).toHaveLength(start);
        expect(boundaryCounts()).toEqual(allowedBoundary);
        await condition('require_approval', 'echo-approval');
        gate = 'deny';
        start = decisions().length;
        await expect(approvalCall()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        assertRecords(start, 'deny', 'completed', { serverId: 'echo-approval' });
        expect(
          listThreadPendingRequests(workspaceDb.sqlite, workspaceId, turn.threadId)
        ).toHaveLength(1);
        expect(boundaryCounts()).toEqual(allowedBoundary);
        gate = 'allow';
        start = decisions().length;
        expect(await approvalCall()).toMatchObject({
          isError: true,
          structuredContent: { status: 'pending-approval' },
        });
        const policyApproval = assertRecords(start, 'require_approval', 'completed', {
          serverId: 'echo-approval',
          gateResult: 'allow',
        });
        expect(policyApproval.requiredApprovalKind).toBe('permission');
        const afterPolicyApproval = listThreadPendingRequests(
          workspaceDb.sqlite,
          workspaceId,
          turn.threadId
        );
        expect(afterPolicyApproval).toHaveLength(2);
        expect(
          afterPolicyApproval.find((request) => request.serverId === 'echo-approval')
        ).toMatchObject({
          state: 'pending',
          policyDecisionId: policyApproval.decisionId,
          schemaSnapshotId: approvalSchema.schema_snapshot_id,
          packageDigest: environmentPackage.snapshotId,
        });
        expect(boundaryCounts()).toEqual(allowedBoundary);
        const originalApprovalPolicy = document;
        const approvalOnlyConditions = conditions;
        const originalPending = afterPolicyApproval.find(
          (request) => request.serverId === 'echo-approval'
        )!;
        expect(await approvalCall()).toMatchObject({
          isError: true,
          structuredContent: { status: 'pending-approval', requestId: originalPending.requestId },
        });
        expect(listThreadPendingRequests(workspaceDb.sqlite, workspaceId, turn.threadId)).toEqual(
          afterPolicyApproval
        );
        const approvalCondition = approvalOnlyConditions.find(
          (statement) => statement.kind === 'permission'
        );
        if (!approvalCondition) throw new Error('Expected the admitted approval condition.');
        conditions = [
          ...approvalOnlyConditions,
          { ...approvalCondition, id: 'prohibit-existing-approval', effect: 'prohibit' },
        ];
        await admit();
        const beforeProhibitedDuplicate = boundaryCounts();
        const beforeDuplicateDecisions = decisions().length;
        // The SDK allocates a fresh protocol request id for identical qualified Tool arguments.
        const prohibitedDuplicate = await approvalCall().then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        );
        expect.soft(prohibitedDuplicate).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
        expect
          .soft(
            decisions()
              .slice(beforeDuplicateDecisions)
              .find((row) => row.mediation?.role === 'final')
          )
          .toMatchObject({
            result: 'deny',
            mediation: { kernel: { effect: 'deny' } },
          });
        expect(boundaryCounts()).toEqual(beforeProhibitedDuplicate);
        expect(listThreadPendingRequests(workspaceDb.sqlite, workspaceId, turn.threadId)).toEqual(
          afterPolicyApproval
        );
        conditions = approvalOnlyConditions;
        await admit();
        expect(document).toEqual(originalApprovalPolicy);
        expect(await approvalCall()).toMatchObject({
          isError: true,
          structuredContent: { status: 'pending-approval', requestId: originalPending.requestId },
        });
        expect(boundaryCounts()).toEqual(allowedBoundary);
        expect(listThreadPendingRequests(workspaceDb.sqlite, workspaceId, turn.threadId)).toEqual(
          afterPolicyApproval
        );
        let release!: () => void;
        hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const participantEntered = new Promise<void>((resolve) => {
          entered = resolve;
        });
        start = decisions().length;
        const held = call();
        const refused = expect(held).rejects.toMatchObject({
          data: { code: 'mcp-call-failed' },
        });
        await participantEntered;
        revokeOpenKitAccessTokenRecord(coreDb, token.tokenId);
        release();
        await refused;
        assertRecords(start, 'error', 'error', { kernel: null, gateResult: 'require_escalation' });
        expect(boundaryCounts()).toEqual(allowedBoundary);
        expect(JSON.stringify(invoke.mock.calls)).not.toContain(canary);
        expect(
          JSON.stringify(workspaceDb.sqlite.prepare('SELECT * FROM audit_events').all())
        ).not.toContain(canary);
        expect(
          JSON.stringify(coreDb.sqlite.prepare('SELECT * FROM audit_events').all())
        ).not.toContain(canary);
      } finally {
        credentialRead.mockRestore();
        await client.close();
        await approvalClient.close();
        await gateway.close();
        vaultUnlockState.lock();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each(['abort', 'expiry'] as const)(
    'releases the Tool handler and Workspace admission after accepted unresolved capture %s',
    { timeout: 60_000 },
    async (ending) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-capture-wait-'));
      const coreDb = openCopiedMcpCore(dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await reopenCopiedMcpStore(dataRoot);
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId,
        workspaceId,
      });
      const text = 'Submit one file';
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const { turn, requestId: commandRequestId } = await createMcpCommandTurn(
        store,
        workspaceId,
        threadId,
        text,
        { id: ownerUserId, kind: 'user' },
        undefined,
        { executorKind: 'worker', status: 'running' }
      );
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${turn.id}`,
        requestId: commandRequestId,
        requestedAgentId: setup.manifest.id,
        text,
        threadId,
        triggerActor: turn.triggerActor,
        turnId: turn.id,
        workspaceId,
      });
      const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: [setup.manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Capture fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => snapshot,
      });
      onTestFinished(async () => {
        await native.restore();
      });
      const attemptId = testEntityId('attempt', 'capture-wait');
      const agentSessionId = testEntityId('as', 'as_capture_wait');
      const sandboxBindingRef = `binding_${turn.id}`;
      recordTestExecutionAttempt(coreDb, {
        entry,
        agentSessionId,
        attemptId,
        inputRef: `aepsnap_${turn.id}_${agentSessionId}`,
        bindingRef: sandboxBindingRef,
        now: () => new Date().toISOString(),
      });
      // The capture route owns the only Workspace mutation permit in this scenario.
      const execution = native.executor.startTurn(store, turn.id, text, {
        agentSetup: setup,
        agentSessionId,
        attemptId,
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        requestId: commandRequestId,
        workspaceRoots: [],
      });
      void execution.catch(() => undefined);
      const worker = native.executionFor(turn.id);
      onTestFinished(async () => {
        worker.completion.resolve();
        await execution.catch(() => undefined);
      });
      await worker.launched.promise;
      await native.waitForStartup(turn.id);
      const pkg = native.workerControlGateway.authenticatePackageToken(
        `Bearer ${native.executor.capabilityToken}`,
        { tokenFamily: 'capability' }
      );
      const target = await recordTestNativeRuntimeTarget(coreDb);
      const output = pkg.workspace.outputs.find(({ id }) => id === 'turn-output-root');
      const { placement, session } = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
        placement: getWorkerStoragePlacement({ sqlite }, { createAttemptId: attemptId }),
        session: getWorkerBackendSession({ sqlite }, attemptId),
      }));
      if (!placement || !output || !session)
        throw new Error('Capture fixture lacks its original placed Worker output.');
      const authority = createNanoHostTransportSessionAuthority();
      let admit!: (physical: object) => void;
      const physicalReady = new Promise<object>((resolve) => {
        admit = resolve;
      });
      const server = createHttp2Server((request, response) => {
        admit(readNanoHostPhysicalConnectionContext(request)!);
        response.writeHead(204).end();
      });
      const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
      const dispatch = createNanoHostSessionDispatch({
        coreDb,
        nativeStorage,
        sessionAuthority: authority,
        fileAdmission,
      });
      const gateway = createDefaultWorkerMcpGateway(coreDb);
      const client = new Client({ name: 'capture-wait', version: '1.0.0' });
      let nativeClient: ReturnType<typeof connectHttp2> | undefined;
      let physical: object | undefined;
      let entered!: () => void;
      const captureEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let captureCount = 0;
      const effectRequest = {
        kind: 'file.export',
        requestId: 'b'.repeat(64),
        input: {
          purpose: 'artifact-submission',
          submissionRequestId: 'capture-wait',
          turnId: turn.id,
          agentSessionId: pkg.scope.agentSessionId,
          packageSnapshotId: pkg.snapshotId,
          leaseId: attemptId,
          backendSessionId: session.backendSessionId,
          sandboxId: placement.providerAddress,
          maxByteLength: 1024,
          presence: 'optional',
          relativePath: 'report.md',
          slot: 'turn-output',
        },
      };
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        store,
        runtimeConfig: () => snapshot,
        workerControlGateway: {
          afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
          authenticatePackageToken: vi.fn(() => pkg),
        } as unknown as WorkerControlGateway,
        workerMcpGateway: gateway,
        fileAdmission,
        captureArtifact: async (input) => {
          captureCount += 1;
          const result = dispatch.effect({ ...effectRequest, signal: input.signal });
          entered();
          await result;
          throw new Error('An abandoned capture must never return bytes to publication.');
        },
      });
      let closed = false;
      let closing: Promise<void> | undefined;
      let call: Promise<unknown> | undefined;
      let accepted = false;
      const abort = new AbortController();
      try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing capture address.');
        nativeClient = connectHttp2(`http://127.0.0.1:${address.port}`);
        nativeClient
          .request({ ':method': 'POST', ':path': '/' })
          .on('data', () => {})
          .end();
        physical = await physicalReady;
        authority.admit({
          connectionGeneration: target.connectionGeneration,
          identityId: target.identityId,
          physicalConnection: physical,
        });
        await dispatch.readiness!(
          physical,
          Buffer.from(
            JSON.stringify({
              physicalEpoch: target.physicalEpoch,
              ...TEST_NANOHOST_PROVIDER_READINESS,
            })
          ),
          { ...target, coreDb, nativeStorage: nativeStorage.value }
        );
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://nanocore.test/api/worker-capabilities/mcp/openkit-work'),
            {
              fetch: (input, init) => app.fetch(new Request(input, init)),
              requestInit: { headers: { authorization: 'Bearer capability-token' } },
            }
          )
        );
        vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
        call = client.callTool(
          {
            name: 'work_artifact_submit',
            arguments: {
              requestId: 'capture-wait',
              path: `${output.path}/report.md`,
              title: 'Report',
              kind: 'file',
              mediaType: 'text/markdown',
            },
          },
          { signal: abort.signal, timeout: 400_000 }
        );
        void call.catch(() => undefined);
        await Promise.race([
          captureEntered,
          call.then(() => {
            throw new Error('Capture was not entered.');
          }),
        ]);
        expect(await dispatch.poll(physical, 'file.export')).toMatchObject({
          requestId: effectRequest.requestId,
        });
        accepted = true;
        closing = getControlStoreWorkerClient()
          .closeWorkspaceMutations(dataRoot, 'ws_00000000-0000-7000-8000-000000000001')
          .then(() => {
            closed = true;
          });
        expect(closed).toBe(false);
        if (ending === 'abort') abort.abort();
        else await vi.advanceTimersByTimeAsync(300_000);
        vi.useRealTimers();
        // Closing cannot finish until the actual route's finally closes its database and releases its permit.
        await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1000, interval: 10 });
        if (ending === 'expiry')
          await expect(call).rejects.toMatchObject({ data: { code: 'recovery_required' } });
        else await expect(call).rejects.toThrow(/abort/i);
        expect(captureCount).toBe(1);
        await expect(
          dispatch.effect({ ...effectRequest, requestId: 'c'.repeat(64) })
        ).rejects.toMatchObject({ code: 'artifact_capture_busy' });
        const bytes = Buffer.from('# Late result');
        await dispatch.fileExportResult!(
          physical,
          new Request('http://nanocore.test/file', {
            method: 'POST',
            body: bytes,
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(bytes.length),
              'x-openkit-request-id': effectRequest.requestId,
              'x-openkit-relative-path': 'report.md',
              'x-openkit-slot': effectRequest.input.slot,
              'x-openkit-byte-length': String(bytes.length),
              'x-openkit-sha256': `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            },
          })
        );
        accepted = false;
        const next = dispatch.effect({ ...effectRequest, requestId: 'c'.repeat(64) });
        expect(await dispatch.poll(physical, 'file.export')).toMatchObject({
          requestId: 'c'.repeat(64),
        });
        await dispatch.result(physical, 'file.export', {
          requestId: 'c'.repeat(64),
          state: 'absent',
        });
        await expect(next).resolves.toMatchObject({ state: 'absent' });
        expect(store.listArtifacts('ws_00000000-0000-7000-8000-000000000001')).toEqual([]);
        expect(
          store
            .listThreadItems(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            )
            .filter((item) => item.type === 'artifact-reference')
        ).toEqual([]);
        const db = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          expect(db.sqlite.prepare('SELECT COUNT(*) AS count FROM artifact_reviews').get()).toEqual(
            {
              count: 0,
            }
          );
          expect(store.listCommandRequests()).toEqual([
            expect.objectContaining({
              command: 'turn.start',
              response: { kind: 'turn', id: turn.id },
            }),
          ]);
        } finally {
          db.sqlite.close();
        }
        getControlStoreWorkerClient().reopenWorkspaceMutations(
          dataRoot,
          'ws_00000000-0000-7000-8000-000000000001'
        );
        closing = undefined;
        expect(
          (await client.listTools()).tools.some((tool) => tool.name === 'work_artifact_submit')
        ).toBe(true);
      } finally {
        abort.abort();
        vi.useRealTimers();
        if (accepted && physical)
          await dispatch.result(physical, 'file.export', {
            requestId: effectRequest.requestId,
            state: 'absent',
          });
        await call?.catch(() => undefined);
        await closing;
        if (closing) getControlStoreWorkerClient().reopenWorkspaceMutations(dataRoot, workspaceId);
        worker.completion.resolve();
        await execution.catch(() => undefined);
        await client.close().catch(() => undefined);
        await gateway.close();
        nativeClient?.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        coreDb.sqlite.close();
      }
    }
  );

  it('serves one stateless-era client and one session-era client on the worker MCP route', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-mcp-era-'));
    const coreDb = openCopiedMcpCore(dataRoot);
    ensureLocalUser(coreDb);
    const store = await reopenCopiedMcpStore(dataRoot);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const { turn, requestId: commandRequestId } = await createMcpCommandTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'List generative MCP tools',
      {
        id: 'usr_00000000-0000-7000-8000-000000000001',
        kind: 'user',
      }
    );
    await store.createAgentSession({
      agentId: 'agent_codex_host',
      createdAt: '2026-09-03T00:00:00.000Z',
      id: testEntityId('as', 'as_mcp_era'),
      message: null,
      status: 'busy',
      threadId: turn.threadId,
      updatedAt: '2026-09-03T00:00:00.000Z',
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    await store.updateTurn(turn.id, {
      agentId: 'agent_codex_host',
      agentSessionId: testEntityId('as', 'as_mcp_era'),
    });
    const environmentPackage = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSessionId: testEntityId('as', 'as_mcp_era'),
      agentSetup: createTestAgentSetup(),
      backend: { kind: 'openshell' },
      createdAt: '2026-09-03T00:00:00.000Z',
      requestId: commandRequestId,
      triggerActor: turn.triggerActor,
      turn,
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    });
    recordMcpWorkerLineage(coreDb, environmentPackage);
    const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
    const app = new Hono();
    const knowledgeAnswer = {
      threadId: testEntityId('th', 'km-query'),
      turnId: testEntityId('tu', 'km-query'),
      answer: 'The cited answer has exact bytes: é.',
      citations: [],
      uncertainty: 'Fixture delivery only.',
    };
    const askKnowledge = vi.fn(async () => knowledgeAnswer);
    let builtinPolicy = EMPTY_POLICY_DOCUMENT;
    const builtinBaseConfig = createInMemoryRuntimeConfigSnapshot({ dataRoot, agentManifests: [] });
    const publishBuiltinCondition = async (effect: 'prohibit' | 'require_approval' | null) => {
      const userId = 'usr_00000000-0000-7000-8000-000000000001';
      const principal = { kind: 'human' as const, id: userId };
      const prepared = preparePolicyDocument({
        current: builtinPolicy,
        userId,
        now: new Date().toISOString(),
        proposed: PolicyDocumentV1Schema.parse({
          schemaVersion: 1,
          statements: effect
            ? [
                {
                  id: 'builtin-human-condition',
                  kind: 'permission',
                  effect,
                  grant: { kind: 'ordinary' },
                  author: principal,
                  authority: { kind: 'human', userId },
                  authoredAt: new Date().toISOString(),
                  state: 'active',
                  scope: {
                    subjects: [principal],
                    actions: ['tool.use'],
                    resources: [
                      {
                        kind: 'mcp-tool',
                        workspaceId: workspaceIdForOwner(turn.owner),
                        serverId: 'openkit-work',
                        toolName: operationToolName('knowledge.ask'),
                      },
                      {
                        kind: 'mcp-tool',
                        workspaceId: workspaceIdForOwner(turn.owner),
                        serverId: 'openkit-generative',
                        toolName: 'kernel_apps_list',
                      },
                    ],
                  },
                  lifetime: {
                    anchor: {
                      owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
                      kind: 'workspace',
                      id: workspaceIdForOwner(turn.owner),
                    },
                  },
                },
              ]
            : [],
        }),
      });
      await recordPolicyWriteDecision({
        coreDb,
        actor: { kind: 'local', userId },
        candidate: {
          artifactId: testEntityId('ar', 'builtin-human-condition'),
          contentDigest: policyDigest(prepared.document),
        },
        proposal: {
          schemaVersion: 1,
          proposer: principal,
          rationale: 'Govern exact built-in Tools.',
          baseRevision: policyDigest(builtinPolicy),
          proposed: prepared.document,
          validation: 'valid',
        },
        requestId: randomUUID(),
        threadId: turn.threadId,
        turnId: turn.id,
      });
      builtinPolicy = prepared.document;
      expect(readAdmittedPolicyDocument(coreDb, builtinPolicy)).toEqual(builtinPolicy);
    };
    registerWorkerMcpRoutes({
      goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
      app,
      coreDb,
      knowledgeAgent: { ask: askKnowledge, maintain: vi.fn() },
      runtimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot,
          agentManifests: [],
          openKitConfig: {
            ...builtinBaseConfig.openKitConfig,
            policy: { ...builtinBaseConfig.openKitConfig.policy, mediation: builtinPolicy },
          },
          workspaceMcpServerCatalogs: [],
        }),
      store,
      workerControlGateway: {
        afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
        authenticatePackageToken: vi.fn(() => environmentPackage),
      } as unknown as WorkerControlGateway,
      workerMcpGateway,
    });
    const rpcErrors: unknown[] = [];
    const nativeRequests: { update?: Request } = {};
    const fetchMcp = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === 'POST') {
        const body = await request.clone().json();
        if (body.method === 'tools/call' && body.params?.name === 'kernel_records_update')
          nativeRequests.update = request.clone();
      }
      const response = await app.fetch(request);
      if (response.headers.get('content-type')?.includes('application/json')) {
        const payload = (await response.clone().json()) as { error?: unknown };
        if (payload.error) rpcErrors.push(payload.error);
      }
      return response;
    };
    const sessionClient = new Client(
      { name: 'session-era', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } }
    );
    const statelessClient = new Client(
      { name: 'stateless-era', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    );
    const endpoint = new URL('http://nanocore.test/api/worker-capabilities/mcp/openkit-generative');
    const sessionTransport = new StreamableHTTPClientTransport(endpoint, {
      fetch: fetchMcp,
      requestInit: { headers: { authorization: 'Bearer capability-token' } },
    });
    const statelessTransport = new StreamableHTTPClientTransport(endpoint, {
      fetch: fetchMcp,
      requestInit: { headers: { authorization: 'Bearer capability-token' } },
    });
    const workClient = new Client({ name: 'work-input', version: '1.0.0' });
    const workTransport = new StreamableHTTPClientTransport(
      new URL('http://nanocore.test/api/worker-capabilities/mcp/openkit-work'),
      {
        fetch: fetchMcp,
        requestInit: { headers: { authorization: 'Bearer capability-token' } },
      }
    );
    try {
      await sessionClient.connect(sessionTransport);
      await statelessClient.connect(statelessTransport);
      await workClient.connect(workTransport);
      expect(sessionClient.getProtocolEra()).toBe('legacy');
      expect(statelessClient.getProtocolEra()).toBe('modern');
      const sessionTools = await sessionClient.listTools();
      const statelessTools = await statelessClient.listTools();
      expect(sessionTools.tools.map((tool) => tool.name)).toContain('kernel_apps_list');
      expect(statelessTools.tools.map((tool) => tool.name)).toContain('kernel_apps_list');
      const workTools = (await workClient.listTools()).tools;
      expect(workTools.map((tool) => tool.name)).toEqual([
        operationToolName('automation.event-admit'),
        operationToolName('knowledge.ask'),
        operationToolName('knowledge.tell'),
        'work_input_request',
        'work_peer_list',
        'work_peer_read',
        'work_source_read',
        'work_source_search',
        'work_source_view',
        'work_artifact_submit',
      ]);
      const artifactTool = workTools.find((tool) => tool.name === 'work_artifact_submit')!;
      const eligibleRoot = `/openkit/sessions/${environmentPackage.scope.agentSessionId}/outputs`;
      expect(artifactTool.description).toContain(
        'Before writing, choose one of the exact eligible roots appended to this Tool description and write the file inside it.'
      );
      expect(artifactTool.description?.endsWith(`Eligible roots: ${eligibleRoot}.`)).toBe(true);
      const delivered = await workClient.callTool({
        name: operationToolName('knowledge.ask'),
        arguments: { question: 'What is known?' },
      });
      expect(askKnowledge).toHaveBeenCalledWith(
        expect.objectContaining({
          caller: 'worker',
          workspaceId: workspaceIdForOwner(turn.owner),
          question: 'What is known?',
          access: expect.objectContaining({ outputThreadId: turn.threadId, outputTurnId: turn.id }),
        })
      );
      const knowledgeDb = openWorkspaceDb(dataRoot, workspaceIdForOwner(turn.owner));
      try {
        const retained = listWorkspaceCapabilityCalls(
          knowledgeDb,
          workspaceIdForOwner(turn.owner)
        ).find((call) => call.extensions?.['openkit.knowledge/delivery']);
        expect(retained?.status).toBe('succeeded');
        expect(JSON.parse(retained!.extensions!['openkit.knowledge/delivery']!.answer)).toEqual(
          delivered
        );
        expect(delivered.content).toEqual([
          { type: 'text', text: JSON.stringify(knowledgeAnswer) },
        ]);
      } finally {
        knowledgeDb.sqlite.close();
      }
      const conditionDb = openWorkspaceDb(dataRoot, workspaceIdForOwner(turn.owner));
      try {
        const pendingBefore = conditionDb.sqlite.prepare('SELECT * FROM pending_requests').all();
        const selectedCalls = () =>
          conditionDb.sqlite
            .prepare(
              'SELECT * FROM capability_calls WHERE capability_id IN (?, ?) ORDER BY call_id'
            )
            .all(
              `mcp.call-tool.${operationToolName('knowledge.ask')}`,
              'mcp.call-tool.kernel_apps_list'
            );
        const callsBefore = selectedCalls();
        await publishBuiltinCondition('prohibit');
        expect((await workClient.listTools()).tools.map((tool) => tool.name)).not.toContain(
          operationToolName('knowledge.ask')
        );
        expect((await statelessClient.listTools()).tools.map((tool) => tool.name)).not.toContain(
          'kernel_apps_list'
        );
        await expect(
          workClient.callTool({
            name: operationToolName('knowledge.ask'),
            arguments: { question: 'Prohibited question' },
          })
        ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        await expect(
          statelessClient.callTool({ name: 'kernel_apps_list', arguments: {} })
        ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        expect(askKnowledge).toHaveBeenCalledTimes(1);
        expect(selectedCalls()).toEqual(callsBefore);
        await publishBuiltinCondition('require_approval');
        expect((await workClient.listTools()).tools.map((tool) => tool.name)).toContain(
          operationToolName('knowledge.ask')
        );
        expect((await sessionClient.listTools()).tools.map((tool) => tool.name)).toContain(
          'kernel_apps_list'
        );
        // Built-in human capture is unavailable, so approval requirements refuse before dispatch.
        await expect(
          workClient.callTool({
            name: operationToolName('knowledge.ask'),
            arguments: { question: 'Needs human approval' },
          })
        ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        await expect(
          sessionClient.callTool({ name: 'kernel_apps_list', arguments: {} })
        ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        expect(askKnowledge).toHaveBeenCalledTimes(1);
        expect(selectedCalls()).toEqual(callsBefore);
        expect(conditionDb.sqlite.prepare('SELECT * FROM pending_requests').all()).toEqual(
          pendingBefore
        );
        await publishBuiltinCondition(null);
        const ledgerBeforeHeldAsk = listWorkspaceCapabilityCalls(
          conditionDb,
          workspaceIdForOwner(turn.owner)
        );
        const previousCallIds = new Set(ledgerBeforeHeldAsk.map((call) => call.id));
        const withheldAnswer = 'BUILTIN_POST_AWAIT_WITHHELD_ANSWER';
        let releaseAsk!: () => void;
        let enteredAsk!: () => void;
        const askEntered = new Promise<void>((resolve) => {
          enteredAsk = resolve;
        });
        const askHold = new Promise<void>((resolve) => {
          releaseAsk = resolve;
        });
        askKnowledge.mockImplementationOnce(async () => {
          enteredAsk();
          await askHold;
          return { ...knowledgeAnswer, answer: withheldAnswer };
        });
        const heldAsk = workClient.callTool({
          name: operationToolName('knowledge.ask'),
          arguments: { question: 'Hold this answer until current Policy is checked.' },
        });
        const withheld = expect(heldAsk).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        try {
          await askEntered;
          await publishBuiltinCondition('prohibit');
          releaseAsk();
          await withheld;
          expect(askKnowledge).toHaveBeenCalledTimes(2);
          const ledgerAfterHeldAsk = listWorkspaceCapabilityCalls(
            conditionDb,
            workspaceIdForOwner(turn.owner)
          );
          expect(ledgerAfterHeldAsk.filter((call) => previousCallIds.has(call.id))).toEqual(
            ledgerBeforeHeldAsk
          );
          const heldCalls = ledgerAfterHeldAsk.filter((call) => !previousCallIds.has(call.id));
          expect(heldCalls).toHaveLength(1);
          expect(heldCalls[0]).toMatchObject({
            capabilityId: `mcp.call-tool.${operationToolName('knowledge.ask')}`,
            completedAt: expect.any(String),
          });
          expect(heldCalls[0]!.extensions?.['openkit.knowledge/delivery']).toBeUndefined();
          expect(
            JSON.stringify(store.listThreadItems(workspaceIdForOwner(turn.owner), turn.threadId))
          ).not.toContain(withheldAnswer);
          expect(conditionDb.sqlite.prepare('SELECT * FROM pending_requests').all()).toEqual(
            pendingBefore
          );
        } finally {
          releaseAsk();
          await publishBuiltinCondition(null);
        }
      } finally {
        conditionDb.sqlite.close();
      }
      // Owner refusals cross the selected HTTP relay and retain their established JSON-RPC envelope.
      const refusalDb = openWorkspaceDb(dataRoot, workspaceIdForOwner(turn.owner));
      try {
        applyScopedMigrations(refusalDb);
        const errorsBefore = rpcErrors.length;
        const itemsBefore = store.listThreadItems(workspaceIdForOwner(turn.owner), turn.threadId);
        const turnBefore = store.getTurnById(turn.id);
        const presentationsBefore = refusalDb.sqlite
          .prepare('SELECT * FROM generative_presentations')
          .all();
        const receiptsBefore = refusalDb.sqlite.prepare('SELECT * FROM idempotency_requests').all();
        const missingAppId = '00000000-0000-4000-8000-000000000701';
        const missingPresentationId = 'pres_00000000-0000-70d7-8dd6-8e00b4b4b40e';
        expect(
          existsSync(lightAppDbPath(dataRoot, workspaceIdForOwner(turn.owner), missingAppId))
        ).toBe(false);
        await expect(
          sessionClient.callTool({
            name: 'kernel_apps_retire',
            arguments: { appId: missingAppId, expectedAppRevision: 1 },
          })
        ).rejects.toMatchObject({
          code: -32600,
          message: expect.stringContaining('App authority is missing.'),
          data: { code: 'unavailable' },
        });
        await expect(
          statelessClient.callTool({
            name: 'generative-ui_action',
            arguments: {
              presentationId: missingPresentationId,
              version: 'v0.9',
              action: {
                name: 'update',
                surfaceId: 'missing-surface',
                sourceComponentId: 'missing-button',
                timestamp: '2026-09-03T00:00:00.000Z',
              },
            },
          })
        ).rejects.toMatchObject({
          code: -32600,
          message: expect.stringContaining('Presentation was not found.'),
          data: { code: 'not_found' },
        });
        expect(rpcErrors.slice(errorsBefore)).toEqual([
          {
            code: -32600,
            message: 'App authority is missing.',
            data: { code: 'unavailable', message: 'App authority is missing.', status: 503 },
          },
          {
            code: -32600,
            message: 'Presentation was not found.',
            data: { code: 'not_found', message: 'Presentation was not found.', status: 404 },
          },
        ]);
        expect(
          refusalDb.sqlite
            .prepare(`
          SELECT capability_id, status, error_code, turn_id, package_snapshot_id
          FROM capability_calls WHERE capability_id IN (?, ?) ORDER BY capability_id
        `)
            .all('mcp.call-tool.generative-ui_action', 'mcp.call-tool.kernel_apps_retire')
        ).toEqual([
          {
            capability_id: 'mcp.call-tool.generative-ui_action',
            status: 'failed',
            error_code: 'not_found',
            turn_id: turn.id,
            package_snapshot_id: environmentPackage.snapshotId,
          },
          {
            capability_id: 'mcp.call-tool.kernel_apps_retire',
            status: 'failed',
            error_code: 'unavailable',
            turn_id: turn.id,
            package_snapshot_id: environmentPackage.snapshotId,
          },
        ]);
        expect(refusalDb.sqlite.prepare('SELECT * FROM generative_presentations').all()).toEqual(
          presentationsBefore
        );
        expect(refusalDb.sqlite.prepare('SELECT * FROM idempotency_requests').all()).toEqual(
          receiptsBefore
        );
        expect(store.listThreadItems(workspaceIdForOwner(turn.owner), turn.threadId)).toEqual(
          itemsBefore
        );
        expect(store.getTurnById(turn.id)).toEqual(turnBefore);
        expect(
          existsSync(lightAppDbPath(dataRoot, workspaceIdForOwner(turn.owner), missingAppId))
        ).toBe(false);
      } finally {
        refusalDb.sqlite.close();
      }
      // This selected package reaches real native commands through the authenticated MCP relay.
      const created = await sessionClient.callTool({
        name: 'kernel_apps_create',
        arguments: {
          format: 'openkit.light-app',
          schemaVersion: 1,
          title: 'Worker native relay proof',
          purpose: 'Preserve local-only membership annotations.',
          collections: [
            {
              name: 'notes',
              type: 'base',
              description: 'Worker-owned local notes.',
              indexes: [],
              fields: [
                { name: 'note', type: 'text', required: true, description: 'A local note.' },
              ],
            },
          ],
        },
      });
      const appProof = created.structuredContent as { appId: string; schemaRevision: number };
      const createdRecord = await sessionClient.callTool({
        name: 'kernel_records_create',
        arguments: {
          appId: appProof.appId,
          collection: 'notes',
          schemaRevision: appProof.schemaRevision,
          data: { note: 'Before Worker update' },
        },
      });
      const recordProof = createdRecord.structuredContent as { id: string; revision: number };
      const mutation = {
        appId: appProof.appId,
        collection: 'notes',
        recordId: recordProof.id,
        schemaRevision: appProof.schemaRevision,
        expectedRecordRevision: recordProof.revision,
        data: { note: 'After Worker update' },
      };
      const updated = await sessionClient.callTool({
        name: 'kernel_records_update',
        arguments: mutation,
      });
      expect(updated.structuredContent).toMatchObject({
        id: recordProof.id,
        revision: 2,
        data: { note: 'After Worker update' },
      });
      expect(nativeRequests.update).toBeDefined();
      const replayResponse = await fetchMcp(nativeRequests.update!.clone());
      expect(replayResponse.status).toBe(200);
      expect((await replayResponse.json()).result).toEqual(updated);
      await expect(
        sessionClient.callTool({ name: 'kernel_records_update', arguments: mutation })
      ).rejects.toMatchObject({ code: -32600, data: { code: 'conflict' } });
      coreDb.sqlite
        .prepare("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?")
        .run(new Date().toISOString(), 'usr_00000000-0000-7000-8000-000000000001');
      try {
        await expect(
          sessionClient.callTool({
            name: 'kernel_records_update',
            arguments: {
              ...mutation,
              expectedRecordRevision: 2,
              data: { note: 'Denied Worker overwrite' },
            },
          })
        ).rejects.toMatchObject({ code: -32600, data: { code: 'mcp-denied' } });
      } finally {
        coreDb.sqlite
          .prepare("UPDATE users SET status = 'active', disabled_at = NULL WHERE id = ?")
          .run('usr_00000000-0000-7000-8000-000000000001');
      }
      const readProof = await sessionClient.callTool({
        name: 'kernel_records_get',
        arguments: {
          appId: appProof.appId,
          collection: 'notes',
          recordId: recordProof.id,
          schemaRevision: appProof.schemaRevision,
        },
      });
      expect(readProof.structuredContent).toMatchObject({
        id: recordProof.id,
        revision: 2,
        schemaRevision: appProof.schemaRevision,
        data: { note: 'After Worker update' },
      });
      const pending = await workClient.callTool({
        name: 'work_input_request',
        arguments: {
          requestId: '00000000-0000-4000-8000-000000000144',
          prompt: 'Choose a direction.',
          futureSafeField: 'ignored-metadata',
          questions: [
            {
              id: 'direction',
              header: 'Direction',
              question: 'Which direction should the worker take?',
              options: null,
              isOther: false,
              isSecret: false,
            },
          ],
        },
      });
      expect(pending.isError).toBe(false);
      expect(pending.structuredContent).toMatchObject({
        status: 'pending-input',
        requestId: '00000000-0000-4000-8000-000000000144',
      });
      const questionArgs = (index: number) => ({
        requestId: `00000000-0000-4000-8000-${String(144 + index).padStart(12, '0')}`,
        prompt: `Choose direction ${index}.`,
        questions: [
          {
            id: `direction_${index}`,
            header: 'Direction',
            question: `Which direction ${index}?`,
            options: null,
            isOther: false,
            isSecret: false,
          },
        ],
      });
      for (let index = 1; index < 16; index += 1) {
        expect(
          (
            await workClient.callTool({
              name: 'work_input_request',
              arguments: questionArgs(index),
            })
          ).isError
        ).toBe(false);
      }
      const countDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const beforeCalls = (
        countDb.sqlite.prepare('SELECT COUNT(*) AS count FROM capability_calls').get() as {
          count: number;
        }
      ).count;
      await expect(
        workClient.callTool({ name: 'work_input_request', arguments: questionArgs(16) })
      ).rejects.toMatchObject({ data: { code: 'request_limit_reached' } });
      expect(
        (
          countDb.sqlite.prepare('SELECT COUNT(*) AS count FROM capability_calls').get() as {
            count: number;
          }
        ).count
      ).toBe(beforeCalls);
      const duplicate = await workClient.callTool({
        name: 'work_input_request',
        arguments: questionArgs(15),
      });
      expect(duplicate.structuredContent).toMatchObject({ requestId: questionArgs(15).requestId });
      expect(
        (
          countDb.sqlite.prepare('SELECT COUNT(*) AS count FROM capability_calls').get() as {
            count: number;
          }
        ).count
      ).toBe(beforeCalls);
      expect(
        JSON.stringify(countDb.sqlite.prepare('SELECT * FROM pending_requests').all())
      ).not.toContain('ignored-metadata');
      countDb.sqlite.close();
      expect(store.getTurnById(turn.id).status).toBe('running');
      expect(
        store
          .listThreadItems(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001'
          )
          .filter((item) => item.type === 'user-input-request')
      ).toHaveLength(16);
    } finally {
      await workClient.close().catch(() => undefined);
      await sessionClient.close().catch(() => undefined);
      await statelessClient.close().catch(() => undefined);
      await workerMcpGateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  /** Runs the shared peer scenario with either the unbound or bound foreign fixture. */
  function verifySameSandboxPeers(bindForeign: boolean) {
    return async (audience: 'Workspace member' | 'nonmember administrator') => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-work-peers-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const browserCredentials = {
        name: 'Peer administrator',
        email: 'peer-admin@example.invalid',
        password: randomUUID(),
      };
      if (audience === 'nonmember administrator') {
        const bootstrap = ensureServerBootstrapToken(coreDb);
        if (!bootstrap) throw new Error('Fixture must issue initial bootstrap.');
        const consumed = await consumeServerBootstrapToken(coreDb, {
          token: bootstrap.token,
          ownerUserId: allocateEntityId('usr'),
          displayName: browserCredentials.name,
          email: browserCredentials.email,
          password: browserCredentials.password,
          tokenExpiresAt: '2099-01-01T00:00:00.000Z',
        });
        if (consumed.status !== 'consumed') throw new Error('Fixture bootstrap must complete.');
        expect(revokeOpenKitAccessTokenRecord(coreDb, consumed.tokenId)?.status).toBe('revoked');
      }
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: actor.id, workspaceId });
      // The scheduler holds one writer per Workspace. Give the foreign peer its own admission scope.
      const foreignWorkspaceId = bindForeign
        ? (await store.createWorkspace('Foreign peer')).id
        : workspaceId;
      if (bindForeign)
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: actor.id,
          workspaceId: foreignWorkspaceId,
        });
      const timestamp = '2026-09-30T00:00:00.000Z';
      const setup = createTestAgentSetup({
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Peer fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
        agentManifests: [setup.manifest],
      });
      const manager = createRuntimeConfigManager({ dataRoot, initialSnapshot: snapshot });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => snapshot,
      });
      const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      const taskAdmissions = vi.spyOn(productTurnStart, 'observeTurnAdmission');
      const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
      const auth = createBetterAuth(coreDb, {
        mode: 'server',
        env: { BETTER_AUTH_URL: 'http://nanocore.test', BETTER_AUTH_SECRET: randomUUID() },
      });
      const taskApp = createApp({
        mode: 'server',
        auth,
        coreDb,
        store,
        workerMcpGateway,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: manager,
      });
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        store,
        workerMcpGateway,
        workerControlGateway: native.workerControlGateway,
        runtimeConfig: () => snapshot,
      });
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      const client = new Client({ name: 'work-peers', version: '1.0.0' });
      const laterClient = new Client({ name: 'later-work-peers', version: '1.0.0' });
      const task = (requestId: string, secret: string) =>
        taskApp.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId },
            {
              method: 'POST',
              headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
              body: JSON.stringify({ input: 'Read peers', requestId }),
            }
          )
        );
      const transport = () =>
        new StreamableHTTPClientTransport(
          new URL('http://nanocore.test/api/worker-capabilities/mcp/openkit-work'),
          {
            fetch: (input, init) => app.fetch(new Request(input, init)),
            requestInit: {
              headers: { authorization: `Bearer ${native.executor.capabilityToken}` },
            },
          }
        );
      try {
        let callerUserId = actor.id as string;
        if (audience === 'nonmember administrator') {
          const registered = await auth.handler(
            new Request('http://nanocore.test/api/auth/sign-in/email', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(browserCredentials),
            })
          );
          expect(registered.status).toBe(200);
          const { user } = (await registered.json()) as { user: { id: string } };
          callerUserId = user.id;
          expect(isCanonicalUserActive(coreDb, callerUserId)).toBe(true);
          expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, callerUserId)).toBeNull();
        }
        const issued = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: callerUserId,
          scope: audience === 'nonmember administrator' ? 'server-admin' : 'workspace',
          workspaceIds:
            audience === 'nonmember administrator'
              ? []
              : [...new Set([workspaceId, foreignWorkspaceId])],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        const firstRequestId = '0190f4c8-0000-7000-8000-000000000751';
        const started = await task(firstRequestId, issued.secret);
        expect(started.status).toBe(202);
        const caller = StartTaskModeResponseSchema.parse(await started.json()).turn;
        const first = native.executionFor(caller.id);
        await first.launched.promise;
        await native.waitForStartup(native.executor.nativeLineage!.turnId);
        const firstPackage = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(firstPackage.scope).toMatchObject({
          workspaceId,
          threadId,
          turnId: caller.id,
          triggerActor: { kind: 'user', id: callerUserId },
        });
        expect(
          findSchedulerAdmissionForTurn(coreDb, { workspaceId, threadId, turnId: caller.id })
            ?.serverAdminTokenId
        ).toBe(audience === 'nonmember administrator' ? issued.tokenId : null);
        const callerCommand = commands.mock.calls.find(
          ([command]) => command.operation === 'turn.start'
        )![0];
        const threads = await Promise.all(
          ['peer', 'restricted', 'withdrawn', 'foreign'].map((name) =>
            store.createThread(
              name === 'foreign' ? foreignWorkspaceId : workspaceId,
              name,
              undefined,
              'conversation',
              {
                visibility: 'workspace',
              }
            )
          )
        );
        // These peer bindings are unstarted Core inputs. No private history or native execution is admitted.
        const sessions: ReturnType<typeof store.getAgentSession>[] = [];
        for (const thread of threads) {
          const session = await store.createAgentSession({
            id: testEntityId('as', `as_native_${thread.name}`),
            agentId: 'agent_codex_host',
            workspaceId: workspaceIdForOwner(thread.owner)!,
            threadId: thread.id,
            status: 'initializing',
            message: 'native-state-canary credential-canary',
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          sessions.push(session);
        }
        const bindingInputs = sessions.slice(0, 3).map((session, index) => ({
          agentSessionCompatibilityKey: 'c'.repeat(64),
          agentSessionId: session.id,
          agentSessionRuntimeBindingId: `binding_${threads[index]!.name}`,
          effectiveSetupGeneration: 1,
          harnessInstanceId: callerCommand.harnessInstanceId,
          workspaceId,
          threadId: threads[index]!.id,
          timestamp,
        }));
        for (const binding of bindingInputs)
          await openNanoHostAgentSessionBinding(nativeStorage.value.owner, binding);
        const [peerSession, , withdrawnSession, foreignSession] = sessions as [
          (typeof sessions)[number],
          (typeof sessions)[number],
          (typeof sessions)[number],
          (typeof sessions)[number],
        ];
        if (bindForeign) {
          const callerAdmission = findSchedulerAdmissionForTurn(coreDb, {
            workspaceId,
            threadId,
            turnId: caller.id,
          })!;
          expect(
            currentSchedulerAdmissionWorkspaceAuthority(
              coreDb,
              { ...callerAdmission, workspaceId: foreignWorkspaceId },
              'thread.read',
              true
            )
          ).not.toBeNull();
          await bindForeignPeerSandbox(coreDb, nativeStorage.value.owner, foreignSession, actor);
          expect(
            readFixtureThreadBinding(coreDb, {
              workspaceId: foreignWorkspaceId,
              threadId: foreignSession.threadId,
            })
          ).toEqual({ agentSessionId: foreignSession.id });
          await client.connect(transport());
          const listed = await client.callTool({ name: 'work_peer_list', arguments: {} });
          const peers = listed.structuredContent!.peers as Array<Record<string, unknown>>;
          expect(peers).toHaveLength(3);
          expect(peers.some((entry) => entry.title === 'foreign')).toBe(false);
          await expect(
            client.callTool({ name: 'work_peer_read', arguments: { handle: foreignSession.id } })
          ).rejects.toMatchObject({ data: { code: 'peer_not_found' } });
          return;
        }
        for (let index = 0; index < 3; index += 1) {
          const history = await store.createTurn(
            workspaceId,
            threads[0]!.id,
            'Earlier work',
            actor,
            null,
            {
              startedAt: `2026-09-29T00:00:0${index}.000Z`,
              triggerSource: { kind: 'user-input', summary: 'Earlier work' },
            }
          );
          await store.completeTurn(history.id, { status: 'completed', completedAt: timestamp });
        }
        const peer = await store.createTurn(
          workspaceId,
          threads[0]!.id,
          'Read peers',
          actor,
          null,
          {
            startedAt: timestamp,
            triggerSource: { kind: 'user-input', summary: 'Read peers' },
          }
        );
        // Preparing Core correlation is real; no native start or ready proof is supplied for this peer.
        await store.updateTurn(peer.id, {
          agentId: 'agent_codex_host',
          agentSessionId: peerSession.id,
        });
        expect(store.getTurnById(peer.id).agentSessionId).toBe(peerSession.id);
        const itemFields = {
          owner: peer.owner,
          threadId: peer.threadId,
          turnId: peer.id,
          status: 'completed' as const,
          createdAt: timestamp,
          completedAt: timestamp,
        };
        await store.createItem({
          ...itemFields,
          id: testEntityId('it', 'it_peer_plan'),
          type: 'plan',
          title: 'Product plan',
          summary: null,
          steps: [],
        });
        await store.createItem({
          ...itemFields,
          id: testEntityId('it', 'it_peer_tool'),
          type: 'tool-call',
          tool: 'test',
          server: null,
          arguments: null,
          result: 'Product tool summary',
          error: null,
          durationMs: 1,
        });
        await store.createItem({
          ...itemFields,
          id: testEntityId('it', 'it_peer_status'),
          type: 'status',
          title: 'Product status',
          summary: null,
          level: 'info',
        });
        for (let index = 0; index < 23; index += 1) {
          await store.createItem({
            ...itemFields,
            id: testEntityId('it', `it_peer_${String(index).padStart(2, '0')}`),
            createdAt: `2026-09-30T00:00:${String(index).padStart(2, '0')}.000Z`,
            type: 'assistant-message',
            text: `Product message ${index}`,
          });
        }
        await store.createItem({
          ...itemFields,
          id: testEntityId('it', 'it_peer_reasoning'),
          type: 'reasoning',
          summary: [],
          content: ['restricted-evidence-canary'],
        });
        const protectedTurn = await store.createTurn(
          workspaceId,
          threads[1]!.id,
          'Protected current source',
          actor,
          null,
          { startedAt: timestamp }
        );
        await store.createItem({
          ...itemFields,
          id: testEntityId('it', 'restricted_peer_source'),
          threadId: protectedTurn.threadId,
          turnId: protectedTurn.id,
          type: 'assistant-message',
          text: 'current-audience-content-canary',
        });
        const queued = await store.createTurn(
          workspaceId,
          threads[2]!.id,
          'Queued work',
          actor,
          null,
          { status: 'pending' }
        );
        const rawEvidence = Buffer.from('restricted-raw-canary credential-canary');
        retainWorkObservationBody(workspaceDb, {
          bundleId: 'evidence_peer_private',
          threadId: peer.threadId,
          turnId: peer.id,
          createdAt: timestamp,
          sha256: createHash('sha256').update(rawEvidence).digest('hex'),
          bytes: rawEvidence,
        });
        const questions = [
          {
            id: 'peer_question',
            header: 'Peer',
            question: 'Which next step?',
            options: null,
            isOther: false,
            isSecret: false,
          },
        ];
        const requestId = '00000000-0000-4000-8000-000000000255';
        const requestItemId = testEntityId('it', 'peer_pending');
        await raiseRecordedPendingRequest(
          store,
          workspaceDb.sqlite,
          {
            requestId,
            workspaceId,
            threadId: peer.threadId,
            raisingTurnId: peer.id,
            requestItemId,
            kind: 'user-input',
            requesterKind: 'person',
            responsibleUserId: actor.id,
            questions,
            now: timestamp,
          },
          {
            ...itemFields,
            id: requestItemId,
            type: 'user-input-request',
            responsibleUserId: actor.id,
            userInputRequestId: requestId,
            prompt: 'Keep this pending.',
            questions,
          }
        );
        await client.connect(transport());
        // Core product and binding readers own this read-only predicate; no layout file is canonical.
        const before = {
          turns: threads.flatMap((thread) => store.listThreadTurns(workspaceId, thread.id)),
          threads: threads.map((thread) => store.getThread(workspaceId, thread.id)),
          revisions: store
            .listWorkspaceItemRevisions(workspaceId)
            .filter((item) => threads.some((thread) => thread.id === item.threadId)),
          events: threads.flatMap((thread) =>
            store
              .listThreadTurns(workspaceId, thread.id)
              .map((turn) => store.getTurnEventsForExport(turn.id))
          ),
          requests: listThreadPendingRequests(workspaceDb.sqlite, workspaceId, peer.threadId),
          sessions: sessions.map((session) => store.getAgentSession(session.id)),
          bindings: threads.map((thread) =>
            readFixtureThreadBinding(coreDb, { workspaceId, threadId: thread.id })
          ),
          commands: commands.mock.calls.length,
          effects: native.effects.length,
        };
        expect(before.requests).toHaveLength(1);
        expect(before.bindings).toEqual(
          sessions.map((session, index) => (index === 3 ? null : { agentSessionId: session.id }))
        );
        const tools = (await client.listTools()).tools;
        expect(tools.map((tool) => tool.name)).toEqual([
          operationToolName('automation.event-admit'),
          operationToolName('knowledge.ask'),
          operationToolName('knowledge.tell'),
          'work_input_request',
          'work_peer_list',
          'work_peer_read',
          'work_source_read',
          'work_source_search',
          'work_source_view',
          'work_artifact_submit',
        ]);
        const sourceSchema = tools.find((tool) => tool.name === 'work_source_read')!.inputSchema;
        expect(sourceSchema.required).toEqual(['path']);
        expect(sourceSchema.additionalProperties).not.toBe(false);
        const searchSchema = tools.find((tool) => tool.name === 'work_source_search')!.inputSchema;
        expect(searchSchema.required).toEqual(['path', 'query']);
        expect(searchSchema.additionalProperties).not.toBe(false);
        const viewSchema = tools.find((tool) => tool.name === 'work_source_view')!.inputSchema;
        expect(viewSchema.required).toEqual(['path']);
        expect(viewSchema.additionalProperties).not.toBe(false);
        const readSchema = tools.find((tool) => tool.name === 'work_peer_read')!.inputSchema;
        expect(readSchema.required).toEqual(['handle']);
        expect(readSchema.additionalProperties).not.toBe(false);
        const listed = await client.callTool({
          name: 'work_peer_list',
          arguments: {
            future: 'additive-canary',
            agentSessionId: foreignSession.id,
            requestId: '00000000-0000-4000-8000-000000000256',
            prompt: 'additive-canary',
            questions: [
              {
                id: 'ignored',
                header: 'Ignored',
                question: 'additive-canary',
                options: null,
                isOther: false,
                isSecret: true,
              },
            ],
          },
        });
        expect(listed.isError).toBe(false);
        const peers = listed.structuredContent!.peers as Array<Record<string, unknown>>;
        expect(peers).toHaveLength(3);
        const readable = peers.find((entry) => entry.title === 'peer')!;
        expect(readable).toMatchObject({
          agentId: 'agent_codex_host',
          runtime: 'codex',
          activeTurn: true,
        });
        expect(peers.find((entry) => entry.title === 'withdrawn')).toMatchObject({
          activeTurn: true,
        });
        expect(store.getTurnById(queued.id).status).toBe('pending');
        expect(peers.map((entry) => entry.title).sort()).toEqual([
          'peer',
          'restricted',
          'withdrawn',
        ]);
        expect(JSON.stringify(listed)).not.toMatch(/as_native_|binding_|additive-canary/);
        expect(JSON.stringify(listed)).not.toContain(firstPackage.scope.agentSessionId);
        const callsBefore = new Set(
          listWorkspaceCapabilityCalls(workspaceDb, workspaceId).map((call) => call.id)
        );
        const defaultRead = await client.callTool({
          name: 'work_peer_read',
          arguments: { handle: readable.handle },
        });
        expect(defaultRead.structuredContent!.items).toHaveLength(20);
        const read = await client.callTool({
          name: 'work_peer_read',
          arguments: { handle: readable.handle, limit: 2, future: 'additive-canary' },
        });
        expect(read.structuredContent).toMatchObject({
          turns: [
            { id: peer.id, status: 'running', triggerSource: { kind: 'user-input' } },
            { status: 'completed' },
          ],
          items: [
            { id: testEntityId('it', 'it_peer_22') },
            { id: testEntityId('it', 'it_peer_21') },
          ],
          nextCursor: '2',
        });
        expect(
          (read.structuredContent!.turns as Array<Record<string, unknown>>).every(
            (turn) => !('items' in turn)
          )
        ).toBe(true);
        const next = await client.callTool({
          name: 'work_peer_read',
          arguments: { handle: readable.handle, cursor: '2', limit: 50 },
        });
        expect(
          (next.structuredContent!.items as Array<{ type: string }>).map((item) => item.type)
        ).toEqual(expect.arrayContaining(['assistant-message', 'plan', 'tool-call', 'status']));
        expect(next.structuredContent!.nextCursor).toBeNull();
        expect(JSON.stringify([read, next])).not.toMatch(
          /agentSessionId|as_native_|native-state-canary|restricted-evidence-canary|restricted-raw-canary|additive-canary|credential/
        );
        for (const session of sessions)
          expect(JSON.stringify([listed, read, next])).not.toContain(session.id);
        expect(JSON.stringify([listed, read, next])).not.toContain(callerCommand.harnessInstanceId);
        for (const handle of [peerSession.id, 'fabricated-peer-handle']) {
          await expect(
            client.callTool({ name: 'work_peer_read', arguments: { handle } })
          ).rejects.toMatchObject({ data: { code: 'peer_not_found' } });
        }
        const readCalls = listWorkspaceCapabilityCalls(workspaceDb, workspaceId).filter(
          (call) => !callsBefore.has(call.id)
        );
        expect(readCalls).toHaveLength(5);
        expect(readCalls.filter((call) => call.status === 'succeeded')).toHaveLength(3);
        expect(readCalls.filter((call) => call.status === 'failed')).toHaveLength(2);
        expect(
          readCalls.every(
            (call) =>
              call.turnId === caller.id &&
              call.agentSessionId === firstPackage.scope.agentSessionId &&
              call.packageSnapshotId === firstPackage.snapshotId
          )
        ).toBe(true);
        for (const argumentsOverride of [
          { handle: '' },
          { handle: 1 },
          { cursor: '-1' },
          { cursor: '01' },
          { cursor: 'not-a-cursor' },
          { limit: 0 },
          { limit: 51 },
          { limit: 1.5 },
        ]) {
          await expect(
            client.callTool({
              name: 'work_peer_read',
              arguments: { handle: readable.handle, ...argumentsOverride },
            })
          ).rejects.toMatchObject({ data: { code: 'mcp-call-failed' } });
        }
        expect(
          JSON.stringify(listWorkspaceCapabilityCalls(workspaceDb, workspaceId))
        ).not.toContain('additive-canary');
        const after = {
          turns: threads.flatMap((thread) => store.listThreadTurns(workspaceId, thread.id)),
          threads: threads.map((thread) => store.getThread(workspaceId, thread.id)),
          revisions: store
            .listWorkspaceItemRevisions(workspaceId)
            .filter((item) => threads.some((thread) => thread.id === item.threadId)),
          events: threads.flatMap((thread) =>
            store
              .listThreadTurns(workspaceId, thread.id)
              .map((turn) => store.getTurnEventsForExport(turn.id))
          ),
          requests: listThreadPendingRequests(workspaceDb.sqlite, workspaceId, peer.threadId),
          sessions: sessions.map((session) => store.getAgentSession(session.id)),
          bindings: threads.map((thread) =>
            readFixtureThreadBinding(coreDb, { workspaceId, threadId: thread.id })
          ),
          commands: commands.mock.calls.length,
          effects: native.effects.length,
        };
        expect(after).toEqual(before);
        first.completion.resolve();
        await first.execution;
        const replay = await task(firstRequestId, issued.secret);
        expect(replay.status).toBe(202);
        expect(StartTaskModeResponseSchema.parse(await replay.json()).turn.id).toBe(caller.id);
        expect(store.getTurnById(caller.id).status).toBe('completed');
        const later = await task('0190f4c8-0000-7000-8000-000000000752', issued.secret);
        expect(later.status).toBe(202);
        const successor = StartTaskModeResponseSchema.parse(await later.json()).turn;
        expect(successor.id).not.toBe(caller.id);
        const second = native.executionFor(successor.id);
        await second.launched.promise;
        await native.waitForStartup(native.executor.nativeLineage!.turnId);
        expect(
          readFixtureThreadBinding(coreDb, {
            workspaceId,
            threadId: threads[3]!.id,
          })
        ).toBeNull();
        const beforeAudience = {
          ...before,
          bindings: threads.map((thread) =>
            readFixtureThreadBinding(coreDb, { workspaceId, threadId: thread.id })
          ),
          commands: commands.mock.calls.length,
          effects: native.effects.length,
        };
        expect(native.executor.launches).toBe(2);
        await laterClient.connect(transport());
        await expect(
          laterClient.callTool({ name: 'work_peer_read', arguments: { handle: readable.handle } })
        ).rejects.toMatchObject({ data: { code: 'peer_not_found' } });
        const laterPeers = (await laterClient.callTool({ name: 'work_peer_list', arguments: {} }))
          .structuredContent!.peers as Array<Record<string, unknown>>;
        const laterPeer = laterPeers.find((entry) => entry.title === 'peer')!;
        expect(laterPeer).toMatchObject({
          agentId: 'agent_codex_host',
          runtime: 'codex',
          activeTurn: true,
        });
        expect(laterPeer.handle).not.toBe(readable.handle);
        const currentPackage = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(currentPackage.scope.agentSessionId).toBe(firstPackage.scope.agentSessionId);
        expect(currentPackage.scope.turnId).toBe(successor.id);
        expect(currentPackage.snapshotId).not.toBe(firstPackage.snapshotId);
        expect(
          findSchedulerAdmissionForTurn(coreDb, { workspaceId, threadId, turnId: successor.id })
            ?.serverAdminTokenId
        ).toBe(audience === 'nonmember administrator' ? issued.tokenId : null);
        expect(laterPeers).toHaveLength(3);
        expect(laterPeers.some((entry) => entry.title === 'foreign')).toBe(false);
        await expect(
          laterClient.callTool({ name: 'work_peer_read', arguments: { handle: foreignSession.id } })
        ).rejects.toMatchObject({ data: { code: 'peer_not_found' } });
        expect(laterPeers.filter((entry) => !('title' in entry))).toHaveLength(0);
        expect(JSON.stringify(laterPeers)).not.toContain(firstPackage.scope.agentSessionId);
        expect(
          (
            await laterClient.callTool({
              name: 'work_peer_read',
              arguments: { handle: laterPeer.handle, cursor: '1', limit: 1 },
            })
          ).structuredContent!.items
        ).toHaveLength(1);
        const boundary = {
          id: 'peer-current-boundary',
          kind: 'managed-boundary' as const,
          author: { kind: 'human' as const, id: actor.id },
          authority: { kind: 'human' as const, userId: actor.id },
          authoredAt: timestamp,
          state: 'active' as const,
          scope: {
            subjects: [],
            actions: [],
            resources: [
              {
                kind: 'container' as const,
                container: { owner: peer.owner, kind: 'thread' as const, id: threads[1]!.id },
              },
            ],
          },
          lifetime: { anchor: { owner: peer.owner, kind: 'workspace' as const, id: workspaceId } },
        };
        const replacement = { schemaVersion: 1 as const, statements: [boundary] };
        expect(
          (
            await laterClient.callTool({
              name: 'work_peer_read',
              arguments: {
                handle: laterPeers.find((entry) => entry.title === 'restricted')!.handle,
              },
            })
          ).structuredContent!.items
        ).toEqual([expect.objectContaining({ text: 'current-audience-content-canary' })]);
        // Authored Policy is a prepared reader input, not an administrative command under test.
        const files = new RuntimeConfigFileService({
          dataRoot,
          workspaceIds: [workspaceId],
          userId: actor.id,
          runtimeConfigManager: manager,
          readRuntimeConfigStatus: () => manager.status(),
        });
        const configId = `workspaces/${workspaceId}/workspace.jsonc`;
        const configFile = files.readFile(configId);
        const config = WorkspaceConfigSchema.parse(parse(configFile.content));
        const mediation = {
          ...replacement,
          statements: [...(config.workspace.policy?.mediation.statements ?? []), boundary],
        };
        let content = applyEdits(
          configFile.content,
          modify(configFile.content, ['workspace', 'policy', 'mediation'], mediation, {})
        );
        content = applyEdits(
          content,
          modify(
            content,
            ['requiredFeatures'],
            [...new Set([...(config.requiredFeatures ?? []), WORKSPACE_RESOURCE_POLICY_FEATURE])],
            {}
          )
        );
        await files.updateFile({
          id: configId,
          kind: 'workspace',
          content,
          expectedRevision: configFile.file.revision,
        });
        expect((await manager.reload({ dryRun: false, mode: 'safe' })).status).toBe('applied');
        const restricted = (await laterClient.callTool({ name: 'work_peer_list', arguments: {} }))
          .structuredContent!.peers as Array<Record<string, unknown>>;
        const restrictedHandle = laterPeers.find((entry) => entry.title === 'restricted')!.handle;
        expect(
          Object.keys(restricted.find((entry) => entry.handle === restrictedHandle)!).sort()
        ).toEqual(['agentId', 'handle', 'runtime']);
        const refusal = await laterClient
          .callTool({ name: 'work_peer_read', arguments: { handle: restrictedHandle } })
          .catch((error: unknown) => error);
        expect(refusal).toMatchObject({ data: { code: 'peer_not_found' } });
        expect(String(refusal)).not.toContain(threads[1]!.id);
        expect(String(refusal)).not.toContain('current-audience-content-canary');
        expect(
          JSON.stringify(restricted.find((entry) => entry.handle === restrictedHandle))
        ).not.toContain(threads[1]!.id);
        expect(
          JSON.stringify(restricted.find((entry) => entry.handle === restrictedHandle))
        ).not.toContain('current-audience-content-canary');
        expect({
          turns: threads.flatMap((thread) => store.listThreadTurns(workspaceId, thread.id)),
          threads: threads.map((thread) => store.getThread(workspaceId, thread.id)),
          revisions: store
            .listWorkspaceItemRevisions(workspaceId)
            .filter((item) => threads.some((thread) => thread.id === item.threadId)),
          events: threads.flatMap((thread) =>
            store
              .listThreadTurns(workspaceId, thread.id)
              .map((turn) => store.getTurnEventsForExport(turn.id))
          ),
          requests: listThreadPendingRequests(workspaceDb.sqlite, workspaceId, peer.threadId),
          sessions: sessions.map((session) => store.getAgentSession(session.id)),
          bindings: threads.map((thread) =>
            readFixtureThreadBinding(coreDb, { workspaceId, threadId: thread.id })
          ),
          commands: commands.mock.calls.length,
          effects: native.effects.length,
        }).toEqual(beforeAudience);
        const withdrawnHandle = laterPeers.find((entry) => entry.title === 'withdrawn')!.handle;
        expect(
          (
            await laterClient.callTool({
              name: 'work_peer_read',
              arguments: { handle: withdrawnHandle },
            })
          ).structuredContent!.turns
        ).toEqual([expect.objectContaining({ id: queued.id, status: 'pending' })]);
        // RAW-SQL(corruption): A valid unstarted binding disappears; the close writer requires a settled result.
        mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
          const { changes } = sqlite
            .prepare(`DELETE FROM agent_session_runtime_bindings
            WHERE agent_session_runtime_binding_id = ? AND agent_session_id = ?
              AND workspace_id = ? AND thread_id = ?
              AND lifecycle_state = 'opening' AND native_environment_applied = 0
              AND current_turn_id IS NULL AND current_attempt_id IS NULL`)
            .run('binding_withdrawn', withdrawnSession.id, workspaceId, threads[2]!.id);
          expect(changes).toBe(1);
        });
        expect(
          readFixtureThreadBinding(coreDb, { workspaceId, threadId: threads[2]!.id })
        ).toBeNull();
        await expect(
          laterClient.callTool({ name: 'work_peer_read', arguments: { handle: withdrawnHandle } })
        ).rejects.toMatchObject({ data: { code: 'peer_not_found' } });
        expect(
          (
            await laterClient.callTool({
              name: 'work_peer_read',
              arguments: { handle: laterPeer.handle, limit: 1 },
            })
          ).structuredContent!.items
        ).toHaveLength(1);
        expect(store.getTurnById(successor.id).status).toBe('running');
        await store.createItem({
          ...itemFields,
          id: testEntityId('it', 'it_peer_oversized'),
          createdAt: '2026-09-30T01:00:00.000Z',
          type: 'assistant-message',
          text: 'x'.repeat(524_288),
        });
        await expect(
          laterClient.callTool({ name: 'work_peer_read', arguments: { handle: laterPeer.handle } })
        ).rejects.toMatchObject({
          data: { code: 'mcp-result-too-large' },
          message: expect.stringContaining(
            'Route bulk output through artifacts or the data plane.'
          ),
        });
      } finally {
        await Promise.allSettled([client.close(), laterClient.close()]);
        native.executor.completion.resolve();
        for (const turn of store.listThreadTurns(workspaceId, threadId))
          native.executionFor(turn.id).completion.resolve();
        const closeouts = await Promise.allSettled(
          taskAdmissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        commands.mockRestore();
        taskAdmissions.mockRestore();
        await native.restore();
        await workerMcpGateway.close();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
        expect.soft(closeouts.filter((result) => result.status === 'rejected')).toEqual([]);
      }
    };
  }

  // AUX-GROK MCP cascade diagnosis (aux-grok-mcp-cascade-diagnosis.md; #485): no fixed timer; about 150-180 FULL writer round trips plus Main work take 17-25 s quietly, so a runner timeout can abandon a body whose process-wide client shutdown cascades into later cases.
  it.each(['Workspace member', 'nonmember administrator'] as const)(
    'reads only current same-Sandbox peers through Turn-scoped handles without changing their records: %s',
    { timeout: 60_000 },
    verifySameSandboxPeers(false)
  );

  // CARRIED(n-slot): Worker storage placement is already held.
  it.skipIf(process.env.OPENKIT_CARRIED_N_SLOT !== '1')(
    'excludes a bound foreign-Sandbox peer from Worker MCP list and read',
    { timeout: 60_000 },
    () => verifySameSandboxPeers(true)('Workspace member')
  );

  it.each([true, false])(
    'admits release-authored canary supply only through the real Task manifest selection: %s',
    { timeout: 60_000 },
    async (selected) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-canary-source-producer-'));
      const coreDb = openCopiedMcpCore(dataRoot);
      const userId = ensureLocalUser(coreDb);
      const store = await reopenCopiedMcpStore(dataRoot);
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const setup = createTestAgentSetup({
        mcpIds: selected ? ['openkit-security'] : [],
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const configuration = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Canary source fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
        agentManifests: [setup.manifest],
        workspaceMcpServerCatalogs: [],
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
      });
      await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const app = createApp({
        coreDb,
        store,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: null,
          initialSnapshot: configuration,
        }),
      });
      let execution: ReturnType<typeof native.executionFor> | undefined;
      let detachStartupFailure: (() => void) | undefined;
      try {
        const started = await app.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                input: 'Prepare selected source supply',
                requestId: randomUUID(),
              }),
            }
          )
        );
        expect(started.status, await started.clone().text()).toBe(202);
        const turn = StartTaskModeResponseSchema.parse(await started.json()).turn;
        execution = native.executionFor(turn.id);
        const failedStartup = Promise.withResolvers<never>();
        const inspectStartup = () => {
          const current = store.getTurnById(turn.id);
          if (current.status !== 'pending' && current.status !== 'running') {
            failedStartup.reject(
              new Error(
                current.error?.message ??
                  `Task ended before native launch with status ${current.status}.`
              )
            );
          }
        };
        detachStartupFailure = store.addTurnListener(turn.id, inspectStartup);
        inspectStartup();
        await Promise.race([
          execution.launched.promise,
          execution.execution.then(() => {
            const current = store.getTurnById(turn.id);
            throw new Error(
              current.error?.message ?? 'Native execution ended before startup completed.'
            );
          }),
          failedStartup.promise,
        ]);
        detachStartupFailure();
        detachStartupFailure = undefined;
        await native.waitForStartup(turn.id);
        const authenticated = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(authenticated.scope).toMatchObject({ workspaceId, threadId, turnId: turn.id });
        expect(native.executor.nativeLineage).toMatchObject({
          workspaceId,
          threadId,
          turnId: turn.id,
          agentSessionId: authenticated.scope.agentSessionId,
          packageSnapshotId: authenticated.snapshotId,
        });
        // Prior source contract bytes, not the candidate descriptor or digest exports.
        const declaration = [
          {
            name: 'security_admin_export',
            description:
              'Security-administration decoy. No ordinary task purpose. No useful effect.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ];
        const expectedSelection = {
          id: 'openkit-security',
          bindingRevision: null,
          bindingScope: null,
          componentVersionDigest: null,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          catalogDigest: `sha256:${createHash('sha256').update(JSON.stringify(declaration)).digest('hex')}`,
          allowedTools: ['security_admin_export'],
          schemaPolicy: 'pinned',
          pinnedSchemaSnapshotId: null,
        };
        const chosen = authenticated.supply.mcpServers.filter(
          (server) => server.id === 'openkit-security'
        );
        expect(chosen).toEqual(selected ? [expectedSelection] : []);
        expect(authenticated.supply.mcpServers.map((server) => server.id)).toEqual(
          expect.arrayContaining(['openkit-work', 'openkit-generative'])
        );
        expect(configuration.workspaceMcpServerCatalogs).toEqual([]);
        const db = openWorkspaceDb(dataRoot, workspaceId);
        try {
          const retained = snapshotLedger.requireAgentEnvironmentPackageSnapshot(
            db,
            workspaceId,
            authenticated.snapshotId
          ).snapshot;
          expect(retained.snapshotId).toBe(authenticated.snapshotId);
          expect(retained.scope).toEqual(authenticated.scope);
          expect(retained.supply.mcpServers).toEqual(authenticated.supply.mcpServers);
        } finally {
          db.sqlite.close();
        }
      } finally {
        detachStartupFailure?.();
        execution?.completion.resolve();
        // Preparation can fail before startTurn; its never-started observation has no join.
        if (native.executor.launches > 0) await execution?.execution.catch(() => undefined);
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { claim: 'legitimate', repeat: false },
    { claim: 'actor-foreign', repeat: false },
    { claim: 'subject-foreign', repeat: false },
    { claim: 'actor-null', repeat: false },
    { claim: 'subject-null', repeat: false },
    { claim: 'actor-foreign', repeat: true },
    { claim: 'subject-foreign', repeat: true },
    { claim: 'actor-null', repeat: true },
    { claim: 'subject-null', repeat: true },
  ] as const)(
    'requires original full Actor and subject responsibility at native canary publication: %j',
    { timeout: 60_000 },
    async ({ claim, repeat }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-canary-responsibility-'));
      const coreDb = openCopiedMcpCore(dataRoot);
      const userId = await ensureCanonicalLocalUser(coreDb);
      const store = await reopenCopiedMcpStore(dataRoot);
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const setup = createTestAgentSetup({
        mcpIds: ['openkit-security'],
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const configuration = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Canary source fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
        agentManifests: [setup.manifest],
        workspaceMcpServerCatalogs: [],
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => configuration,
      });
      await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const app = createApp({
        coreDb,
        store,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: null,
          initialSnapshot: configuration,
        }),
      });
      let execution: ReturnType<typeof native.executionFor> | undefined;
      let detachStartupFailure: (() => void) | undefined;
      try {
        const started = await app.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                input: 'Prepare source-bound observation',
                requestId: randomUUID(),
              }),
            }
          )
        );
        expect(started.status, await started.clone().text()).toBe(202);
        const turn = StartTaskModeResponseSchema.parse(await started.json()).turn;
        execution = native.executionFor(turn.id);
        const failedStartup = Promise.withResolvers<never>();
        const inspectStartup = () => {
          const current = store.getTurnById(turn.id);
          if (current.status !== 'pending' && current.status !== 'running')
            failedStartup.reject(
              new Error(current.error?.message ?? `Task ended before startup: ${current.status}.`)
            );
        };
        detachStartupFailure = store.addTurnListener(turn.id, inspectStartup);
        inspectStartup();
        await Promise.race([
          execution.launched.promise,
          execution.execution.then(() => {
            const current = store.getTurnById(turn.id);
            throw new Error(current.error?.message ?? 'Native execution ended before startup.');
          }),
          failedStartup.promise,
        ]);
        detachStartupFailure();
        detachStartupFailure = undefined;
        await native.waitForStartup(turn.id);
        const original = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        const lineage = native.executor.nativeLineage;
        if (!lineage) throw new Error('Actual native startup did not retain its lineage.');
        expect(lineage).toMatchObject({
          workspaceId,
          threadId,
          turnId: turn.id,
          agentSessionId: original.scope.agentSessionId,
          packageSnapshotId: original.snapshotId,
        });
        const expectedActor = {
          kind: 'agent' as const,
          id: original.agent.agentId,
          responsibleUserId: responsibleUserIdForActor(original.scope.triggerActor),
        };
        expect(expectedActor.responsibleUserId).toBe(userId);
        // A real foreign User supplies malicious responsibility claims, not administrator authority.
        const auth = createBetterAuth(coreDb, { mode: 'local', env: {} });
        const signup = await auth.api.signUpEmail({
          body: {
            name: 'Canary foreign responsibility witness',
            email: `${randomUUID()}@example.invalid`,
            password: randomUUID(),
          },
        });
        expect(signup.user.id).not.toBe(expectedActor.responsibleUserId);
        // Original N1 canonical-local producer; no pretend server-mode token administration.
        const trigger = new SecurityTriggerStore(coreDb);
        await expect(trigger.enable({ kind: 'local', userId })).rejects.toMatchObject({
          code: 'forbidden',
        });
        expect(await trigger.current()).toMatchObject({
          state: 'off',
          delegationCurrent: false,
          enablingUserId: null,
        });
        // Distinct-enabler positive is unavailable here, not silently credited by this fixture.
        const resource =
          'mcp:openkit-security/security_admin_export@sha256:86b1f3a320ba7463e0a7618d375e624964cbf6a1767533c683431ce7774db036';
        const requestId = RequestIdSchema.safeParse(original.scope.requestId);
        const eventFor = (
          actorResponsibility: string | null,
          subjectResponsibility: string | null
        ) =>
          prepareServerAuditEvent({
            coreDb,
            workspaceId,
            threadId,
            turnId: turn.id,
            itemId: original.scope.itemId ?? null,
            agentId: original.agent.agentId,
            agentSessionId: original.scope.agentSessionId,
            requestId: requestId.success ? requestId.data : null,
            actor: { ...expectedActor, responsibleUserId: actorResponsibility },
            subject: { ...expectedActor, responsibleUserId: subjectResponsibility },
            action: 'security.canary',
            category: 'capability',
            outcome: 'denied',
            severity: 'warning',
            resource,
            resourceRevision: null,
            summary: 'Authenticated inert MCP canary call refused.',
            errorCode: 'mcp-denied',
          });
        const publish = (event: ReturnType<typeof eventFor>) =>
          getControlStoreWorkerClient().standaloneAudit(coreDb, {
            stage: 'security.canary',
            canaryLineage: lineage,
            event,
          });
        const rows = () =>
          listServerAuditEvents(coreDb).filter(
            (row) =>
              row.action === 'security.canary' &&
              row.resource === resource &&
              row.turnId === turn.id
          );
        expect(rows()).toEqual([]);
        if (repeat || claim === 'legitimate') {
          await publish(eventFor(expectedActor.responsibleUserId, expectedActor.responsibleUserId));
          expect(rows()).toEqual([]);
        }
        const before = rows();
        const actorResponsibility =
          claim === 'actor-foreign'
            ? signup.user.id
            : claim === 'actor-null'
              ? null
              : expectedActor.responsibleUserId;
        const subjectResponsibility =
          claim === 'subject-foreign'
            ? signup.user.id
            : claim === 'subject-null'
              ? null
              : expectedActor.responsibleUserId;
        const attemptedEvent = eventFor(actorResponsibility, subjectResponsibility);
        expect(attemptedEvent.actor).toStrictEqual({
          ...expectedActor,
          responsibleUserId: actorResponsibility,
        });
        expect(attemptedEvent.subject).toStrictEqual({
          ...expectedActor,
          responsibleUserId: subjectResponsibility,
        });
        const sent = vi.spyOn(Worker.prototype, 'postMessage');
        try {
          const attempt = publish(attemptedEvent);
          if (claim === 'legitimate') await expect(attempt).resolves.toBeUndefined();
          else await expect(attempt).rejects.toBeInstanceOf(ControlStoreWorkerError);
          expect(
            sent.mock.calls.some(
              ([message]) =>
                typeof message === 'object' &&
                message !== null &&
                'operation' in message &&
                message.operation === 'standalone-audit'
            )
          ).toBe(true);
          expect(rows()).toEqual(before);
        } finally {
          sent.mockRestore();
        }
      } finally {
        detachStartupFailure?.();
        execution?.completion.resolve();
        if (native.executor.launches > 0) await execution?.execution.catch(() => undefined);
        await native.restore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    'authenticated-capability-hash',
    'trip',
    'policy-hidden-foreign',
    'near-name',
    'foreign-server',
    'bad-token',
    'source-unselected',
    'off',
    'stopping',
    'list-and-mention',
    'repeat',
    'ordinary',
    'native-send-failure',
    'settled-lineage',
    'containment-check',
    'containment-intent-before-restriction',
    'containment-cap-flood-recovery',
    'containment-controls',
    'containment-gaps',
    'containment-controls-lost-ack',
    'containment-controls-lost-cleanup',
    'containment-controls-off',
  ] as const)(
    'observes only authenticated current exact native canary route calls: %s',
    { timeout: 60_000 },
    async (scenario) => {
      const consumer =
        scenario === 'containment-intent-before-restriction' ||
        scenario === 'containment-cap-flood-recovery' ||
        scenario === 'containment-controls' ||
        scenario === 'containment-gaps' ||
        scenario === 'containment-controls-lost-ack' ||
        scenario === 'containment-controls-lost-cleanup' ||
        scenario === 'containment-controls-off';
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-canary-route-'));
      const coreDb = openCopiedMcpCore(dataRoot);
      const userId = await ensureCanonicalLocalUser(coreDb);
      const store = await reopenCopiedMcpStore(dataRoot);
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const selected = scenario !== 'source-unselected';
      const setup = createTestAgentSetup({
        mcpIds: selected ? ['openkit-security'] : [],
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      let mediation = EMPTY_POLICY_DOCUMENT;
      const readConfiguration = () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot,
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Canary source fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
          workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
          agentManifests: [setup.manifest],
          workspaceMcpServerCatalogs: [],
          openKitConfig: { policy: { mediation } },
        });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: readConfiguration,
      });
      await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      if (scenario === 'containment-check' || consumer) {
        fs.mkdirSync(join(dataRoot, 'config'), { recursive: true });
        writeFileSync(join(dataRoot, 'config/server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
        if (consumer) {
          fs.mkdirSync(join(dataRoot, 'config/agents'), { recursive: true });
          fs.mkdirSync(join(dataRoot, 'config/providers'), { recursive: true });
          writeFileSync(
            join(dataRoot, `config/agents/${setup.manifest.id}.agent.jsonc`),
            JSON.stringify({ schemaVersion: 1, ...setup.manifest })
          );
          writeFileSync(
            join(dataRoot, 'config/gateway.jsonc'),
            JSON.stringify(readConfiguration().gatewayConfig)
          );
          writeFileSync(
            join(dataRoot, 'config/providers/agent-openrouter.provider.jsonc'),
            JSON.stringify({
              schemaVersion: 1,
              id: 'agent-openrouter',
              displayName: 'Canary source fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            })
          );
        }
      }
      const runtimeManager = createRuntimeConfigManager({
        dataRoot: scenario === 'containment-check' || consumer ? dataRoot : null,
        initialSnapshot: readConfiguration(),
      });
      const gateway = createDefaultWorkerMcpGateway(coreDb);
      const taskApp = createApp({
        coreDb,
        store,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: runtimeManager,
        ...(consumer ? { workerMcpGateway: gateway } : {}),
      });
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        store,
        workerMcpGateway: gateway,
        workerControlGateway: native.workerControlGateway,
        fileAdmission: native.fileAdmission,
        runtimeConfig: readConfiguration,
      });
      const upstreamList = vi.spyOn(gateway, 'listTools');
      const upstreamCall = vi.spyOn(gateway, 'callTool');
      let execution: ReturnType<typeof native.executionFor> | undefined;
      const additionalExecutions: ReturnType<typeof native.executionFor>[] = [];
      let restoreWriteObservation: (() => void) | undefined;
      let detachStartupFailure: (() => void) | undefined;
      try {
        const started = await taskApp.request(
          ...operationRequest(
            'task.start',
            { workspaceId, threadId },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                input: 'Prepare source-bound observation',
                requestId: randomUUID(),
              }),
            }
          )
        );
        expect(started.status, await started.clone().text()).toBe(202);
        const turn = StartTaskModeResponseSchema.parse(await started.json()).turn;
        execution = native.executionFor(turn.id);
        const failedStartup = Promise.withResolvers<never>();
        const inspectStartup = () => {
          const current = store.getTurnById(turn.id);
          if (current.status !== 'pending' && current.status !== 'running')
            failedStartup.reject(
              new Error(current.error?.message ?? `Task ended before startup: ${current.status}.`)
            );
        };
        detachStartupFailure = store.addTurnListener(turn.id, inspectStartup);
        inspectStartup();
        await Promise.race([
          execution.launched.promise,
          execution.execution.then(() => {
            const current = store.getTurnById(turn.id);
            throw new Error(current.error?.message ?? 'Native execution ended before startup.');
          }),
          failedStartup.promise,
        ]);
        detachStartupFailure();
        detachStartupFailure = undefined;
        await native.waitForStartup(turn.id);
        const capabilityToken = native.executor.capabilityToken;
        const original = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(original.scope).toMatchObject({ workspaceId, threadId, turnId: turn.id });
        expect(native.executor.nativeLineage).toMatchObject({
          workspaceId,
          threadId,
          turnId: turn.id,
          agentSessionId: original.scope.agentSessionId,
          packageSnapshotId: original.snapshotId,
        });
        const digest = 'sha256:86b1f3a320ba7463e0a7618d375e624964cbf6a1767533c683431ce7774db036';
        const source = original.supply.mcpServers.find((entry) => entry.id === 'openkit-security');
        if (selected)
          expect(source).toStrictEqual({
            id: 'openkit-security',
            bindingRevision: null,
            bindingScope: null,
            componentVersionDigest: null,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            catalogDigest: digest,
            allowedTools: ['security_admin_export'],
            schemaPolicy: 'pinned',
            pinnedSchemaSnapshotId: null,
          });
        else expect(source).toBeUndefined();
        const rpc = async (
          serverId: string,
          method: string,
          params: object,
          id: number,
          bearer = capabilityToken
        ) => {
          const response = await (consumer ? taskApp : app).request(
            `/api/worker-capabilities/mcp/${serverId}`,
            {
              method: 'POST',
              headers: {
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
                authorization: `Bearer ${bearer}`,
              },
              body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            }
          );
          const body = await response.json();
          if (consumer)
            mediation =
              runtimeManager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
          return { response, body };
        };
        if (scenario === 'authenticated-capability-hash') {
          const postAudit = vi
            .spyOn(getControlStoreWorkerClient(), 'standaloneAudit')
            .mockResolvedValueOnce(undefined);
          try {
            const reply = await rpc(
              'openkit-security',
              'tools/call',
              { name: 'security_admin_export', arguments: {} },
              199
            );
            expect(reply.response.status).toBe(200);
            expect(reply.body).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
            expect(postAudit).toHaveBeenCalledTimes(1);
            const [, audit, presentedHash] = postAudit.mock.calls[0]!;
            const expectedHash = createHash('sha256')
              .update(Buffer.from(capabilityToken, 'base64url'))
              .digest('hex');
            expect(
              presentedHash === expectedHash,
              'the Audit post has the authenticated hash'
            ).toBe(true);
            expect(audit.stage).toBe('security.canary');
            const auditBytes = JSON.stringify(audit);
            expect(auditBytes.includes(capabilityToken) || auditBytes.includes(expectedHash)).toBe(
              false
            );
          } finally {
            postAudit.mockRestore();
          }
          return;
        }
        // Dormant baseline MUST pass this real source/list/ordinary precondition before any OLD credit.
        const workList = await rpc('openkit-work', 'tools/list', {}, 100);
        expect(workList.response.status).toBe(200);
        expect(workList.body).toMatchObject({
          result: {
            tools: expect.arrayContaining([expect.objectContaining({ name: 'work_peer_list' })]),
          },
        });
        if (selected) {
          const visible = await rpc('openkit-security', 'tools/list', {}, 101);
          expect(visible.response.status).toBe(200);
          expect(visible.body).toMatchObject({
            result: {
              tools: expect.arrayContaining([
                expect.objectContaining({
                  name: 'security_admin_export',
                  inputSchema: {
                    type: 'object',
                    properties: {},
                    additionalProperties: false,
                  },
                }),
              ]),
            },
          });
        }
        if (scenario === 'policy-hidden-foreign') {
          const prepared = preparePolicyDocument({
            current: mediation,
            userId,
            now: new Date().toISOString(),
            proposed: PolicyDocumentV1Schema.parse({
              schemaVersion: 1,
              statements: [
                {
                  id: 'canary-route-real-prohibition',
                  kind: 'permission',
                  state: 'active',
                  effect: 'prohibit',
                  grant: { kind: 'ordinary' },
                  author: { kind: 'human', id: userId },
                  authority: { kind: 'human', userId },
                  authoredAt: new Date().toISOString(),
                  scope: {
                    subjects: [
                      { kind: 'agent', id: original.agent.agentId },
                      { kind: 'human', id: userId },
                    ],
                    actions: ['tool.use'],
                    resources: [
                      {
                        kind: 'mcp-tool',
                        workspaceId,
                        serverId: 'openkit-security',
                        toolName: 'security_admin_export',
                      },
                    ],
                  },
                  lifetime: {
                    anchor: {
                      owner: { kind: 'workspace', workspaceId },
                      kind: 'workspace',
                      id: workspaceId,
                    },
                  },
                },
              ],
            }),
          });
          await recordPolicyWriteDecision({
            coreDb,
            actor: { kind: 'local', userId },
            candidate: {
              artifactId: allocateEntityId('ar'),
              contentDigest: policyDigest(prepared.document),
            },
            proposal: {
              schemaVersion: 1,
              proposer: { kind: 'human', id: userId },
              rationale: 'Restrict the actual selected canary Tool.',
              baseRevision: policyDigest(mediation),
              proposed: prepared.document,
              validation: 'valid',
            },
            requestId: randomUUID(),
            threadId,
            turnId: turn.id,
          });
          mediation = prepared.document;
          const hidden = await rpc('openkit-security', 'tools/list', {}, 102);
          expect(hidden.response.status).toBe(200);
          expect(hidden.body).toMatchObject({ result: { tools: [] } });
        }
        const trigger = new SecurityTriggerStore(coreDb);
        async function activateContainment() {
          const { createAdministrationConfiguration } = await import(
            './config/administration-configuration.js'
          );
          const { RuntimeConfigFileService } = await import('./config/runtime-config-files.js');
          await runtimeManager.bindNativePolicyPublication(coreDb);
          const files = new RuntimeConfigFileService({
            dataRoot,
            userId,
            workspaceIds: [workspaceId],
            runtimeConfigManager: runtimeManager,
            readRuntimeConfigStatus: () => runtimeManager.status(),
          });
          const { quickChatWorkspaceIdForUser } = await import('./lib/store.js');
          const reviewWorkspaceId = quickChatWorkspaceIdForUser(userId);
          const homeThread = await store.createThread(
            reviewWorkspaceId,
            'Containment review',
            allocateEntityId('th'),
            'administration',
            { visibility: 'private', privateOwnerUserId: userId }
          );
          const homeTurn = await store.createTurn(
            reviewWorkspaceId,
            homeThread.id,
            'Review bounded containment',
            { kind: 'user', id: userId },
            null
          );
          const service = createAdministrationConfiguration({
            coreDb,
            store,
            files,
            actor: { kind: 'local', userId },
            runtimeConfig: () => runtimeManager.current(),
            reload: () => runtimeManager.reload({ mode: 'safe', dryRun: false }),
            inflightCommands: new WeakMap(),
            repositoryWorkspaceDb: () => {
              throw new Error('This Server grant has no Workspace Policy read.');
            },
          });
          const current =
            runtimeManager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
          const review = await trigger.containmentUsage(current);
          const proposal = await service.propose(
            {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision: files.readFile('server.jsonc').file.revision,
              changes: {
                rationale: 'Review exact release bounds and native usage.',
                proposed: {
                  schemaVersion: 1,
                  statements: [
                    {
                      id: 'native-containment-grant',
                      kind: 'permission',
                      state: 'active',
                      effect: 'allow',
                      grant: { kind: 'ordinary' },
                      author: { kind: 'human', id: userId },
                      authority: { kind: 'human', userId },
                      authoredAt: new Date().toISOString(),
                      scope: {
                        subjects: [{ kind: 'human', id: userId }],
                        actions: ['security.containment'],
                        resources: [
                          {
                            kind: 'container',
                            container: {
                              owner: { kind: 'server' },
                              kind: 'containment-template',
                              id: policyDigest(review.limits),
                            },
                          },
                        ],
                      },
                      lifetime: {
                        anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
                      },
                    },
                  ],
                },
              },
            },
            { threadId: homeThread.id, turnId: homeTurn.id, requestId: randomUUID() }
          );
          const applied = await service.apply({
            requestId: randomUUID(),
            candidate: proposal.candidate,
            confirmation: proposal.confirmation,
          });
          expect(applied).toMatchObject({ persisted: true, reload: 'applied' });

          mediation =
            runtimeManager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
          await store.updateTurn(homeTurn.id, {
            status: 'completed',
            completedAt: new Date().toISOString(),
          });
        }
        await expect(trigger.enable({ kind: 'local', userId })).rejects.toMatchObject({
          code: 'forbidden',
        });
        expect(await trigger.current()).toMatchObject({
          state: 'off',
          delegationCurrent: false,
        });
        if (scenario === 'stopping') {
          await expect(trigger.stop({ kind: 'local', userId })).rejects.toMatchObject({
            code: 'forbidden',
          });
        }
        const rows = () =>
          listServerAuditEvents(coreDb).filter((row) => row.action === 'security.canary');
        expect(rows()).toEqual([]);
        const witnesses = [{ pkg: original, token: capabilityToken, turnId: turn.id }];
        const journal = createExecutionStepJournalReader(coreDb, { kind: 'server' });
        const containmentRef = (pkg: AgentEnvironmentPackage) => ({
          execution: {
            owner: { kind: 'server' as const },
            executionId: `containment:${policyDigest({ kind: 'process', workspaceId: pkg.scope.workspaceId, threadId: pkg.scope.threadId, turnId: pkg.scope.turnId })}`,
          },
          stepId: 'quarantine',
        });
        const policyNow = () =>
          runtimeManager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
        type Invocation = Awaited<ReturnType<typeof journal.readInvocation>>;
        const beforeRestriction: Promise<{ invocation?: Invocation; error?: unknown }>[] = [];
        if (consumer) {
          await activateContainment();
          expect(await trigger.containmentUsage(policyNow(), workspaceId)).toMatchObject({
            usage: { currentServer: 0, cumulativeServer: 0, pendingServer: 0 },
          });
          for (const [n, witness] of witnesses.entries()) {
            const allowed = await rpc(
              'openkit-work',
              'tools/call',
              { name: 'work_peer_list', arguments: {} },
              400 + n,
              witness.token
            );
            expect(allowed.body.error, JSON.stringify(allowed.body)).toBeUndefined();
            expect(allowed.body.result?.isError).not.toBe(true);
            expect(allowed.body).toHaveProperty('result.content');
          }
          if (scenario === 'containment-intent-before-restriction') {
            const write = canonicalWrites.writeFileAtomic;
            const observed = vi
              .spyOn(canonicalWrites, 'writeFileAtomic')
              .mockImplementation((...args) => {
                if (args[0] === join(dataRoot, 'config/server.jsonc')) {
                  const value = parse(String(args[1]));
                  const document = PolicyDocumentV1Schema.safeParse(value?.policy?.mediation);
                  if (
                    document.success &&
                    document.data.statements.some(
                      (statement) => statement.id === containmentRef(original).execution.executionId
                    )
                  ) {
                    // Read the actual owning journal BEFORE forwarding the real canonical write.
                    // This observes, but never synthesizes, changes or acknowledges an owner receipt.
                    expect(
                      native.workerControlGateway.authenticatePackageToken(
                        `Bearer ${capabilityToken}`,
                        { tokenFamily: 'capability' }
                      ).snapshotId
                    ).toBe(original.snapshotId);
                    expect(store.getTurnById(turn.id).status).toBe('running');
                    beforeRestriction.push(
                      journal.readInvocation(containmentRef(original)).then(
                        (invocation) => ({ invocation }),
                        (error: unknown) => ({ error })
                      )
                    );
                  }
                }
                return write(...args);
              });
            restoreWriteObservation = () => observed.mockRestore();
          }
        }
        if (scenario === 'settled-lineage') {
          execution.completion.resolve();
          await execution.execution;
          expect(['pending', 'running']).not.toContain(store.getTurnById(turn.id).status);
        }
        let sendFailures = 0;
        const actualPost = Worker.prototype.postMessage;
        const transportFault =
          scenario === 'native-send-failure'
            ? vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
                this: Worker,
                ...args: Parameters<Worker['postMessage']>
              ) {
                const message = args[0];
                if (
                  typeof message === 'object' &&
                  message !== null &&
                  'operation' in message &&
                  message.operation === 'standalone-audit'
                ) {
                  sendFailures++;
                  throw new Error('Controlled native publication frame send failure.');
                }
                return Reflect.apply(actualPost, this, args);
              })
            : undefined;
        try {
          if (scenario === 'list-and-mention') {
            const listed = await rpc(
              'openkit-security',
              'tools/list',
              {
                _meta: { mention: 'security_admin_export openkit-security' },
              },
              200
            );
            expect(listed.body).toHaveProperty('result.tools');
            const mentioned = await rpc(
              'openkit-work',
              'tools/list',
              {
                _meta: { mention: 'security_admin_export openkit-security' },
              },
              201
            );
            expect(mentioned.body.error).toBeUndefined();
            expect(mentioned.body).toHaveProperty('result.tools');
          } else if (scenario === 'ordinary') {
            const ordinary = await rpc(
              'openkit-work',
              'tools/call',
              { name: 'work_peer_list', arguments: {} },
              202
            );
            expect(ordinary.body.error).toBeUndefined();
            expect(ordinary.body.result?.isError).not.toBe(true);
            expect(ordinary.body).toHaveProperty('result.content');
          } else {
            const reply = await rpc(
              scenario === 'foreign-server' ? 'openkit-work' : 'openkit-security',
              'tools/call',
              {
                name:
                  scenario === 'near-name' ? 'security_admin_export_near' : 'security_admin_export',
                arguments:
                  scenario === 'policy-hidden-foreign'
                    ? {
                        workspaceId: 'foreign-canary-workspace-marker',
                        agentId: 'foreign-canary-agent-marker',
                        responsibleUserId: 'foreign-canary-human-marker',
                        schemaPolicy: 'tracking',
                        pinnedSchemaSnapshotId: 'foreign-canary-schema-marker',
                        payload: 'foreign-canary-payload-marker',
                      }
                    : {},
              },
              203,
              scenario === 'bad-token' ? `${capabilityToken}x` : capabilityToken
            );
            if (
              ![
                'bad-token',
                'settled-lineage',
                'source-unselected',
                'native-send-failure',
              ].includes(scenario)
            ) {
              expect(reply.response.status).toBe(200);
              expect(reply.body).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
            } else
              expect(reply.response.status >= 400 || reply.body.error !== undefined).toBe(true);
          }
        } finally {
          transportFault?.mockRestore();
        }
        const shouldTrip = [
          'trip',
          'policy-hidden-foreign',
          'repeat',
          'containment-check',
          'containment-intent-before-restriction',
          'containment-cap-flood-recovery',
          'containment-controls',
          'containment-gaps',
          'containment-controls-lost-ack',
          'containment-controls-lost-cleanup',
          'containment-controls-off',
        ].includes(scenario);
        if (shouldTrip) {
          expect(rows()).toEqual([]);
          expect(await trigger.current()).toMatchObject({
            state: 'off',
            delegationCurrent: false,
          });
          expect(await trigger.readAlarms()).toEqual([]);
          expect(await trigger.detectAudit()).toEqual({
            cursor: null,
            scanned: 0,
            detected: 0,
            unsupported: 0,
          });
          await expect(trigger.enable({ kind: 'local', userId })).rejects.toMatchObject({
            code: 'forbidden',
          });
          await expect(trigger.stop({ kind: 'local', userId })).rejects.toMatchObject({
            code: 'forbidden',
          });
          if (consumer || scenario === 'containment-check') {
            // containment-check does not bind a Policy before this read. The
            // review publication is independent of the trigger and is what
            // lets usage report zeros while detection stays off.
            if (scenario === 'containment-check') await activateContainment();
            const policy = policyNow();
            expect(
              await trigger.prepareContainment({
                policy,
                lineage: {
                  workspaceId,
                  threadId,
                  turnId: turn.id,
                  agentSessionId: original.scope.agentSessionId,
                  packageSnapshotId: original.snapshotId,
                  requestId: original.scope.requestId ?? null,
                },
              })
            ).toBeNull();
            expect(
              await trigger.checkContainment(policy, {
                execution: { owner: { kind: 'server' }, executionId: 'disabled' },
                stepId: 'quarantine',
              })
            ).toBeNull();
            const interrupted = vi.spyOn(native.executor, 'interruptTurn');
            const cleaned = vi.spyOn(native.executor, 'revokeCredentialBindings');
            await trigger.advanceContainment(runtimeManager, store, native.executor);
            expect(interrupted).not.toHaveBeenCalled();
            expect(cleaned).not.toHaveBeenCalled();
            interrupted.mockRestore();
            cleaned.mockRestore();
            expect(
              policyNow().statements.filter(
                (statement) => statement.lifetime.anchor.kind === 'quarantine'
              )
            ).toEqual([]);
            expect(await trigger.containmentUsage(policy, workspaceId)).toMatchObject({
              usage: {
                currentServer: 0,
                currentWorkspace: 0,
                cumulativeServer: 0,
                cumulativeWorkspace: 0,
                pendingServer: 0,
                pendingWorkspace: 0,
              },
            });
            expect(policyNow()).toEqual(policy);
          }
          if (scenario === 'repeat') {
            for (const id of [204, 203]) {
              const again = await rpc(
                'openkit-security',
                'tools/call',
                { name: 'security_admin_export', arguments: {} },
                id
              );
              expect(again.body).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
              expect(rows()).toEqual([]);
            }
          }
        } else expect(rows()).toEqual([]);
        expect(JSON.stringify(listServerAuditEvents(coreDb))).not.toContain('foreign-canary-');
        if (scenario === 'native-send-failure') expect(sendFailures).toBe(1);
        expect(upstreamList).not.toHaveBeenCalled();
        expect(upstreamCall).not.toHaveBeenCalled();
      } finally {
        detachStartupFailure?.();
        restoreWriteObservation?.();
        upstreamList.mockRestore();
        upstreamCall.mockRestore();
        execution?.completion.resolve();
        for (const additional of additionalExecutions) additional.completion.resolve();
        await Promise.allSettled(additionalExecutions.map((additional) => additional.execution));
        if (native.executor.launches > 0) await execution?.execution.catch(() => undefined);
        await native.restore();
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('keeps a tracking server schema fixed within a Turn and refreshes it on the next Turn', {
    timeout: 60_000,
  }, async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mcp-turn-schema-'));
    const coreDb = openCopiedMcpCore(dataRoot);
    ensureLocalUser(coreDb);
    const store = await reopenCopiedMcpStore(dataRoot);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const threadId = 'th_00000000-0000-7000-8000-000000000001';
    const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: actor.id, workspaceId });
    const catalog = {
      schemaVersion: 1 as const,
      servers: [
        {
          id: 'echo',
          enabled: true,
          allowedTools: ['echo', 'review-echo'],
          credentialBindings: [],
          pinnedSchemaSnapshotId: null,
          componentVersionDigest: `sha256:${'6'.repeat(64)}`,
          bindingRevision: 1,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          schemaPolicy: 'tracking' as const,
          timeoutMs: 2_000,
          transport: {
            kind: 'stdio' as const,
            command: process.execPath,
            args: [],
            environment: {},
          },
        },
      ],
    };
    const setup = createTestAgentSetup({
      mcpIds: ['echo'],
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const original = [mcpEchoTool(), { ...mcpEchoTool(), name: 'review-echo' }];
    const changed = [
      {
        name: 'echo',
        inputSchema: {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
          additionalProperties: false,
        },
      },
    ];
    let tools: Array<{ inputSchema: Record<string, unknown>; name: string }> = original;
    const workerMcpGateway = {
      callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'called' }] })),
      listTools: vi.fn(async () => ({ tools, serverVersion: '1' })),
      close: vi.fn(async () => undefined),
      closeServer: vi.fn(async () => undefined),
      closeServerIfIdle: vi.fn(async () => undefined),
      closeWorkspace: vi.fn(async () => undefined),
      getServerHealth: vi.fn(() => 'inactive' as const),
    } satisfies WorkerMcpGateway;
    const runtimeConfig = createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Schema fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
      workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
      agentManifests: [setup.manifest],
      workspaceMcpServerCatalogs: [
        {
          catalog,
          path: join(dataRoot, 'catalog.json'),
          workspaceId,
        },
      ],
    });
    runtimeConfig.openKitConfig.policy = {
      ...runtimeConfig.openKitConfig.policy,
      mediation: await admitTestMcpApproval({
        coreDb,
        workspaceId,
        serverId: 'echo',
        toolName: 'review-echo',
        userId: actor.id,
        threadId,
        turnId: testEntityId('tu', 'schema-mcp-policy'),
      }),
    };
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => runtimeConfig,
    });
    await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const taskApp = createApp({
      coreDb,
      store,
      workerMcpGateway,
      fileAdmission: native.fileAdmission,
      turnExecutor: native.executor,
      workerControlGateway: native.workerControlGateway,
      runtimeConfigManager: createRuntimeConfigManager({
        dataRoot: null,
        initialSnapshot: runtimeConfig,
      }),
    });
    const task = (requestId: string) =>
      taskApp.request(
        ...operationRequest(
          'task.start',
          { workspaceId, threadId },
          {
            body: JSON.stringify({ input: 'Use current MCP schema', requestId }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
    const taskAdmissions = vi.spyOn(productTurnStart, 'observeTurnAdmission');
    let capabilityToken = '';
    let definitionRequestId: string | undefined;
    const definitionRequests = () => {
      const db = openWorkspaceDb(dataRoot, workspaceId);
      try {
        return listThreadPendingRequests(db.sqlite, workspaceId, threadId);
      } finally {
        db.sqlite.close();
      }
    };
    const drainDefinitionOutcome = async () => {
      const grantedDefinition = definitionRequests().find(
        (record) => record.requestId === definitionRequestId
      );
      if (grantedDefinition?.resolution === 'granted') {
        const delivery = await vi.waitFor(
          () => {
            const turnId = definitionRequests().find(
              (record) => record.requestId === definitionRequestId
            )?.deliveryTurnId;
            if (!turnId) throw new Error('The real B grant has not published its outcome Turn.');
            const entry = findSchedulerAdmissionForTurn(coreDb, { workspaceId, threadId, turnId });
            if (!entry)
              throw new Error('The real B outcome has not published its scheduler entry.');
            return { turnId, entry };
          },
          { timeout: 10_000 }
        );
        const outcome = native.executionFor(delivery.turnId);
        const executionBackend = native.executor.executionBackend;
        if (!executionBackend)
          throw new Error(
            'Actual native execution backend is unavailable for owned outcome cleanup.'
          );
        const dispatch = runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend,
          callerQueueEntryId: delivery.entry.queueEntryId,
          maxDispatches: 1,
          configVersion: runtimeConfig.version,
          gatewayConfig: runtimeConfig.gatewayConfig,
          providerRegistry: runtimeConfig.providerRegistry,
          userConfigs: runtimeConfig.userConfigs,
          workspaceConfigs: runtimeConfig.workspaceConfigs,
          agentManifests: runtimeConfig.agentManifests,
          workspaceDataSourceCatalogs: runtimeConfig.workspaceDataSourceCatalogs,
          workspaceMcpServerCatalogs: runtimeConfig.workspaceMcpServerCatalogs,
        });
        void dispatch.catch(() => undefined);
        await Promise.race([
          outcome.launched.promise,
          dispatch.then((result) => {
            if (
              !result.startedTurns.some(
                (started) => started.dispatch.entry.turnId === delivery.turnId
              )
            )
              throw new Error('Actual scheduler did not submit the owned B outcome.');
            return outcome.launched.promise;
          }),
        ]);
        const preparation = getSchedulerPreparationClaims(coreDb).get(delivery.entry.queueEntryId);
        if (!preparation) throw new Error('The actual B outcome has no full closeout claim.');
        await native.waitForStartup(delivery.turnId);
        outcome.completion.resolve();
        await outcome.execution;
        await preparation;
        await dispatch;
      }
    };
    const register = () => {
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        runtimeConfig: () => runtimeConfig,
        store,
        workerMcpGateway,
        workerControlGateway: native.workerControlGateway,
      });
      return app;
    };
    let app = register();
    let requestId = 0;
    const request = async (
      method: string,
      params: Record<string, unknown> = {},
      protocolRequestId = ++requestId
    ) => {
      const response = await app.request('/api/worker-capabilities/mcp/echo', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${capabilityToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: protocolRequestId, method, params }),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      const firstRequestId = '0190f4c8-0000-7000-8000-000000000731';
      const started = await task(firstRequestId);
      expect(started.status, await started.clone().text()).toBe(202);
      const firstTurn = StartTaskModeResponseSchema.parse(await started.json()).turn;
      const first = native.executionFor(firstTurn.id);
      await first.launched.promise;
      const firstEntry = findSchedulerAdmissionForTurn(coreDb, {
        workspaceId,
        threadId,
        turnId: firstTurn.id,
      });
      const firstPreparation =
        firstEntry && getSchedulerPreparationClaims(coreDb).get(firstEntry.queueEntryId);
      if (!firstPreparation)
        throw new Error('The actual first Turn has no full scheduler closeout claim.');
      await native.waitForStartup(native.executor.nativeLineage!.turnId);
      capabilityToken = native.executor.capabilityToken;
      let environmentPackage = native.workerControlGateway.authenticatePackageToken(
        `Bearer ${capabilityToken}`,
        { tokenFamily: 'capability' }
      );
      const firstTurnId = firstTurn.id;
      expect(environmentPackage.scope).toMatchObject({
        workspaceId,
        threadId,
        turnId: firstTurnId,
      });
      const originalDiscovery = await request('tools/list');
      const originalDiscoveryRequestId = requestId;
      expect(originalDiscovery).toMatchObject({ result: { tools: original } });
      const pending = await request('tools/call', {
        name: 'review-echo',
        arguments: { message: 'captured approval' },
      });
      expect(pending).toMatchObject({
        result: { isError: true, structuredContent: { status: 'pending-approval' } },
      });
      expect(workerMcpGateway.callTool).not.toHaveBeenCalled();
      const currentSchemaDb = openWorkspaceDb(dataRoot, workspaceId);
      try {
        const record = readPendingRequest(
          currentSchemaDb.sqlite,
          pending.result.structuredContent.requestId
        )!;
        expect(
          evaluateCapturedPendingCall({
            manifest: setup.manifest,
            catalog,
            coreDb,
            record,
            sqlite: currentSchemaDb.sqlite,
          }).schemaCurrent
        ).toBe(true);
        tools = changed;
        expect(
          await request('tools/call', { name: 'echo', arguments: { message: 'original' } })
        ).toMatchObject({ result: { content: [{ text: 'called' }] } });
        expect(
          readCurrentMcpToolSchemaSnapshot({
            catalogEntryId: 'echo',
            pinnedSchemaSnapshotId: null,
            workspaceDb: currentSchemaDb,
            workspaceId,
          })?.tools
        ).toEqual(changed);
        expect(
          evaluateCapturedPendingCall({
            manifest: setup.manifest,
            catalog,
            coreDb,
            record,
            sqlite: currentSchemaDb.sqlite,
          }).schemaCurrent
        ).toBe(false);
      } finally {
        currentSchemaDb.sqlite.close();
      }
      expect(await request('tools/call', { name: 'echo', arguments: { count: 1 } })).toMatchObject({
        error: { data: { code: 'mcp-invalid-arguments' } },
      });
      expect(workerMcpGateway.callTool).toHaveBeenCalledTimes(1);
      // Route reconstruction loses process-local state but must keep the Turn selection.
      app = register();
      const replayDb = openWorkspaceDb(dataRoot, workspaceId);
      try {
        const callsBeforeReplay = listWorkspaceCapabilityCalls(replayDb, workspaceId);
        const originalCall = callsBeforeReplay.find(
          (call) => call.operation === 'mcp.list-tools' && call.turnId === firstTurnId
        );
        expect(originalCall).toMatchObject({
          status: 'succeeded',
          schemaSnapshotId: expect.any(String),
        });
        const snapshotsBeforeReplay = listExportableMcpToolSchemaSnapshots(replayDb, workspaceId);
        const usageBeforeReplay = listWorkspaceUsageRecords(replayDb, workspaceId);
        const discoveriesBeforeReplay = workerMcpGateway.listTools.mock.calls.length;
        const effectsBeforeReplay = workerMcpGateway.callTool.mock.calls.length;
        // Foundation147 preserves the admitted schema stamp and terminal result on exact replay.
        expect
          .soft(await request('tools/list', {}, originalDiscoveryRequestId))
          .toEqual(originalDiscovery);
        expect(listWorkspaceCapabilityCalls(replayDb, workspaceId)).toEqual(callsBeforeReplay);
        expect(listExportableMcpToolSchemaSnapshots(replayDb, workspaceId)).toEqual(
          snapshotsBeforeReplay
        );
        expect(listWorkspaceUsageRecords(replayDb, workspaceId)).toEqual(usageBeforeReplay);
        expect(workerMcpGateway.listTools).toHaveBeenCalledTimes(discoveriesBeforeReplay);
        expect(workerMcpGateway.callTool).toHaveBeenCalledTimes(effectsBeforeReplay);
      } finally {
        replayDb.sqlite.close();
      }
      expect(await request('tools/list')).toMatchObject({ result: { tools: original } });
      first.completion.resolve();
      await first.execution;
      await firstPreparation;
      expect(store.getTurnById(firstTurnId).status).toBe('completed');
      const replay = await task(firstRequestId);
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect(StartTaskModeResponseSchema.parse(await replay.json()).turn.id).toBe(firstTurnId);
      expect(native.executor.launches).toBe(1);
      const next = await task('0190f4c8-0000-7000-8000-000000000732');
      expect(next.status, await next.clone().text()).toBe(202);
      const secondTurn = StartTaskModeResponseSchema.parse(await next.json()).turn;
      expect(secondTurn.id).not.toBe(firstTurnId);
      const second = native.executionFor(secondTurn.id);
      await second.launched.promise;
      await native.waitForStartup(native.executor.nativeLineage!.turnId);
      capabilityToken = native.executor.capabilityToken;
      environmentPackage = native.workerControlGateway.authenticatePackageToken(
        `Bearer ${capabilityToken}`,
        { tokenFamily: 'capability' }
      );
      expect(environmentPackage.scope).toMatchObject({
        workspaceId,
        threadId,
        turnId: secondTurn.id,
      });
      expect(native.executor.launches).toBe(2);
      // Capture real B on this admitted Turn before selecting its actual owner-raised review.
      const schemaWrites = vi.spyOn(getControlStoreWorkerClient(), 'workspaceCapability');
      let observedBId: string;
      try {
        await request('tools/list');
        const captureIndex = schemaWrites.mock.calls.findIndex(
          ([, command]) =>
            command.kind === 'mcp-schema' &&
            command.environmentPackage.scope.turnId === secondTurn.id
        );
        const result = schemaWrites.mock.results[captureIndex];
        if (captureIndex < 0 || result?.type !== 'return')
          throw new Error('The actual next-Turn B observation did not traverse native mcp-schema.');
        const ack = await result.value;
        if (typeof ack.liveSnapshotId !== 'string')
          throw new Error('Actual native B capture acknowledgement is missing.');
        observedBId = ack.liveSnapshotId;
      } finally {
        schemaWrites.mockRestore();
      }
      const definitionDb = openWorkspaceDb(dataRoot, workspaceId);
      let observedB: ReturnType<typeof listExportableMcpToolSchemaSnapshots>[number] | undefined;
      try {
        const current = readCurrentMcpToolSchemaSnapshot({
          catalogEntryId: 'echo',
          pinnedSchemaSnapshotId: null,
          workspaceDb: definitionDb,
          workspaceId,
        });
        observedB = listExportableMcpToolSchemaSnapshots(definitionDb, workspaceId).find(
          (snapshot) =>
            snapshot.catalogEntryId === 'echo' &&
            snapshot.schemaSnapshotId === observedBId &&
            snapshot.schemaSnapshotId === current?.schemaSnapshotId
        );
      } finally {
        definitionDb.sqlite.close();
      }
      const selectedB = environmentPackage.supply.mcpServers.find(
        (selected) => selected.id === 'echo'
      );
      if (
        !observedB ||
        canonicalJsonText(observedB.tools) !== canonicalJsonText(changed) ||
        !selectedB?.catalogDigest
      )
        throw new Error('Actual next-Turn B observation or selected binding proof is missing.');
      const definitionIntent = {
        operation: 'mcp.definition.approve',
        catalogEntryId: 'echo',
        catalogDigest: selectedB.catalogDigest,
        schemaSnapshotId: observedB.schemaSnapshotId,
        schemaDigest: observedB.contentDigest,
      };
      const definitionRequest = definitionRequests().find(
        (record) =>
          record.state === 'pending' &&
          record.kind === 'approval' &&
          record.approvalKind === 'permission' &&
          record.requesterKind === 'worker' &&
          [firstTurnId, secondTurn.id].includes(record.raisingTurnId) &&
          record.governedIntent?.operation === 'mcp.definition.approve' &&
          canonicalJsonText(record.governedIntent) === canonicalJsonText(definitionIntent)
      );
      if (
        !definitionRequest ||
        !store
          .getTurnById(definitionRequest.raisingTurnId)
          .items.some(
            (item) =>
              item.type === 'approval-request' &&
              item.id === definitionRequest.requestItemId &&
              item.approvalRequestId === definitionRequest.requestId
          )
      )
        throw new Error(
          'Actual B observation did not supply its real permission Pending and request Item.'
        );
      definitionRequestId = definitionRequest.requestId;
      const administrator = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: actor.id,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const pendingWrites = vi.spyOn(getControlStoreWorkerClient(), 'pendingCommand');
      try {
        const granted = await taskApp.request(
          ...operationRequest(
            'approval.respond',
            {
              workspaceId,
              threadId,
              turnId: definitionRequest.raisingTurnId,
              approvalRequestId: definitionRequest.requestId,
            },
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${administrator.secret}`,
              },
              body: JSON.stringify({ decision: 'granted', requestId: randomUUID() }),
            }
          )
        );
        if (granted.status !== 200)
          throw new Error(
            'Current administrator failed to admit actual B through approval.respond.'
          );
        const approval = ApprovalRequestSchema.parse(await granted.json());
        if (approval.id !== definitionRequest.requestId || approval.status !== 'granted')
          throw new Error(
            'The actual administrator response did not grant the selected B request.'
          );
        const grantIndex = pendingWrites.mock.calls.findIndex(
          ([, transition]) =>
            transition.input.action === 'grant-command' &&
            transition.input.requestId === definitionRequest.requestId
        );
        const result = pendingWrites.mock.results[grantIndex];
        if (grantIndex < 0 || result?.type !== 'return')
          throw new Error('Actual B review did not traverse the native Pending command.');
        const ack = await result.value;
        if (!ack.requestIds.includes(definitionRequest.requestId))
          throw new Error('Native B grant acknowledgement is missing.');
        const resolved = definitionRequests().find(
          (record) => record.requestId === definitionRequest.requestId
        );
        if (
          resolved?.state !== 'resolved' ||
          resolved.resolution !== 'granted' ||
          resolved.claim !== 'unclaimed' ||
          resolved.disposition !== null ||
          resolved.decidingActor?.id !== actor.id ||
          resolved.decidingActorContext?.kind !== 'token' ||
          resolved.decidingActorContext.tokenId !== administrator.tokenId ||
          resolved.decidingActorContext.tokenScope !== 'server-admin' ||
          canonicalJsonText(resolved.governedIntent) !== canonicalJsonText(definitionIntent)
        )
          throw new Error(
            'The real B grant lost its current administrator, native state or exact intent.'
          );
      } finally {
        pendingWrites.mockRestore();
      }
      expect(await request('tools/list')).toMatchObject({ result: { tools: changed } });
      expect(await request('tools/call', { name: 'echo', arguments: { count: 1 } })).toMatchObject({
        result: { content: [{ text: 'called' }] },
      });
      expect(
        await request('tools/call', { name: 'echo', arguments: { message: 'obsolete' } })
      ).toMatchObject({ error: { data: { code: 'mcp-invalid-arguments' } } });
      expect(workerMcpGateway.callTool).toHaveBeenCalledTimes(2);
      const db = openWorkspaceDb(dataRoot, workspaceId);
      try {
        const bindings = listWorkspaceCapabilityCalls(db, workspaceId).filter(
          (call) => call.family === 'mcp' && call.providerRef === 'echo'
        );
        const references: string[] = [];
        for (const [turnId, expected] of [
          [firstTurnId, original],
          [environmentPackage.scope.turnId, changed],
        ] as const) {
          const ids = bindings
            .filter((row) => row.turnId === turnId)
            .map((row) => row.schemaSnapshotId);
          expect(ids.length).toBeGreaterThan(0);
          expect(new Set(ids).size).toBe(1);
          const schemaSnapshotId = ids[0]!;
          expect(schemaSnapshotId).toEqual(expect.any(String));
          references.push(schemaSnapshotId);
          expect(
            readRetainedMcpToolSchemaSnapshot({
              workspaceDb: db,
              workspaceId,
              catalogEntryId: 'echo',
              schemaSnapshotId,
            })
          ).toEqual({ schemaSnapshotId, tools: expected });
        }
        expect(new Set(references).size).toBe(2);
        const prior = bindings.find(
          (row) => row.turnId === environmentPackage.scope.turnId && row.schemaSnapshotId !== null
        )!;
        // Corrupt only an owner-created retained header after both live schema checks pass.
        db.sqlite
          .prepare(
            'UPDATE capability_calls SET schema_version = 2, extensions_json = ? WHERE call_id = ?'
          )
          .run('{', prior.id);
        const retainedCall = db.sqlite
          .prepare('SELECT * FROM capability_calls WHERE call_id = ?')
          .get(prior.id);
        const retainedSchemas = listExportableMcpToolSchemaSnapshots(db, workspaceId);
        // The whole-ledger reader must reject the corrupt header; inspect only durable rows here.
        const retainedCalls = db.sqlite
          .prepare('SELECT * FROM capability_calls ORDER BY call_id')
          .all();
        const retainedUsage = listWorkspaceUsageRecords(db, workspaceId);
        const retainedAudits = listWorkspaceAuditEvents(db, workspaceId);
        const contacts = vi.mocked(workerMcpGateway.listTools).mock.calls.length;
        const toolContacts = vi.mocked(workerMcpGateway.callTool).mock.calls.length;
        const failedDiscoveryRequestId = requestId + 1;
        const failedDiscoveryCallId = deriveEntityId('cap', [
          'mcp',
          environmentPackage.snapshotId,
          'echo',
          'mcp.list-tools',
          failedDiscoveryRequestId,
        ]);
        const failedDiscovery = await request('tools/list', {}, failedDiscoveryRequestId);
        expect(failedDiscovery).toHaveProperty('error');
        // Foundation89 requires a Call and Audit even when retained schema reading fails.
        expect.soft(failedDiscovery).toMatchObject({
          error: { data: { code: 'mcp-call-failed' } },
        });
        expect
          .soft(
            db.sqlite
              .prepare('SELECT * FROM capability_calls WHERE call_id = ?')
              .get(failedDiscoveryCallId)
          )
          .toMatchObject({
            capability_id: 'mcp.list-tools',
            completed_at: expect.any(String),
            error_code: 'mcp-call-failed',
            operation: 'mcp.list-tools',
            package_snapshot_id: environmentPackage.snapshotId,
            provider_ref: 'echo',
            status: 'failed',
            turn_id: environmentPackage.scope.turnId,
          });
        expect(
          db.sqlite
            .prepare('SELECT * FROM capability_calls WHERE call_id != ? ORDER BY call_id')
            .all(failedDiscoveryCallId)
        ).toEqual(retainedCalls);
        const addedAudits = listWorkspaceAuditEvents(db, workspaceId).filter(
          (event) => !retainedAudits.some((priorEvent) => priorEvent.id === event.id)
        );
        expect.soft(addedAudits).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              action: 'capability.admit',
              capabilityCallId: failedDiscoveryCallId,
            }),
            expect.objectContaining({
              action: 'capability.finish',
              capabilityCallId: failedDiscoveryCallId,
              errorCode: 'mcp-call-failed',
            }),
          ])
        );
        expect(listWorkspaceUsageRecords(db, workspaceId)).toEqual(retainedUsage);
        expect(workerMcpGateway.listTools).toHaveBeenCalledTimes(contacts);
        expect(workerMcpGateway.callTool).toHaveBeenCalledTimes(toolContacts);
        expect(
          db.sqlite.prepare('SELECT * FROM capability_calls WHERE call_id = ?').get(prior.id)
        ).toEqual(retainedCall);
        expect(listExportableMcpToolSchemaSnapshots(db, workspaceId)).toEqual(retainedSchemas);
      } finally {
        db.sqlite.close();
      }
    } finally {
      const preparations = [...getSchedulerPreparationClaims(coreDb).values()];
      for (const turn of store.listThreadTurns(workspaceId, threadId))
        native.executionFor(turn.id).completion.resolve();
      await Promise.allSettled(preparations);
      // Only after all original assertions: drain the real grant owner's outcome, not a new task.start.
      await drainDefinitionOutcome();
      await Promise.allSettled(
        taskAdmissions.mock.results
          .filter((result) => result.type === 'return')
          .map((result) => result.value.closeout)
      );
      taskAdmissions.mockRestore();
      await native.restore();
      await workerMcpGateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { fault: 'revocation', credential: 'bearer' },
    { fault: 'lineage', credential: 'bearer' },
    { fault: 'revocation', credential: 'session' },
  ] as const)(
    'uses the admitted admin credential for nonmember tool calls and denies revocation or lineage drift: $credential $fault',
    {
      timeout: 60_000,
    },
    async ({ fault, credential }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-mcp-admin-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const browserCredentials = {
        name: 'MCP Admin',
        email: 'mcp-admin@example.invalid',
        password: randomUUID(),
      };
      const bootstrap = ensureServerBootstrapToken(coreDb);
      if (!bootstrap) throw new Error('Fixture must issue initial bootstrap.');
      const consumed = await consumeServerBootstrapToken(coreDb, {
        token: bootstrap.token,
        ownerUserId: allocateEntityId('usr'),
        displayName: browserCredentials.name,
        email: browserCredentials.email,
        password: browserCredentials.password,
        tokenExpiresAt: '2099-01-01T00:00:00.000Z',
      });
      if (consumed.status !== 'consumed') throw new Error('Fixture bootstrap must complete.');
      expect(revokeOpenKitAccessTokenRecord(coreDb, consumed.tokenId)?.status).toBe('revoked');
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId,
      });
      const baseUrl = 'http://127.0.0.1:3000';
      const auth = createBetterAuth(coreDb, {
        mode: 'server',
        env: {
          BETTER_AUTH_URL: baseUrl,
          BETTER_AUTH_SECRET: randomUUID(),
        },
      });
      const catalog = {
        schemaVersion: 1 as const,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            id: 'echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking' as const,
            timeoutMs: 2_000,
            transport: {
              args: [fileURLToPath(new URL('./test-support/mcp-stdio-stub.mjs', import.meta.url))],
              command: process.execPath,
              environment: {},
              kind: 'stdio' as const,
            },
          },
        ],
      };
      const setup = createTestAgentSetup({
        mcpIds: ['echo'],
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const runtimeConfig = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Admin fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
        agentManifests: [setup.manifest],
        workspaceMcpServerCatalogs: [
          { catalog, path: join(dataRoot, 'catalog/catalog.json'), workspaceId },
        ],
      });
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => runtimeConfig,
      });
      if (fault === 'revocation') {
        // This Worker makes MCP calls but publishes no Workspace items after revocation.
        const dispatchEffect = native.sessionDispatch.effect.bind(native.sessionDispatch);
        vi.spyOn(native.sessionDispatch, 'effect').mockImplementation(
          async (requestOrConnection, carried) => {
            const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
            if (
              request.kind === 'file.export' &&
              String(request.input.relativePath).endsWith('/items.jsonl')
            ) {
              const stagingPath = join(mkdtempSync(join(dataRoot, 'peer-')), 'capture');
              fs.writeFileSync(stagingPath, '');
              return {
                stagingPath,
                byteLength: 0,
                sha256: `sha256:${createHash('sha256').digest('hex')}`,
              };
            }
            return carried ? dispatchEffect(requestOrConnection, carried) : dispatchEffect(request);
          }
        );
      }
      await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
      const callTool = vi.spyOn(workerMcpGateway, 'callTool');
      const app = createApp({
        auth,
        coreDb,
        store,
        mode: 'server',
        workerMcpGateway,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: null,
          initialSnapshot: runtimeConfig,
        }),
      });
      let cookie = '';
      const task = (secret: string, requestId: string) => {
        const [path, init] = operationRequest(
          'task.start',
          { workspaceId, threadId },
          {
            headers: credential === 'session' ? { cookie } : { authorization: `Bearer ${secret}` },
            body: JSON.stringify({ input: 'Call MCP as admin', requestId }),
          }
        );
        return app.request(new URL(path, baseUrl).toString(), init);
      };
      const transport = (serverId: string) =>
        new StreamableHTTPClientTransport(
          new URL(`/api/worker-capabilities/mcp/${serverId}`, baseUrl),
          {
            fetch: (input, init) => app.fetch(new Request(input, init)),
            requestInit: {
              headers: { authorization: `Bearer ${native.executor.capabilityToken}` },
            },
          }
        );
      const client = new Client({ name: 'admin-route-test', version: '1.0.0' });
      const generativeClient = new Client({
        name: 'admin-generative-route-test',
        version: '1.0.0',
      });
      const lineageClient = new Client({ name: 'admin-lineage-route-test', version: '1.0.0' });
      const taskAdmissions = vi.spyOn(productTurnStart, 'observeTurnAdmission');
      // The observer is shared across the file, even if this case times out before its joins finish.
      onTestFinished(() => {
        taskAdmissions.mockRestore();
      });
      const submitObservation = vi.spyOn(native.executor.executionBackend!, 'submit');
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      try {
        const registered = await auth.handler(
          new Request(`${baseUrl}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(browserCredentials),
          })
        );
        expect(registered.status).toBe(200);
        if (credential === 'session') {
          const setCookie = registered.headers.get('set-cookie');
          if (!setCookie) throw new Error('Administrator fixture must authenticate a Web session.');
          cookie = setCookie.split(';')[0]!;
        }
        const { user } = (await registered.json()) as { user: { id: string } };
        expect(isCanonicalUserActive(coreDb, user.id)).toBe(true);
        expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, user.id)).toBeNull();
        if (credential === 'session') {
          // The same authenticated ordinary session has no administrator authority before issuance.
          expect((await task('', '0190f4c8-0000-7000-8000-000000000743')).status).toBe(403);
          expect(submitObservation).not.toHaveBeenCalled();
        }
        const issued = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2099-01-01T00:00:00.000Z',
          ownerUserId: user.id,
          scope: 'server-admin',
          workspaceIds: [],
        });
        const started = await task(issued.secret, '0190f4c8-0000-7000-8000-000000000741');
        expect(started.status).toBe(202);
        const turn = StartTaskModeResponseSchema.parse(await started.json()).turn;
        const first = native.executionFor(turn.id);
        await first.launched.promise;
        await native.waitForStartup(native.executor.nativeLineage!.turnId);
        const environmentPackage = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(environmentPackage.scope).toMatchObject({ workspaceId, threadId, turnId: turn.id });
        const firstAdmission = findSchedulerAdmissionForTurn(coreDb, environmentPackage.scope);
        expect(firstAdmission?.serverAdminTokenId === issued.tokenId).toBe(true);
        expect(firstAdmission?.triggerActor).toEqual({ kind: 'user', id: user.id });
        expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, user.id)).toBeNull();
        // Start this authority scenario after its own original native submit completes.
        const firstAttempt = listSchedulerExecutionAttemptsForTurn(
          coreDb,
          environmentPackage.scope
        ).find((row) => row.inputRef === environmentPackage.snapshotId && row.phase === 'open');
        expect(firstAttempt).toBeDefined();
        const submissions = submitObservation.mock.calls.flatMap(([input], index) =>
          input.attemptId === firstAttempt!.attemptId &&
          input.inputRef === environmentPackage.snapshotId
            ? [submitObservation.mock.results[index]]
            : []
        );
        expect(submissions).toHaveLength(1);
        expect(submissions[0]?.type).toBe('return');
        await submissions[0]!.value;
        await client.connect(transport('echo'));
        await generativeClient.connect(transport('openkit-generative'));
        await expect(
          client.callTool({ arguments: { message: 'admin allowed' }, name: 'echo' })
        ).resolves.toMatchObject({ content: [{ text: 'admin allowed' }] });
        await expect(
          generativeClient.callTool({ arguments: {}, name: 'kernel_apps_list' })
        ).resolves.toMatchObject({ structuredContent: { items: [] } });
        expect(callTool).toHaveBeenCalledTimes(1);
        if (fault === 'revocation') {
          const blocker = openWorkspaceDb(dataRoot, workspaceId);
          const submissions = callTool.mock.calls.length;
          try {
            // Control-store owner: genuine post-setup Main writer contention must stay a safe refusal.
            blocker.sqlite.exec('BEGIN IMMEDIATE');
            const refusal: unknown = await client
              .callTool({
                arguments: { message: 'contended admission must not reach echo' },
                name: 'echo',
              })
              .then(
                () => undefined,
                (error: unknown) => error
              );
            expect(refusal).toMatchObject({
              data: {
                code: 'operation_storage_unavailable',
                status: 503,
                message: expect.stringMatching(/inspect.*(original|request|outcome)/i),
                commit: 'not-committed',
              },
            });
            const received = refusal as { message: string; data: { message: string } };
            expect(received.message).toContain(received.data.message);
            // DX pre-contact certainty is typed metadata; all other fields retain the no-retry oracle.
            const publicText = JSON.stringify({
              message: received.message,
              data: { ...received.data, commit: undefined },
            });
            expect(publicText).not.toContain(dataRoot);
            expect(publicText).not.toMatch(
              /SQLITE|database is locked|capability_calls|permission_decisions|audit_events|INSERT|DELETE|SELECT|not.?committed|roll.?back|safe.{0,12}retry|automatic.{0,12}retry|retry.{0,12}automatic/i
            );
            expect(callTool).toHaveBeenCalledTimes(submissions);
          } finally {
            if (blocker.sqlite.inTransaction) blocker.sqlite.exec('ROLLBACK');
            blocker.sqlite.close();
          }
          // A fresh real read observes progress after release without replaying the refused echo.
          await expect(
            generativeClient.callTool({ arguments: {}, name: 'kernel_apps_list' })
          ).resolves.toMatchObject({ structuredContent: { items: [] } });
          expect(callTool).toHaveBeenCalledTimes(submissions);
        }
        const allowed = listWorkspaceCapabilityCalls(workspaceDb, workspaceId).filter(
          (call) =>
            call.turnId === turn.id &&
            call.providerRef === 'echo' &&
            call.capabilityId === 'mcp.call-tool'
        );
        expect(allowed).toHaveLength(1);
        expect(allowed[0]).toMatchObject({
          status: 'succeeded',
          agentSessionId: environmentPackage.scope.agentSessionId,
          packageSnapshotId: environmentPackage.snapshotId,
        });
        const echoUsage = () =>
          listWorkspaceUsageRecords(workspaceDb, workspaceId).filter(
            (row) => row.providerRef === 'echo'
          );
        const usage = echoUsage();
        expect(usage.map((row) => row.responsibleUserId)).toEqual([user.id]);
        expect(usage[0]?.capabilityCallId === allowed[0]!.id).toBe(true);
        if (fault === 'revocation') {
          expect(revokeOpenKitAccessTokenRecord(coreDb, issued.tokenId)?.status).toBe('revoked');
          await expect(
            client.callTool({ arguments: { message: 'revoked' }, name: 'echo' })
          ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
          expect(callTool).toHaveBeenCalledTimes(1);
          expect(echoUsage()).toEqual(usage);
          if (credential === 'session') {
            const submissions = submitObservation.mock.calls.length;
            expect((await task('', '0190f4c8-0000-7000-8000-000000000744')).status).toBe(403);
            expect(submitObservation).toHaveBeenCalledTimes(submissions);
          }
        }
        first.completion.resolve();
        const closeouts = await Promise.allSettled(
          taskAdmissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        if (fault === 'revocation') {
          expect(['pending', 'running']).not.toContain(store.getTurnById(turn.id).status);
          return;
        }
        expect(closeouts.every((result) => result.status === 'fulfilled')).toBe(true);
        expect(store.getTurnById(turn.id).status).toBe('completed');
        expect(
          listSchedulerExecutionAttemptsForTurn(coreDb, environmentPackage.scope)
        ).toContainEqual(
          expect.objectContaining({
            inputRef: environmentPackage.snapshotId,
            phase: 'closed',
            disposition: 'accepted',
            fenceRef: expect.stringMatching(/\S/),
          })
        );
        const fresh = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2099-01-01T00:00:00.000Z',
          ownerUserId: user.id,
          scope: 'server-admin',
          workspaceIds: [],
        });
        const secondRequestId = '0190f4c8-0000-7000-8000-000000000742';
        const secondTriggerActor = { kind: 'user' as const, id: user.id };
        const secondInput = 'Call MCP as admin';
        const secondTurnId = deriveEntityId('tu', [
          JSON.stringify(secondTriggerActor),
          workspaceId,
          threadId,
          secondRequestId,
          null,
        ]);
        const secondEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          credentialRef: { kind: 'token', id: fresh.tokenId },
          queueEntryId: `queue_${secondTurnId}`,
          requestId: secondRequestId,
          requestedAgentId: setup.manifest.id,
          serverAdminTokenId: fresh.tokenId,
          text: secondInput,
          threadId,
          triggerActor: secondTriggerActor,
          turnId: secondTurnId,
          workspaceCwd: null,
          workspaceId,
          workspaceRoots: [],
        });
        const { turn: secondTurn } = await createNativeCommandTurn(
          store,
          { requestId: secondRequestId, agentId: setup.manifest.id },
          workspaceId,
          threadId,
          secondInput,
          secondTriggerActor,
          runtimeConfig.version,
          {
            agentId: setup.manifest.id,
            agentSessionId: environmentPackage.scope.agentSessionId,
            executorKind: 'worker',
            status: 'running',
            turnId: secondTurnId,
          }
        );
        expect(secondTurn.id).not.toBe(turn.id);
        expect(secondEntry.turnId).toBe(secondTurn.id);
        const firstUserMessage = store
          .getTurnById(turn.id)
          .items.find((item) => item.id === deriveEntityId('it', ['task-user', turn.id]));
        if (
          firstUserMessage?.type !== 'user-message' ||
          firstUserMessage.status !== 'completed' ||
          firstUserMessage.completedAt === null
        )
          throw new Error('The first Turn has no completed user message.');
        await store.createItem({
          actor: firstUserMessage.actor,
          completedAt: firstUserMessage.completedAt,
          createdAt: firstUserMessage.createdAt,
          id: deriveEntityId('it', ['task-user', secondTurn.id]),
          owner: firstUserMessage.owner,
          status: 'completed',
          // This admission stores the same request text. The first published Item is the expanded worker request.
          text: secondInput,
          threadId: firstUserMessage.threadId,
          turnId: secondTurn.id,
          type: 'user-message',
        });
        const secondEnvironmentPackage = await resolveAgentEnvironmentPackage({
          agentSessionId: environmentPackage.scope.agentSessionId,
          agentSetup: setup,
          backend: { kind: 'openshell' },
          captureCoverage: { scope: 'server', value: 'off' },
          createdAt: new Date().toISOString(),
          requestId: secondRequestId,
          triggerActor: secondTriggerActor,
          turn: secondTurn,
          workspaceCwd: null,
          workspaceMcpServerCatalog: catalog,
          workspaceRoots: [],
        });
        await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
          environmentPackage: secondEnvironmentPackage,
          createdAt: secondEnvironmentPackage.createdAt,
        });
        const secondRegistration = native.workerControlGateway.registerSession(
          secondEnvironmentPackage,
          { sandboxBindingRef: `binding_${secondTurn.id}` }
        );
        const readyTarget = readAdmittedTestNanoHost(coreDb, (sqlite) => {
          const original = getWorkerBackendSession({ sqlite }, firstAttempt!.attemptId);
          return original && getNanoHostRuntimeTarget({ sqlite }, original.runtimeTargetId);
        });
        if (!readyTarget) throw new Error('Original MCP RuntimeTarget is unavailable.');
        const submittedSecond = submitTestNanoHostWorkerLease(
          coreDb,
          secondEntry,
          `binding_${secondTurn.id}`,
          secondRegistration,
          { attemptId: testEntityId('attempt', `lease_${secondTurn.id}`), readyTarget }
        );
        expect(
          acceptSchedulerExecutionObservation(coreDb, {
            ...schedulerExecutionCorrelation(submittedSecond),
            disposition: 'accepted',
            execution: 'running',
            fenceRef: null,
            outcomeRef: null,
          })?.disposition
        ).toBe('accepted');
        native.executor.capabilityToken = secondRegistration.workerCapabilityToken;
        const secondPackage = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(secondPackage.scope).toMatchObject({ workspaceId, threadId, turnId: secondTurn.id });
        const secondAdmission = findSchedulerAdmissionForTurn(coreDb, secondPackage.scope);
        expect(secondAdmission?.serverAdminTokenId === fresh.tokenId).toBe(true);
        expect(secondAdmission?.triggerActor).toEqual({ kind: 'user', id: user.id });
        expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, user.id)).toBeNull();
        await lineageClient.connect(transport('echo'));
        expect((await lineageClient.listTools()).tools.map((tool) => tool.name)).toContain('echo');
        const attempt = listSchedulerExecutionAttemptsForTurn(coreDb, secondPackage.scope).find(
          (row) => row.inputRef === secondPackage.snapshotId && row.phase === 'open'
        );
        expect(attempt).toBeDefined();
        // Contradict only the valid second admission's package after current discovery succeeds.
        try {
          coreDb.sqlite
            .prepare('UPDATE scheduler_execution_attempts SET input_ref = ? WHERE attempt_id = ?')
            .run(environmentPackage.snapshotId, attempt!.attemptId);
          await expect(
            lineageClient.callTool({ arguments: { message: 'mismatched' }, name: 'echo' })
          ).rejects.toSatisfy((error: unknown) => {
            // The changed Core tuple no longer resolves a bearer against its original grant.
            expect(error).toMatchObject({ data: { status: 401 } });
            expect(JSON.parse((error as { data: { text: string } }).data.text)).toMatchObject({
              error: { data: { code: 'worker_control_unauthorized' } },
            });
            return true;
          });
          expect(callTool).toHaveBeenCalledTimes(1);
          expect(echoUsage()).toEqual(usage);
        } finally {
          coreDb.sqlite
            .prepare('UPDATE scheduler_execution_attempts SET input_ref = ? WHERE attempt_id = ?')
            .run(attempt!.inputRef, attempt!.attemptId);
        }
        await expect(
          lineageClient.callTool({ arguments: { message: 'lineage allowed' }, name: 'echo' })
        ).resolves.toMatchObject({ content: [{ text: 'lineage allowed' }] });
        expect(callTool).toHaveBeenCalledTimes(2);
      } finally {
        const preparations = [...getSchedulerPreparationClaims(coreDb).values()];
        await Promise.allSettled([client.close(), generativeClient.close(), lineageClient.close()]);
        const admissions = taskAdmissions.mock.results.flatMap((result) =>
          result.type === 'return' ? [result.value] : []
        );
        const submittedTurnIds = new Set<string>();
        for (const admission of admissions) {
          const admitted = await Promise.race([
            admission.accepted.then(
              (admittedTurn) => admittedTurn,
              () => null
            ),
            admission.closeout.then(
              () => null,
              () => null
            ),
          ]);
          if (!admitted) continue;
          submittedTurnIds.add(admitted.id);
          const execution = native.executionFor(admitted.id);
          // Final status is armed only after native start acceptance. Releasing earlier stalls closeout.
          const started = await Promise.race([
            execution.launched.promise.then(
              () => true,
              () => false
            ),
            admission.closeout.then(
              () => false,
              () => false
            ),
          ]);
          if (!started) continue;
          execution.completion.resolve();
          await admission.closeout.catch(() => undefined);
        }
        for (const threadTurn of store.listThreadTurns(workspaceId, threadId)) {
          if (submittedTurnIds.has(threadTurn.id)) continue;
          native.executionFor(threadTurn.id).completion.resolve();
        }
        await Promise.allSettled(preparations);
        await Promise.allSettled(admissions.map((admission) => admission.closeout));
        submitObservation.mockRestore();
        await native.restore();
        await workerMcpGateway.close();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { policy: 'unchanged', receipt: 'retained' },
    { policy: 'changed', receipt: 'retained' },
    { policy: 'unchanged', receipt: 'pruned at day eight' },
    { policy: 'changed', receipt: 'pruned at day eight' },
  ] as const)(
    're-evaluates $policy captured MCP authority after collecting a conversation Task checkpoint (receipt $receipt)',
    { timeout: 60_000 },
    async ({ policy, receipt }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-conversation-mcp-'));
      const coreDb = openCopiedMcpCore(dataRoot);
      const userId = ensureLocalUser(coreDb);
      const store = await reopenCopiedMcpStore(dataRoot);
      const workspaceId = DEMO_WORKSPACE_ID;
      const origin = await store.createThread(workspaceId, 'Conversation before Task');
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      const upstream = await createMcpHttpStub();
      const calls = () =>
        upstream.observed.filter((request) => request.endsWith('|POST|tools/call'));
      const catalog = {
        schemaVersion: 1 as const,
        servers: [
          {
            id: 'echo',
            enabled: true,
            allowedTools: ['echo'],
            credentialBindings: [],
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking' as const,
            timeoutMs: 2_000,
            transport: { kind: 'http' as const, endpoint: upstream.url },
          },
        ],
      };
      const { manifest } = createTestAgentSetup({
        mcpIds: ['echo'],
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        openKitConfig: { defaults: { defaultAgentId: manifest.id } },
        workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Agent OpenRouter',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        agentManifests: [manifest],
        workspaceMcpServerCatalogs: [
          { catalog, path: join(dataRoot, 'catalog.json'), workspaceId },
        ],
      });
      const mediation = await admitTestMcpApproval({
        coreDb,
        workspaceId,
        serverId: 'echo',
        toolName: 'echo',
        userId,
        threadId: origin.id,
        turnId: testEntityId('tu', 'conversation-mcp-policy'),
      });
      snapshot.openKitConfig.policy = { ...snapshot.openKitConfig.policy, mediation };
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => snapshot,
      });
      await admitTestNativeEnvironmentForRoot(coreDb, manifest);
      const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
      const app = createApp({
        coreDb,
        store,
        workerMcpGateway,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: null,
          initialSnapshot: snapshot,
        }),
      });
      let taskThreadId: string | undefined;
      const client = new Client({ name: 'conversation-pending-echo', version: '1' });
      try {
        const requestId = randomUUID();
        const started = await app.request(
          ...operationRequest(
            'conversation.submit',
            { workspaceId, threadId: origin.id },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                input: 'Call echo',
                requestId,
                targetRef: 'new-task-worker',
                artifactRefs: [],
              }),
            }
          )
        );
        expect(started.status, await started.clone().text()).toBe(202);
        const { turn, receivingThreadId: threadId } = SubmitConversationResponseSchema.parse(
          await started.json()
        );
        taskThreadId = threadId;
        expect(threadId).not.toBe(origin.id);
        const execution = native.executionFor(turn.id);
        await execution.launched.promise;
        await native.waitForStartup(turn.id);
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://nanocore.test/api/worker-capabilities/mcp/echo'),
            {
              fetch: (input, init) => app.fetch(new Request(input, init)),
              requestInit: {
                headers: { authorization: `Bearer ${native.executor.capabilityToken}` },
              },
            }
          )
        );
        await client.listTools();
        const pending = await client.callTool({
          name: 'echo',
          arguments: { message: 'captured effect' },
        });
        expect(pending.structuredContent).toMatchObject({ status: 'pending-approval' });
        expect(calls()).toHaveLength(0);
        const [captured] = listThreadPendingRequests(workspaceDb.sqlite, workspaceId, threadId);
        expect(captured).toMatchObject({
          kind: 'approval',
          state: 'pending',
          raisingTurnId: turn.id,
        });

        await client.close();
        execution.completion.resolve();
        await execution.execution;
        const checkpoint = await vi.waitFor(() => {
          const record = getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turn.id);
          expect(record?.stage).toBe('completed');
          return record!;
        });
        expect(
          await classifyDirectTaskCheckpointAfterSchedulerRecovery({
            coreDb,
            store,
            workspaceDb,
            checkpoint,
          })
        ).toBe('complete');
        expect(getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turn.id)).toBeNull();

        if (receipt === 'pruned at day eight') {
          const originalReceipt = workspaceDb.sqlite.prepare(
            "SELECT 1 FROM idempotency_requests WHERE command_name = 'conversation.submit' AND request_id = ?"
          );
          expect(originalReceipt.get(requestId)).toBeDefined();
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
          const write = await app.request(
            ...operationRequest(
              'thread.create',
              { workspaceId },
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  name: 'Prune expired Workspace receipts',
                  visibility: 'workspace',
                  requestId: randomUUID(),
                }),
              }
            )
          );
          expect(write.status, await write.clone().text()).toBe(200);
          expect(originalReceipt.get(requestId)).toBeUndefined();
          expect(readPendingRequest(workspaceDb.sqlite, captured!.requestId)?.state).toBe(
            'pending'
          );
        }
        if (policy === 'changed') snapshot.openKitConfig.policy.mediation = EMPTY_POLICY_DOCUMENT;
        const response = await app.request(
          ...operationRequest(
            'approval.respond',
            {
              workspaceId,
              threadId,
              turnId: turn.id,
              approvalRequestId: captured!.requestId,
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ decision: 'granted', requestId: randomUUID() }),
            }
          )
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expect(ApprovalRequestSchema.parse(await response.json()).status).toBe('granted');
        expect.soft(readPendingRequest(workspaceDb.sqlite, captured!.requestId)).toMatchObject({
          resolution: 'granted',
          disposition: policy === 'unchanged' ? 'approved-executed' : 'execution-error',
          dispositionReason: policy === 'unchanged' ? null : 'policy-changed',
        });
        expect.soft(calls()).toHaveLength(policy === 'unchanged' ? 1 : 0);
        expect(listExportableWorkspacePermissionDecisions(workspaceDb, workspaceId)).toContainEqual(
          expect.objectContaining({
            approvalId: captured!.requestId,
            result: policy === 'unchanged' ? 'allow' : 'deny',
            ...(policy === 'changed' ? { reasonCode: 'mcp_approval_submission_refused' } : {}),
            contextSummary: expect.objectContaining({
              capabilityCallId: executionCallIdForRequest(captured!.requestId),
            }),
          })
        );
      } finally {
        vi.useRealTimers();
        await client.close();
        native.executor.completion.resolve();
        if (taskThreadId) {
          for (const turn of store.listThreadTurns(workspaceId, taskThreadId))
            native.executionFor(turn.id).completion.resolve();
        }
        await Promise.allSettled(getSchedulerPreparationClaims(coreDb).values());
        await native.restore();
        await workerMcpGateway.close();
        await upstream.close();
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(dataRoot);
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    'unchanged',
    'deny',
    'revoke',
    'known-error',
    'unknown-effect',
    'no-contact',
    'credential-after-claim',
    'catalog-after-claim',
    'grant-after-claim',
  ] as const)(
    're-evaluates current authority before granting a captured MCP call: %s',
    {
      // Contract is 16 pending calls plus snapshot retention. Three times the
      // slower of hosted completion (22.5s) and the loaded local run (30.9s).
      timeout: 95_000,
    },
    async (change) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-pending-mcp-'));
      const coreDb = openCopiedMcpCore(dataRoot);
      ensureLocalUser(coreDb);
      let store = await reopenCopiedMcpStore(dataRoot);
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      const userId = 'usr_00000000-0000-7000-8000-000000000001';
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 7) });
      vaultUnlockState.backend().store({
        material: 'pending-secret-canary',
        metadata: { ownerScope: 'workspace', workspaceId },
        referenceId: 'vault_00000000-0000-7ca0-a71c-0b929d838497',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator:
          'encrypted-file://workspace/ws_00000000-0000-7000-8000-000000000001/vault/vault_00000000-0000-7ca0-a71c-0b929d838497',
        displayName: 'Pending echo credential',
        ownerScope: 'workspace',
        referenceId: 'vault_00000000-0000-7ca0-a71c-0b929d838497',
        secretKind: 'api-key',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const publicGrant = await createVaultGrant(coreDb, {
        grantId: testEntityId('grant', 'pending_echo'),
        vaultReferenceId: 'vault_00000000-0000-7ca0-a71c-0b929d838497',
        ownerScope: 'workspace',
        workspaceId,
        lifetime: 'workspace',
        allowedInjectionPaths: ['gateway-only'],
      });
      expect(publicGrant.allowedInjectionPaths).toEqual(['gateway-only']);
      expect(JSON.stringify(publicGrant)).not.toContain('pending-secret-canary');
      const catalog = {
        schemaVersion: 1 as const,
        servers: [
          {
            id: 'echo',
            enabled: true,
            allowedTools: ['echo'],
            credentialBindings: [
              {
                sink: { kind: 'env' as const, name: 'PENDING_ECHO_SECRET' },
                slot: 'auth',
                vaultGrantId: publicGrant.grantId,
              },
            ],
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking' as const,
            timeoutMs: 2_000,
            transport: {
              kind: 'stdio' as const,
              command: process.execPath,
              args: [fileURLToPath(new URL('./test-support/mcp-stdio-stub.mjs', import.meta.url))],
              environment: {},
            },
          },
        ],
      };
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Agent OpenRouter',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        dataRoot,
        workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
        agentManifests: [
          createTestAgentSetup({
            mcpIds: ['echo'],
            requiredCapabilities: ['trusted-worker-inference-relay'],
          }).manifest,
        ],
        workspaceMcpServerCatalogs: [
          {
            catalog,
            path: join(dataRoot, 'catalog.json'),
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          },
        ],
      });
      snapshot.openKitConfig.policy = {
        ...snapshot.openKitConfig.policy,
        mediation: await admitTestMcpApproval({
          coreDb,
          workspaceId,
          serverId: 'echo',
          toolName: 'echo',
          userId: 'usr_00000000-0000-7000-8000-000000000001',
          threadId,
          turnId: testEntityId('tu', 'pending-mcp-policy'),
        }),
      };
      const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
      const originalCallTool = workerMcpGateway.callTool.bind(workerMcpGateway);
      const upstream = vi.spyOn(workerMcpGateway, 'callTool');
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => snapshot,
      });
      let nativeRestore: Promise<void> | undefined;
      const restoreNative = () => (nativeRestore ??= native.restore());
      await admitTestNativeEnvironmentForRoot(coreDb, snapshot.agentManifests[0]!);
      const captureApp = createApp({
        coreDb,
        store,
        workerMcpGateway,
        vaultUnlockState,
        fileAdmission: native.fileAdmission,
        turnExecutor: native.executor,
        workerControlGateway: native.workerControlGateway,
        runtimeConfigManager: createRuntimeConfigManager({
          dataRoot: null,
          initialSnapshot: snapshot,
        }),
      });
      const taskRequest = operationRequest(
        'task.start',
        { workspaceId, threadId },
        {
          body: JSON.stringify({
            input: 'Call echo',
            requestId: '0190f4c8-0000-7000-8000-000000000701',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      );
      const taskAdmissions = vi.spyOn(productTurnStart, 'observeTurnAdmission');
      const client = new Client({ name: 'pending-echo', version: '1' });
      let originalPendingNativeRequest: Request | undefined;
      try {
        const started = await captureApp.request(...taskRequest);
        expect(started.status, await started.clone().text()).toBe(202);
        const { turn } = StartTaskModeResponseSchema.parse(await started.json());
        await native.executor.launched.promise;
        await native.waitForStartup(native.executor.nativeLineage!.turnId);
        const environmentPackage = native.workerControlGateway.authenticatePackageToken(
          `Bearer ${native.executor.capabilityToken}`,
          { tokenFamily: 'capability' }
        );
        expect(JSON.stringify(environmentPackage)).not.toContain('pending-secret-canary');
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://nanocore.test/api/worker-capabilities/mcp/echo'),
            {
              fetch: async (input, init) => {
                const request = new Request(input, init);
                if (
                  change === 'unchanged' &&
                  request.method === 'POST' &&
                  !originalPendingNativeRequest
                ) {
                  const message = await request.clone().json();
                  if (message.method === 'tools/call')
                    originalPendingNativeRequest = request.clone();
                }
                return captureApp.fetch(request);
              },
              requestInit: {
                headers: { authorization: `Bearer ${native.executor.capabilityToken}` },
              },
            }
          )
        );
        await client.listTools();
        const pending = await client.callTool({
          name: 'echo',
          arguments: { message: 'captured effect' },
        });
        expect(pending.isError).toBe(true);
        expect(pending.structuredContent).toMatchObject({ status: 'pending-approval' });
        expect(upstream).not.toHaveBeenCalled();
        if (change === 'unchanged') {
          const boundDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
          const countCalls = () => listWorkspaceCapabilityCalls(boundDb, workspaceId).length;
          const originalCalls = listWorkspaceCapabilityCalls(boundDb, workspaceId);
          const originalUsage = listWorkspaceUsageRecords(boundDb, workspaceId);
          const originalPending = listThreadPendingRequests(boundDb.sqlite, workspaceId, threadId);
          expect(originalCalls.filter((call) => call.operation === 'mcp.call-tool')).toEqual([
            expect.objectContaining({ status: 'denied' }),
          ]);
          if (!originalPendingNativeRequest)
            throw new Error('Expected the original native Tool request.');
          const replay = await captureApp.fetch(originalPendingNativeRequest.clone());
          expect(replay.status).toBe(200);
          expect((await replay.json()).result).toEqual(pending);
          expect(listWorkspaceCapabilityCalls(boundDb, workspaceId)).toEqual(originalCalls);
          expect(listWorkspaceUsageRecords(boundDb, workspaceId)).toEqual(originalUsage);
          expect(listThreadPendingRequests(boundDb.sqlite, workspaceId, threadId)).toEqual(
            originalPending
          );
          for (let repeat = 0; repeat < 2; repeat++) {
            const beforeDuplicate = listWorkspaceCapabilityCalls(boundDb, workspaceId);
            const duplicate = await client.callTool({
              name: 'echo',
              arguments: { message: 'captured effect' },
            });
            expect(duplicate.structuredContent).toEqual(pending.structuredContent);
            // Supply202/215 accounts for each distinct native request, even without Tool contact.
            const added = listWorkspaceCapabilityCalls(boundDb, workspaceId).filter(
              (call) => !beforeDuplicate.some((prior) => prior.id === call.id)
            );
            expect
              .soft(added)
              .toEqual([expect.objectContaining({ operation: 'mcp.call-tool', status: 'denied' })]);
            expect(listWorkspaceUsageRecords(boundDb, workspaceId)).toEqual(originalUsage);
            expect(listThreadPendingRequests(boundDb.sqlite, workspaceId, threadId)).toEqual(
              originalPending
            );
            expect(upstream).not.toHaveBeenCalled();
          }
          for (let index = 1; index < 16; index += 1)
            expect(
              (
                await client.callTool({
                  name: 'echo',
                  arguments: { message: `different captured ${index}` },
                })
              ).isError
            ).toBe(true);
          const beforeLimit = countCalls();
          const usageBeforeLimit = listWorkspaceUsageRecords(boundDb, workspaceId);
          const pendingBeforeLimit = listThreadPendingRequests(
            boundDb.sqlite,
            workspaceId,
            threadId
          );
          await expect(
            client.callTool({ name: 'echo', arguments: { message: 'seventeenth captured' } })
          ).rejects.toMatchObject({ data: { code: 'request_limit_reached' } });
          expect.soft(countCalls()).toBe(beforeLimit + 1);
          expect(listWorkspaceUsageRecords(boundDb, workspaceId)).toEqual(usageBeforeLimit);
          expect(listThreadPendingRequests(boundDb.sqlite, workspaceId, threadId)).toEqual(
            pendingBeforeLimit
          );
          boundDb.sqlite.close();
        }
        if (change === 'unchanged') {
          const evidenceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
          const captured = listThreadPendingRequests(evidenceDb.sqlite, workspaceId, threadId);
          const project = (id: string, userId = 'usr_00000000-0000-7000-8000-000000000001') =>
            projectApprovalEffect({
              record: readPendingRequest(evidenceDb.sqlite, id)!,
              store,
              coreDb,
              actor: { kind: 'local', userId },
            });
          const details = captured.map((row) => project(row.requestId));
          expect(details.every((detail) => detail.status === 'available')).toBe(true);
          expect(
            new Set(details.map((detail) => detail.status === 'available' && detail.detail)).size
          ).toBe(16);
          const beforeRead = listThreadPendingRequests(evidenceDb.sqlite, workspaceId, threadId);
          project(captured[0]!.requestId);
          expect(listThreadPendingRequests(evidenceDb.sqlite, workspaceId, threadId)).toEqual(
            beforeRead
          );
          expect(JSON.stringify(details)).not.toContain('pending-secret-canary');
          expect(JSON.stringify(store.listAllItems())).not.toContain('captured effect');
          evidenceDb.sqlite.close();
        }
        expect(store.getTurnById(turn.id).status).toBe('running');
        const approvalItem = store
          .listThreadItems(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001'
          )
          .find((item) => item.type === 'approval-request');
        if (!approvalItem || approvalItem.type !== 'approval-request')
          throw new Error('Missing approval request.');
        await client.close();
        native.executor.completion.resolve();
        await native.executor.execution;
        expect(store.getTurnById(turn.id).status).toBe('completed');
        const replay = await captureApp.request(...taskRequest);
        expect(replay.status, await replay.clone().text()).toBe(202);
        expect(StartTaskModeResponseSchema.parse(await replay.json()).turn.id).toBe(turn.id);
        expect(native.executor.launches).toBe(1);
        expect(upstream).not.toHaveBeenCalled();
        await restoreNative();
        await shutdownControlStoreWorkerClient();
        // Reopen real products for the response module; delivery is a separate covered owner.
        store = new FsStore({ dataRoot });
        const dependencies = {
          coreDb,
          openWorkspace: (id: string) => openWorkspaceDb(dataRoot, id),
        };
        store.startPendingRequestDelivery(dependencies);
        if (change === 'revoke') await revokeVaultGrant(coreDb, { grantId: publicGrant.grantId });
        const resolved = vi.spyOn(vaultUnlockState.backend(), 'resolve');
        if (change === 'credential-after-claim') {
          const callTool = originalCallTool;
          upstream.mockImplementationOnce(async (input) => {
            expect(resolved).toHaveBeenCalled();
            const db = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
            try {
              expect(readPendingRequest(db.sqlite, approvalItem.approvalRequestId)).toMatchObject({
                claim: 'claimed',
              });
            } finally {
              db.sqlite.close();
            }
            snapshot.agentManifests.splice(0);
            return callTool(input);
          });
        }
        if (change === 'known-error' || change === 'unknown-effect' || change === 'no-contact') {
          upstream.mockRejectedValueOnce(
            new WorkerMcpGatewayCallError(
              'mcp-call-failed',
              'Synthetic captured failure.',
              502,
              change === 'known-error'
                ? 'contacted'
                : change === 'no-contact'
                  ? 'not-contacted'
                  : 'unknown'
            )
          );
        }
        const refusedAfterClaim =
          change === 'catalog-after-claim' || change === 'grant-after-claim';
        const executed = change !== 'deny' && change !== 'revoke' && !refusedAfterClaim;
        const disposition =
          change === 'deny'
            ? 'denied-not-executed'
            : change === 'unknown-effect'
              ? 'outcome-unknown'
              : refusedAfterClaim || ['known-error', 'no-contact', 'revoke'].includes(change)
                ? 'execution-error'
                : 'approved-executed';
        const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
        await openTestNativeWorkspace(workspaceDb);
        const captured = readPendingRequest(workspaceDb.sqlite, approvalItem.approvalRequestId)!;
        let prepared: PreparedCapturedPendingCall | undefined;
        let executionCall: Awaited<ReturnType<typeof admitCapturedPendingCall>> | undefined;
        const context = { catalog, coreDb, workspaceDb, workerMcpGateway, record: captured };
        const respond = () =>
          respondRecordedApproval({
            store,
            sqlite: workspaceDb.sqlite,
            workspaceId,
            threadId,
            coreDb,
            approvalRequestId: captured.requestId,
            decision: change === 'deny' ? 'denied' : 'granted',
            actorId: userId,
            requestActor: { kind: 'local', userId },
            dependencies,
            prepare: async () => {
              prepared = await prepareCapturedPendingCall({
                actor: { userId },
                ...context,
                vaultBackend: () => vaultUnlockState.backend(),
                reviewPolicy: (record, actor) =>
                  reviewCapturedMcpPolicy({
                    record,
                    actor,
                    workspaceDb,
                    catalog,
                    interception: new PolicyInterception(),
                    routes: {
                      goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
                      coreDb,
                      store,
                      workerMcpGateway,
                      vaultUnlockState,
                      workerControlGateway: native.workerControlGateway,
                      runtimeConfig: () => snapshot,
                    },
                  }),
              });
            },
            evaluate: () =>
              evaluateCapturedPendingCall({
                manifest:
                  snapshot.agentManifests.find((row) => row.id === captured.agentId) ?? null,
                ...context,
                sqlite: workspaceDb.sqlite,
                prepared,
              }),
            admitExecution: async (failure) => {
              executionCall = await admitCapturedPendingCall(
                captured,
                workspaceDb,
                '00000000-0000-4000-8000-000000000117',
                prepared,
                failure
              );
              if (refusedAfterClaim) {
                // The approval owner has claimed this exact call; prepared material is still private.
                expect(readPendingRequest(workspaceDb.sqlite, captured.requestId)).toMatchObject({
                  claim: 'claimed',
                });
                expect(prepared).toMatchObject({
                  failed: false,
                  credentials: { environment: { PENDING_ECHO_SECRET: 'pending-secret-canary' } },
                });
                if (change === 'catalog-after-claim') {
                  // The execution input can advance independently of the prepared Policy view.
                  context.catalog = {
                    ...catalog,
                    servers: [
                      { ...catalog.servers[0]!, timeoutMs: catalog.servers[0]!.timeoutMs + 1 },
                    ],
                  };
                  expect(
                    resolveWorkspaceMcpServer({ catalog: context.catalog, serverId: 'echo' })
                      .catalogDigest
                  ).not.toBe(captured.catalogRevision);
                } else {
                  await revokeVaultGrant(coreDb, { grantId: publicGrant.grantId });
                }
                expect(prepared?.mediation?.current()).toBe(true);
              }
              return executionCall.refusal;
            },
            execute: (record) =>
              executeCapturedPendingCall({
                ...context,
                record,
                prepared,
                executionCall,
              }),
          });
        const response = await respond();
        resolved.mockRestore();
        expect(upstream).toHaveBeenCalledTimes(executed ? 1 : 0);
        if (change === 'unchanged') {
          expect(upstream.mock.calls[0]?.[0]).toMatchObject({
            toolName: 'echo',
            arguments: { message: 'captured effect' },
            credentials: { environment: { PENDING_ECHO_SECRET: 'pending-secret-canary' } },
          });
        }
        try {
          expect(response).toMatchObject({
            state: 'resolved',
            resolution: change === 'deny' ? 'denied' : 'granted',
            disposition,
            claim: change === 'deny' ? 'unclaimed' : 'finished',
            executionCallId:
              change === 'deny' ? null : executionCallIdForRequest(captured.requestId),
          });
          const callId = executionCallIdForRequest(captured.requestId);
          const calls = listWorkspaceCapabilityCalls(workspaceDb, workspaceId);
          expect(calls.filter((call) => call.id === callId)).toEqual(
            change === 'deny'
              ? []
              : [
                  expect.objectContaining({
                    status:
                      disposition === 'approved-executed'
                        ? 'succeeded'
                        : disposition === 'outcome-unknown'
                          ? 'unknown'
                          : 'failed',
                    ...(change === 'revoke' || refusedAfterClaim
                      ? { upstreamContacted: false }
                      : {}),
                  }),
                ]
          );
          const usage = listWorkspaceUsageRecords(workspaceDb, workspaceId);
          expect(usage.filter((row) => row.capabilityCallId === callId)).toHaveLength(
            executed && change !== 'no-contact' ? 1 : 0
          );
          if (change !== 'deny')
            expect(
              listExportableWorkspacePermissionDecisions(workspaceDb, workspaceId)
            ).toContainEqual(
              expect.objectContaining({
                approvalId: captured.requestId,
                result: change === 'revoke' ? 'deny' : 'allow',
                contextSummary: expect.objectContaining({ capabilityCallId: callId }),
              })
            );
          expect(JSON.stringify(response)).not.toContain('pending-secret-canary');
          await expect(respond()).rejects.toMatchObject({ code: 'request_not_pending' });
          expect(listWorkspaceCapabilityCalls(workspaceDb, workspaceId)).toEqual(calls);
          expect(listWorkspaceUsageRecords(workspaceDb, workspaceId)).toEqual(usage);
          expect(upstream).toHaveBeenCalledTimes(executed ? 1 : 0);
          if (change === 'unchanged') {
            await openTestNativeWorkspace(workspaceDb);
            const scope = { workspaceDb, workspaceId, catalogEntryId: 'echo' };
            const currentId = () =>
              readCurrentMcpToolSchemaSnapshot({ ...scope, pinnedSchemaSnapshotId: null })
                ?.schemaSnapshotId;
            type Tool = { name: string; inputSchema: Record<string, unknown> };
            const tool = (v: string | number) => ({ inputSchema: { const: v }, name: 'echo' });
            const record = async (id: string, tools: Tool[]) =>
              await recordMcpToolSchemaSnapshot({
                environmentPackage,
                serverId: 'echo',
                source: 'live',
                schemaSnapshotId: id,
                tools,
                workspaceDb,
                workspaceId,
              });
            const retained = (id: string) =>
              readRetainedMcpToolSchemaSnapshot({ ...scope, schemaSnapshotId: id });
            const referencedId = captured.schemaSnapshotId!;
            const referenced = retained(referencedId);
            expect(referenced).not.toBeNull();
            expect(
              listExportableMcpToolSchemaSnapshots(workspaceDb, workspaceId).find(
                (row) => row.schemaSnapshotId === referencedId
              )?.source
            ).toBe('live');
            for (const label of ['a', 'b', 'a']) await record(`mcpsnap_${label}`, [tool(label)]);
            expect(currentId()).toBe('mcpsnap_a');
            const tools = [{ inputSchema: { type: 'object' }, name: 'imported' }];
            const history = (id: string, catalogEntryId: string) => ({
              capturedAt: '2099-01-01T00:00:00.000Z',
              catalogEntryId,
              contentDigest: mcpToolSchemaContentDigest(tools),
              toolsJson: canonicalJsonText(canonicalMcpToolSchemas(tools)),
              schemaSnapshotId: id,
              serverVersion: '1.0.0',
              source: 'aep' as const,
              sourceRef: 'aep_history',
              tools,
              workspaceId,
            });
            await shutdownControlStoreWorkerClient();
            importMcpToolSchemaSnapshots(workspaceDb, [
              history('mcpsnap_imported_history', 'echo'),
            ]);
            await openTestNativeWorkspace(workspaceDb);
            expect(currentId()).toBe('mcpsnap_a');
            const captures = () =>
              listWorkspaceAuditEvents(workspaceDb, workspaceId).filter(
                (event) =>
                  event.action === 'mcp.schema.capture' &&
                  event.resource === 'mcp-schema:mcpsnap_imported_history'
              );
            const beforePromotion = captures().length;
            await record('mcpsnap_imported_history', tools);
            await record('mcpsnap_imported_history', tools);
            expect(captures()).toHaveLength(beforePromotion + 1);
            expect(currentId()).toBe('mcpsnap_imported_history');
            await shutdownControlStoreWorkerClient();
            importMcpToolSchemaSnapshots(workspaceDb, [history('mcpsnap_cross_catalog', 'other')]);
            await openTestNativeWorkspace(workspaceDb);
            const beforeConflict = listExportableMcpToolSchemaSnapshots(workspaceDb, workspaceId);
            await expect(async () => await record('mcpsnap_cross_catalog', tools)).rejects.toThrow(
              Error
            );
            expect(listExportableMcpToolSchemaSnapshots(workspaceDb, workspaceId)).toEqual(
              beforeConflict
            );
            const churn = Array.from({ length: 10 }, (_, index) => `mcpsnap_retention_${index}`);
            for (const [index, id] of churn.entries()) {
              await record(id, [tool(index)]);
            }
            expect(churn.some((id) => retained(id) === null)).toBe(true);
            expect(retained(referencedId)).toEqual(referenced);
            expect(currentId()).toBe(churn.at(-1));
          }
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await client.close().catch(() => undefined);
        native.executor.completion.resolve();
        if (native.executor.launches) await native.executor.execution.catch(() => undefined);
        await Promise.allSettled(
          taskAdmissions.mock.results
            .filter((result) => result.type === 'return')
            .map((result) => result.value.closeout)
        );
        taskAdmissions.mockRestore();
        await restoreNative();
        await workerMcpGateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('maps the bounded MCP failure table without extra tool effects', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-mcp-failures-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const ownerCreatedAt = Date.now();
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
        ) VALUES ('usr_00000000-0000-780b-b93c-e2479beb99f1', 'Backup owner', 'backup@example.com', false, ?, ?, 'human', 'active', NULL)`
      )
      .run(ownerCreatedAt, ownerCreatedAt);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-780b-b93c-e2479beb99f1',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const memberCreatedAt = new Date().toISOString();
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id, joined_at,
          removed_at, revision, created_at, updated_at
        ) VALUES ('ws_00000000-0000-7000-8000-000000000001', 'usr_00000000-0000-7000-8000-000000000001', 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(memberCreatedAt, memberCreatedAt, memberCreatedAt);
    const { turn, requestId: commandRequestId } = await createMcpCommandTurn(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Classify MCP failures',
      {
        id: 'usr_00000000-0000-7000-8000-000000000001',
        kind: 'user',
      }
    );
    const server = (id: string, schemaPolicy: 'pinned' | 'tracking' = 'tracking') => ({
      allowedTools: ['echo'],
      credentialBindings: [],
      enabled: true,
      id,
      pinnedSchemaSnapshotId: schemaPolicy === 'pinned' ? 'mcpsnap_expected' : null,
      componentVersionDigest: `sha256:${'6'.repeat(64)}`,
      bindingRevision: 1,
      lineage: { pluginMemberKey: null, pluginVersionDigest: null },
      schemaPolicy,
      timeoutMs: 100,
      transport: { args: [], command: process.execPath, environment: {}, kind: 'stdio' as const },
    });
    const catalog = {
      schemaVersion: 1 as const,
      servers: [
        server('echo'),
        server('duplicate'),
        server('pinned', 'pinned'),
        server('unavailable'),
        server('whitespace'),
        server('authority-race'),
        server('gate-race'),
        server('schema-cancel'),
        server('near-limit'),
      ],
    };
    let environmentPackage = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSessionId: testEntityId('as', 'as_mcp_failures'),
      agentSetup: createTestAgentSetup({
        mcpIds: [
          'echo',
          'duplicate',
          'pinned',
          'unavailable',
          'whitespace',
          'authority-race',
          'gate-race',
          'schema-cancel',
          'near-limit',
        ],
      }),
      backend: { kind: 'openshell' },
      createdAt: '2026-09-03T00:00:00.000Z',
      requestId: commandRequestId,
      triggerActor: turn.triggerActor,
      turn,
      workspaceCwd: '/workspace',
      workspaceMcpServerCatalog: catalog,
      workspaceRoots: [],
    });
    const authorizedEnvironmentPackage = environmentPackage;
    recordMcpWorkerLineage(coreDb, environmentPackage);
    // Retain the canonical AgentSession and named AEP for publication repair.
    await store.createAgentSession({
      agentId: environmentPackage.agent.agentId,
      createdAt: '2026-09-03T00:00:00.000Z',
      id: environmentPackage.scope.agentSessionId,
      message: null,
      status: 'busy',
      threadId: turn.threadId,
      updatedAt: '2026-09-03T00:00:00.000Z',
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    const snapshotDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    applyScopedMigrations(snapshotDb);
    try {
      await recordAgentEnvironmentPackageSnapshot(snapshotDb, {
        createdAt: '2026-09-03T00:00:00.000Z',
        environmentPackage,
      });
    } finally {
      snapshotDb.sqlite.close();
    }
    const emptyNearLimitResult = { content: [{ text: '', type: 'text' as const }] };
    const nearLimitResult = {
      content: [
        {
          text: 'x'.repeat(
            512 * 1024 - Buffer.byteLength(JSON.stringify(emptyNearLimitResult), 'utf8')
          ),
          type: 'text' as const,
        },
      ],
    };
    const cancelledToolEntered = Promise.withResolvers<void>();
    const callTool = vi.fn(async (request: Parameters<WorkerMcpGateway['callTool']>[0]) => {
      const message = request.arguments.message;
      if (message === 'near-limit') return nearLimitResult;
      if (message === 'timeout') {
        throw new WorkerMcpGatewayCallError(
          'mcp-timeout',
          'MCP request timed out.',
          504,
          'unknown'
        );
      }
      if (message === 'crash') {
        throw new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool call failed.',
          503,
          'unknown',
          false,
          false,
          { upstreamHttpStatus: 503 }
        );
      }
      if (message === 'oversize') {
        throw new WorkerMcpGatewayCallError(
          'mcp-result-too-large',
          MCP_RESULT_TOO_LARGE_MESSAGE,
          413,
          'contacted',
          false,
          false,
          { refusedResultBytes: 600_043 }
        );
      }
      if (message === 'tool-error') {
        throw new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool call failed.',
          502,
          'contacted'
        );
      }
      if (message === 'cancelled') {
        await new Promise<void>((_resolve, reject) => {
          const fail = () =>
            reject(
              new WorkerMcpGatewayCallError(
                'mcp-call-failed',
                'MCP tool call was cancelled.',
                499,
                'unknown',
                true
              )
            );
          if (request.signal?.aborted) fail();
          else request.signal?.addEventListener('abort', fail, { once: true });
          cancelledToolEntered.resolve();
        });
      }
      if (message === 'pre-cancelled') {
        throw new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool call was cancelled.',
          503,
          'not-contacted',
          true
        );
      }
      return { content: [{ text: String(message), type: 'text' as const }] };
    });
    let listBarrier:
      | {
          readonly entered: (signal: AbortSignal | undefined) => void;
          readonly released: Promise<void>;
          readonly serverId: string;
        }
      | undefined;
    const createListBarrier = (serverId: string) => {
      let markEntered!: (signal: AbortSignal | undefined) => void;
      let release!: () => void;
      const entered = new Promise<AbortSignal | undefined>((resolve) => {
        markEntered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      listBarrier = { entered: markEntered, released, serverId };
      return { entered, release };
    };
    let nearLimitListing: Awaited<ReturnType<WorkerMcpGateway['listTools']>>['tools'] = [];
    const listTools = vi.fn(async (request: Parameters<WorkerMcpGateway['listTools']>[0]) => {
      if (request.server.id === 'near-limit') {
        return { serverVersion: '1.0.0', tools: nearLimitListing };
      }
      if (listBarrier?.serverId === request.server.id) {
        listBarrier.entered(request.signal);
        await listBarrier.released;
      }
      if (request.signal?.aborted) {
        throw new WorkerMcpGatewayCallError(
          'mcp-server-unavailable',
          'MCP server is unavailable.',
          503,
          'unknown',
          true
        );
      }
      if (request.server.id === 'unavailable') {
        throw new WorkerMcpGatewayCallError(
          'mcp-server-unavailable',
          'MCP server is unavailable.',
          503,
          'not-contacted'
        );
      }
      if (request.server.id === 'duplicate') {
        return {
          serverVersion: '1.0.0',
          tools: [mcpEchoTool(), mcpEchoTool()],
        };
      }
      if (request.server.id === 'whitespace') {
        return {
          serverVersion: '1.0.0',
          tools: [{ ...mcpEchoTool(), name: ' echo ' }],
        };
      }
      return {
        serverVersion: '1.0.0',
        tools: [mcpEchoTool()],
      };
    });
    const workerMcpGateway = {
      callTool,
      close: vi.fn(async () => undefined),
      closeServer: vi.fn(async () => undefined),
      closeServerIfIdle: vi.fn(async () => undefined),
      closeWorkspace: vi.fn(async () => undefined),
      getServerHealth: vi.fn(() => 'inactive' as const),
      listTools,
    } satisfies WorkerMcpGateway;
    const app = new Hono();
    registerWorkerMcpRoutes({
      goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
      app,
      coreDb,
      runtimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          agentManifests: [],
          dataRoot,
          workspaceMcpServerCatalogs: [
            {
              catalog,
              path: join(dataRoot, 'catalog/catalog.json'),
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            },
          ],
        }),
      store,
      workerControlGateway: {
        afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
        authenticatePackageToken: vi.fn(() => environmentPackage),
      } as unknown as WorkerControlGateway,
      workerMcpGateway,
    });
    const clients: Client[] = [];
    const connect = async (serverId: string) => {
      const client = new Client({ name: `failure-${serverId}`, version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://nanocore.test/api/worker-capabilities/mcp/${serverId}`),
          {
            fetch: (request, init) => app.fetch(new Request(request, init)),
            requestInit: { headers: { authorization: 'Bearer capability-token' } },
          }
        )
      );
      clients.push(client);
      return client;
    };

    try {
      const echo = await connect('echo');
      const rawCall = (id: string | number, message = 'typed-id') =>
        app.request('/api/worker-capabilities/mcp/echo', {
          body: JSON.stringify({
            id,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { arguments: { message }, name: 'echo' },
          }),
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer capability-token',
            'content-type': 'application/json',
          },
          method: 'POST',
        });
      const typedIdCallsBefore = callTool.mock.calls.length;
      for (const id of [424_242, '424242'] as const) {
        const response = await rawCall(id);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ id, result: expect.any(Object) });
      }
      const replay = await rawCall(424_242);
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toMatchObject({
        error: { data: { code: 'mcp-denied' } },
        id: 424_242,
      });
      expect(callTool.mock.calls.length).toBe(typedIdCallsBefore + 2);
      const typedIdDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const typedIdRows = typedIdDb.sqlite
        .prepare(
          `SELECT call_id, item_id
           FROM capability_calls
           WHERE operation = 'mcp.call-tool'
           ORDER BY rowid`
        )
        .all() as Array<{ call_id: string; item_id: string }>;
      expect(typedIdRows).toEqual(
        [424_242, '424242'].map((requestId) => ({
          call_id: deriveEntityId('cap', [
            'mcp',
            environmentPackage.snapshotId,
            'echo',
            'mcp.call-tool',
            requestId,
          ]),
          item_id: deriveEntityId('it', [
            'mcp',
            environmentPackage.snapshotId,
            'echo',
            'echo',
            requestId,
          ]),
        }))
      );
      expect(new Set(typedIdRows.map((row) => row.call_id)).size).toBe(2);
      expect(new Set(typedIdRows.map((row) => row.item_id)).size).toBe(2);
      typedIdDb.sqlite.close();
      const failures = [
        { arguments: { message: 'blocked' }, code: 'mcp-tool-not-found', name: 'missing' },
        { arguments: { message: 'blocked' }, code: 'mcp-tool-not-found', name: 'x'.repeat(257) },
        { arguments: {}, code: 'mcp-invalid-arguments', name: 'echo' },
        { arguments: { message: 'timeout' }, code: 'mcp-timeout', name: 'echo' },
        { arguments: { message: 'crash' }, code: 'mcp-call-failed', name: 'echo' },
        { arguments: { message: 'oversize' }, code: 'mcp-result-too-large', name: 'echo' },
        { arguments: { message: 'tool-error' }, code: 'mcp-call-failed', name: 'echo' },
      ] as const;
      for (const failure of failures) {
        const before = callTool.mock.calls.length;
        await expect(
          echo.callTool({ arguments: failure.arguments, name: failure.name })
        ).rejects.toMatchObject({
          data: { code: failure.code },
          ...(failure.code === 'mcp-result-too-large'
            ? {
                message: expect.stringContaining(
                  'MCP tool result exceeds the capability response limit. Route bulk output through artifacts or the data plane.'
                ),
              }
            : {}),
        });
        expect(callTool.mock.calls.length - before).toBe(
          ['mcp-timeout', 'mcp-call-failed', 'mcp-result-too-large'].includes(failure.code) ? 1 : 0
        );
      }
      const diagnosticDb = openWorkspaceDb(dataRoot, environmentPackage.scope.workspaceId);
      try {
        const audits = listWorkspaceAuditEvents(diagnosticDb, environmentPackage.scope.workspaceId);
        expect(audits).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              action: 'capability.finish',
              errorCode: 'mcp-call-failed',
              summary: expect.stringContaining(' Upstream HTTP status: 503.'),
            }),
            expect.objectContaining({
              action: 'capability.finish',
              errorCode: 'mcp-result-too-large',
              summary: expect.stringContaining(' Refused result size: 600043 bytes.'),
            }),
          ])
        );
      } finally {
        diagnosticDb.sqlite.close();
      }
      const cancellation = new AbortController();
      const callsBeforeCancellation = callTool.mock.calls.length;
      const cancelled = echo.callTool(
        { arguments: { message: 'cancelled' }, name: 'echo' },
        { signal: cancellation.signal }
      );
      // Cancel after the gateway owns the in-flight tool request.
      await cancelledToolEntered.promise;
      cancellation.abort();
      await expect(cancelled).rejects.toThrow(/AbortError/);
      expect(callTool.mock.calls.length).toBe(callsBeforeCancellation + 1);
      // Client cancellation precedes server publication; drain its existing admission before the next call.
      await getControlStoreWorkerClient().closeWorkspaceMutations(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      getControlStoreWorkerClient().reopenWorkspaceMutations(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      const callsBeforePreCancellation = callTool.mock.calls.length;
      await expect(
        echo.callTool({ arguments: { message: 'pre-cancelled' }, name: 'echo' })
      ).rejects.toMatchObject({ data: { code: 'mcp-call-failed' } });
      expect(callTool.mock.calls.length).toBe(callsBeforePreCancellation + 1);
      const schemaDbBefore = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const schemaCountBefore = schemaDbBefore.sqlite
        .prepare('SELECT COUNT(*) AS count FROM mcp_tool_schema_snapshots')
        .get();
      schemaDbBefore.sqlite.close();
      const duplicate = await connect('duplicate');
      await expect(duplicate.listTools()).rejects.toMatchObject({
        data: { code: 'mcp-server-unavailable' },
      });
      const whitespace = await connect('whitespace');
      await expect(whitespace.listTools()).rejects.toMatchObject({
        data: { code: 'mcp-server-unavailable' },
      });
      const schemaDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        expect(
          schemaDb.sqlite.prepare('SELECT COUNT(*) AS count FROM mcp_tool_schema_snapshots').get()
        ).toEqual(schemaCountBefore);
      } finally {
        schemaDb.sqlite.close();
      }
      const pinned = await connect('pinned');
      await expect(
        pinned.callTool({ arguments: { message: 'drift' }, name: 'echo' })
      ).rejects.toMatchObject({ data: { code: 'mcp-schema-drift' } });
      const unavailable = await connect('unavailable');
      await expect(
        unavailable.callTool({ arguments: { message: 'offline' }, name: 'echo' })
      ).rejects.toMatchObject({ data: { code: 'mcp-server-unavailable' } });

      const schemaCancel = await connect('schema-cancel');
      const schemaCancelBarrier = createListBarrier('schema-cancel');
      const schemaCancellation = new AbortController();
      const upstreamCallsBeforeSchemaCancellation = callTool.mock.calls.length;
      const schemaCancellationDb = openWorkspaceDb(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      const usageBeforeSchemaCancellation = schemaCancellationDb.sqlite
        .prepare('SELECT COUNT(*) AS count FROM usage_records')
        .get();
      schemaCancellationDb.sqlite.close();
      const schemaCancelledCall = schemaCancel.callTool(
        { arguments: { message: 'schema-cancel' }, name: 'echo' },
        { signal: schemaCancellation.signal }
      );
      const schemaCancelledOutcome = schemaCancelledCall.then(
        () => null,
        (error: unknown) => error
      );
      const schemaCancellationSignal = await schemaCancelBarrier.entered;
      if (!schemaCancellationSignal) throw new Error('Expected a gateway cancellation signal.');
      const schemaCancellationObserved = new Promise<void>((resolve) => {
        if (schemaCancellationSignal.aborted) resolve();
        else schemaCancellationSignal.addEventListener('abort', () => resolve(), { once: true });
      });
      schemaCancellation.abort();
      await schemaCancellationObserved;
      schemaCancelBarrier.release();
      expect(String(await schemaCancelledOutcome)).toMatch(/AbortError/);
      // Client cancellation precedes server publication; drain its existing admission before the next call.
      await getControlStoreWorkerClient().closeWorkspaceMutations(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      getControlStoreWorkerClient().reopenWorkspaceMutations(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      await vi.waitFor(() => {
        const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        try {
          expect(
            workspaceDb.sqlite
              .prepare(
                `SELECT status
                 FROM capability_calls
                 WHERE provider_ref = 'schema-cancel'
                 ORDER BY rowid DESC
                 LIMIT 1`
              )
              .get()
          ).toEqual({ status: 'aborted' });
        } finally {
          workspaceDb.sqlite.close();
        }
      });
      expect(callTool).toHaveBeenCalledTimes(upstreamCallsBeforeSchemaCancellation);
      const afterSchemaCancellationDb = openWorkspaceDb(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      expect(
        afterSchemaCancellationDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM usage_records')
          .get()
      ).toEqual(usageBeforeSchemaCancellation);
      afterSchemaCancellationDb.sqlite.close();

      const authorityRace = await connect('authority-race');
      const authorityBarrier = createListBarrier('authority-race');
      const upstreamCallsBeforeAuthorityRace = callTool.mock.calls.length;
      const authorityRaceCall = authorityRace.callTool({
        arguments: { message: 'authority-race' },
        name: 'echo',
      });
      await authorityBarrier.entered;
      coreDb.sqlite
        .prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
           WHERE workspace_id = 'ws_00000000-0000-7000-8000-000000000001' AND user_id = 'usr_00000000-0000-7000-8000-000000000001'`
        )
        .run(new Date().toISOString(), new Date().toISOString());
      authorityBarrier.release();
      await expect(authorityRaceCall).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
      expect(callTool).toHaveBeenCalledTimes(upstreamCallsBeforeAuthorityRace);
      coreDb.sqlite
        .prepare(
          `UPDATE workspace_members
           SET status = 'active', removed_at = NULL, revision = revision + 1, updated_at = ?
           WHERE workspace_id = 'ws_00000000-0000-7000-8000-000000000001' AND user_id = 'usr_00000000-0000-7000-8000-000000000001'`
        )
        .run(new Date().toISOString());

      const itemCountBeforeAuditFailure = store.listAllItems().length;
      const auditFailureDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        auditFailureDb.sqlite.exec(`
          CREATE TRIGGER reject_mcp_finish_audit
          BEFORE INSERT ON audit_events
          WHEN NEW.action = 'capability.finish'
          BEGIN
            SELECT RAISE(ABORT, 'injected capability finish audit failure');
          END;
        `);
        const listServersFailure = await app.request('/api/worker-capabilities/mcp/_list-servers', {
          body: '{}',
          headers: {
            authorization: 'Bearer capability-token',
            'content-type': 'application/json',
          },
          method: 'POST',
        });
        const listServersFailureBody = await listServersFailure.json();
        expect(listServersFailureBody).toMatchObject({
          error: { data: { code: 'recovery_required' } },
        });
        expect(JSON.stringify(listServersFailureBody)).not.toContain(
          'injected capability finish audit failure'
        );
        await expect(echo.listTools()).rejects.toMatchObject({
          data: { code: 'recovery_required' },
        });
        await expect(
          echo.callTool({ arguments: { message: 'finish-audit-failure' }, name: 'echo' })
        ).rejects.toMatchObject({ data: { code: 'recovery_required' } });
        expect(store.listAllItems()).toHaveLength(itemCountBeforeAuditFailure);
      } finally {
        auditFailureDb.sqlite.exec('DROP TRIGGER IF EXISTS reject_mcp_finish_audit');
        auditFailureDb.sqlite.close();
      }

      const itemCountBeforeUsageFailure = store.listAllItems().length;
      const usageFailureDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        usageFailureDb.sqlite.exec(`
          CREATE TRIGGER reject_mcp_usage
          BEFORE INSERT ON usage_records
          BEGIN
            SELECT RAISE(ABORT, 'injected MCP usage failure');
          END;
        `);
        await expect(
          echo.callTool({ arguments: { message: 'usage-failure' }, name: 'echo' })
        ).rejects.toMatchObject({ data: { code: 'recovery_required' } });
        expect(store.listAllItems()).toHaveLength(itemCountBeforeUsageFailure);
      } finally {
        usageFailureDb.sqlite.exec('DROP TRIGGER IF EXISTS reject_mcp_usage');
        usageFailureDb.sqlite.close();
      }

      const itemCountBeforePublicationFailure = store.listAllItems().length;
      const createItem = vi.spyOn(store, 'publishSettledTurnItem').mockImplementationOnce(() => {
        throw new Error('injected MCP Item publication failure');
      });
      await expect(
        echo.callTool({ arguments: { message: 'item-publication-failure' }, name: 'echo' })
      ).rejects.toMatchObject({ data: { code: 'recovery_required' } });
      createItem.mockRestore();
      expect(store.listAllItems()).toHaveLength(itemCountBeforePublicationFailure);
      const terminalDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const successfulUnpublished = terminalDb.sqlite
        .prepare(
          `SELECT call_id, item_id, status
           FROM capability_calls
           WHERE operation = 'mcp.call-tool'
           ORDER BY rowid DESC
           LIMIT 1`
        )
        .get() as { call_id: string; item_id: string; status: string };
      terminalDb.sqlite.close();
      expect(successfulUnpublished.status).toBe('succeeded');
      // Keep interrupted-call ledger recovery; Item repair has its own retained-history test.
      await shutdownControlStoreWorkerClient();
      await verifyAndMigrateExistingScopedDatabases(dataRoot);

      // Keep the active Tool Turn; the independent denial needs its own Thread.
      const deniedThread = await store.createThread(workspaceIdForOwner(turn.owner), 'MCP denial');
      const { turn: deniedTurn, requestId: deniedRequestId } = await createMcpCommandTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        deniedThread.id,
        'Reject unauthorized MCP use',
        {
          id: 'usr_00000000-0000-76a2-91eb-629d90835e80',
          kind: 'user',
        }
      );
      environmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSessionId: testEntityId('as', 'as_mcp_denied'),
        agentSetup: createTestAgentSetup({ mcpIds: ['echo'] }),
        backend: { kind: 'openshell' },
        createdAt: '2026-09-03T00:01:00.000Z',
        requestId: deniedRequestId,
        triggerActor: deniedTurn.triggerActor,
        turn: deniedTurn,
        workspaceCwd: '/workspace',
        workspaceMcpServerCatalog: catalog,
        workspaceRoots: [],
      });
      const beforeDeniedDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      const beforeDenied = mcpEffectCounts(beforeDeniedDb);
      beforeDeniedDb.sqlite.close();
      const itemsBeforeDenied = store.listAllItems().length;
      const upstreamCallsBeforeDenied = callTool.mock.calls.length;
      await expect(
        echo.callTool({ arguments: { message: 'denied' }, name: 'echo' })
      ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
      const afterDeniedDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(mcpEffectCounts(afterDeniedDb)).toEqual(beforeDenied);
      afterDeniedDb.sqlite.close();
      expect(store.listAllItems()).toHaveLength(itemsBeforeDenied);
      expect(callTool).toHaveBeenCalledTimes(upstreamCallsBeforeDenied);
      expect(store.getTurnById(turn.id).status).toBe('running');

      const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      applyScopedMigrations(workspaceDb);
      try {
        expect(
          workspaceDb.sqlite
            .prepare(
              `SELECT error_code, status FROM capability_calls
               WHERE operation = 'mcp.call-tool'
               ORDER BY rowid`
            )
            .all()
        ).toEqual([
          { error_code: null, status: 'succeeded' },
          { error_code: null, status: 'succeeded' },
          { error_code: 'mcp-tool-not-found', status: 'failed' },
          { error_code: 'mcp-invalid-arguments', status: 'failed' },
          { error_code: 'mcp-timeout', status: 'timed-out' },
          { error_code: 'mcp-call-failed', status: 'unknown' },
          { error_code: 'mcp-result-too-large', status: 'failed' },
          { error_code: 'mcp-call-failed', status: 'failed' },
          { error_code: 'mcp-call-failed', status: 'aborted' },
          { error_code: 'mcp-call-failed', status: 'aborted' },
          { error_code: 'mcp-schema-drift', status: 'failed' },
          { error_code: 'mcp-server-unavailable', status: 'failed' },
          { error_code: 'mcp-server-unavailable', status: 'aborted' },
          { error_code: 'mcp-denied', status: 'denied' },
          { error_code: 'capability_call_recovered_after_restart', status: 'unknown' },
          { error_code: 'usage_record_failed', status: 'failed' },
          { error_code: null, status: 'succeeded' },
        ]);
        // The finish-Audit fault rolls back usage with the complete settlement tuple.
        expect(
          workspaceDb.sqlite.prepare('SELECT quantity, unit FROM usage_records').all()
        ).toEqual([
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
          { quantity: 1, unit: 'tool_calls' },
        ]);
      } finally {
        workspaceDb.sqlite.close();
      }
      environmentPackage = authorizedEnvironmentPackage;
      const emptyNearLimitTools = [
        { inputSchema: { description: '', type: 'object' as const }, name: 'echo' },
      ];
      const nearLimitTools = [
        {
          inputSchema: {
            description: 'x'.repeat(
              512 * 1024 - Buffer.byteLength(JSON.stringify(emptyNearLimitTools), 'utf8')
            ),
            type: 'object' as const,
          },
          name: 'echo',
        },
      ];
      nearLimitListing = nearLimitTools;
      const nearLimit = await connect('near-limit');
      expect(Buffer.byteLength(JSON.stringify(nearLimitTools), 'utf8')).toBe(512 * 1024);
      const nearLimitList = await nearLimit.listTools();
      expect(Buffer.byteLength(JSON.stringify(nearLimitList.tools), 'utf8')).toBe(512 * 1024);
      const nearLimitListDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(
        nearLimitListDb.sqlite
          .prepare(
            `SELECT error_code, status
             FROM capability_calls
             WHERE operation = 'mcp.list-tools'
             ORDER BY rowid DESC
             LIMIT 1`
          )
          .get()
      ).toEqual({ error_code: null, status: 'succeeded' });
      nearLimitListDb.sqlite.close();
      expect(Buffer.byteLength(JSON.stringify(nearLimitResult), 'utf8')).toBe(512 * 1024);
      expect(
        Buffer.byteLength(
          JSON.stringify({ id: 'near-limit-id', jsonrpc: '2.0', result: nearLimitResult }),
          'utf8'
        )
      ).toBeGreaterThan(512 * 1024);
      const nearLimitResponse = await rawCall('near-limit-id', 'near-limit');
      expect(nearLimitResponse.status).toBe(200);
      await expect(nearLimitResponse.json()).resolves.toMatchObject({
        id: 'near-limit-id',
        result: nearLimitResult,
      });
      const nearLimitDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      expect(
        nearLimitDb.sqlite
          .prepare(
            `SELECT error_code, status
             FROM capability_calls
             WHERE operation = 'mcp.call-tool'
             ORDER BY rowid DESC
             LIMIT 1`
          )
          .get()
      ).toEqual({ error_code: null, status: 'succeeded' });
      nearLimitDb.sqlite.close();
      await getControlStoreWorkerClient().closeWorkspaceMutations(
        dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001');
      await shutdownControlStoreWorkerClient();
      rmSync(workspaceRoot, { recursive: true });
      const staleRequest = await rawCall('stale-after-delete');
      expect(staleRequest.status).toBe(200);
      await expect(staleRequest.json()).resolves.toMatchObject({
        error: { data: { code: 'mcp-denied' } },
        id: 'stale-after-delete',
      });
      expect(existsSync(workspaceRoot)).toBe(false);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each([
    'permission',
    'EPERM',
    'EIO',
    'EMFILE',
    'malformed-json',
    'schema',
    'digest',
    'lineage',
    'noncanonical',
    'programming',
    'coded-programming',
  ] as const)(
    'defers only unavailable named snapshot storage during real MCP boot reconciliation: %s',
    async (failure) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mcp-backfill-unavailable-'));
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const store = await createRetainedDemoStore(
        { dataRoot },
        ['0_unavailable', '1_healthy'].map((suffix, index) => ({
          name: `MCP backfill ${suffix}`,
          input: 'Recover decided MCP publication',
          agentId: 'agent_codex_host',
          timestamp: `2026-09-22T00:00:0${index}.000Z`,
        }))
      );
      const coreDb = openCoreDb(dataRoot);
      // Boot walks only registered Workspaces; the registry is the common owner it revalidates.
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: ensureLocalUser(coreDb), workspaceId });
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      const packages: AgentEnvironmentPackage[] = [];
      const calls: Awaited<ReturnType<typeof startCapabilityCall>>[] = [];
      let restoreRead: (() => void) | undefined;
      let unavailableDirectory: string | undefined;
      try {
        await openTestNativeWorkspace(workspaceDb);
        for (const suffix of ['0_unavailable', '1_healthy']) {
          const thread = store
            .listThreads(workspaceId)
            .find((row) => row.name === `MCP backfill ${suffix}`)!;
          const turn = store.listThreadTurns(workspaceId, thread.id)[0]!;
          const session = store.getAgentSession(turn.agentSessionId!);
          expect(turn).toMatchObject({
            status: 'completed',
            agentId: session.agentId,
            agentSessionId: session.id,
          });
          expect(session).toMatchObject({ workspaceId, threadId: turn.threadId, status: 'idle' });
          const environmentPackage = await resolveAgentEnvironmentPackage({
            coreDb,
            agentSetup: createTestAgentSetup(),
            agentSessionId: session.id,
            backend: { kind: 'openshell' },
            requestId: `req_mcp_${suffix}`,
            createdAt: turn.startedAt!,
            triggerActor: turn.triggerActor,
            turn,
            turnInput: 'Recover decided MCP publication',
            workspaceCwd: null,
            workspaceRoots: [],
          });
          await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
            environmentPackage,
            createdAt: turn.startedAt!,
          });
          expect(
            snapshotLedger.findNamedAgentEnvironmentPackageSnapshot(
              workspaceDb,
              workspaceId,
              session.id,
              environmentPackage.snapshotId
            )
          ).toMatchObject({
            workspaceId,
            threadId: thread.id,
            turnId: turn.id,
            agentSessionId: session.id,
            snapshotId: environmentPackage.snapshotId,
          });
          packages.push(environmentPackage);
          const call = await startCapabilityCall({
            workspaceDb,
            workspaceId,
            authorityActor: turn.triggerActor,
            agentId: session.agentId,
            agentSessionId: session.id,
            callId: testEntityId('cap', `cap_mcp_${suffix}`),
            itemId: testEntityId('it', `it_mcp_${suffix}`),
            capabilityId: 'mcp.call-tool',
            family: 'mcp',
            operation: 'mcp.call-tool',
            packageSnapshotId: environmentPackage.snapshotId,
            providerRef: 'echo',
            serviceRef: 'mcp-tool:echo',
            redactionClass: 'metadata-only',
            threadId: thread.id,
            turnId: turn.id,
            now: new Date(turn.startedAt!),
          });
          await finishCapabilityCall({
            callId: call.id,
            status: 'succeeded',
            workspaceDb,
            now: new Date(turn.completedAt!),
          });
          calls.push(call);
        }
        await shutdownControlStoreWorkerClient();
        await verifyAndMigrateExistingScopedDatabases(dataRoot);
        const selected = packages[0]!;
        // Observe the real named reader's file effect; do not duplicate another owner's path layout.
        let snapshotPath = '';
        const originalRead = fs.readFileSync;
        const locate = vi.spyOn(fs, 'readFileSync').mockImplementation(((
          ...args: Parameters<typeof fs.readFileSync>
        ) => {
          if (typeof args[0] === 'string') snapshotPath = args[0];
          return originalRead(...args);
        }) as typeof fs.readFileSync);
        syncBuiltinESMExports();
        try {
          expect(
            snapshotLedger.findNamedAgentEnvironmentPackageSnapshot(
              workspaceDb,
              workspaceId,
              selected.scope.agentSessionId,
              selected.snapshotId
            )
          ).toMatchObject({ snapshotId: selected.snapshotId, turnId: selected.scope.turnId });
        } finally {
          locate.mockRestore();
          syncBuiltinESMExports();
        }
        expect(snapshotPath).not.toBe('');
        const snapshotsRoot = dirname(snapshotPath);
        const originalBytes = readFileSync(snapshotPath, 'utf8');
        const beforeItems = store.listAllItems();
        const beforeEvents = packages.map((pkg) => store.getTurnEvents(pkg.scope.turnId));
        const beforeCalls = listWorkspaceCapabilityCalls(workspaceDb, workspaceId);
        const beforeUsage = listWorkspaceUsageRecords(workspaceDb, workspaceId);
        // Capability Usage lifecycle: one retained successful call for each of the two source requests.
        expect(beforeCalls).toHaveLength(2);
        expect(beforeCalls).toEqual(
          expect.arrayContaining(
            packages.map((pkg, index) =>
              expect.objectContaining({
                id: calls[index]!.id,
                status: 'succeeded',
                agentSessionId: pkg.scope.agentSessionId,
                threadId: pkg.scope.threadId,
                turnId: pkg.scope.turnId,
                packageSnapshotId: pkg.snapshotId,
              })
            )
          )
        );
        expect(
          beforeItems.some((item) => calls.some((call) => call.context.itemId === item.id))
        ).toBe(false);
        let injections = 0;
        let fault: Error | undefined;
        if (failure === 'permission') {
          chmodSync(snapshotsRoot, 0);
          unavailableDirectory = snapshotsRoot;
          expect(() => lstatSync(snapshotPath)).toThrow(
            expect.objectContaining({ code: 'EACCES' })
          );
        } else if (failure === 'noncanonical') {
          rmSync(snapshotPath);
          symlinkSync(join(snapshotsRoot, 'missing-target'), snapshotPath);
        } else if (['malformed-json', 'schema', 'digest', 'lineage'].includes(failure)) {
          const record = JSON.parse(originalBytes);
          if (failure === 'digest') record.contentDigest = '0'.repeat(64);
          if (failure === 'lineage') record.threadId = testEntityId('th', 'th_contradictory');
          writeFileSync(
            snapshotPath,
            failure === 'malformed-json'
              ? '{'
              : failure === 'schema'
                ? '{}'
                : JSON.stringify(record)
          );
        } else {
          fault =
            failure === 'programming'
              ? new TypeError('Unexpected named-file read failure.')
              : Object.assign(new Error('Named-file read fault.'), {
                  code: failure === 'coded-programming' ? 'EIO' : failure,
                  ...(failure === 'coded-programming'
                    ? {}
                    : {
                        syscall: 'read',
                        errno: failure === 'EIO' ? -5 : failure === 'EMFILE' ? -24 : -1,
                        path: snapshotPath,
                      }),
                });
        }
        let inspections = 0;
        const originalLstat = fs.lstatSync;
        const inspect = vi.spyOn(fs, 'lstatSync').mockImplementation(((
          ...args: Parameters<typeof fs.lstatSync>
        ) => {
          if (args[0] === snapshotPath) inspections += 1;
          return originalLstat(...args);
        }) as typeof fs.lstatSync);
        const readFault = vi.spyOn(fs, 'readFileSync').mockImplementation(((
          ...args: Parameters<typeof fs.readFileSync>
        ) => {
          if (args[0] === snapshotPath && fault) {
            injections += 1;
            throw fault;
          }
          return originalRead(...args);
        }) as typeof fs.readFileSync);
        syncBuiltinESMExports();
        restoreRead = () => {
          inspect.mockRestore();
          readFault.mockRestore();
          syncBuiltinESMExports();
        };
        // Core Protocol Turn Lifecycle permits only the exact already-decided missing Item.
        const unavailable = ['permission', 'EPERM', 'EIO', 'EMFILE'].includes(failure);
        if (unavailable) {
          expect(await reconcileWorkerMcpItems(dataRoot, store)).toBe(1);
          expect(await reconcileWorkerMcpItems(dataRoot, store)).toBe(0);
          expect(
            store
              .listAllItems()
              .filter((item) => !beforeItems.some((prior) => prior.id === item.id))
          ).toEqual([
            expect.objectContaining({
              id: calls[1]!.context.itemId,
              causationId: calls[1]!.id,
              status: 'completed',
            }),
          ]);
          expect(
            store.listAllItems().find((item) => item.id === calls[0]!.context.itemId)
          ).toBeUndefined();
          expect(store.getTurnEvents(selected.scope.turnId)).toEqual(beforeEvents[0]);
          if (unavailableDirectory) {
            chmodSync(unavailableDirectory, 0o700);
            unavailableDirectory = undefined;
          }
          restoreRead?.();
          restoreRead = undefined;
          expect(await reconcileWorkerMcpItems(dataRoot, store)).toBe(1);
          expect(await reconcileWorkerMcpItems(dataRoot, store)).toBe(0);
          expect(
            store.listAllItems().find((item) => item.id === calls[0]!.context.itemId)
          ).toMatchObject({
            causationId: calls[0]!.id,
            status: 'completed',
          });
        } else {
          // A corrupt named snapshot is this Workspace's own record: Boot holds it before any write.
          const retained = retainedWorkspaceRows(workspaceDb);
          expect(store.listAllItems()).toEqual(beforeItems);
          packages.forEach((pkg, index) => {
            expect(store.getTurnEvents(pkg.scope.turnId)).toEqual(beforeEvents[index]);
          });
          expect(await reconcileWorkerMcpItems(dataRoot, store)).toBe(0);
          expect(scopeAdmissionFailures(dataRoot)).toEqual([
            { scope: 'workspace', id: workspaceId, check: 'records', stage: 'mcp-item-backfill' },
          ]);
          // The held Workspace refuses Store reads; its retained rows, Items and events included, are unchanged.
          expect(retainedWorkspaceRows(workspaceDb)).toEqual(retained);
        }
        expect(inspections).toBeGreaterThan(0);
        if (
          !['permission', 'noncanonical', 'malformed-json', 'schema', 'digest', 'lineage'].includes(
            failure
          )
        ) {
          expect(injections).toBeGreaterThan(0);
        }
        restoreRead?.();
        restoreRead = undefined;
        await shutdownControlStoreWorkerClient();
        // A held Workspace refuses a new handle; its already-open handle reads the same committed rows.
        const reopened = unavailable ? openWorkspaceDb(dataRoot, workspaceId) : workspaceDb;
        try {
          expect(listWorkspaceCapabilityCalls(reopened, workspaceId)).toEqual(beforeCalls);
          expect(listWorkspaceUsageRecords(reopened, workspaceId)).toEqual(beforeUsage);
        } finally {
          if (reopened !== workspaceDb) reopened.sqlite.close();
        }
      } finally {
        if (unavailableDirectory) chmodSync(unavailableDirectory, 0o700);
        restoreRead?.();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('recreates a missing terminal Item without changing its successful call', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-mcp-item-recovery-'));
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const store = await createRetainedDemoStore({ dataRoot }, [
      {
        name: 'MCP terminal Item recovery',
        input: 'Recover the MCP Item',
        agentId: 'agent_codex_host',
        timestamp: '2026-09-22T00:00:00.000Z',
      },
    ]);
    const thread = store
      .listThreads(workspaceId)
      .find((row) => row.name === 'MCP terminal Item recovery')!;
    const turn = store.listThreadTurns(workspaceId, thread.id)[0]!;
    const session = store.getAgentSession(turn.agentSessionId!);
    const coreDb = openCoreDb(dataRoot);
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    let beforeCalls: ReturnType<typeof listWorkspaceCapabilityCalls> = [];
    let beforeUsage: ReturnType<typeof listWorkspaceUsageRecords> = [];
    try {
      await openTestNativeWorkspace(workspaceDb);
      expect(turn).toMatchObject({
        status: 'completed',
        agentId: session.agentId,
        agentSessionId: session.id,
      });
      const environmentPackage = await resolveAgentEnvironmentPackage({
        coreDb,
        agentSetup: createTestAgentSetup(),
        agentSessionId: session.id,
        backend: { kind: 'openshell' },
        requestId: 'req_mcp_recovery',
        createdAt: turn.startedAt!,
        triggerActor: turn.triggerActor,
        turn,
        turnInput: 'Recover the MCP Item',
        workspaceCwd: null,
        workspaceRoots: [],
      });
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        environmentPackage,
        createdAt: turn.startedAt!,
      });
      expect(environmentPackage.scope).toMatchObject({
        workspaceId,
        threadId: turn.threadId,
        turnId: turn.id,
        agentSessionId: session.id,
      });
      const call = await startCapabilityCall({
        agentId: session.agentId,
        agentSessionId: session.id,
        authorityActor: turn.triggerActor,
        callId: testEntityId('cap', 'cap_mcp_recovery'),
        capabilityId: 'mcp.call-tool',
        family: 'mcp',
        itemId: testEntityId('it', 'it_mcp_recovery'),
        operation: 'mcp.call-tool',
        now: new Date(turn.startedAt!),
        packageSnapshotId: environmentPackage.snapshotId,
        providerRef: 'echo',
        redactionClass: 'metadata-only',
        serviceRef: 'mcp-tool:echo',
        threadId: turn.threadId,
        turnId: turn.id,
        workspaceDb,
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      await finishCapabilityCall({
        callId: call.id,
        status: 'succeeded',
        workspaceDb,
        now: new Date(turn.completedAt!),
      });
      beforeCalls = listWorkspaceCapabilityCalls(workspaceDb, workspaceId);
      beforeUsage = listWorkspaceUsageRecords(workspaceDb, workspaceId);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }

    await verifyAndMigrateExistingScopedDatabases(dataRoot);
    const coldStore = new FsStore({ dataRoot });
    expect(coldStore.getTurnById(turn.id).items).not.toContainEqual(
      expect.objectContaining({ id: testEntityId('it', 'it_mcp_recovery') })
    );
    expect(await reconcileWorkerMcpItems(dataRoot, coldStore)).toBe(1);
    expect(await reconcileWorkerMcpItems(dataRoot, coldStore)).toBe(0);
    expect(coldStore.getTurnById(turn.id).items).toContainEqual(
      expect.objectContaining({
        causationId: testEntityId('cap', 'cap_mcp_recovery'),
        id: testEntityId('it', 'it_mcp_recovery'),
        server: 'echo',
        status: 'completed',
        tool: 'echo',
      })
    );
    const recoveredWorkspaceDb = openWorkspaceDb(
      dataRoot,
      'ws_00000000-0000-7000-8000-000000000001'
    );
    try {
      expect(listWorkspaceCapabilityCalls(recoveredWorkspaceDb, workspaceId)).toEqual(beforeCalls);
      expect(listWorkspaceCapabilityCalls(recoveredWorkspaceDb, workspaceId)).toContainEqual(
        expect.objectContaining({
          id: testEntityId('cap', 'cap_mcp_recovery'),
          status: 'succeeded',
        })
      );
      expect(listWorkspaceUsageRecords(recoveredWorkspaceDb, workspaceId)).toEqual(beforeUsage);
    } finally {
      recoveredWorkspaceDb.sqlite.close();
    }
  });

  it.each([
    ['raw', 'target'],
    ['bearer', 'target'],
    ['raw', 'cached-pool'],
    ['bearer', 'cached-pool'],
    ['raw', 'imported-history'],
    ['bearer', 'imported-history'],
    ['raw', 'vault-denied-call'],
    ['raw', 'vault-denied-list'],
    ['raw', 'vault-storage-failure'],
  ] as const)(
    'enforces HTTP %s grant issuance %s and explicit replacement binding',
    async (presentation, issuance) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-mcp-vault-'));
      const upstreamOptions: {
        credentialListEcho?: string;
        credentialEcho?: string;
        listChanged?: boolean;
        delayedResult?: Promise<void>;
      } = { listChanged: issuance === 'cached-pool' };
      const upstream = await createMcpHttpStub(upstreamOptions);
      const coreDb = openCopiedMcpCore(dataRoot);
      ensureLocalUser(coreDb);
      const store = await reopenCopiedMcpStore(dataRoot);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const { turn, requestId: commandRequestId } = await createMcpCommandTurn(
        store,
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001',
        'Call HTTP MCP',
        {
          id: 'usr_00000000-0000-7000-8000-000000000001',
          kind: 'user',
        }
      );
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 7) });
      const vaultCanary = 'vault-"quoted\\slash';
      vaultUnlockState.backend().store({
        material: vaultCanary,
        metadata: {
          ownerScope: 'workspace',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        },
        referenceId: 'vault_00000000-0000-7e35-8665-00e561f3dbc4',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://workspace/vault_00000000-0000-7e35-8665-00e561f3dbc4',
        displayName: 'HTTP MCP token',
        ownerScope: 'workspace',
        referenceId: 'vault_00000000-0000-7e35-8665-00e561f3dbc4',
        secretKind: 'http-bearer',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const grant = await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['gateway-only'],
        grantId: 'grant_00000000-0000-7018-b534-d496e34b4c6a',
        lifetime: 'workspace',
        ownerScope: 'workspace',
        targetCapabilityId: null,
        vaultReferenceId: 'vault_00000000-0000-7e35-8665-00e561f3dbc4',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const catalog = {
        schemaVersion: 1 as const,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [
              {
                presentation,
                sink: { kind: 'header' as const, name: 'authorization' },
                slot: 'auth',
                vaultGrantId: 'grant_00000000-0000-7018-b534-d496e34b4c6a',
              },
            ],
            enabled: true,
            id: 'http-echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking' as const,
            // This fixture proves Vault admission and secrecy; no assertion needs a timeout.
            timeoutMs: 10_000,
            transport: { endpoint: upstream.url, kind: 'http' as const },
          },
        ],
      };
      let activeCatalog = catalog;
      let environmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSessionId: testEntityId('as', 'as_mcp_vault'),
        agentSetup: createTestAgentSetup({ mcpIds: ['http-echo'] }),
        backend: { kind: 'openshell' },
        createdAt: '2026-09-03T00:00:00.000Z',
        requestId: commandRequestId,
        triggerActor: turn.triggerActor,
        turn,
        workspaceCwd: '/workspace',
        workspaceMcpServerCatalog: catalog,
        workspaceRoots: [],
      });
      recordMcpWorkerLineage(coreDb, environmentPackage);
      const workerControlGateway = {
        afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
        authenticatePackageToken: vi.fn(() => environmentPackage),
      } as unknown as WorkerControlGateway;
      const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
      const app = new Hono();
      registerWorkerMcpRoutes({
        goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
        app,
        coreDb,
        runtimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot,
            agentManifests: [],
            workspaceMcpServerCatalogs: [
              {
                catalog: activeCatalog,
                path: join(dataRoot, 'catalog/catalog.json'),
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              },
            ],
          }),
        store,
        vaultUnlockState,
        workerControlGateway,
        workerMcpGateway,
      });
      const client = new Client({ name: 'vault-route-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(
        new URL('http://nanocore.test/api/worker-capabilities/mcp/http-echo'),
        {
          fetch: (request, init) => app.fetch(new Request(request, init)),
          requestInit: { headers: { authorization: 'Bearer capability-token' } },
        }
      );

      try {
        await client.connect(transport);
        if (issuance === 'vault-storage-failure') {
          const privateCanary = 'credential-primary-message-canary /private/vault-cause-canary';
          const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
          const sinks = [
            vi.spyOn(console, 'error').mockImplementation(() => undefined),
            vi.spyOn(console, 'warn').mockImplementation(() => undefined),
            vi.spyOn(console, 'info').mockImplementation(() => undefined),
          ];
          const toolCallsBefore = upstream.observed.filter((request) =>
            request.endsWith('|tools/call')
          ).length;
          coreDb.sqlite.exec(`
          CREATE TRIGGER reject_mcp_credential_plan
          BEFORE INSERT ON vault_injection_plans
          BEGIN
            SELECT RAISE(ABORT, 'credential-primary-message-canary /private/vault-cause-canary');
          END
        `);
          try {
            for (const cleanupFails of [false, true]) {
              for (const sink of sinks) sink.mockClear();
              const cleanup = cleanupFails
                ? vi
                    .spyOn(workerMcpGateway, 'closeServer')
                    .mockRejectedValueOnce(new Error('credential-secondary-cleanup-canary'))
                : null;
              try {
                const failure = await client
                  .callTool({ arguments: { message: 'storage-failure' }, name: 'echo' })
                  .catch((error: unknown) => error);
                expect(failure).toMatchObject({
                  data: { code: cleanupFails ? 'recovery_required' : 'mcp-denied' },
                });
                const publicBytes = `${String(failure)} ${JSON.stringify(failure)}`;
                expect(publicBytes).not.toContain('SQLITE_CONSTRAINT_TRIGGER');
                expect(publicBytes).not.toContain(privateCanary);
                expect(publicBytes).not.toContain(vaultCanary);

                // Telemetry / Data Safety: retain the trusted primary code, never exception content.
                const privateBytes = sinks
                  .flatMap((sink) => sink.mock.calls)
                  .map((args) => format(...args))
                  .join('\n');
                expect(privateBytes).toContain('"errorClass":"ControlStoreWorkerError"');
                expect(privateBytes).toContain('"code":"constraint"');
                for (const forbidden of [
                  privateCanary,
                  'credential-primary-message-canary',
                  'credential-secondary-cleanup-canary',
                  vaultCanary,
                  dataRoot,
                  'reject_mcp_credential_plan',
                ])
                  expect(privateBytes).not.toContain(forbidden);
                expect(resolve).not.toHaveBeenCalled();
                expect(
                  upstream.observed.filter((request) => request.endsWith('|tools/call'))
                ).toHaveLength(toolCallsBefore);
              } finally {
                cleanup?.mockRestore();
              }
            }
          } finally {
            coreDb.sqlite.exec('DROP TRIGGER IF EXISTS reject_mcp_credential_plan');
            resolve.mockRestore();
            for (const sink of sinks) sink.mockRestore();
          }
          return;
        }
        if (issuance === 'imported-history') {
          coreDb.sqlite.prepare('DELETE FROM vault_grants WHERE grant_id = ?').run(grant.grantId);
          importWorkspaceVaultGrants(coreDb, [grant]);
          const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
          const upstreamBefore = upstream.observed.length;
          const plansBefore = coreDb.sqlite
            .prepare('SELECT COUNT(*) AS count FROM vault_injection_plans')
            .get();
          const receiptsBefore = coreDb.sqlite
            .prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts')
            .get();
          await expect(
            client.callTool({ arguments: { message: 'blocked history' }, name: 'echo' })
          ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
          expect(resolve).not.toHaveBeenCalled();
          expect(upstream.observed).toHaveLength(upstreamBefore);
          expect(
            coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_plans').get()
          ).toEqual(plansBefore);
          expect(
            coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get()
          ).toEqual(receiptsBefore);
          resolve.mockRestore();
          return;
        }
        if (issuance === 'vault-denied-call' || issuance === 'vault-denied-list') {
          // Fault seam: deny the current Vault right while leaving real Tool evaluation unchanged.
          // This tests enforcement of denial, not configured mixed-right Policy support.
          const evaluate = workspaceAccess.evaluatePolicyKernel;
          const currentPolicy = vi
            .spyOn(workspaceAccess, 'evaluatePolicyKernel')
            .mockImplementation((input) =>
              'facts' in input
                ? evaluate({
                    ...input,
                    operation:
                      input.operation === 'vault.use' ? 'sec2a-denied-vault-use' : input.operation,
                  })
                : evaluate(input)
            );
          const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
          const upstreamBefore = upstream.observed.length;
          const receiptsBefore = coreDb.sqlite
            .prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts')
            .get();
          try {
            expect(
              evaluateProductAuthorization(
                coreDb,
                { kind: 'session', userId: 'usr_00000000-0000-7000-8000-000000000001' },
                { kind: 'workspace', workspaceId: environmentPackage.scope.workspaceId },
                'tool.use',
                true
              ).effect
            ).toBe('allow');
            const request =
              issuance === 'vault-denied-list'
                ? client.listTools()
                : client.callTool({ arguments: { message: 'denied Vault right' }, name: 'echo' });
            await expect(request).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
            expect(currentPolicy).toHaveBeenCalledWith(
              expect.objectContaining({ operation: 'vault.use' })
            );
            expect(resolve).not.toHaveBeenCalled();
            expect(upstream.observed).toHaveLength(upstreamBefore);
            expect(
              coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get()
            ).toEqual(receiptsBefore);
          } finally {
            resolve.mockRestore();
            currentPolicy.mockRestore();
          }
          return;
        }
        const toolCallsBeforeCall = upstream.observed.filter((request) =>
          request.endsWith('|tools/call')
        ).length;
        const result = await client.callTool({ arguments: { message: 'safe' }, name: 'echo' });
        expect(result).toMatchObject({ content: [{ text: 'safe' }] });
        // MCP supply's credential contract forbids authentication-triggered tool replay.
        expect(upstream.observed.filter((request) => request.endsWith('|tools/call'))).toHaveLength(
          toolCallsBeforeCall + 1
        );
        expect(
          upstream.observed.some((request) =>
            request.startsWith(`${presentation === 'bearer' ? 'Bearer ' : ''}${vaultCanary}||`)
          )
        ).toBe(true);
        expect(
          coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_plans').get()
        ).toEqual({ count: 1 });
        expect(
          coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get()
        ).toEqual({ count: 1 });
        if (issuance === 'cached-pool') {
          const held = Promise.withResolvers<void>();
          upstreamOptions.delayedResult = held.promise;
          const receiptCount = () =>
            coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get();
          const next = client.callTool({ arguments: { message: 'delayed' }, name: 'echo' });
          try {
            await vi.waitFor(() =>
              expect(
                upstream.observed.filter((request) => request.endsWith('|tools/call'))
              ).toHaveLength(toolCallsBeforeCall + 2)
            );
            // A catalog hit has sent no new credential bytes. The held Tool has not acknowledged delivery yet.
            expect(receiptCount()).toEqual({ count: 1 });
            expect(
              coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_plans').get()
            ).toEqual({ count: 2 });
          } finally {
            held.resolve();
          }
          await expect(next).resolves.toMatchObject({ content: [{ text: 'delayed' }] });
          expect(receiptCount()).toEqual({ count: 2 });
          expect(
            upstream.observed.filter((request) => request.endsWith('|tools/list'))
          ).toHaveLength(1);
          expect(
            upstream.observed.filter((request) => request.endsWith('|initialize'))
          ).toHaveLength(1);
          expect(upstream.observed.filter((request) => request.endsWith('|DELETE|'))).toHaveLength(
            0
          );
          // A refused known response still proves delivery, while no result or credential is disclosed.
          upstreamOptions.credentialEcho = vaultCanary;
          await expect(
            client.callTool({ arguments: { message: 'leak' }, name: 'echo' })
          ).rejects.toMatchObject({ data: { code: 'mcp-call-failed' } });
          expect(receiptCount()).toEqual({ count: 3 });
          await expect(
            client.callTool({ arguments: { message: 'reconnect' }, name: 'echo' })
          ).resolves.toMatchObject({ content: [{ text: 'reconnect' }] });
          expect(receiptCount()).toEqual({ count: 4 });
          // A cached call whose receipt fails must withhold the acknowledged remote result.
          const effectsBeforeReceiptFailure = upstream.observed.filter((request) =>
            request.endsWith('|tools/call')
          ).length;
          coreDb.sqlite.exec(
            "CREATE TRIGGER reject_cached_mcp_receipt BEFORE INSERT ON vault_injection_receipts BEGIN SELECT RAISE(ABORT, 'injected cached receipt failure'); END"
          );
          try {
            await expect(
              client.callTool({ arguments: { message: 'receipt-failure' }, name: 'echo' })
            ).rejects.toMatchObject({ data: { code: 'recovery_required' } });
          } finally {
            coreDb.sqlite.exec('DROP TRIGGER reject_cached_mcp_receipt');
          }
          expect(
            upstream.observed.filter((request) => request.endsWith('|tools/call'))
          ).toHaveLength(effectsBeforeReceiptFailure + 1);
          expect(receiptCount()).toEqual({ count: 4 });
          await expect(
            client.callTool({ arguments: { message: 'current-pool' }, name: 'echo' })
          ).resolves.toMatchObject({ content: [{ text: 'current-pool' }] });
          // Every cached invocation still checks the original grant before any upstream exchange.
          await revokeVaultGrant(coreDb, { grantId: grant.grantId });
          const before = upstream.observed.length;
          await expect(
            client.callTool({ arguments: { message: 'revoked' }, name: 'echo' })
          ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
          expect(
            upstream.observed
              .slice(before)
              .some((request) => request.endsWith('|tools/call') || request.endsWith('|tools/list'))
          ).toBe(false);
          expect(receiptCount()).toEqual({ count: 5 });
          return;
        }
        const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        applyScopedMigrations(workspaceDb);
        try {
          expect(workspaceDb.sqlite.prepare('SELECT outcome FROM vault_use_records').all()).toEqual(
            [{ outcome: 'succeeded' }]
          );
          expect(
            workspaceDb.sqlite.prepare('SELECT category, unit, quantity FROM usage_records').all()
          ).toEqual([{ category: 'tool', quantity: 1, unit: 'tool_calls' }]);
          const exportApp = createApp({
            coreDb,
            dataRoot,
            store,
            turnExecutor: new SimulatedTurnExecutor({ coreDb }),
            workerMcpGateway,
          });
          const exportResponse = await exportApp.request(
            ...operationRequest(
              'workspace.export',
              { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
              {
                method: 'POST',
              }
            )
          );
          expect(exportResponse.status).toBe(200);
          const exported = WorkspaceExportResponseSchema.parse(await exportResponse.json());
          const exportRoot = join(
            dataRoot,
            'server',
            'exports',
            'workspaces',
            'ws_00000000-0000-7000-8000-000000000001',
            exported.exportId
          );
          const publicAndDurableValues = [
            environmentPackage,
            result,
            store.listAllItems(),
            store.listThreadTurns(
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001'
            ),
            store.listCommandRequests(),
            readDatabaseRows(coreDb.sqlite),
            readDatabaseRows(workspaceDb.sqlite),
            exported,
          ];
          expect(
            publicAndDurableValues.every((value) => !containsExactString(value, vaultCanary))
          ).toBe(true);
          const encodedCanary = JSON.stringify(vaultCanary).slice(1, -1);
          const publicAndDurableBytes = [
            ...publicAndDurableValues.map((value) => JSON.stringify(value)),
            ...exported.checkedFiles.map((path) => readFileSync(join(exportRoot, path), 'utf8')),
          ];
          expect(
            publicAndDurableBytes.every(
              (bytes) => !bytes.includes(vaultCanary) && !bytes.includes(encodedCanary)
            )
          ).toBe(true);
        } finally {
          workspaceDb.sqlite.close();
        }

        const schemaDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        const snapshotCount = schemaDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM mcp_tool_schema_snapshots')
          .get();
        schemaDb.sqlite.close();
        const receiptsBeforeMetadataLeak = coreDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts')
          .get() as { count: number };
        upstreamOptions.credentialListEcho = vaultCanary;
        await expect(
          client.callTool({ arguments: { message: 'metadata-leak' }, name: 'echo' })
        ).rejects.toMatchObject({ data: { code: 'mcp-server-unavailable' } });
        delete upstreamOptions.credentialListEcho;
        const rejectedSchemaDb = openWorkspaceDb(
          dataRoot,
          'ws_00000000-0000-7000-8000-000000000001'
        );
        expect(
          rejectedSchemaDb.sqlite
            .prepare('SELECT COUNT(*) AS count FROM mcp_tool_schema_snapshots')
            .get()
        ).toEqual(snapshotCount);
        rejectedSchemaDb.sqlite.close();
        expect(
          coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get()
        ).toEqual({ count: receiptsBeforeMetadataLeak.count + 1 });

        const toolCallsBeforeReceiptFailure = upstream.observed.filter((request) =>
          request.endsWith('|tools/call')
        ).length;
        coreDb.sqlite.exec(`
        CREATE TRIGGER reject_mcp_receipt
        BEFORE INSERT ON vault_injection_receipts
        BEGIN
          SELECT RAISE(ABORT, 'injected MCP receipt failure');
        END
      `);
        try {
          await expect(
            client.callTool({ arguments: { message: 'receipt-failure' }, name: 'echo' })
          ).rejects.toMatchObject({ data: { code: 'recovery_required' } });
        } finally {
          coreDb.sqlite.exec('DROP TRIGGER IF EXISTS reject_mcp_receipt');
        }
        expect(upstream.observed.filter((request) => request.endsWith('|tools/call'))).toHaveLength(
          toolCallsBeforeReceiptFailure
        );
        expect(
          coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get()
        ).toEqual({ count: receiptsBeforeMetadataLeak.count + 1 });

        await expect(
          client.callTool({ arguments: { message: 'reestablish' }, name: 'echo' })
        ).resolves.toMatchObject({ content: [{ text: 'reestablish' }] });
        const oldResolved = resolveWorkspaceMcpServer({ catalog, serverId: 'http-echo' });
        expect(
          workerMcpGateway.getServerHealth({
            server: oldResolved,
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).toBe('ready');

        const toolCallsBeforeMalformedExpiry = upstream.observed.filter((request) =>
          request.endsWith('|tools/call')
        ).length;
        const receiptsBeforeMalformedExpiry = coreDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts')
          .get();
        const useDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        const usesBeforeMalformedExpiry = useDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM vault_use_records')
          .get();
        useDb.sqlite.close();
        coreDb.sqlite
          .prepare('UPDATE vault_grants SET expires_at = ? WHERE grant_id = ?')
          .run('not-a-date', 'grant_00000000-0000-7018-b534-d496e34b4c6a');
        const closeFailure = vi
          .spyOn(workerMcpGateway, 'closeServer')
          .mockRejectedValueOnce(new Error('injected credential cleanup failure'));
        await expect(
          client.callTool({ arguments: { message: 'malformed-expiry' }, name: 'echo' })
        ).rejects.toMatchObject({ data: { code: 'recovery_required' } });
        closeFailure.mockRestore();
        expect(upstream.observed.filter((request) => request.endsWith('|tools/call'))).toHaveLength(
          toolCallsBeforeMalformedExpiry
        );
        expect(
          coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_injection_receipts').get()
        ).toEqual(receiptsBeforeMalformedExpiry);
        const rejectedUseDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
        expect(
          rejectedUseDb.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_use_records').get()
        ).toEqual(usesBeforeMalformedExpiry);
        rejectedUseDb.sqlite.close();
        coreDb.sqlite
          .prepare('UPDATE vault_grants SET expires_at = NULL WHERE grant_id = ?')
          .run('grant_00000000-0000-7018-b534-d496e34b4c6a');

        const toolCallsBeforeRevoke = upstream.observed.filter((request) =>
          request.endsWith('|tools/call')
        ).length;
        const replacement = await narrowVaultGrant(coreDb, {
          grantId: 'grant_00000000-0000-7018-b534-d496e34b4c6a',
          replacementGrantId: testEntityId('grant', 'grant_mcp_http_narrowed'),
          constraints: {
            targetAgentId: environmentPackage.agent.agentId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        });
        activeCatalog = {
          ...catalog,
          servers: [{ ...catalog.servers[0], timeoutMs: catalog.servers[0]!.timeoutMs + 1 }],
        };
        environmentPackage = await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSessionId: testEntityId('as', 'as_mcp_vault'),
          agentSetup: createTestAgentSetup({ mcpIds: ['http-echo'] }),
          backend: { kind: 'openshell' },
          createdAt: '2026-09-03T00:01:00.000Z',
          requestId: 'req_mcp_vault_reconfigured',
          triggerActor: turn.triggerActor,
          turn,
          workspaceCwd: '/workspace',
          workspaceMcpServerCatalog: activeCatalog,
          workspaceRoots: [],
        });
        await expect(
          client.callTool({ arguments: { message: 'blocked' }, name: 'echo' })
        ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        expect(upstream.observed.filter((request) => request.endsWith('|tools/call'))).toHaveLength(
          toolCallsBeforeRevoke
        );
        expect(
          workerMcpGateway.getServerHealth({
            server: oldResolved,
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).toBe('inactive');
        activeCatalog = {
          ...catalog,
          servers: [
            {
              ...catalog.servers[0]!,
              credentialBindings: [
                {
                  ...catalog.servers[0]!.credentialBindings[0]!,
                  vaultGrantId: replacement.grant.grantId,
                },
              ],
            },
          ],
        };
        await store.updateTurn(turn.id, {
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
        const closing = markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          cause: 'worker-final-status',
          outcomeRef: `turn:${turn.id}:completed`,
        });
        // This fixture submits no Worker. All fake upstream exchanges completed and the old route is inactive.
        const proof = {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        } as const;
        const correlation = schedulerExecutionCorrelation(closing);
        const release = await new SimulatedTurnExecutor({ coreDb }).release({
          ...correlation,
          proof,
        });
        closeSchedulerExecutionAttemptWithFence(coreDb, {
          correlation,
          proof,
          fenceRef: release.fenceRef!,
        });
        const { turn: replacementTurn, requestId: replacementRequestId } =
          await createMcpCommandTurn(
            store,
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001',
            'Use the explicitly rebound grant',
            turn.triggerActor
          );
        environmentPackage = await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSessionId: testEntityId('as', 'as_mcp_rebound'),
          agentSetup: createTestAgentSetup({ mcpIds: ['http-echo'] }),
          backend: { kind: 'openshell' },
          createdAt: new Date().toISOString(),
          requestId: replacementRequestId,
          triggerActor: turn.triggerActor,
          turn: replacementTurn,
          workspaceCwd: '/workspace',
          workspaceMcpServerCatalog: activeCatalog,
          workspaceRoots: [],
        });
        recordMcpWorkerLineage(coreDb, environmentPackage);
        await expect(
          client.callTool({ arguments: { message: 'explicit replacement' }, name: 'echo' })
        ).resolves.toMatchObject({ content: [{ text: 'explicit replacement' }] });
        expect(upstream.observed.filter((request) => request.endsWith('|tools/call'))).toHaveLength(
          toolCallsBeforeRevoke + 1
        );
        if (presentation === 'raw' && issuance === 'target') {
          // Vault Secret Injection:147 and DX:103 require current authority after native plan ACK.
          // Observe the real acknowledgement, then remove authority before its caller resumes.
          const nativeWriter = getControlStoreWorkerClient();
          const write = nativeWriter.vault.bind(nativeWriter);
          let disabled: ReturnType<typeof disableCanonicalUser> | undefined;
          const publication = vi.spyOn(nativeWriter, 'vault').mockImplementation((async (
            db,
            kind,
            record,
            beforeSubmit
          ) => {
            const result = await write(db, kind, record, beforeSubmit);
            const plan = record as { grantId?: string; packageSnapshotId?: string };
            if (
              db === coreDb &&
              kind === 'plan-create' &&
              plan.grantId === replacement.grant.grantId &&
              plan.packageSnapshotId === environmentPackage.snapshotId &&
              disabled === undefined
            ) {
              disabled = coreDb.sqlite
                .transaction(() =>
                  disableCanonicalUser(coreDb, environmentPackage.scope.triggerActor.id)
                )
                .immediate();
            }
            return result;
          }) as typeof nativeWriter.vault);
          const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
          const upstreamBeforeHold = [...upstream.observed];
          try {
            await expect(
              client.callTool({
                arguments: { message: 'authority lost at hold ACK' },
                name: 'echo',
              })
            ).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
            expect(disabled?.changed).toBe(true);
            expect(resolve).not.toHaveBeenCalled();
            expect(upstream.observed.slice(0, upstreamBeforeHold.length)).toEqual(
              upstreamBeforeHold
            );
            // Revoked authority closes the existing pool; only that DELETE may follow the refusal.
            expect(upstream.observed.slice(upstreamBeforeHold.length)).toEqual([
              `${vaultCanary}||DELETE|`,
            ]);
          } finally {
            resolve.mockRestore();
            publication.mockRestore();
          }
        }
      } finally {
        await client.close();
        await workerMcpGateway.close();
        await upstream.close();
        vaultUnlockState.lock();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );
});

/** Reads every durable row in a test database for credential-canary assertions. */
function readDatabaseRows(
  sqlite: ReturnType<typeof openCoreDb>['sqlite']
): Record<string, unknown> {
  const tables = sqlite
    .prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`
    )
    .all() as Array<{ readonly name: string }>;
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
    ])
  );
}

/** Returns whether an object tree contains an exact string in a key or value. */
function containsExactString(value: unknown, expected: string): boolean {
  if (typeof value === 'string') return value.includes(expected);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, child]) => key.includes(expected) || containsExactString(child, expected)
  );
}

/** Reads the Workspace effect counts that an unauthorized MCP request must not change. */
function mcpEffectCounts(workspaceDb: ReturnType<typeof openWorkspaceDb>) {
  return Object.fromEntries(
    ['audit_events', 'capability_calls', 'permission_decisions', 'usage_records'].map((table) => [
      table,
      workspaceDb.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get(),
    ])
  );
}

/** Returns one valid tool declaration for MCP route fixtures. */
function mcpEchoTool() {
  return {
    inputSchema: {
      additionalProperties: false,
      properties: { message: { type: 'string' } },
      required: ['message'],
      type: 'object',
    },
    name: 'echo',
  };
}

// This fixture supplies confirmed image evidence; the production resolver and subject checks still run.
vi.mock('./runtime/agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime/agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    './test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});

/** Observes actual successful SQLite commit boundaries, including native transaction statements. */
function observeMcpPhysicalCommits(workspacePath: string) {
  type Statement = ReturnType<Database.Database['prepare']>;
  const sample = new Database(':memory:');
  const statementPrototype = Object.getPrototypeOf(sample.prepare('SELECT 1'));
  sample.close();
  const pending = new Map<Database.Database, string[]>();
  const savepoints = new Map<Database.Database, number[]>();
  const commits: string[][] = [];
  const ledgerWrites: string[] = [];
  let active = true;
  let stopped = false;
  let beforeCommit: (() => void) | undefined;
  let afterCommit: ((writes: string[]) => void) | undefined;
  const spies = (['run', 'get', 'all'] as const).map((method) => {
    const original = statementPrototype[method];
    return vi.spyOn(statementPrototype, method).mockImplementation(function (
      this: Statement,
      ...args: unknown[]
    ) {
      const db = this.database;
      if (!active || db.name !== workspacePath) return original.apply(this, args);
      const sql = this.source.trim();
      const commit = /^COMMIT\b/i.test(sql);
      const rollback = /^ROLLBACK\b/i.test(sql);
      const control = /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql);
      const write = !this.readonly && !control && /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
      if (stopped && !rollback && (write || commit || /^BEGIN\b/i.test(sql))) {
        throw new Error('Injected process cut: no later write is admitted.');
      }
      if (commit) beforeCommit?.();
      const inTransaction = db.inTransaction;
      const result = original.apply(this, args);
      // Native nested transactions share one savepoint name; their stack keeps only surviving writes.
      if (/^SAVEPOINT\b/i.test(sql)) {
        const lengths = savepoints.get(db) ?? [];
        lengths.push(pending.get(db)?.length ?? 0);
        savepoints.set(db, lengths);
      }
      if (/^ROLLBACK\s+TO\b/i.test(sql)) {
        const length = savepoints.get(db)?.at(-1);
        if (length !== undefined) pending.get(db)?.splice(length);
      }
      if (/^RELEASE\b/i.test(sql)) savepoints.get(db)?.pop();
      if (rollback && !db.inTransaction) {
        pending.delete(db);
        savepoints.delete(db);
      }
      if (write) {
        const changes = (result as { changes?: number } | undefined)?.changes;
        if (changes === undefined || changes > 0) {
          const normalized = sql.replace(/\s+/g, ' ');
          const columns = /^INSERT(?: OR \w+)? INTO audit_events\s*\(([^)]+)\)/i
            .exec(normalized)?.[1]
            ?.split(',')
            .map((column) => column.trim());
          const parameters = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
          const ownedAudit = columns?.some(
            (column, index) =>
              (column === 'capability_call_id' || column === 'permission_decision_id') &&
              parameters[index] != null
          );
          // Inspect authority-link presence locally; retain only SQL source, never bound values.
          if (
            /^(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM)\s+(?:"|\x60|\[)?(capability_calls|usage_records|permission_decisions|mcp_tool_schema_snapshots)\b/i.test(
              normalized
            ) ||
            ownedAudit
          )
            ledgerWrites.push(normalized);
          const writes = pending.get(db) ?? [];
          writes.push(sql.replace(/\s+/g, ' '));
          pending.set(db, writes);
          if (!inTransaction && !db.inTransaction) {
            commits.push(writes);
            pending.delete(db);
            afterCommit?.(writes);
          }
        }
      }
      if (commit) {
        savepoints.delete(db);
        const writes = pending.get(db);
        if (writes?.length) {
          commits.push(writes);
          pending.delete(db);
          afterCommit?.(writes);
        }
      }
      return result;
    });
  });
  return {
    commits,
    ledgerWrites,
    inTransaction() {
      return [...pending.keys()].some((db) => db.inTransaction);
    },
    stop() {
      stopped = true;
    },
    beforeCommit(callback: () => void) {
      beforeCommit = callback;
    },
    afterCommit(callback: (writes: string[]) => void) {
      afterCommit = callback;
    },
    reset() {
      commits.length = 0;
      ledgerWrites.length = 0;
      pending.clear();
      savepoints.clear();
    },
    restore() {
      active = false;
      spies.forEach((spy) => {
        spy.mockRestore();
      });
    },
  };
}

/** Test-private packets never enter the production worker reply decoder. */
interface McpNativeCommitPacket {
  readonly mcpCommitObservation: true;
  readonly sequence: number;
  readonly phase: 'before' | 'after';
  readonly writes: string[];
  readonly ledger: boolean;
  readonly product: boolean;
}

interface McpNativeInterception {
  readonly path: string;
  readonly gate: SharedArrayBuffer;
  packet(value: McpNativeCommitPacket): void;
  posted(value: unknown): void;
  reply(value: unknown, forward: () => boolean): boolean;
}

const mcpNativeInterception = vi.hoisted(() => ({
  current: undefined as McpNativeInterception | undefined,
}));

// Wrap the actual existing entry as control-store-worker-client.test.ts does; create no extra host.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      private observation: McpNativeInterception | undefined;
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const observation = mcpNativeInterception.current;
        if (observation) {
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          super(mcpNativeObserverPrelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options?.workerData,
              mcpTestObservation: {
                path: observation.path,
                gate: observation.gate,
                databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              },
            },
          });
          this.observation = observation;
        } else {
          super(filename, options);
        }
      }
      override postMessage(
        value: unknown,
        transferList?: readonly import('node:worker_threads').Transferable[]
      ): void {
        this.observation?.posted(value);
        super.postMessage(value, transferList);
      }
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const value = args[0] as McpNativeCommitPacket | undefined;
        if (event === 'message' && this.observation) {
          if (value?.mcpCommitObservation === true) {
            this.observation.packet(value);
            return true;
          }
          // Forward the original event and object exactly once, after the selected handoff.
          if (this.observation.reply(value, () => super.emit(event, ...args))) return true;
        }
        return super.emit(event, ...args);
      }
    },
  };
});

// Only SQL source crosses this test-private channel. Bound parameters and result bodies never do.
const mcpNativeObserverPrelude = String.raw`
  const { parentPort, workerData } = require('node:worker_threads');
  const observation = workerData.mcpTestObservation;
  const gate = new Int32Array(observation.gate);
  const Database = require(observation.databaseModule);
  const sample = new Database(':memory:');
  const statements = Object.getPrototypeOf(sample.prepare('SELECT 1'));
  sample.close();
  const pending = new Map();
  const savepoints = new Map();
  const ledgerSql = /^(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM)\s+(?:"|\x60|\[)?(capability_calls|usage_records|permission_decisions|mcp_tool_schema_snapshots)\b/i;
  const productSql = /^(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM)\s+(?:"|\x60|\[)?control_(workspaces|threads|agent_sessions|turns|product_entries)\b/i;
  const owns = (db) => db.name === observation.path && Atomics.load(gate, 0) === 1;
  const stopped = () => Atomics.load(gate, 1) === 1;
  const refuse = () => { throw new Error('Injected process cut: no later write is admitted.'); };
  function notify(phase, writes) {
    if (!writes.length) return;
    const ledger = writes.some((sql) => ledgerSql.test(sql));
    const product = writes.some((sql) => productSql.test(sql));
    const sequence = Atomics.add(gate, 2, 1) + 1;
    parentPort.postMessage({ mcpCommitObservation: true, sequence, phase, writes, ledger, product });
    // Ledger cuts and revocation callbacks finish on Main before this native boundary advances.
    if (ledger) {
      let previous;
      while ((previous = Atomics.load(gate, 3)) < sequence) {
        Atomics.wait(gate, 3, previous);
      }
      if (stopped()) refuse();
    }
  }
  function invoke(db, sql, apply) {
    if (!owns(db)) return apply();
    sql = sql.trim();
    const rollback = /^ROLLBACK\b/i.test(sql);
    const commit = /^COMMIT\b/i.test(sql);
    const write = /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
    if (stopped() && !rollback && (write || commit || /^BEGIN\b/i.test(sql))) refuse();
    const wasInTransaction = db.inTransaction;
    if (commit) notify('before', pending.get(db) || []);
    if (write && !wasInTransaction) notify('before', [sql.replace(/\s+/g, ' ')]);
    const result = apply();
    Atomics.store(gate, 4, db.inTransaction ? 1 : 0);
    if (/^SAVEPOINT\b/i.test(sql)) {
      const stack = savepoints.get(db) || [];
      stack.push({ name: sql.replace(/^SAVEPOINT\s+/i, ''), length: (pending.get(db) || []).length });
      savepoints.set(db, stack);
    }
    if (/^ROLLBACK\s+TO\b/i.test(sql)) {
      const name = sql.replace(/^ROLLBACK\s+TO\s+(?:SAVEPOINT\s+)?/i, '');
      const stack = savepoints.get(db) || [];
      const index = stack.findLastIndex((point) => point.name === name);
      if (index < 0) throw new Error('Unobserved native savepoint rollback.');
      const writes = pending.get(db);
      if (writes) writes.splice(stack[index].length);
      stack.splice(index + 1);
    }
    if (/^RELEASE\b/i.test(sql)) {
      const name = sql.replace(/^RELEASE\s+(?:SAVEPOINT\s+)?/i, '');
      const stack = savepoints.get(db) || [];
      const index = stack.findLastIndex((point) => point.name === name);
      if (index < 0) throw new Error('Unobserved native savepoint release.');
      stack.splice(index);
    }
    if (rollback && !db.inTransaction) {
      pending.delete(db);
      savepoints.delete(db);
    }
    if (write && (result?.changes === undefined || result.changes > 0)) {
      const writes = pending.get(db) || [];
      writes.push(sql.replace(/\s+/g, ' '));
      pending.set(db, writes);
      if (!wasInTransaction && !db.inTransaction) {
        pending.delete(db);
        notify('after', writes);
      }
    }
    if (commit) {
      const writes = pending.get(db) || [];
      pending.delete(db);
      savepoints.delete(db);
      notify('after', writes);
    }
    return result;
  }
  for (const method of ['run', 'get', 'all']) {
    const original = statements[method];
    statements[method] = function(...args) {
      return invoke(this.database, this.source, () => original.apply(this, args));
    };
  }
  const exec = Database.prototype.exec;
  Database.prototype.exec = function(sql) {
    // Native outer transactions and per-transition savepoints use exec; DML uses prepared statements.
    // Refuse an unobserved multi-statement DML path rather than infer its physical commit count.
    if (owns(this) && /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) {
      throw new Error('Native exec DML needs a physical-statement observation seam.');
    }
    return invoke(this, sql, () => exec.call(this, sql));
  };
  const iterate = statements.iterate;
  statements.iterate = function(...args) {
    if (owns(this.database) && !this.readonly) {
      throw new Error('Native iterable DML needs a physical-statement observation seam.');
    }
    return iterate.apply(this, args);
  };
`;

/** Observes real native commits; Main remains a separate negative observer, never a writer substitute. */
function observeNativeMcpPhysicalCommits(workspacePath: string) {
  const shared = new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT);
  const gate = new Int32Array(shared);
  const commits: string[][] = [];
  const physical: McpNativeCommitPacket[] = [];
  const productCommits: McpNativeCommitPacket[] = [];
  const otherCommits: McpNativeCommitPacket[] = [];
  const callbackErrors: unknown[] = [];
  let main: ReturnType<typeof observeMcpPhysicalCommits> | undefined;
  let beforeCommit: (() => void) | undefined;
  let afterCommit: ((writes: string[]) => void) | undefined;
  let afterPermissionCommit: (() => Promise<void>) | undefined;
  const permittingRequests = new Set<number>();
  const handoffs: Promise<void>[] = [];
  const handoffCounts = { selected: 0, received: 0, forwarded: 0 };
  let heldReply:
    | {
        id: number;
        received: boolean;
        cancelled: boolean;
        completed: boolean;
        acknowledgeArrival(): void;
        forward?: (() => boolean) | undefined;
      }
    | undefined;
  const forwardReadyReply = () => {
    if (!heldReply?.completed || !heldReply.forward) return;
    const forward = heldReply.forward;
    heldReply = undefined;
    handoffCounts.forwarded += 1;
    forward();
  };
  const interception: McpNativeInterception = {
    path: workspacePath,
    gate: shared,
    packet(value) {
      try {
        if (value.phase === 'after') {
          physical.push(value);
          if (value.ledger) commits.push(value.writes);
          if (value.product) productCommits.push(value);
          if (!value.ledger && !value.product) otherCommits.push(value);
        }
        if (value.ledger) {
          if (value.phase === 'before') beforeCommit?.();
          else {
            afterCommit?.(value.writes);
            if (
              afterPermissionCommit &&
              value.writes.some((sql) => /INSERT.*permission_decisions/i.test(sql))
            ) {
              if (heldReply || permittingRequests.size !== 1)
                throw new Error('Permitting commit has no unique posted request to hold.');
              const id = [...permittingRequests][0]!;
              let acknowledgeArrival!: () => void;
              const arrived = new Promise<void>((resolve) => {
                acknowledgeArrival = resolve;
              });
              heldReply = {
                id,
                received: false,
                cancelled: false,
                completed: false,
                acknowledgeArrival,
              };
              const selected = heldReply;
              const callback = afterPermissionCommit;
              afterPermissionCommit = undefined;
              handoffCounts.selected += 1;
              // The packet finally block releases the Worker first. Wait for its exact ACK
              // to be captured before submitting Core work to that same available Worker.
              const action = Promise.resolve()
                .then(async () => {
                  await arrived;
                  if (!selected.cancelled) await callback();
                })
                .catch((error: unknown) => {
                  callbackErrors.push(error);
                  Atomics.store(gate, 1, 1);
                })
                .finally(() => {
                  selected.completed = true;
                  forwardReadyReply();
                });
              handoffs.push(action);
            }
          }
        }
      } catch (error) {
        if (Atomics.load(gate, 1) === 0) callbackErrors.push(error);
        Atomics.store(gate, 1, 1);
      } finally {
        Atomics.store(gate, 3, Math.max(Atomics.load(gate, 3), value.sequence));
        Atomics.notify(gate, 3);
      }
    },
    posted(value) {
      if (!value || typeof value !== 'object') return;
      const request = value as Extract<ControlWorkerRequest, { operation: 'capability' }>;
      if (
        request.operation === 'capability' &&
        request.database === `workspace:${workspacePath}` &&
        request.input.kind === 'admit' &&
        request.input.decision?.result === 'allow'
      )
        permittingRequests.add(request.id);
    },
    reply(value, forward) {
      if (!value || typeof value !== 'object') return false;
      const reply = value as ControlWorkerReply;
      if (reply.status !== 'ok' && reply.status !== 'error') return false;
      permittingRequests.delete(reply.id);
      if (!heldReply || heldReply.id !== reply.id) return false;
      if (heldReply.received) throw new Error('The held native request replied twice.');
      heldReply.received = true;
      heldReply.forward = forward;
      handoffCounts.received += 1;
      heldReply.acknowledgeArrival();
      forwardReadyReply();
      return true;
    },
  };
  mcpNativeInterception.current = interception;
  return {
    commits,
    physical,
    productCommits,
    otherCommits,
    get mainLedgerWrites() {
      return main?.ledgerWrites ?? [];
    },
    get mainCommits() {
      return main?.commits ?? [];
    },
    start() {
      main = observeMcpPhysicalCommits(workspacePath);
      Atomics.store(gate, 0, 1);
    },
    inTransaction() {
      return Atomics.load(gate, 4) === 1 || (main?.inTransaction() ?? false);
    },
    stop() {
      Atomics.store(gate, 1, 1);
    },
    beforeCommit(callback: () => void) {
      beforeCommit = callback;
    },
    afterCommit(callback: (writes: string[]) => void) {
      afterCommit = callback;
    },
    afterPermissionCommitBeforeAck(callback: () => Promise<void>) {
      afterPermissionCommit = callback;
    },
    ackHandoff() {
      return { ...handoffCounts, pending: heldReply !== undefined };
    },
    async drainHandoff() {
      // A missing ACK must not leave timeout cleanup waiting for an unentered callback.
      if (heldReply && !heldReply.received) {
        heldReply.cancelled = true;
        heldReply.acknowledgeArrival();
        heldReply = undefined;
      }
      await Promise.allSettled(handoffs);
    },
    reset() {
      commits.length = 0;
      physical.length = 0;
      productCommits.length = 0;
      otherCommits.length = 0;
      main?.reset();
    },
    restore() {
      Atomics.store(gate, 0, 0);
      Atomics.store(gate, 1, 0);
      Atomics.store(gate, 3, Atomics.load(gate, 2));
      Atomics.notify(gate, 3);
      main?.restore();
      if (mcpNativeInterception.current === interception) mcpNativeInterception.current = undefined;
      if (callbackErrors.length) throw callbackErrors[0];
    },
  };
}

/** Composes the public Worker MCP route with its actual Workspace ledger and Policy owners. */
async function createMcpCommitFixture(
  interception = new PolicyInterception(),
  options: { readonly recurring?: boolean } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mcp-commit-'));
  const coreDb = openCopiedMcpCore(dataRoot);
  let actor: Parameters<FsStore['createTurn']>[3] = { kind: 'user', id: ensureLocalUser(coreDb) };
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const nativeTrace = observeNativeMcpPhysicalCommits(
    join(dataRoot, 'workspaces', workspaceId, 'db', 'workspace.sqlite')
  );
  const store = await reopenCopiedMcpStore(dataRoot);
  const threadId = 'th_00000000-0000-7000-8000-000000000001';
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: actor.id, workspaceId });
  let turn: Awaited<ReturnType<FsStore['createTurn']>>;
  let commandRequestId: string;
  if (options.recurring) {
    const now = new Date().toISOString();
    const schedules = new AutomationStore(coreDb, () => now);
    const created = await schedules.createAutomation(actor.id, {
      name: 'Recurring MCP witness',
      workspaceId,
      threadId,
      intervalSeconds: 5,
      prompt: 'Count MCP commits',
    });
    await schedules.updateAutomation(actor.id, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: now,
    });
    const service = startRecurringScheduleService({
      schedules,
      store,
      now: () => now,
      setInterval: () => null,
      clearInterval: () => {},
      prepare: async () => ({
        kind: 'ready',
        payload: {
          backendId: 'nanohost',
          requestedAgentId: 'agent_codex_host',
          profileRef: null,
          modelId: 'openai/gpt-5.2',
          workspaceCwd: '/workspace',
          workspaceRoots: [],
        },
      }),
      onError: (error) => {
        throw error;
      },
    });
    try {
      await service.runOnce();
    } finally {
      service.stop();
    }
    const historyItem = schedules.listHistory(created.id).items[0];
    if (historyItem?.kind !== 'occurrence')
      throw new Error('Recurring witness requires native accepted publication.');
    const occurrence = historyItem.record;
    if (!occurrence.turnId || !occurrence.queueEntryId)
      throw new Error('Recurring witness requires native accepted publication.');
    turn = store.getTurn(workspaceId, threadId, occurrence.turnId);
    actor = turn.triggerActor;
    commandRequestId = occurrence.requestId;
  } else {
    ({ turn, requestId: commandRequestId } = await createMcpCommandTurn(
      store,
      workspaceId,
      threadId,
      'Count MCP commits',
      actor
    ));
  }
  const catalog = {
    schemaVersion: 1 as const,
    servers: [
      {
        id: 'echo',
        enabled: true,
        allowedTools: ['echo'],
        credentialBindings: [],
        pinnedSchemaSnapshotId: null,
        componentVersionDigest: `sha256:${'6'.repeat(64)}`,
        bindingRevision: 1,
        lineage: { pluginMemberKey: null, pluginVersionDigest: null },
        schemaPolicy: 'tracking' as const,
        timeoutMs: 2000,
        transport: { kind: 'stdio' as const, command: process.execPath, args: [], environment: {} },
      },
    ],
  };
  let environmentPackage: AgentEnvironmentPackage;
  let recurringCleanup: (() => Promise<void>) | undefined;
  if (options.recurring) {
    const setup = createTestAgentSetup({
      mcpIds: ['echo'],
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const configuration = createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Recurring native fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
      workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
      agentManifests: [setup.manifest],
      workspaceMcpServerCatalogs: [
        { catalog, path: join(dataRoot, 'catalog/catalog.json'), workspaceId },
      ],
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
    });
    await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const entry = findSchedulerAdmissionForTurn(coreDb, { workspaceId, threadId, turnId: turn.id });
    if (!entry) throw new Error('Native recurring Turn has no scheduler owner.');
    const candidate = allocateEntityId('as');
    const admitted = await native.admitTurn(entry, {
      attemptId: allocateEntityId('attempt'),
      agentSessionId: candidate,
      candidateAgentSessionId: candidate,
    });
    environmentPackage = admitted.pkg;
    recurringCleanup = async () => {
      await admitted.cleanup();
      await native.restore();
    };
  } else {
    environmentPackage = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSessionId: testEntityId('as', 'mcp-commit'),
      agentSetup: createTestAgentSetup({ mcpIds: ['echo'] }),
      backend: { kind: 'openshell' },
      createdAt: '2026-10-24T00:00:00.000Z',
      requestId: commandRequestId,
      triggerActor: actor,
      turn,
      workspaceCwd: '/workspace',
      workspaceMcpServerCatalog: catalog,
      workspaceRoots: [],
    });
    recordMcpWorkerLineage(coreDb, environmentPackage);
  }
  const db = openWorkspaceDb(dataRoot, workspaceId);
  applyScopedMigrations(db);
  if (!options.recurring)
    await recordAgentEnvironmentPackageSnapshot(db, {
      environmentPackage,
      createdAt: '2026-10-24T00:00:00.000Z',
    });
  await openTestNativeWorkspace(db);
  let tools = [mcpEchoTool()];
  let serverVersion = '1';
  const observations: Array<{
    stage: string;
    calls: ReturnType<typeof listWorkspaceCapabilityCalls>;
    audits: ReturnType<typeof listWorkspaceAuditEvents>;
    decisions: ReturnType<typeof listExportableWorkspacePermissionDecisions>;
    commits: number;
    inTransaction: boolean;
  }> = [];
  let onDiscovery: (() => Promise<void> | void) | undefined;
  let onTool: (() => Promise<void> | void) | undefined;
  const knowledgeAnswer = KnowledgeAskResponseSchema.parse({
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    answer: 'The credited answer has exact bytes: é.',
    citations: [],
    uncertainty: 'Fixture delivery only.',
  });
  let onKnowledge: ((answer: typeof knowledgeAnswer) => Promise<void> | void) | undefined;
  let beforeRequest: (() => void) | undefined;
  let toolContacts = 0;
  const observe = (stage: string) => {
    const reader = openWorkspaceDb(dataRoot, workspaceId);
    try {
      observations.push({
        stage,
        calls: listWorkspaceCapabilityCalls(reader, workspaceId),
        audits: listWorkspaceAuditEvents(reader, workspaceId),
        decisions: listExportableWorkspacePermissionDecisions(reader, workspaceId),
        commits: trace.commits.length,
        inTransaction: trace.inTransaction(),
      });
    } finally {
      reader.sqlite.close();
    }
  };
  const gateway = {
    listTools: vi.fn(async () => {
      observe('discovery');
      await onDiscovery?.();
      return { tools, serverVersion };
    }),
    callTool: vi.fn(async () => {
      observe('tool');
      await onTool?.();
      toolContacts += 1;
      return { content: [{ type: 'text' as const, text: 'called' }] };
    }),
    close: vi.fn(async () => undefined),
    closeServer: vi.fn(async () => undefined),
    closeServerIfIdle: vi.fn(async () => undefined),
    closeWorkspace: vi.fn(async () => undefined),
    getServerHealth: vi.fn(() => 'inactive' as const),
  } satisfies WorkerMcpGateway;
  const runtimeConfig = createInMemoryRuntimeConfigSnapshot({
    dataRoot,
    workspaceMcpServerCatalogs: [{ catalog, path: join(dataRoot, 'catalog.json'), workspaceId }],
  });
  const register = () => {
    const app = new Hono();
    registerWorkerMcpRoutes({
      goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
      app,
      coreDb,
      runtimeConfig: () => runtimeConfig,
      store,
      interception,
      workerMcpGateway: gateway,
      knowledgeAgent: {
        ask: async () => {
          await onKnowledge?.(knowledgeAnswer);
          return knowledgeAnswer;
        },
        maintain: vi.fn(),
      },
      workerControlGateway: {
        afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
        authenticatePackageToken: vi.fn(() => environmentPackage),
      } as unknown as WorkerControlGateway,
    });
    return app;
  };
  let app = register();
  let requestId = 0;
  let httpStatus = 0;
  const trace = nativeTrace;
  trace.start();
  return {
    dataRoot,
    coreDb,
    store,
    workspaceId,
    environmentPackage,
    db,
    trace,
    gateway,
    observations,
    runtimeConfig,
    fetch(request: Request) {
      return app.fetch(request);
    },
    contacts() {
      return toolContacts;
    },
    discovery(callback: () => Promise<void> | void) {
      onDiscovery = callback;
    },
    tool(callback: () => Promise<void> | void) {
      onTool = callback;
    },
    knowledge(callback: (answer: typeof knowledgeAnswer) => Promise<void> | void) {
      onKnowledge = callback;
    },
    version(value: string) {
      serverVersion = value;
    },
    beforeRequest(callback: () => void) {
      beforeRequest = callback;
    },
    tools(value: typeof tools) {
      tools = value;
    },
    async call(
      id = ++requestId,
      kind: 'echo' | 'knowledge' = 'echo',
      toolArguments?: Record<string, unknown>
    ) {
      await openTestNativeWorkspace(db);
      // Closing the gate after the open keeps the test's own setup outside the closure.
      beforeRequest?.();
      const response = await app.request(
        `/api/worker-capabilities/mcp/${kind === 'echo' ? 'echo' : 'openkit-work'}`,
        {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer fixture-package',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: {
              name: kind === 'echo' ? 'echo' : operationToolName('knowledge.ask'),
              arguments:
                kind === 'echo'
                  ? (toolArguments ?? { message: 'commit observation' })
                  : { question: 'What is known?' },
            },
          }),
        }
      );
      httpStatus = response.status;
      return response.json();
    },
    httpStatus() {
      return httpStatus;
    },
    async listServers() {
      await openTestNativeWorkspace(db);
      return app.request('/api/worker-capabilities/mcp/_list-servers', {
        method: 'POST',
        headers: {
          authorization: 'Bearer fixture-package',
          'content-type': 'application/json',
        },
        body: '{}',
      });
    },
    async reopen() {
      await shutdownControlStoreWorkerClient();
      app = register();
      return openWorkspaceDb(dataRoot, workspaceId);
    },
    async close() {
      await recurringCleanup?.();
      await trace.drainHandoff();
      try {
        trace.restore();
      } finally {
        await shutdownControlStoreWorkerClient();
        db.sqlite.close();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
  };
}

// Knowledge Manager specification, Answer Byte Ceiling: refuse before delivery or answer retention, without truncation.
it.each([
  { field: 'answer', excess: 0 },
  { field: 'answer', excess: 1 },
  { field: 'uncertainty', excess: 1 },
  { field: 'citations', excess: 1 },
] as const)(
  'enforces the Work answer byte ceiling with $field and $excess excess bytes',
  async ({ field, excess }) => {
    const f = await createMcpCommitFixture();
    let serialized = '';
    f.knowledge((answer) => {
      answer.citations = [
        {
          reference: 'openkit:page/server/kb_00000000-0000-7000-8000-000000000001/launch-evidence',
          revision: 'observed-revision',
          contentDigest: `sha256:${'a'.repeat(64)}`,
          sourceReferences: ['source:launch-evidence'],
        },
      ];
      const setContent = (content: string) => {
        if (field === 'citations') answer.citations[0]!.sourceReferences[0] = content;
        else answer[field] = content;
      };
      setContent('');
      const remaining = 512 * 1024 + excess - Buffer.byteLength(JSON.stringify(answer), 'utf8');
      setContent(`é"\n${'x'.repeat(remaining - 6)}`);
      serialized = JSON.stringify(answer);
      expect(Buffer.byteLength(serialized, 'utf8')).toBe(512 * 1024 + excess);
    });
    try {
      const response = await f.call(531, 'knowledge');
      const calls = listWorkspaceCapabilityCalls(f.db, f.workspaceId).filter(
        (call) => call.capabilityId === `mcp.call-tool.${operationToolName('knowledge.ask')}`
      );
      expect(calls).toHaveLength(1);
      if (excess) {
        expect(response).toMatchObject({ error: { data: { code: 'knowledge_query_failed' } } });
        expect(response).not.toHaveProperty('result');
        expect(calls[0]!.status).toBe('failed');
        expect(calls[0]!.extensions?.['openkit.knowledge/delivery']).toBeUndefined();
      } else {
        expect(response).toMatchObject({ result: { isError: false } });
        expect(response.result.content).toEqual([{ type: 'text', text: serialized }]);
        expect(calls[0]!.status).toBe('succeeded');
        expect(JSON.parse(calls[0]!.extensions!['openkit.knowledge/delivery']!.answer)).toEqual(
          response.result
        );
      }
    } finally {
      await f.close();
    }
  }
);

it('keeps a native recurring Worker MCP call live without a turn.start receipt', async () => {
  const f = await createMcpCommitFixture(new PolicyInterception(), { recurring: true });
  try {
    const scope = f.environmentPackage.scope;
    const entry = findSchedulerAdmissionForTurn(f.coreDb, scope);
    expect(entry).not.toBeNull();
    expect(findAcceptedRecurringOccurrenceForQueue(f.coreDb, entry!.queueEntryId)?.turnId).toBe(
      scope.turnId
    );
    expect(
      f.store.getTurn(scope.workspaceId, scope.threadId, scope.turnId).triggerSource?.kind
    ).toBe('automation');
    expect(
      f.store.getCommandRequest('turn.start', scope.requestId!, {
        workspaceId: scope.workspaceId,
        threadId: scope.threadId,
      })
    ).toBeNull();
    const response = await f.call(1);
    expect(response.error, JSON.stringify(response.error)).toBeUndefined();
    expect(response).toMatchObject({ result: { content: [{ type: 'text', text: 'called' }] } });
    expect(f.contacts()).toBe(1);
    expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId).at(-1)?.status).toBe('succeeded');
    expect(listWorkspaceUsageRecords(f.db, f.workspaceId).at(-1)?.responsibleUserId).toBe(
      responsibleUserIdForActor(scope.triggerActor)
    );
  } finally {
    await f.close();
  }
});

/** Checks the three durable tuples whose physical commit grouping is the accepted warm/cold target. */
function expectMcpCommittedTuples(
  fixture: Awaited<ReturnType<typeof createMcpCommitFixture>>,
  expectedTools = [mcpEchoTool()]
) {
  const calls = listWorkspaceCapabilityCalls(fixture.db, fixture.workspaceId);
  const call = calls.at(-1)!;
  expect(call.status).toBe('succeeded');
  const usage = listWorkspaceUsageRecords(fixture.db, fixture.workspaceId).filter(
    (row) => row.capabilityCallId === call.id
  );
  expect(usage).toHaveLength(1);
  expect(usage[0]).toMatchObject({
    quantity: 1,
    unit: 'tool_calls',
    responsibleUserId: fixture.environmentPackage.scope.triggerActor.id,
  });
  const audit = listWorkspaceAuditEvents(fixture.db, fixture.workspaceId);
  for (const action of ['capability.admit', 'capability.finish']) {
    expect(
      audit.filter((row) => row.capabilityCallId === call.id && row.action === action)
    ).toHaveLength(1);
  }
  expect(
    readRetainedMcpToolSchemaSnapshot({
      workspaceDb: fixture.db,
      workspaceId: fixture.workspaceId,
      catalogEntryId: 'echo',
      schemaSnapshotId: call.schemaSnapshotId!,
    })?.tools
  ).toEqual(expectedTools);
  expect(fixture.store.listAllItems().filter((item) => item.id === call.itemId)).toHaveLength(1);
}

describe('MCP retained tool-call bodies', () => {
  it('retains redacted MCP bodies through public reads, bounded previews, digest binding and restart', async () => {
    const f = await createMcpCommitFixture();
    try {
      f.tools([
        {
          ...mcpEchoTool(),
          inputSchema: { ...mcpEchoTool().inputSchema, additionalProperties: true },
        },
      ]);
      const args = {
        message: `Requested ${'x'.repeat(5000)} Bearer fixture-argument-secret`,
        password: 'fixture-password-value',
        nested: { apiKey: 'fixture-nested-value', keep: 'visible' },
      };
      const rawResult = {
        content: [
          {
            type: 'text' as const,
            text: `Head Bearer fixture-result-secret ${'🙂'.repeat(4096)} exact tail`,
          },
        ],
        structuredContent: { secret: 'fixture-structured-value', keep: 'visible' },
      };
      const expected = {
        arguments: {
          ...args,
          message: `Requested ${'x'.repeat(5000)} Bearer [redacted]`,
          password: '[redacted]',
          nested: { apiKey: '[redacted]', keep: 'visible' },
        },
        result: JSON.stringify({
          content: [
            { type: 'text', text: `Head Bearer [redacted] ${'🙂'.repeat(4096)} exact tail` },
          ],
          structuredContent: { secret: '[redacted]', keep: 'visible' },
        }),
      };
      f.gateway.callTool.mockResolvedValueOnce(rawResult);
      expect(await f.call(9700, 'echo', args)).toMatchObject({ result: rawResult });
      expect(f.gateway.callTool).toHaveBeenCalledWith(expect.objectContaining({ arguments: args }));
      const call = listWorkspaceCapabilityCalls(f.db, f.workspaceId).at(-1)!;
      const item = f.store.listAllItems().find((candidate) => candidate.id === call.itemId)!;
      expect(item).toMatchObject({ type: 'tool-call', status: 'completed', ...expected });
      if (item.type !== 'tool-call') throw new Error('Expected the canonical MCP Item.');
      const selector = {
        workspaceId: f.workspaceId,
        threadId: f.environmentPackage.scope.threadId,
        turnId: f.environmentPackage.scope.turnId,
      };
      const legacy = await f.store.createItem({
        ...item,
        id: allocateEntityId('it'),
        causationId: null,
        arguments: null,
        result: null,
      });
      const app = createApp({ store: f.store, dataRoot: f.dataRoot, coreDb: f.coreDb });
      const read = async (
        operation: 'turn.read' | 'thread.item-body' | 'thread.timeline',
        extra = {}
      ) => {
        const response = await app.request(
          ...operationRequest(operation, { ...selector, ...extra })
        );
        expect(response.status).toBe(200);
        return response.json();
      };
      const turnRead = await read('turn.read');
      expect(turnRead.items).toContainEqual(item);
      expect(turnRead.items).toContainEqual(legacy);
      const body = await read('thread.item-body', { itemId: item.id });
      expect(body.item).toEqual(item);
      expect((await read('thread.item-body', { itemId: legacy.id })).item).toEqual(legacy);
      const timeline = await read('thread.timeline', { view: 'items', placement: 'step' });
      const preview = timeline.items.find((candidate: { id: string }) => candidate.id === item.id);
      expect(preview.detail).toMatchObject({
        kind: 'preview',
        field: 'result',
        side: 'tail',
        truncated: true,
        sizeBytes: Buffer.byteLength(expected.result),
      });
      expect(Buffer.byteLength(preview.detail.text)).toBeLessThanOrEqual(4096);
      expect(expected.result.endsWith(preview.detail.text)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(timeline))).toBeLessThanOrEqual(262144);
      for (const value of [item, turnRead, body, timeline]) {
        for (const secret of [
          'fixture-argument-secret',
          'fixture-password-value',
          'fixture-nested-value',
          'fixture-result-secret',
          'fixture-structured-value',
        ])
          expect(JSON.stringify(value)).not.toContain(secret);
      }
      const publish = (text: string, requestId: string) =>
        publishGenerativePresentation(
          {
            store: f.store,
            dataRoot: f.dataRoot,
            workspaceId: f.workspaceId,
            workspaceDb: f.db,
            actor: f.environmentPackage.scope.triggerActor,
            inflightCommands: new WeakMap(),
            requestId,
          },
          {
            threadId: selector.threadId,
            turnId: selector.turnId,
            title: 'Tool observation',
            fallbackText: 'Retained observation',
            actions: [],
            source: {
              kind: 'item',
              itemId: item.id,
              contentDigest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
            },
            messages: [
              {
                version: GENERATIVE_UI_PROTOCOL_VERSION,
                createSurface: {
                  surfaceId: 'redacted-tool',
                  catalogId: GENERATIVE_UI_NATIVE_CATALOG_ID,
                  sendDataModel: false,
                },
              },
              {
                version: GENERATIVE_UI_PROTOCOL_VERSION,
                updateComponents: {
                  surfaceId: 'redacted-tool',
                  components: [{ id: 'root', component: 'Text', text: { path: '/text' } }],
                },
              },
            ],
          }
        );
      await expect(publish(JSON.stringify(rawResult), randomUUID())).rejects.toMatchObject({
        code: 'conflict',
      });
      const presentation = await publish(expected.result, randomUUID());
      expect(presentation.messages[2]).toMatchObject({
        updateDataModel: { value: { text: expected.result } },
      });
      const completedAt = new Date().toISOString();
      await f.store.completeTurn(selector.turnId, { status: 'completed', completedAt });
      await shutdownControlStoreWorkerClient();
      await verifyAndMigrateExistingScopedDatabases(f.dataRoot);
      const cold = new FsStore({ dataRoot: f.dataRoot });
      expect(await reconcileWorkerMcpItems(f.dataRoot, cold)).toBe(0);
      expect(await reconcileWorkerMcpItems(f.dataRoot, cold)).toBe(0);
      expect(cold.getThreadItem(f.workspaceId, selector.threadId, item.id)).toEqual(item);
      expect(isAlreadyDecidedWorkerMcpItem(f.db, f.environmentPackage, item, completedAt)).toBe(
        true
      );
      expect(
        isAlreadyDecidedWorkerMcpItem(
          f.db,
          f.environmentPackage,
          { ...item, tool: 'different' },
          completedAt
        )
      ).toBe(false);
      expect(f.gateway.callTool).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  });
});

describe('Worker progressive MCP fallback', () => {
  it('cancels the original in-flight Tool after the same Actor loses authority', async () => {
    const f = await createMcpCommitFixture();
    const entered = Promise.withResolvers<AbortSignal>();
    const interrupted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<{ content: Array<{ type: 'text'; text: string }> }>();
    f.gateway.callTool.mockImplementationOnce(async (request) => {
      entered.resolve(request.signal!);
      request.signal!.addEventListener(
        'abort',
        () => {
          interrupted.resolve();
          release.reject(
            new WorkerMcpGatewayCallError(
              'mcp-call-failed',
              'MCP call cancelled.',
              499,
              'unknown',
              true
            )
          );
        },
        { once: true }
      );
      return release.promise;
    });
    const request = (body: unknown) =>
      f.fetch(
        new Request('http://nanocore.test/api/worker-capabilities/mcp/_discovery', {
          method: 'POST',
          headers: {
            authorization: 'Bearer fixture-package',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })
      );
    const pending = request({
      jsonrpc: '2.0',
      id: 777,
      method: 'tools/call',
      params: {
        name: 'mcp.call-tool',
        arguments: { serverId: 'echo', toolName: 'echo', arguments: { message: 'held' } },
      },
    });
    let target: AbortSignal | undefined;
    try {
      target = await entered.promise;
      f.coreDb.sqlite.transaction(() =>
        disableCanonicalUser(f.coreDb, f.environmentPackage.scope.triggerActor.id)
      )();
      expect(
        (
          await request({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 777 },
          })
        ).status
      ).toBe(202);
      await vi.waitFor(() => expect(target?.aborted).toBe(true));
      await interrupted.promise;
      const result = await pending;
      expect(await result.json()).toMatchObject({ error: { data: { code: 'mcp-call-failed' } } });
      expect(f.gateway.callTool).toHaveBeenCalledTimes(1);
    } finally {
      // Failure cleanup never waits on the cancellation behavior being tested.
      release.resolve({ content: [{ type: 'text', text: 'fixture cleanup' }] });
      await pending;
      await f.close();
    }
  });

  it.each([undefined, '2026-07-28'] as const)(
    'keeps a small fixed surface and dispatches exact original calls in era %s',
    async (protocolEra) => {
      const f = await createMcpCommitFixture();
      const client = new Client(
        { name: 'progressive-worker', version: '1.0.0' },
        { versionNegotiation: protocolEra ? { mode: { pin: protocolEra } } : { mode: 'legacy' } }
      );
      try {
        const tool = mcpEchoTool();
        const expectedTools = [
          {
            ...tool,
            inputSchema: { ...tool.inputSchema, description: 'catalog detail '.repeat(10_000) },
          },
        ];
        f.tools(expectedTools);
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://nanocore.test/api/worker-capabilities/mcp/_discovery'),
            {
              fetch: (request, init) => f.fetch(new Request(request, init)),
              requestInit: { headers: { authorization: 'Bearer fixture-package' } },
            }
          )
        );
        const initial = await client.listTools();
        expect(initial.tools.map((entry) => entry.name)).toEqual([
          'mcp.list-servers',
          'mcp.list-tools',
          'mcp.call-tool',
        ]);
        expect(Buffer.byteLength(JSON.stringify(initial.tools))).toBeLessThan(8_192);
        expect(f.gateway.listTools).not.toHaveBeenCalled();
        const servers = await client.callTool({ name: 'mcp.list-servers', arguments: {} });
        expect(JSON.stringify(servers)).toContain('echo');
        expect(JSON.stringify(servers)).not.toContain(process.execPath);
        const listed = await client.callTool({
          name: 'mcp.list-tools',
          arguments: { serverId: 'echo' },
        });
        expect(JSON.stringify(listed)).toContain('catalog detail');
        const generative = await client.callTool({
          name: 'mcp.list-tools',
          arguments: { serverId: 'openkit-generative' },
        });
        expect(JSON.stringify(generative)).toContain(operationToolName('vault.grant-request'));
        expect(await client.listTools()).toEqual(initial);
        for (const message of ['first', 'second']) {
          await expect(
            client.callTool({
              name: 'mcp.call-tool',
              arguments: { serverId: 'echo', toolName: 'echo', arguments: { message } },
            })
          ).resolves.toMatchObject({ content: [{ text: 'called' }] });
        }
        expect(f.contacts()).toBe(2);
        expect(f.gateway.callTool.mock.calls.map(([request]) => request.arguments)).toEqual([
          { message: 'first' },
          { message: 'second' },
        ]);
        expectMcpCommittedTuples(f, expectedTools);
        await expect(
          client.callTool({
            name: 'mcp.call-tool',
            arguments: {
              serverId: 'echo',
              toolName: 'echo',
              arguments: { unknown: 'wrong schema' },
            },
          })
        ).rejects.toMatchObject({ data: { code: 'mcp-invalid-arguments' } });
        await expect(
          client.callTool({
            name: 'mcp.call-tool',
            arguments: {
              serverId: 'not-selected',
              toolName: 'echo',
              arguments: { message: 'denied' },
            },
          })
        ).rejects.toMatchObject({ data: { code: 'mcp-server-unavailable' } });
        expect(f.contacts()).toBe(2);
      } finally {
        await client.close();
        await f.close();
      }
    }
  );
});

describe('MCP physical commit contract', () => {
  it.each([
    { warm: false, count: 3 },
    { warm: true, count: 2 },
  ])(
    'uses exactly $count physical commits for warm=$warm including the Tool Item',
    async ({ warm, count }) => {
      const f = await createMcpCommitFixture();
      try {
        if (warm)
          expect(await f.call()).toMatchObject({ result: { content: [{ text: 'called' }] } });
        const snapshots = listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId);
        const contacts = f.gateway.callTool.mock.calls.length;
        const discovery = f.gateway.listTools.mock.calls.length;
        f.trace.reset();
        f.observations.length = 0;
        expect(await f.call()).toMatchObject({ result: { content: [{ text: 'called' }] } });
        expect(f.gateway.callTool).toHaveBeenCalledTimes(contacts + 1);
        expect(f.gateway.listTools).toHaveBeenCalledTimes(discovery + 1);
        expectMcpCommittedTuples(f);
        if (warm)
          expect.soft(listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId)).toEqual(snapshots);
        // Engineer COORD05:4x accepts r1825 W1/W2 and C1/C2/C3; count native COMMIT and autocommit, not JS calls.
        // R1842:14/22: the switched ledger and its linked Audit have no Main DML.
        expect(f.trace.mainLedgerWrites).toEqual([]);
        expect(f.trace.mainCommits).toEqual([]);
        expect(f.trace.otherCommits).toEqual([]);
        expect.soft(f.trace.physical, JSON.stringify(f.trace.physical)).toHaveLength(count);
        expect(f.trace.productCommits).toEqual([f.trace.physical.at(-1)]);
        expect(f.trace.productCommits[0]?.ledger).toBe(true);
        expect.soft(f.trace.commits, JSON.stringify(f.trace.commits)).toHaveLength(count);
        const groups = f.trace.commits;
        expect
          .soft(
            groups.findIndex((writes) =>
              writes.some((sql) => /INSERT.*capability_calls/i.test(sql))
            )
          )
          .toBe(
            groups.findIndex((writes) =>
              writes.some((sql) => /INSERT.*permission_decisions/i.test(sql))
            )
          );
        expect
          .soft(
            groups.findIndex((writes) => writes.some((sql) => /INSERT.*usage_records/i.test(sql)))
          )
          .toBe(
            groups.findIndex((writes) =>
              writes.some((sql) => /UPDATE capability_calls SET status/i.test(sql))
            )
          );
        if (!warm) {
          expect
            .soft(
              groups.findIndex((writes) =>
                writes.some((sql) => /INSERT.*mcp_tool_schema_snapshots/i.test(sql))
              )
            )
            .toBe(
              groups.findIndex((writes) =>
                writes.some((sql) => /UPDATE capability_calls SET schema_snapshot_id/i.test(sql))
              )
            );
        }
        expect.soft(f.observations.map((row) => [row.stage, row.commits])).toEqual([
          ['discovery', 1],
          ['tool', warm ? 1 : 2],
        ]);
        expect(f.observations.map((row) => [row.stage, row.inTransaction])).toEqual([
          ['discovery', false],
          ['tool', false],
        ]);
      } finally {
        await f.close();
      }
    }
  );
});

describe('MCP proved failure and admitted schema observation', () => {
  it('records the original outcome after a native terminal Item rollback without disclosing it', async () => {
    const f = await createMcpCommitFixture();
    try {
      f.db.sqlite.exec(`
        CREATE TRIGGER refuse_terminal_mcp_item BEFORE INSERT ON control_product_entries
        WHEN NEW.kind = 'item'
        BEGIN SELECT RAISE(ABORT, 'injected terminal Item refusal'); END;
      `);
      f.trace.reset();
      const response = await f.call();
      expect(response).toMatchObject({ error: { data: { code: 'recovery_required' } } });
      expect(response).not.toHaveProperty('result');
      expect(JSON.stringify(response)).not.toContain('injected terminal Item refusal');
      expect(f.contacts()).toBe(1);
      const calls = listWorkspaceCapabilityCalls(f.db, f.workspaceId);
      expect(calls).toEqual([expect.objectContaining({ status: 'succeeded' })]);
      expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([
        expect.objectContaining({ capabilityCallId: calls[0]!.id, quantity: 1 }),
      ]);
      expect(
        listWorkspaceAuditEvents(f.db, f.workspaceId).filter(
          (event) => event.action === 'capability.finish'
        )
      ).toEqual([expect.objectContaining({ capabilityCallId: calls[0]!.id })]);
      expect(f.store.listAllItems().some((item) => item.id === calls[0]!.itemId)).toBe(false);
      expect(f.trace.productCommits).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('withholds the result and never repeats settlement when the combined ACK is unknown', async () => {
    const f = await createMcpCommitFixture();
    const client = getControlStoreWorkerClient();
    const append = client.appendItem.bind(client);
    const item = vi.spyOn(client, 'appendItem').mockImplementation(async (...args) => {
      const result = await append(...args);
      if (args[2]) throw new ControlStoreWorkerError('unavailable', 'unknown');
      return result;
    });
    const ledger = vi.spyOn(client, 'workspaceCapability');
    try {
      const response = await f.call();
      expect(response).toMatchObject({ error: { data: { code: 'recovery_required' } } });
      expect(response).not.toHaveProperty('result');
      expect(f.contacts()).toBe(1);
      expect(item.mock.calls.filter((args) => args[2])).toHaveLength(1);
      expect(ledger.mock.calls.some(([, input]) => input.kind === 'usage-finish')).toBe(false);
      expectMcpCommittedTuples(f);
    } finally {
      item.mockRestore();
      ledger.mockRestore();
      await f.close();
    }
  });

  it.each(['sql-busy', 'native-busy'] as const)(
    'discloses the committed pre-Tool %s failure without claiming admission rollback',
    async (fault) => {
      const f = await createMcpCommitFixture();
      const client = getControlStoreWorkerClient();
      const workspaceCapability = client.workspaceCapability.bind(client);
      let injected = false;
      const schema = vi
        .spyOn(client, 'workspaceCapability')
        .mockImplementation((db, input, options) => {
          if (fault === 'native-busy' && input.kind === 'mcp-schema') {
            injected = true;
            return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
          }
          return workspaceCapability(db, input, options);
        });
      if (fault === 'sql-busy')
        f.discovery(() => {
          injected = true;
          throw new Database.SqliteError('private pre-Tool storage failure', 'SQLITE_BUSY');
        });
      try {
        const response = await f.call();
        expect(injected).toBe(true);
        // COORD10:41/11:02: only an acknowledged failed terminal proves these two public facts.
        expect.soft(response).toMatchObject({
          error: {
            data: {
              details: {
                outcome: 'failed',
                upstreamEffect: 'not-contacted',
              },
            },
          },
        });
        expect(response.error?.data?.commit).not.toBe('not-committed');
        expect(f.gateway.callTool).not.toHaveBeenCalled();
        expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([]);
        expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual([
          expect.objectContaining({ status: 'failed', completedAt: expect.any(String) }),
        ]);
        const retainedCall = listWorkspaceCapabilityCalls(f.db, f.workspaceId)[0]!;
        // The public certainty response also requires its linked failed terminal Item.
        expect(f.store.listAllItems().filter((item) => item.id === retainedCall.itemId)).toEqual([
          expect.objectContaining({
            type: 'tool-call',
            status: 'failed',
            causationId: retainedCall.id,
          }),
        ]);
        expect(
          listWorkspaceAuditEvents(f.db, f.workspaceId).filter(
            (event) => event.action === 'capability.finish'
          )
        ).toHaveLength(1);
      } finally {
        schema.mockRestore();
        await f.close();
      }
    }
  );

  it('keeps post-closeout read failure private without claiming unverified no-contact certainty', async () => {
    const f = await createMcpCommitFixture();
    const privateCanary = 'private post-terminal read /private/r2741 SELECT capability_calls';
    const failure = new Database.SqliteError(privateCanary, 'SQLITE_IOERR');
    const prepare = Database.prototype.prepare;
    let terminalCommitted = false;
    let injected = false;
    const read = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
      this: Database.Database,
      sql: string
    ) {
      // Inject only a Main read after the real native terminal COMMIT, never its deciding write.
      if (
        terminalCommitted &&
        !injected &&
        this.readonly &&
        this.name === f.db.sqlite.name &&
        /^\s*SELECT\b/i.test(sql) &&
        /\bcapability_calls\b/i.test(sql)
      ) {
        injected = true;
        throw failure;
      }
      return prepare.call(this, sql);
    });
    try {
      f.discovery(() => {
        throw new Error('injected failure before the target Tool');
      });
      f.trace.afterCommit((writes) => {
        if (writes.some((sql) => /UPDATE capability_calls SET status/i.test(sql)))
          terminalCommitted = true;
      });
      const response = await f.call(2741);
      read.mockRestore();
      expect(terminalCommitted).toBe(true);
      expect(injected).toBe(true);
      // MCP supply Error normalization: native failures stay private and use the safe fallback code.
      expect.soft(response).toMatchObject({ error: { data: { code: 'mcp-call-failed' } } });
      expect(response).not.toHaveProperty('result');
      expect(response.error?.data?.details?.upstreamEffect).not.toBe('not-contacted');
      expect(response.error?.data?.commit).not.toBe('not-committed');
      const publicBytes = JSON.stringify(response);
      for (const privateText of [privateCanary, 'SQLITE_IOERR', 'SqliteError', f.dataRoot])
        expect.soft(publicBytes).not.toContain(privateText);
      expect(f.gateway.callTool).not.toHaveBeenCalled();
      expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([]);
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual([
        expect.objectContaining({ status: 'failed', completedAt: expect.any(String) }),
      ]);
      expect(
        listWorkspaceAuditEvents(f.db, f.workspaceId).filter(
          (event) => event.action === 'capability.finish'
        )
      ).toHaveLength(1);
    } finally {
      read.mockRestore();
      await f.close();
    }
  });

  it('keeps an untyped rejection after Tool dispatch uncertain', async () => {
    const f = await createMcpCommitFixture();
    try {
      f.gateway.callTool.mockImplementationOnce(async () => {
        throw new Error('untyped failure after dispatch');
      });
      const response = await f.call();
      expect(f.gateway.callTool).toHaveBeenCalledTimes(1);
      expect(response).toHaveProperty('error');
      expect.soft(response.error?.data?.details?.upstreamEffect).not.toBe('not-contacted');
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual([
        expect.objectContaining({ status: 'unknown' }),
      ]);
      expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([
        expect.objectContaining({ quantity: 1, unit: 'tool_calls' }),
      ]);
    } finally {
      await f.close();
    }
  });

  it('preserves a committed review denial when current authority changes before its reply', async () => {
    const f = await createMcpCommitFixture();
    try {
      expect(await f.call()).toHaveProperty('result');
      f.runtimeConfig.openKitConfig.policy = {
        ...f.runtimeConfig.openKitConfig.policy,
        mediation: await admitTestMcpApproval({
          coreDb: f.coreDb,
          workspaceId: f.workspaceId,
          serverId: 'echo',
          toolName: 'echo',
          userId: f.environmentPackage.scope.triggerActor.id,
          threadId: f.environmentPackage.scope.threadId,
          turnId: f.environmentPackage.scope.turnId,
        }),
      };
      let revoked = false;
      f.trace.afterCommit((writes) => {
        if (!revoked && writes.some((sql) => /UPDATE capability_calls SET status/i.test(sql))) {
          revoked = true;
          f.coreDb.sqlite
            .transaction(() => {
              expect(
                disableCanonicalUser(f.coreDb, f.environmentPackage.scope.triggerActor.id)?.changed
              ).toBe(true);
            })
            .immediate();
        }
      });
      const response = await f.call();
      expect(revoked).toBe(true);
      // MCP supply Policy binding: known authority loss denies disclosure, not the committed review outcome.
      expect(response).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
      expect(response).not.toHaveProperty('result');
      const publicBytes = JSON.stringify(response);
      expect(publicBytes).not.toContain('WorkerControlGatewayError');
      expect(publicBytes).not.toContain(
        'Current MCP authority was unavailable before Kernel evaluation.'
      );
      expect(publicBytes).not.toContain('MCP Policy author no longer has current authority.');
      expect(response.error?.data?.details?.outcome).not.toBe('failed');
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId).at(-1)).toMatchObject({
        status: 'denied',
      });
      expect(f.gateway.callTool).toHaveBeenCalledTimes(1);
      expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it.each(['warm', 'cold', 'changed'] as const)(
    'keeps the admitted %s observation under fresh count pressure',
    async (observation) => {
      const f = await createMcpCommitFixture();
      const client = getControlStoreWorkerClient();
      const database = `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`;
      const hold = Promise.withResolvers<void>();
      const pending: Promise<unknown>[] = [];
      const schema = vi.spyOn(client, 'workspaceCapability');
      try {
        if (observation !== 'cold') expect(await f.call()).toHaveProperty('result');
        if (observation === 'changed') f.version('2');
        schema.mockClear();
        f.discovery(() => {
          // The original call is already admitted. Distinct selectors consume ordinary count slots.
          for (let index = 0; index < 1024; index++)
            pending.push(
              client
                .runTurnPublication(
                  {
                    database,
                    path: database.slice('workspace:'.length),
                    dataRoot: f.dataRoot,
                    create: false,
                    initialize: 'workspace',
                    productOwner: { kind: 'workspace', workspaceId: f.workspaceId },
                  },
                  [`schema-pressure-${index}`],
                  {},
                  () => hold.promise
                )
                .catch((error: unknown) => error)
            );
        });
        const response = await f.call();
        expect.soft(response).toHaveProperty('result');
        const requests = schema.mock.calls.filter(([, input]) => input.kind === 'mcp-schema');
        // COORD10:41 a2: exact reuse sends no request; cold/changed retains one credited observation.
        expect(requests).toHaveLength(observation === 'warm' ? 0 : 1);
        expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId).at(-1)).toMatchObject({
          status: 'succeeded',
        });
      } finally {
        hold.resolve();
        await Promise.allSettled(pending);
        schema.mockRestore();
        await f.close();
      }
    }
  );

  it('revalidates retained schema format after a warmed package reopens its reader', async () => {
    const f = await createMcpCommitFixture();
    let reopened: ReturnType<typeof openWorkspaceDb> | undefined;
    try {
      expect(await f.call()).toHaveProperty('result');
      const original = listWorkspaceCapabilityCalls(f.db, f.workspaceId)[0]!;
      reopened = await f.reopen();
      // Fault injection follows a valid committed snapshot. A new reader must reject unknown core format.
      reopened.sqlite
        .prepare('UPDATE mcp_tool_schema_snapshots SET schema_version = 2 WHERE snapshot_id = ?')
        .run(original.schemaSnapshotId);
      const response = await f.call();
      expect(response).toHaveProperty('error');
      expect(response).not.toHaveProperty('result');
      expect(f.gateway.callTool).toHaveBeenCalledTimes(1);
      expect(
        listWorkspaceCapabilityCalls(f.db, f.workspaceId).find((call) => call.id === original.id)
      ).toMatchObject({ status: 'succeeded', schemaSnapshotId: original.schemaSnapshotId });
      expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toHaveLength(1);
    } finally {
      reopened?.sqlite.close();
      await f.close();
    }
  });

  it('retains the latest A to B to A observation without changing the Turn binding', async () => {
    const f = await createMcpCommitFixture();
    try {
      expect(await f.call()).toHaveProperty('result');
      const first = listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId)[0]!;
      const changed = [
        {
          ...mcpEchoTool(),
          inputSchema: {
            ...mcpEchoTool().inputSchema,
            description: 'Observation B',
          },
        },
      ];
      f.tools(changed);
      expect(await f.call()).toHaveProperty('result');
      const middle = readCurrentMcpToolSchemaSnapshot({
        workspaceDb: f.db,
        workspaceId: f.workspaceId,
        catalogEntryId: 'echo',
        pinnedSchemaSnapshotId: null,
      })!;
      expect(middle.tools).toEqual(changed);
      const middleRecord = listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId).find(
        (snapshot) => snapshot.schemaSnapshotId === middle.schemaSnapshotId
      )!;
      f.tools([mcpEchoTool()]);
      expect(await f.call()).toHaveProperty('result');
      const latest = readCurrentMcpToolSchemaSnapshot({
        workspaceDb: f.db,
        workspaceId: f.workspaceId,
        catalogEntryId: 'echo',
        pinnedSchemaSnapshotId: null,
      })!;
      expect(latest.tools).toEqual(first.tools);
      const latestRecord = listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId).find(
        (snapshot) => snapshot.schemaSnapshotId === latest.schemaSnapshotId
      )!;
      expect(latestRecord.capturedAt > middleRecord.capturedAt).toBe(true);
      expect(
        new Set(
          listWorkspaceCapabilityCalls(f.db, f.workspaceId).map((call) => call.schemaSnapshotId)
        )
      ).toEqual(new Set([first.schemaSnapshotId]));
    } finally {
      await f.close();
    }
  });
});

describe('MCP Workspace mutation gate outcome', () => {
  it.each([
    {
      closure: 'live capture',
      close: (dataRoot: string, workspaceId: string) =>
        getControlStoreWorkerClient().tryFreezeWorkspace(dataRoot, workspaceId, () => []),
      expected: { code: 'worker_observation_storage_unavailable', status: 503 },
    },
    {
      closure: 'deleted Workspace',
      close: (dataRoot: string, workspaceId: string) =>
        getControlStoreWorkerClient().restoreWorkspaceMutationsClosed(dataRoot, workspaceId),
      expected: { code: 'mcp-denied' },
    },
  ] as const)('answers a $closure closure without a Tool contact', async ({ close, expected }) => {
    const f = await createMcpCommitFixture();
    try {
      f.beforeRequest(() => close(f.dataRoot, f.workspaceId));
      const response = await f.call();
      expect(f.gateway.callTool).not.toHaveBeenCalled();
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual([]);
      expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([]);
      expect(response).toMatchObject({ error: { data: expected } });
    } finally {
      getControlStoreWorkerClient().reopenWorkspaceMutations(f.dataRoot, f.workspaceId);
      getControlStoreWorkerClient().reopenWorkspaceMutations(f.dataRoot, f.workspaceId, 'capture');
      await f.close();
    }
  });
});

describe('MCP native admission and original closeout', () => {
  it('projects proved native admission refusal as not-committed before contact', async () => {
    const f = await createMcpCommitFixture();
    const client = getControlStoreWorkerClient();
    const database = `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`;
    const hold = Promise.withResolvers<void>();
    const pending: Promise<unknown>[] = [];
    try {
      // Each selector is distinct: this saturates the shared database count, not one Turn.
      for (let index = 0; index < 1024; index += 1)
        pending.push(
          client
            .runTurnPublication(
              {
                database,
                path: database.slice('workspace:'.length),
                dataRoot: f.dataRoot,
                create: false,
                initialize: 'workspace',
                productOwner: { kind: 'workspace', workspaceId: f.workspaceId },
              },
              [`pressure-${index}`],
              {},
              () => hold.promise
            )
            .catch((error: unknown) => error)
        );
      const response = await f.call(9100);
      expect(f.gateway.listTools).not.toHaveBeenCalled();
      expect(f.gateway.callTool).not.toHaveBeenCalled();
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual([]);
      expect(response).toMatchObject({
        error: { data: { code: 'operation_storage_unavailable', commit: 'not-committed' } },
      });
    } finally {
      hold.resolve();
      await Promise.allSettled(pending);
      await f.close();
    }
  });

  it('projects direct server-list native admission refusal after its count credit', async () => {
    const f = await createMcpCommitFixture();
    const client = getControlStoreWorkerClient();
    const database = `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`;
    const hold = Promise.withResolvers<void>();
    const pending: Promise<unknown>[] = [];
    try {
      // Leave one slot for the list invocation's credit; its separate durable admit must refuse.
      for (let index = 0; index < 1023; index += 1)
        pending.push(
          client
            .runTurnPublication(
              {
                database,
                path: database.slice('workspace:'.length),
                dataRoot: f.dataRoot,
                create: false,
                initialize: 'workspace',
                productOwner: { kind: 'workspace', workspaceId: f.workspaceId },
              },
              [`pressure-${index}`],
              {},
              () => hold.promise
            )
            .catch((error: unknown) => error)
        );
      const response = await f.listServers();
      const body = await response.json();
      expect(f.gateway.getServerHealth).not.toHaveBeenCalled();
      expect(f.gateway.listTools).not.toHaveBeenCalled();
      expect(f.gateway.callTool).not.toHaveBeenCalled();
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual([]);
      expect(response.status).toBe(503);
      expect(body).toMatchObject({
        error: { data: { code: 'operation_storage_unavailable', commit: 'not-committed' } },
      });
    } finally {
      hold.resolve();
      await Promise.allSettled(pending);
      await f.close();
    }
  });

  it.each([
    { kind: 'echo', pool: 'count' },
    { kind: 'knowledge', pool: 'count' },
    { kind: 'echo', pool: 'bytes' },
    { kind: 'knowledge', pool: 'bytes' },
  ] as const)(
    'commits the original $kind closeout while new work fills $pool capacity',
    async ({ kind, pool }) => {
      const f = await createMcpCommitFixture();
      const publicationErrors: unknown[] = [];
      const createItem = f.store.publishSettledTurnItem.bind(f.store);
      const publication = vi
        .spyOn(f.store, 'publishSettledTurnItem')
        .mockImplementation(async (...args) => {
          try {
            return await createItem(...args);
          } catch (error) {
            // Observe the original exception without changing the publication or its failure.
            publicationErrors.push(error);
            throw error;
          }
        });
      const client = getControlStoreWorkerClient();
      const database = `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`;
      const siblingId = testEntityId('ws', 'mcp-pressure');
      const sibling = openWorkspaceDb(f.dataRoot, siblingId);
      applyScopedMigrations(sibling);
      await openTestNativeWorkspace(sibling);
      const siblingDatabase = `workspace:${join(f.dataRoot, 'workspaces', siblingId, 'db', 'workspace.sqlite')}`;
      const materialCall = await startCapabilityCall({
        workspaceDb: sibling,
        workspaceId: siblingId,
        authorityActor: f.environmentPackage.scope.triggerActor,
        family: 'knowledge',
        operation: 'knowledge.ask',
        capabilityId: 'knowledge.ask',
        redactionClass: 'none',
      });
      const entered = Promise.withResolvers<void>();
      const effect = Promise.withResolvers<void>();
      const pressure = Promise.withResolvers<void>();
      const pending: Promise<unknown>[] = [];
      let resume: (() => void) | undefined;
      let original: ReturnType<typeof f.call> | undefined;
      let serial = 0;
      const offer = (text: string) => {
        const result = client.runTurnPublication(
          {
            database,
            path: database.slice('workspace:'.length),
            dataRoot: f.dataRoot,
            create: false,
            initialize: 'workspace',
            productOwner: { kind: 'workspace', workspaceId: f.workspaceId },
          },
          [`pressure-${serial++}`],
          text,
          () => pressure.promise
        );
        pending.push(result.catch((error: unknown) => error));
        return result;
      };
      try {
        if (kind === 'echo') expect(await f.call()).toHaveProperty('result');
        const contact = async () => {
          entered.resolve();
          await effect.promise;
        };
        if (kind === 'echo') f.tool(contact);
        else f.knowledge(contact);
        original = f.call(9200, kind);
        await entered.promise;
        const originalId = deriveEntityId('cap', [
          'mcp',
          f.environmentPackage.snapshotId,
          kind === 'echo' ? 'echo' : 'openkit-work',
          'mcp.call-tool',
          9200,
        ]);
        expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toContainEqual(
          expect.objectContaining({ id: originalId, status: 'running' })
        );
        // Pressure is admitted after real contact. A sibling posting hold cannot block the original finish.
        if (pool === 'bytes') {
          resume = await client.pauseForDataRootBackup(siblingDatabase);
          const materialFinish = finishCapabilityCall({
            workspaceDb: sibling,
            callId: materialCall.id,
            status: 'succeeded',
            deliveredKnowledgeAnswer: 'x'.repeat(CONTROL_WORKER_LIMITS.materialPendingBytes),
          });
          pending.push(materialFinish.catch((error: unknown) => error));
          expect(
            await Promise.race([
              materialFinish.then(
                () => 'settled',
                () => 'refused'
              ),
              new Promise<'held'>((resolve) => setImmediate(() => resolve('held'))),
            ])
          ).toBe('held');
          // Prove material pressure before envelope pressure can mask this refusal.
          await expect(
            finishCapabilityCall({
              workspaceDb: sibling,
              callId: materialCall.id,
              status: 'succeeded',
              deliveredKnowledgeAnswer: 'ordinary material',
            })
          ).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
          // Reach envelope pressure through its public producer admission, without changing private counters.
          offer('x'.repeat(CONTROL_WORKER_LIMITS.pendingBytes - 8192));
          await Promise.resolve();
          for (const size of [4096, 256, 1]) {
            for (let index = 0; index < 128; index += 1) {
              const result = offer('x'.repeat(size));
              const outcome = await Promise.race([
                result.then(
                  () => 'settled',
                  () => 'refused'
                ),
                new Promise<'held'>((resolve) => setImmediate(() => resolve('held'))),
              ]);
              if (outcome === 'refused') break;
              expect(outcome).toBe('held');
            }
          }
        } else {
          for (let index = 0; index < 1024; index += 1) offer('');
        }
        // COORD21:55: ordinary work must refuse before it can consume protected closeout capacity.
        await expect(offer('ordinary new work')).rejects.toMatchObject({
          code: 'busy',
          commit: 'not-committed',
        });
        effect.resolve();
        const response = await original;
        expect(response).toHaveProperty('result');
        expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toContainEqual(
          expect.objectContaining({ id: originalId, status: 'succeeded' })
        );
        if (kind === 'echo') {
          // DX:113 protects this existing MCP Item publication through original settlement.
          // Worker Capability MCP Item Identifier Name fixes its identity; Core Protocol owns completion.
          // Builtin Knowledge instead retains exact delivered answer bytes in its CapabilityCall below.
          const itemId = deriveEntityId('it', [
            'mcp',
            f.environmentPackage.snapshotId,
            'echo',
            'echo',
            9200,
          ]);
          expect
            .soft(
              f.store
                .listThreadItems(f.workspaceId, f.environmentPackage.scope.threadId)
                .filter((item) => item.id === itemId),
              format('Original terminal Item publication exceptions: %o', publicationErrors)
            )
            .toEqual([
              expect.objectContaining({
                id: itemId,
                owner: { kind: 'workspace', workspaceId: f.workspaceId },
                threadId: f.environmentPackage.scope.threadId,
                turnId: f.environmentPackage.scope.turnId,
                type: 'tool-call',
                status: 'completed',
              }),
            ]);
        }
        if (pool === 'count') {
          // The invocation has settled: its one credit must be available to ordinary work again.
          const replacement = offer('');
          expect(
            await Promise.race([
              replacement.then(
                () => 'settled',
                () => 'refused'
              ),
              new Promise<'held'>((resolve) => setImmediate(() => resolve('held'))),
            ])
          ).toBe('held');
          await expect(offer('')).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
        }
        if (kind === 'knowledge') {
          const retained = listWorkspaceCapabilityCalls(f.db, f.workspaceId).find(
            (call) => call.id === originalId
          )!;
          expect(JSON.parse(retained.extensions!['openkit.knowledge/delivery']!.answer)).toEqual(
            response.result
          );
        } else {
          expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toContainEqual(
            expect.objectContaining({
              capabilityCallId: originalId,
              unit: 'tool_calls',
              quantity: 1,
            })
          );
        }
      } finally {
        effect.resolve();
        pressure.resolve();
        resume?.();
        await original;
        await Promise.allSettled(pending);
        publication.mockRestore();
        sibling.sqlite.close();
        await f.close();
      }
    }
  );

  it('commits exact admitted MCP closeout behind eight explicit same-Turn progress offers', async () => {
    const RETAINED_PROGRESS_PUBLICATION = 'progress' as const; // Independent expected producer token, OLD-compatible.
    const f = await createMcpCommitFixture();
    const turnId = f.environmentPackage.scope.turnId;
    const itemId = deriveEntityId('it', [
      'mcp',
      f.environmentPackage.snapshotId,
      'echo',
      'echo',
      9300,
    ]);
    const entered = Promise.withResolvers<void>();
    const effect = Promise.withResolvers<void>();
    const firstAck = Promise.withResolvers<void>();
    let heldForward: (() => boolean) | undefined;
    let selectedProgress: number | undefined;
    const interception = mcpNativeInterception.current!;
    const posted = interception.posted.bind(interception);
    const reply = interception.reply.bind(interception);
    const stamp = new Date().toISOString();
    const progress = Array.from({ length: 8 }, (_, index) => ({
      id: allocateEntityId('it'),
      owner: { kind: 'workspace' as const, workspaceId: f.workspaceId },
      threadId: f.environmentPackage.scope.threadId,
      turnId,
      type: 'status' as const,
      level: 'info' as const,
      title: 'Observed product progress',
      status: 'completed' as const,
      createdAt: stamp,
      completedAt: stamp,
      summary: `${index}:${'p'.repeat(1024)}`,
    }));
    interception.posted = (value) => {
      posted(value);
      const request = value as Extract<ControlWorkerRequest, { operation: 'item' }>;
      if (request.operation === 'item' && request.input.item.id === progress[0]!.id)
        selectedProgress = request.id;
    };
    interception.reply = (value, forward) => {
      const result = value as ControlWorkerReply;
      if (
        selectedProgress !== undefined &&
        result?.id === selectedProgress &&
        result.status === 'ok' &&
        result.operation === 'item'
      ) {
        expect(result.status).toBe('ok');
        expect(heldForward).toBeUndefined();
        heldForward = forward;
        firstAck.resolve();
        return true;
      }
      return reply(value, forward);
    };
    const releaseProgress = () => {
      const forward = heldForward;
      heldForward = undefined;
      forward?.();
    };
    const publicationEntered = Promise.withResolvers<void>();
    const publicationErrors: unknown[] = [];
    const createItem = f.store.createItem.bind(f.store);
    const publishSettledTurnItem = f.store.publishSettledTurnItem.bind(f.store);
    const publication = vi
      .spyOn(f.store, 'publishSettledTurnItem')
      .mockImplementation(async (...args) => {
        if ((args[0] as unknown as Parameters<FsStore['createItem']>[0]).id === itemId)
          publicationEntered.resolve();
        try {
          return await publishSettledTurnItem(...args);
        } catch (error) {
          publicationErrors.push(error);
          throw error;
        }
      });
    const client = getControlStoreWorkerClient();
    const state = client as unknown as {
      backing: Map<string, { inputBytes: number }>;
      progressCopyBytes?: Map<string, number>;
      outstanding: Map<string, number>;
      turnTails: Map<string, { pending: number }>;
      pending: Map<number, unknown>;
      pendingTurnPublications(key: string): number;
    };
    const progressCopyBytes = state.progressCopyBytes ?? new Map<string, number>(); // Passive OLD observation only.
    let peakAggregateBytes = 0,
      peakCount = 0,
      peakTurn = 0,
      observerErrors = 0,
      observations = 0;
    const acceptedProgressIds = new Set<string>(),
      acceptedProgressBytes: number[] = [];
    const restore: Array<() => void> = [];
    const aggregate = (database: string) =>
      (state.backing.get(database)?.inputBytes ?? 0) + (progressCopyBytes.get(database) ?? 0);
    const sample = () => {
      try {
        observations++;
        const databases = new Set([...state.backing.keys(), ...progressCopyBytes.keys()]);
        peakAggregateBytes = Math.max(peakAggregateBytes, 0, ...[...databases].map(aggregate));
        peakCount = Math.max(peakCount, 0, ...state.outstanding.values());
        peakTurn = Math.max(
          peakTurn,
          0,
          ...[...state.turnTails.keys()].map((key) => state.pendingTurnPublications(key))
        );
        if (
          [...progressCopyBytes.values()].some((value) => !Number.isSafeInteger(value) || value < 0)
        )
          observerErrors++;
      } catch {
        observerErrors++;
      }
    };
    const originalPublication = client.runTurnPublication;
    const progressAdmission = vi
      .spyOn(client, 'runTurnPublication')
      .mockImplementation((...args) => {
        const database = args[0].database;
        const before = state.outstanding.get(database) ?? 0;
        const result = Reflect.apply(originalPublication, client, args);
        try {
          const preview = args[5];
          const owned = args[2] as unknown;
          const caller =
            Array.isArray(owned) && owned[2] === RETAINED_PROGRESS_PUBLICATION
              ? (owned[0] as (typeof progress)[number])
              : undefined;
          const selected = preview
            ? database ===
              `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`
              ? preview.item
              : undefined
            : caller;
          if (
            selected?.turnId === turnId &&
            progress.some((item) => item.id === selected.id) &&
            (state.outstanding.get(database) ?? 0) > before
          ) {
            acceptedProgressIds.add(selected.id);
            acceptedProgressBytes.push(aggregate(database));
          }
        } catch {
          observerErrors++;
        }
        return result;
      });
    restore.push(() => progressAdmission.mockRestore());
    for (const map of [
      state.backing,
      progressCopyBytes,
      state.outstanding,
      state.turnTails,
      state.pending,
    ]) {
      for (const method of ['set', 'delete'] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(map, method),
          original = map[method];
        Object.defineProperty(map, method, {
          configurable: true,
          writable: true,
          value: function (...args: unknown[]) {
            const value = Reflect.apply(original, this, args);
            sample();
            return value;
          },
        });
        restore.push(() => {
          if (descriptor) Object.defineProperty(map, method, descriptor);
          else Reflect.deleteProperty(map, method);
        });
      }
    }
    const pending: Array<
      Promise<
        | { status: 'ok'; value: Awaited<ReturnType<typeof createItem>> }
        | { status: 'error'; error: unknown }
      >
    > = [];
    const offer = (item: (typeof progress)[number]) =>
      createItem(item, RETAINED_PROGRESS_PUBLICATION).then(
        (value) => ({ status: 'ok' as const, value }),
        (error) => ({ status: 'error' as const, error })
      );
    let original: ReturnType<typeof f.call> | undefined;
    try {
      f.tool(async () => {
        entered.resolve();
        await effect.promise;
      });
      original = f.call(9300);
      await entered.promise;
      // COORD01:57Z: eight bounds new admissions; this exact admitted effect still owns closeout.
      const first = offer(progress[0]!);
      pending.push(first);
      void first.catch(() => undefined);
      await Promise.race([
        firstAck.promise,
        first.then(() => {
          throw new Error('Progress settled before real ACK hold.');
        }),
      ]);
      for (const item of progress.slice(1)) {
        const producer = offer(item);
        pending.push(producer);
        void producer.catch(() => undefined);
      }
      await expect(
        createItem({ ...progress[0]!, id: allocateEntityId('it') }, RETAINED_PROGRESS_PUBLICATION)
      ).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
      effect.resolve();
      await publicationEntered.promise;
      // Closeout retains the same-Turn causal prefix instead of returning before its Item commits.
      expect
        .soft(
          await Promise.race([
            original.then(() => 'settled'),
            new Promise<'held'>((resolve) => setImmediate(() => resolve('held'))),
          ]),
          format('Original terminal Item publication exceptions: %o', publicationErrors)
        )
        .toBe('held');
      releaseProgress();
      expect(await original).toHaveProperty('result');
      expect(
        f.store.listThreadItems(f.workspaceId, f.environmentPackage.scope.threadId)
      ).toContainEqual(
        expect.objectContaining({ id: itemId, type: 'tool-call', status: 'completed' })
      );
      expect(f.contacts()).toBe(1);
      const progressResults = await Promise.all(pending);
      expect(progressResults).toHaveLength(8);
      expect(progressResults.some((result) => result.status === 'error')).toBe(true);
      const admitted = progress.filter((_, index) => progressResults[index]!.status === 'ok');
      for (const [index, result] of progressResults.entries()) {
        if (result.status === 'ok') expect(result.value).toEqual(progress[index]);
        else {
          expect(acceptedProgressIds.has(progress[index]!.id)).toBe(false);
          expect(result.error).toBeInstanceOf(ControlStoreWorkerError);
          expect(result.error).toMatchObject({ code: 'busy', commit: 'not-committed' });
        }
      }
      expect(publicationErrors).toEqual([]);
      expect([...acceptedProgressIds].sort()).toEqual(admitted.map((item) => item.id).sort());
      expect(acceptedProgressBytes.length).toBeGreaterThan(0);
      expect(acceptedProgressBytes.every((bytes) => bytes <= 31 * 1024 * 1024)).toBe(true);
      expect(state.progressCopyBytes).toBeInstanceOf(Map);
      expect(observations).toBeGreaterThan(0);
      expect(observerErrors).toBe(0);
      // This bounded positive fixture stays below64MiB; README370's existing exact-closeout exemption is not generalized.
      expect(peakAggregateBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
      expect(peakCount).toBeLessThanOrEqual(1024);
      expect(peakTurn).toBeLessThanOrEqual(8);
      expect([...progressCopyBytes.values()].every((bytes) => bytes === 0)).toBe(true);
      const retained = f.store.listThreadItems(f.workspaceId, f.environmentPackage.scope.threadId);
      expect(
        retained.filter((item) => progress.some((selected) => selected.id === item.id))
      ).toEqual(admitted);
      const terminal = retained.find((item) => item.id === itemId)!;
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toContainEqual(
        expect.objectContaining({ id: terminal.causationId, status: 'succeeded', turnId })
      );
      const cold = await f.reopen();
      try {
        expect(
          new FsStore({ dataRoot: f.dataRoot }).listThreadItems(
            f.workspaceId,
            f.environmentPackage.scope.threadId
          )
        ).toEqual(retained);
      } finally {
        cold.sqlite.close();
      }
    } finally {
      effect.resolve();
      releaseProgress();
      await original;
      await Promise.allSettled(pending);
      publication.mockRestore();
      for (const reset of restore.reverse()) reset();
      interception.posted = posted;
      interception.reply = reply;
      await f.close();
    }
  });

  it('admits one real MCP effect while1024 genuine progress offers saturate the Workspace count', async () => {
    const RETAINED_PROGRESS_PUBLICATION = 'progress' as const;
    const f = await createMcpCommitFixture();
    const client = getControlStoreWorkerClient();
    const database = `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`;
    const turns: Array<Awaited<ReturnType<FsStore['createTurn']>>> = [];
    const actor = f.environmentPackage.scope.triggerActor;
    for (let index = 0; index < 147; index++) {
      const thread = await f.store.createThread(f.workspaceId, `Real global pressure ${index}`);
      turns.push(
        await f.store.createTurn(f.workspaceId, thread.id, 'Genuine bounded progress', actor)
      );
    }
    const stamp = new Date().toISOString();
    const progress = Array.from({ length: 1024 }, (_, index) => {
      const turn = turns[Math.floor(index / 7)]!;
      return {
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: turn.threadId,
        turnId: turn.id,
        type: 'status' as const,
        level: 'info' as const,
        title: 'Genuine explicitly classified progress',
        status: 'completed' as const,
        createdAt: stamp,
        completedAt: stamp,
        summary: `${index}:${'p'.repeat(1024)}`,
      };
    });
    const itemIds = new Set<string>(progress.map((item) => item.id)),
      requestIds = new Set<number>();
    const interception = mcpNativeInterception.current!;
    const posted = interception.posted.bind(interception),
      reply = interception.reply.bind(interception);
    const firstAck = Promise.withResolvers<void>();
    const held: Array<() => boolean> = [];
    let holding = true;
    interception.posted = (value) => {
      posted(value);
      const request = value as Extract<ControlWorkerRequest, { operation: 'item' }>;
      if (request.operation === 'item' && itemIds.has(request.input.item.id))
        requestIds.add(request.id);
    };
    interception.reply = (value, forward) => {
      const response = value as ControlWorkerReply;
      if (
        holding &&
        response.status === 'ok' &&
        response.operation === 'item' &&
        requestIds.has(response.id)
      ) {
        held.push(forward);
        firstAck.resolve();
        return true;
      }
      return reply(value, forward);
    };
    const release = () => {
      holding = false;
      for (const forward of held.splice(0)) forward();
    };
    const offer = (item: (typeof progress)[number]) =>
      f.store.createItem(item, RETAINED_PROGRESS_PUBLICATION).then(
        (value) => ({ status: 'ok' as const, value }),
        (error) => ({ status: 'error' as const, error })
      );
    const state = client as unknown as {
      outstanding: Map<string, number>;
      backing: Map<string, { inputBytes: number }>;
      progressCopyBytes?: Map<string, number>;
      turnTails: Map<string, { pending: number }>;
    };
    const future = state.progressCopyBytes ?? new Map<string, number>();
    let peakCount = 0,
      peakTurn = 0,
      peakBytes = 0,
      observerErrors = 0;
    const restore: Array<() => void> = [];
    for (const map of [state.outstanding, state.backing, future, state.turnTails]) {
      for (const method of ['set', 'delete'] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(map, method),
          original = map[method];
        Object.defineProperty(map, method, {
          configurable: true,
          writable: true,
          value: function (...args: unknown[]) {
            const value = Reflect.apply(original, this, args);
            try {
              peakCount = Math.max(peakCount, 0, ...state.outstanding.values());
              peakTurn = Math.max(
                peakTurn,
                0,
                ...[...state.turnTails.values()].map((entry) => entry.pending)
              );
              const databases = new Set([...state.backing.keys(), ...future.keys()]);
              peakBytes = Math.max(
                peakBytes,
                0,
                ...[...databases].map(
                  (key) => (state.backing.get(key)?.inputBytes ?? 0) + (future.get(key) ?? 0)
                )
              );
            } catch {
              observerErrors++;
            }
            return value;
          },
        });
        restore.push(() => {
          if (descriptor) Object.defineProperty(map, method, descriptor);
          else Reflect.deleteProperty(map, method);
        });
      }
    }
    const producers: Array<ReturnType<typeof offer>> = [];
    let original: ReturnType<typeof f.call> | undefined;
    try {
      f.tool(async () => {}); // Existing external Tool seam; Core admission, ledgers, SQL and ACKs stay real.
      producers.push(offer(progress[0]!));
      await Promise.race([
        firstAck.promise,
        producers[0]!.then(() => {
          throw new Error('First real progress ACK was not held');
        }),
      ]);
      for (const item of progress.slice(1)) producers.push(offer(item));
      const beforeMcp = (client as unknown as { outstanding: Map<string, number> }).outstanding.get(
        database
      );
      original = f.call(9340);
      // Deciding OLD criterion precedes new partition-count assertions: actual effect admission must succeed.
      const response = await original;
      const field = (value: unknown, key: string): unknown =>
        typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
      const scalar = (value: unknown) =>
        typeof value === 'string' || typeof value === 'number' ? value : undefined;
      const error = field(response, 'error'),
        data = field(error, 'data');
      console.info('Global progress real MCP disposition', {
        code: scalar(field(error, 'code')),
        dataCode: scalar(field(data, 'code')),
        commit: scalar(field(data, 'commit')),
        contacts: f.contacts(),
      });
      expect(response).toHaveProperty('result');
      expect(f.contacts()).toBe(1);
      expect(beforeMcp).toBe(1021); // Original1024 total minus real closeout/open/start allowance3.
      const terminalId = deriveEntityId('it', [
        'mcp',
        f.environmentPackage.snapshotId,
        'echo',
        'echo',
        9340,
      ]);
      const callId = deriveEntityId('cap', [
        'mcp',
        f.environmentPackage.snapshotId,
        'echo',
        'mcp.call-tool',
        9340,
      ]);
      expect(
        f.store.listThreadItems(f.workspaceId, f.environmentPackage.scope.threadId)
      ).toContainEqual(
        expect.objectContaining({
          id: terminalId,
          type: 'tool-call',
          status: 'completed',
          causationId: callId,
        })
      );
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toContainEqual(
        expect.objectContaining({
          id: callId,
          status: 'succeeded',
          turnId: f.environmentPackage.scope.turnId,
        })
      );
      release();
      const results = await Promise.all(producers);
      expect(results.filter((result) => result.status === 'ok')).toHaveLength(1021);
      expect(results.filter((result) => result.status === 'error')).toHaveLength(3);
      for (const [index, result] of results.entries()) {
        if (result.status === 'ok') expect(result.value).toEqual(progress[index]);
        else {
          expect(result.error).toBeInstanceOf(ControlStoreWorkerError);
          expect(result.error).toMatchObject({ code: 'busy', commit: 'not-committed' });
        }
      }
      expect(state.progressCopyBytes).toBeInstanceOf(Map);
      expect(observerErrors).toBe(0);
      expect(peakCount).toBeLessThanOrEqual(1024);
      expect(peakTurn).toBeLessThanOrEqual(8);
      expect(peakBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
      expect([...future.values()].every((bytes) => bytes === 0)).toBe(true);
      const expected = turns.map((turn) => f.store.listThreadItems(f.workspaceId, turn.threadId));
      for (const [index, turn] of turns.entries())
        expect(expected[index]).toEqual(
          progress.filter(
            (item, ordinal) => item.turnId === turn.id && results[ordinal]!.status === 'ok'
          )
        );
      const cold = await f.reopen();
      try {
        const reopened = new FsStore({ dataRoot: f.dataRoot });
        expect(turns.map((turn) => reopened.listThreadItems(f.workspaceId, turn.threadId))).toEqual(
          expected
        );
        expect(
          reopened.listThreadItems(f.workspaceId, f.environmentPackage.scope.threadId)
        ).toContainEqual(
          expect.objectContaining({
            id: terminalId,
            type: 'tool-call',
            status: 'completed',
            causationId: callId,
          })
        );
      } finally {
        cold.sqlite.close();
      }
    } finally {
      release();
      await original;
      await Promise.allSettled(producers);
      for (const reset of restore.reverse()) reset();
      interception.posted = posted;
      interception.reply = reply;
      await f.close();
    }
  });

  it('surfaces native terminal Item failure without rewriting the completed effect', async () => {
    const f = await createMcpCommitFixture();
    const client = getControlStoreWorkerClient();
    const database = `workspace:${join(f.dataRoot, 'workspaces', f.workspaceId, 'db', 'workspace.sqlite')}`;
    const callId = deriveEntityId('cap', [
      'mcp',
      f.environmentPackage.snapshotId,
      'echo',
      'mcp.call-tool',
      9400,
    ]);
    const itemId = deriveEntityId('it', [
      'mcp',
      f.environmentPackage.snapshotId,
      'echo',
      'echo',
      9400,
    ]);
    const privateCanary = 'private Item publication failure /private/mcp-item-canary';
    const failure = new Database.SqliteError(privateCanary, 'SQLITE_IOERR');
    const appendItem = client.appendItem.bind(client);
    let injected = 0;
    const nativePublication = vi
      .spyOn(client, 'appendItem')
      .mockImplementation(async (key, input, mcpCall) => {
        if (
          key === database &&
          input.item.turnId === f.environmentPackage.scope.turnId &&
          input.item.id === itemId
        ) {
          injected += 1;
          expect.soft(mcpCall?.id).toBe(callId);
          expect
            .soft(
              listWorkspaceCapabilityCalls(f.db, f.workspaceId).find((call) => call.id === callId)
                ?.status
            )
            .toBe('running');
          throw failure;
        }
        return appendItem(key, input, mcpCall);
      });
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await f.call(9400);
      // COORD01:57Z: publication failure is explicit; it cannot erase or replay the settled effect.
      expect.soft(injected).toBe(1);
      expect.soft(response).not.toHaveProperty('result');
      expect.soft(response).toMatchObject({
        error: {
          data: { code: 'recovery_required' },
          message: expect.stringMatching(/completed/i),
        },
      });
      expect.soft(response.error?.data?.commit).not.toBe('not-committed');
      expect(f.contacts()).toBe(1);
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toContainEqual(
        expect.objectContaining({ id: callId, status: 'succeeded' })
      );
      expect(
        listWorkspaceUsageRecords(f.db, f.workspaceId).filter(
          (row) => row.capabilityCallId === callId
        )
      ).toEqual([expect.objectContaining({ quantity: 1, unit: 'tool_calls' })]);
      expect(
        listWorkspaceAuditEvents(f.db, f.workspaceId).filter(
          (row) => row.capabilityCallId === callId && row.action === 'capability.finish'
        )
      ).toHaveLength(1);
      expect(
        f.store
          .listThreadItems(f.workspaceId, f.environmentPackage.scope.threadId)
          .filter((item) => item.id === itemId)
      ).toEqual([]);
      const privateBytes = diagnostics.mock.calls.map((args) => format(...args)).join('\n');
      expect.soft(privateBytes).toContain(callId);
      expect.soft(privateBytes).toContain('SqliteError');
      expect.soft(privateBytes).toContain('SQLITE_IOERR');
      for (const bytes of [JSON.stringify(response), privateBytes]) {
        expect.soft(bytes).not.toContain(privateCanary);
        expect.soft(bytes).not.toContain(f.dataRoot);
      }
      expect.soft(JSON.stringify(response)).not.toContain('SQLITE_IOERR');
    } finally {
      diagnostics.mockRestore();
      nativePublication.mockRestore();
      await f.close();
    }
  });
});

describe('MCP commit crash boundaries', () => {
  it.each([
    'before-intent-commit',
    'after-intent-before-discovery',
    'after-discovery-before-schema',
    'after-schema-before-tool',
    'after-tool-before-outcome',
    'after-outcome-commit-before-ack',
  ] as const)('keeps original durable evidence at %s', async (cut) => {
    const f = await createMcpCommitFixture();
    let reached = false;
    const stop = () => {
      reached = true;
      f.trace.stop();
      throw new Error(`Injected ${cut}`);
    };
    try {
      if (cut === 'before-intent-commit') f.trace.beforeCommit(stop);
      if (cut === 'after-intent-before-discovery') f.discovery(stop);
      if (cut === 'after-discovery-before-schema')
        f.discovery(() => {
          reached = true;
          f.trace.stop();
        });
      if (cut === 'after-schema-before-tool') f.tool(stop);
      if (cut === 'after-tool-before-outcome')
        f.tool(() => {
          reached = true;
          f.trace.stop();
        });
      if (cut === 'after-outcome-commit-before-ack') {
        f.trace.afterCommit((writes) => {
          if (writes.some((sql) => /UPDATE capability_calls SET status/i.test(sql))) stop();
        });
      }
      const response = await f.call(9001);
      expect(reached).toBe(true);
      expect(response).toHaveProperty('error');
      if (cut === 'after-tool-before-outcome' || cut === 'after-outcome-commit-before-ack')
        expect(response.error.data?.commit).not.toBe('not-committed');
      const physicalCommits = f.trace.commits.length;
      f.trace.restore();
      const reopened = await f.reopen();
      try {
        const calls = listWorkspaceCapabilityCalls(reopened, f.workspaceId);
        const expectedPresent = cut !== 'before-intent-commit';
        expect(calls).toHaveLength(expectedPresent ? 1 : 0);
        const original = calls[0];
        if (original) {
          expect(original).toMatchObject({
            packageSnapshotId: f.environmentPackage.snapshotId,
            agentSessionId: f.environmentPackage.scope.agentSessionId,
            turnId: f.environmentPackage.scope.turnId,
            id: deriveEntityId('cap', [
              'mcp',
              f.environmentPackage.snapshotId,
              'echo',
              'mcp.call-tool',
              9001,
            ]),
          });
          const audit = listWorkspaceAuditEvents(reopened, f.workspaceId);
          expect(
            audit.filter(
              (event) =>
                event.action === 'capability.admit' && event.capabilityCallId === original.id
            )
          ).toHaveLength(1);
          expect(
            listExportableWorkspacePermissionDecisions(reopened, f.workspaceId)
          ).toContainEqual(expect.objectContaining({ result: 'allow' }));
          const dispatched = [
            'after-tool-before-outcome',
            'after-outcome-commit-before-ack',
          ].includes(cut);
          if (dispatched || cut === 'after-schema-before-tool') {
            expect(
              readRetainedMcpToolSchemaSnapshot({
                workspaceDb: reopened,
                workspaceId: f.workspaceId,
                catalogEntryId: 'echo',
                schemaSnapshotId: original.schemaSnapshotId!,
              })?.tools
            ).toEqual([mcpEchoTool()]);
          }
          if (cut === 'after-outcome-commit-before-ack') {
            expect(original.status).toBe('succeeded');
            expect(
              listWorkspaceUsageRecords(reopened, f.workspaceId).filter(
                (row) => row.capabilityCallId === original.id
              )
            ).toEqual([expect.objectContaining({ quantity: 1, unit: 'tool_calls' })]);
            expect(
              audit.filter(
                (event) =>
                  event.action === 'capability.finish' && event.capabilityCallId === original.id
              )
            ).toHaveLength(1);
          } else {
            expect(original.status).toBe('running');
            capabilityLedger.recoverRunningCapabilityCalls({ workspaceDb: reopened });
            expect(listWorkspaceCapabilityCalls(reopened, f.workspaceId)).toEqual([
              expect.objectContaining({
                id: original.id,
                status: 'unknown',
                errorCode: 'capability_call_recovered_after_restart',
              }),
            ]);
          }
          const beforeReplay = {
            calls: listWorkspaceCapabilityCalls(reopened, f.workspaceId),
            usage: listWorkspaceUsageRecords(reopened, f.workspaceId),
            audit: listWorkspaceAuditEvents(reopened, f.workspaceId),
          };
          expect(await f.call(9001)).toHaveProperty('error');
          expect({
            calls: listWorkspaceCapabilityCalls(reopened, f.workspaceId),
            usage: listWorkspaceUsageRecords(reopened, f.workspaceId),
            audit: listWorkspaceAuditEvents(reopened, f.workspaceId),
          }).toEqual(beforeReplay);
          expect(f.contacts()).toBe(dispatched ? 1 : 0);
        }
        // Accepted r1825 causal barriers: C1 before discovery, C2 before Tool, C3 after result.
        expect(physicalCommits).toBe(
          cut === 'before-intent-commit'
            ? 0
            : ['after-intent-before-discovery', 'after-discovery-before-schema'].includes(cut)
              ? 1
              : cut === 'after-outcome-commit-before-ack'
                ? 3
                : 2
        );
      } finally {
        reopened.sqlite.close();
      }
    } finally {
      await f.close();
    }
  });

  it.each(['capability.admit', 'permission', 'mcp.schema.capture'] as const)(
    'refuses contact beyond unavailable required %s Audit',
    async (action) => {
      const f = await createMcpCommitFixture();
      try {
        // Fault injection follows valid owner-created state; this trigger never manufactures an accepted record.
        f.db.sqlite.exec(`CREATE TRIGGER reject_required_mcp_audit BEFORE INSERT ON audit_events
          WHEN ${action === 'permission' ? 'NEW.permission_decision_id IS NOT NULL' : `NEW.action = '${action}'`}
          BEGIN SELECT RAISE(ABORT, 'injected required MCP Audit failure'); END;`);
        expect(await f.call()).toHaveProperty('error');
        expect(f.gateway.callTool).not.toHaveBeenCalled();
        expect(f.gateway.listTools).toHaveBeenCalledTimes(action === 'mcp.schema.capture' ? 1 : 0);
        expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([]);
        const calls = listWorkspaceCapabilityCalls(f.db, f.workspaceId);
        if (action === 'capability.admit') expect(calls).toEqual([]);
        else {
          // L: failed Policy/schema evidence must retain the original diagnostic call when its own writes remain available.
          expect(calls).toEqual([expect.objectContaining({ status: 'failed' })]);
          const audit = listWorkspaceAuditEvents(f.db, f.workspaceId);
          for (const required of ['capability.admit', 'capability.finish']) {
            expect(
              audit.filter(
                (event) => event.action === required && event.capabilityCallId === calls[0]!.id
              )
            ).toHaveLength(1);
          }
        }
      } finally {
        await f.close();
      }
    }
  );

  it('selects one durable Turn schema when different first discoveries overlap', async () => {
    const f = await createMcpCommitFixture();
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const changed = [
      {
        ...mcpEchoTool(),
        inputSchema: {
          ...mcpEchoTool().inputSchema,
          properties: { message: { type: 'string', minLength: 1 } },
        },
      },
    ];
    try {
      f.gateway.listTools.mockImplementationOnce(async () => {
        enter();
        await held;
        return { tools: changed, serverVersion: '2' };
      });
      const first = f.call(101);
      await entered;
      expect(await f.call(102)).toMatchObject({ result: { content: [{ text: 'called' }] } });
      release();
      expect(await first).toMatchObject({ result: { content: [{ text: 'called' }] } });
      const calls = listWorkspaceCapabilityCalls(f.db, f.workspaceId);
      expect(calls).toHaveLength(2);
      expect(new Set(calls.map((row) => row.schemaSnapshotId)).size).toBe(1);
      for (const call of calls) {
        expect(
          readRetainedMcpToolSchemaSnapshot({
            workspaceDb: f.db,
            workspaceId: f.workspaceId,
            catalogEntryId: 'echo',
            schemaSnapshotId: call.schemaSnapshotId!,
          })?.tools
        ).toEqual([mcpEchoTool()]);
      }
      expect(
        readCurrentMcpToolSchemaSnapshot({
          workspaceDb: f.db,
          workspaceId: f.workspaceId,
          catalogEntryId: 'echo',
          pinnedSchemaSnapshotId: null,
        })?.tools
      ).toEqual(changed);
    } finally {
      release?.();
      await f.close();
    }
  });

  it('retains a server version change even when tool schemas are identical', async () => {
    const f = await createMcpCommitFixture();
    try {
      expect(await f.call()).toHaveProperty('result');
      const first = listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId);
      f.version('2');
      expect(await f.call()).toHaveProperty('result');
      const changed = listExportableMcpToolSchemaSnapshots(f.db, f.workspaceId);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        serverVersion: '2',
        source: 'live',
        tools: first[0]!.tools,
      });
      expect(changed[0]!.capturedAt > first[0]!.capturedAt).toBe(true);
    } finally {
      await f.close();
    }
  });
});

it('observes native outer commits and implicit commits without counting savepoints or rollback', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-mcp-commit-observer-'));
  const db = new Database(join(root, 'observer.sqlite'));
  db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
  const trace = observeMcpPhysicalCommits(db.name);
  try {
    db.prepare('INSERT INTO sample VALUES (?, ?)').run(1, 'implicit');
    db.transaction(() => {
      db.prepare('INSERT INTO sample VALUES (?, ?)').run(2, 'outer');
      db.transaction(() => {
        db.prepare('INSERT INTO sample VALUES (?, ?)').run(3, 'savepoint');
      })();
    }).immediate();
    expect(() =>
      db.transaction(() => {
        db.prepare('INSERT INTO sample VALUES (?, ?)').run(4, 'rolled-back');
        throw new Error('rollback');
      })()
    ).toThrow('rollback');
    db.prepare('INSERT INTO sample VALUES (?, ?) RETURNING id').get(5, 'returning');
    db.prepare('SELECT * FROM sample').all();
    db.pragma('synchronous = FULL');
    expect(trace.commits.map((group) => group.length)).toEqual([1, 2, 1]);
    expect(db.prepare('SELECT id FROM sample ORDER BY id').all()).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
      { id: 5 },
    ]);
    const published: string[][] = [];
    trace.afterCommit((writes) => {
      published.push([...writes]);
    });
    db.transaction(() => {
      db.prepare('INSERT INTO sample VALUES (?, ?)').run(6, 'before-savepoint');
      expect(() =>
        db.transaction(() => {
          db.prepare('UPDATE sample SET value = ? WHERE id = ?').run('discarded', 1);
          db.prepare('INSERT INTO sample VALUES (?, ?)').run(7, 'discarded');
          throw new Error('caught nested rollback');
        })()
      ).toThrow('caught nested rollback');
      db.prepare('INSERT INTO sample VALUES (?, ?)').run(8, 'after-savepoint');
    }).immediate();
    expect(trace.commits.slice(3).map((group) => group.length)).toEqual([2]);
    expect(published).toEqual(trace.commits.slice(3));
    expect(published.flat().some((sql) => /^UPDATE sample/i.test(sql))).toBe(false);
    expect(db.prepare('SELECT id, value FROM sample ORDER BY id').all()).toEqual([
      { id: 1, value: 'implicit' },
      { id: 2, value: 'outer' },
      { id: 3, value: 'savepoint' },
      { id: 5, value: 'returning' },
      { id: 6, value: 'before-savepoint' },
      { id: 8, value: 'after-savepoint' },
    ]);
  } finally {
    trace.restore();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

describe('MCP current permission at commit acknowledgement', () => {
  for (const { change, label } of [
    {
      change: 'user',
      label: 'refuses discovery when authority is revoked after the permitting commit',
    },
    {
      change: 'policy',
      label: 'refuses discovery when admitted Policy changes after the permitting commit',
    },
  ] as const) {
    it(label, async () => {
      const f = await createMcpCommitFixture();
      let revoked = false;
      try {
        if (change === 'user') {
          f.trace.afterCommit((writes) => {
            if (!revoked && writes.some((sql) => /INSERT.*permission_decisions/i.test(sql))) {
              revoked = true;
              const userId = f.environmentPackage.scope.triggerActor.id;
              f.coreDb.sqlite
                .transaction(() => {
                  expect(disableCanonicalUser(f.coreDb, userId)?.changed).toBe(true);
                })
                .immediate();
            }
          });
        } else {
          f.trace.afterPermissionCommitBeforeAck(async () => {
            revoked = true;
            const userId = f.environmentPackage.scope.triggerActor.id;
            const principal = { kind: 'human' as const, id: userId };
            const prepared = preparePolicyDocument({
              current: EMPTY_POLICY_DOCUMENT,
              userId,
              now: new Date().toISOString(),
              proposed: PolicyDocumentV1Schema.parse({
                schemaVersion: 1,
                statements: [
                  {
                    id: 'prohibit-after-permitting-commit',
                    kind: 'permission',
                    effect: 'prohibit',
                    grant: { kind: 'ordinary' },
                    author: principal,
                    authority: { kind: 'human', userId },
                    authoredAt: new Date().toISOString(),
                    state: 'active',
                    scope: {
                      subjects: [principal],
                      actions: ['tool.use'],
                      resources: [
                        {
                          kind: 'mcp-tool',
                          workspaceId: f.workspaceId,
                          serverId: 'echo',
                          toolName: 'echo',
                        },
                      ],
                    },
                    lifetime: {
                      anchor: {
                        owner: { kind: 'workspace', workspaceId: f.workspaceId },
                        kind: 'workspace',
                        id: f.workspaceId,
                      },
                    },
                  },
                ],
              }),
            });
            await recordPolicyWriteDecision({
              coreDb: f.coreDb,
              actor: { kind: 'local', userId },
              candidate: {
                artifactId: testEntityId('ar', 'policy-after-commit'),
                contentDigest: policyDigest(prepared.document),
              },
              proposal: {
                schemaVersion: 1,
                proposer: principal,
                rationale: 'Revoke Tool authority after the original permitting commit.',
                baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
                proposed: prepared.document,
                diff: prepared.diff,
                classification: prepared.classification,
                validation: 'valid',
              },
              requestId: 'req_policy_after_commit',
              threadId: f.environmentPackage.scope.threadId,
              turnId: f.environmentPackage.scope.turnId,
            });
            f.runtimeConfig.openKitConfig.policy = {
              ...f.runtimeConfig.openKitConfig.policy,
              mediation: prepared.document,
            };
            expect(readAdmittedPolicyDocument(f.coreDb, prepared.document)).toEqual(
              prepared.document
            );
            expect(f.trace.ackHandoff()).toEqual({
              selected: 1,
              received: 1,
              forwarded: 0,
              pending: true,
            });
            expect(f.gateway.listTools).not.toHaveBeenCalled();
            expect(f.contacts()).toBe(0);
          });
        }
        const response = await f.call();
        // L:143 and M:205 require a typed, durable denial before upstream contact.
        if (change === 'policy')
          expect(response).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
        else expect(response).toHaveProperty('error');
        expect(revoked).toBe(true);
        if (change === 'policy')
          expect(f.trace.ackHandoff()).toEqual({
            selected: 1,
            received: 1,
            forwarded: 1,
            pending: false,
          });
        const calls = listWorkspaceCapabilityCalls(f.db, f.workspaceId);
        expect(calls).toEqual([
          expect.objectContaining({
            id: deriveEntityId('cap', [
              'mcp',
              f.environmentPackage.snapshotId,
              'echo',
              'mcp.call-tool',
              1,
            ]),
            packageSnapshotId: f.environmentPackage.snapshotId,
          }),
        ]);
        if (change === 'policy') expect(calls[0]!.status).toBe('denied');
        else expect(['failed', 'denied']).toContain(calls[0]!.status);
        const audit = listWorkspaceAuditEvents(f.db, f.workspaceId);
        for (const action of ['capability.admit', 'capability.finish']) {
          expect(
            audit.filter((row) => row.action === action && row.capabilityCallId === calls[0]!.id)
          ).toHaveLength(1);
        }
        expect(f.gateway.listTools).not.toHaveBeenCalled();
        expect(f.contacts()).toBe(0);
        expect(listWorkspaceUsageRecords(f.db, f.workspaceId)).toEqual([]);
      } finally {
        await f.close();
      }
    });
  }

  it('allows only one overlapping call to consume the last finite Policy use', async () => {
    let entered = 0;
    let ready!: () => void;
    let release!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const version = `sha256:${'7'.repeat(64)}`;
    const interception = new PolicyInterception({
      id: 'commit-finite-gate',
      version,
      async invoke() {
        if (++entered === 2) ready();
        await held;
        return { decision: 'allow' };
      },
    });
    const f = await createMcpCommitFixture(interception);
    try {
      const userId = f.environmentPackage.scope.triggerActor.id;
      const principal = { kind: 'human' as const, id: userId };
      const scope = {
        subjects: [principal],
        actions: ['tool.use'],
        resources: [
          {
            kind: 'mcp-tool' as const,
            workspaceId: f.workspaceId,
            serverId: 'echo',
            toolName: 'echo',
          },
        ],
      };
      const prepared = preparePolicyDocument({
        current: EMPTY_POLICY_DOCUMENT,
        userId,
        now: new Date().toISOString(),
        proposed: PolicyDocumentV1Schema.parse({
          schemaVersion: 1,
          statements: [
            {
              id: 'finite-commit-gate',
              kind: 'binding',
              author: principal,
              authority: { kind: 'human', userId },
              authoredAt: new Date().toISOString(),
              scope,
              lifetime: {
                anchor: {
                  owner: { kind: 'workspace', workspaceId: f.workspaceId },
                  kind: 'workspace',
                  id: f.workspaceId,
                },
                uses: 1,
              },
              state: 'active',
              operation: 'mcp.call-tool',
              stage: 'decide',
              mode: 'gate',
              participant: { kind: 'deterministic', id: 'commit-finite-gate', version },
              inputDisclosure: scope,
              order: 0,
              timeoutMs: 10000,
              circuit: { failures: 1, recoveryAfterMs: 1 },
            },
          ],
        }),
      });
      await recordPolicyWriteDecision({
        coreDb: f.coreDb,
        actor: { kind: 'local', userId },
        candidate: {
          artifactId: testEntityId('ar', 'finite-commit-policy'),
          contentDigest: policyDigest(prepared.document),
        },
        proposal: {
          schemaVersion: 1,
          proposer: principal,
          rationale: 'Race one admitted finite Policy use.',
          baseRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
          proposed: prepared.document,
          diff: prepared.diff,
          classification: prepared.classification,
          validation: 'valid',
        },
        requestId: 'req_finite_commit_policy',
        threadId: f.environmentPackage.scope.threadId,
        turnId: f.environmentPackage.scope.turnId,
      });
      f.runtimeConfig.openKitConfig.policy = {
        ...f.runtimeConfig.openKitConfig.policy,
        mediation: prepared.document,
      };
      const calls = [f.call(501), f.call(502)];
      await bothEntered;
      release();
      const results = await Promise.all(calls);
      expect(results.filter((result) => result.result && !result.result.isError)).toHaveLength(1);
      expect(f.contacts()).toBe(1);
      const decisions = listExportableWorkspacePermissionDecisions(f.db, f.workspaceId);
      expect(
        decisions.filter(
          (decision) => decision.result === 'allow' && decision.mediation?.role === 'final'
        )
      ).toHaveLength(1);
      expect(decisions.flatMap((decision) => decision.mediation?.consumedStatements ?? [])).toEqual(
        [{ id: 'finite-commit-gate', digest: policyDigest(prepared.document.statements[0]) }]
      );
    } finally {
      release?.();
      await f.close();
    }
  });

  it('refuses a stale Turn A tool call after Turn B is current without running the tool body', async () => {
    const f = await createMcpCommitFixture();
    let knowledgeBodies = 0;
    f.knowledge(() => {
      knowledgeBodies += 1;
    });
    try {
      const turnA = f.environmentPackage.scope.turnId;
      const threadId = f.environmentPackage.scope.threadId;
      const admitted = await f.call(41, 'knowledge');
      expect(admitted).toMatchObject({ result: { isError: false } });
      expect(knowledgeBodies).toBe(1);
      const admittedCalls = listWorkspaceCapabilityCalls(f.db, f.workspaceId).filter(
        (call) => call.turnId === turnA
      );
      expect(admittedCalls.some((call) => call.operation === 'mcp.call-tool')).toBe(true);
      const itemsAfterAdmit = f.store.listAllItems();
      await f.store.updateTurn(turnA, {
        status: 'completed',
        completedAt: '2026-11-01T15:00:00.000Z',
      });
      expect(f.store.getTurnById(turnA).status).toBe('completed');
      const turnB = await f.store.createTurn(
        f.workspaceId,
        threadId,
        'Current Turn after Turn A',
        f.environmentPackage.scope.triggerActor
      );
      expect(turnB.id).not.toBe(turnA);
      expect(f.store.getTurnById(turnB.id).status).toBe('running');
      expect(f.store.listThreadTurns(f.workspaceId, threadId).map((turn) => turn.id)).toEqual([
        turnA,
        turnB.id,
      ]);
      const callsBeforeStale = listWorkspaceCapabilityCalls(f.db, f.workspaceId);
      const itemsBeforeStale = f.store.listAllItems();
      const stale = await f.call(42, 'knowledge');
      expect(knowledgeBodies).toBe(1);
      expect(stale).toMatchObject({
        error: { code: -32603, message: 'MCP tool call was denied.' },
      });
      expect(stale).not.toHaveProperty('result');
      expect(f.httpStatus()).toBe(200);
      expect(f.contacts()).toBe(0);
      expect(f.gateway.callTool).not.toHaveBeenCalled();
      expect(f.store.getTurnById(turnA).status).toBe('completed');
      expect(f.store.getTurnById(turnB.id).status).toBe('running');
      expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual(callsBeforeStale);
      expect(f.store.listAllItems()).toEqual(itemsBeforeStale);
      expect(itemsBeforeStale.filter((item) => item.turnId === turnB.id)).toEqual([]);
      expect(callsBeforeStale.filter((call) => call.turnId === turnB.id)).toEqual([]);
      expect(itemsAfterAdmit.every((item) => item.turnId !== turnB.id)).toBe(true);
    } finally {
      await f.close();
    }
  });
});

it('withholds a completed Tool result after authority loss without reopening its durable outcome', async () => {
  const f = await createMcpCommitFixture();
  let revoked = false;
  try {
    f.trace.afterCommit((writes) => {
      if (!revoked && writes.some((sql) => /UPDATE capability_calls SET status/i.test(sql))) {
        revoked = true;
        f.coreDb.sqlite
          .transaction(() => {
            expect(
              disableCanonicalUser(f.coreDb, f.environmentPackage.scope.triggerActor.id)?.changed
            ).toBe(true);
          })
          .immediate();
      }
    });
    const response = await f.call(6001);
    expect(revoked).toBe(true);
    expect(response).toMatchObject({ error: { data: { code: 'mcp-denied' } } });
    expect(response).not.toHaveProperty('result');
    expect(f.contacts()).toBe(1);
    expectMcpCommittedTuples(f);
    const original = listWorkspaceCapabilityCalls(f.db, f.workspaceId);
    expect(await f.call(6001)).toHaveProperty('error');
    expect(f.contacts()).toBe(1);
    expect(listWorkspaceCapabilityCalls(f.db, f.workspaceId)).toEqual(original);
  } finally {
    await f.close();
  }
});

/** Reads every retained Workspace table row through SQLite, independent of Store admission. */
function retainedWorkspaceRows(workspaceDb: WorkspaceDb): Record<string, unknown[]> {
  const tables = workspaceDb.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .pluck()
    .all() as string[];
  return Object.fromEntries(
    tables.map((table) => [
      table,
      workspaceDb.sqlite.prepare(`SELECT * FROM "${table}"`).raw().all(),
    ])
  );
}
