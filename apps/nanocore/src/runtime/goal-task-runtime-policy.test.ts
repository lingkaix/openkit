import { randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { parseWorkspaceMcpServerCatalog, WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId, deriveEntityId, PROTOCOL_VERSION } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectAgentCatalogEntries } from '../agents/catalog-projection.js';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { FsStore } from '../lib/store.js';
import { createOperationInvocation } from '../operation-composition.js';
import { createGoalDomainPolicyService } from '../policy/goal-domains.js';
import { createGoalTaskPolicyService } from '../policy/goal-task-policy.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  listExportableWorkspacePermissionDecisions,
  readPolicyStatementUseCount,
} from '../policy/permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { ProviderRegistry } from '../providers/registry.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { applyControlAdmission } from '../storage/control-store-admission.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import {
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceDbAtRoot,
  type WorkspaceDb,
} from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { loadWorkspaceFileRecords } from '../storage/workspace-file-records.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestMcpToolCondition } from '../test-support/mcp-tool-policy.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadata,
} from '../test-support/prepared-agent-environment.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import {
  readCurrentWorkerMcpPolicyAnchor,
  registerWorkerMcpRoutes,
  reviewCapturedMcpPolicy,
} from '../worker-mcp-routes.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  listExportableAgentEnvironmentPackageSnapshots,
  recordAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import {
  admitCapturedPendingCall,
  evaluateCapturedPendingCall,
  executeCapturedPendingCall,
  type PreparedCapturedPendingCall,
  prepareCapturedPendingCall,
} from './captured-pending-call.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionOperation,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { createGoalCoordinator, createGoalTools } from './goal-coordinator.js';
import { executeGoalOperation, readGoalView } from './goal-owner.js';
import { readGoalTaskPolicyContext } from './goal-task-policy-context.js';
import { commandInputHash } from './idempotent-command.js';
import { TurnStartValidationError } from './orchestrator.js';
import { respondRecordedApproval } from './pending-request-flow.js';
import {
  executionCallIdForRequest,
  listThreadPendingRequests,
  readPendingRequest,
  validateCanonicalLoad,
} from './pending-requests.js';
import { startProductTurn } from './product-turn-start.js';
import { createCoordinatorTaskTool } from './task-admission.js';
import { recordTaskTerminalFact } from './task-terminal-fact.js';
import {
  listExportableWorkerCheckpoints,
  listThreadWorkerCheckpoints,
  upsertWorkerCheckpoint,
} from './worker-checkpoints.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerMcpGateway } from './worker-mcp-gateway.js';

/** Rebuilds a stopped private fixture through native history admission, without claiming a live Worker outcome. */
async function retainCompletedTaskFixture(
  store: FsStore,
  db: WorkspaceDb,
  turnId: string,
  closeSession = true
): Promise<void> {
  await shutdownTestStoreWorker();
  const dataRoot = store.getDataRoot()!;
  const records = loadWorkspaceFileRecords(dataRoot).find(
    (entry) => entry.workspace.id === db.workspaceId
  )!;
  const original = records.turns.find((turn) => turn.id === turnId)!;
  const completedAt = new Date().toISOString();
  const historical = {
    ...original,
    status: 'completed' as const,
    completedAt,
    durationMs: original.startedAt
      ? Math.max(0, Date.parse(completedAt) - Date.parse(original.startedAt))
      : original.durationMs,
  };
  // These are the existing Goal/Pending owners' exact retained dependencies, not execution proof.
  const dependencies = [
    'goals',
    'goal_cards',
    'goal_plan_versions',
    'goal_card_tasks',
    'task_turn_terminal_facts',
    // Retained Git/schema bytes must keep their exact native SQL selection and Proposal lineage.
    'knowledge_notebook_heads',
    'knowledge_notebook_proposals',
    'pending_requests',
    'worker_turn_checkpoints',
    'workspace_work_inputs',
    'idempotency_requests',
    'audit_events',
  ].map((table) => ({
    table,
    rows: db.sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<
      string,
      string | number | bigint | Buffer | null
    >[],
  }));
  const defaultKnowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot,
    scope: { kind: 'workspace', workspaceId: db.workspaceId },
  });
  const workspaceRoot = join(dataRoot, 'workspaces', db.workspaceId);
  const retainedRoot = join(dataRoot, `.fixture-history-${randomUUID()}`);
  db.sqlite.close();
  // Loading the retained records reopened native readers; stop them before replacing this inode.
  closeWorkspaceProductReadHandles(dataRoot);
  renameSync(workspaceRoot, retainedRoot);
  try {
    await store.importWorkspaceSnapshot({
      ...records,
      defaultKnowledgeBaseId,
      turns: records.turns.map((turn) => (turn.id === turnId ? historical : turn)),
      agentSessions: records.agentSessions.map((session) =>
        closeSession && session.id === original.agentSessionId
          ? { ...session, status: 'closed' as const, updatedAt: completedAt }
          : session
      ),
      turnEvents: records.streamEvents.map(
        ([id, events]) =>
          [
            id,
            id === turnId
              ? [
                  ...events,
                  {
                    protocolVersion: PROTOCOL_VERSION,
                    workspaceId: db.workspaceId,
                    threadId: original.threadId,
                    turnId,
                    requestId: null,
                    sequence: (events.at(-1)?.sequence ?? 0) + 1,
                    timestamp: completedAt,
                    event: 'turn.completed',
                    data: { type: 'turn-completed', stopReason: 'completed', turn: historical },
                  },
                ]
              : events,
          ] as const
      ),
      initialNotebookFiles: Object.fromEntries(
        records.knowledge.map((page) => [page.path, page.content])
      ),
      notebookInitialization: {
        requestId: randomUUID(),
        producer: original.triggerActor,
        instructionReference: 'test:retained-goal-task-history',
      },
      stageWorkspace: (stage) => {
        // Replace the initializer's private Notebook before copying retained read-only Git objects.
        rmSync(join(stage.workspaceRoot, 'knowledge'), { recursive: true, force: true });
        for (const name of readdirSync(retainedRoot))
          if (name !== 'db')
            cpSync(join(retainedRoot, name), join(stage.workspaceRoot, name), { recursive: true });
      },
      finalizeNativeWorkspace: (stage) => {
        const target = openWorkspaceDbAtRoot({ dataRoot, ...stage });
        try {
          target.sqlite.transaction(() => {
            for (const { table, rows } of dependencies) {
              target.sqlite.prepare(`DELETE FROM ${table}`).run();
              for (const row of rows) {
                const columns = Object.keys(row);
                target.sqlite
                  .prepare(
                    `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
                  )
                  .run(...Object.values(row));
              }
            }
            recordTaskTerminalFact(target, historical);
          })();
        } finally {
          target.sqlite.close();
        }
      },
    });
  } catch (error) {
    rmSync(workspaceRoot, { recursive: true, force: true });
    renameSync(retainedRoot, workspaceRoot);
    Object.defineProperties(
      db,
      Object.getOwnPropertyDescriptors(openWorkspaceDb(dataRoot, db.workspaceId))
    );
    throw error;
  }
  // Keep every existing fixture consumer on the newly admitted owning handle.
  Object.defineProperties(
    db,
    Object.getOwnPropertyDescriptors(openWorkspaceDb(dataRoot, db.workspaceId))
  );
  rmSync(retainedRoot, { recursive: true, force: true });
}

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await closeRetrievalServices();
  await shutdownTestStoreWorker();
  for (const close of cleanup.splice(0).reverse()) await close();
});

type McpFixtureCondition = {
  effect: 'require_approval' | 'prohibit';
  subject: 'worker' | 'human' | 'other Agent' | 'other Workspace';
};

/** Composes the real Goal/Pending writer and admitted Policy owner before any Task or transport. */
async function fixture(
  options: {
    agentId?: string;
    uses?: number;
    publish?: boolean;
    toolCondition?: McpFixtureCondition;
    taskGrant?: boolean;
    /** A genuine unlinked Task; the unrelated fixture Goal supplies no Task authority. */
    standalone?: boolean;
    activation?: 'pending' | 'granted';
    /** Adds a real reference-only file plan to the existing linked Task AEP. */
    credentialFile?: boolean;
    /** Real parent lineage and authored physical access for the two P7 gap cases. */
    parentLineage?: boolean;
    physicalAccess?: boolean;
    physicalProhibition?: boolean;
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'goal-consumer-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'local' as const, userId };
  const store = await createTestServerWorkStore(coreDb);
  const workspace = await store.createWorkspace('Goal Policy consumers');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const db = openWorkspaceDb(dataRoot, workspace.id);
  applyScopedMigrations(db);
  cleanup.push(() => {
    db.sqlite.close();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(join(dataRoot, 'config/server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
  const manager = createRuntimeConfigManager({ dataRoot });
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId,
    workspaceIds: [workspace.id],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const domains = createGoalDomainPolicyService({
    coreDb,
    store,
    repositoryWorkspaceDb: () => db,
    files,
    currentPolicy: () => manager.current().openKitConfig.policy?.mediation,
    reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
  });
  const services = {
    coreDb,
    goalDomain: {
      forActor: () => domains,
      currentRevision: () =>
        policyDigest(manager.current().openKitConfig.policy?.mediation ?? EMPTY_POLICY_DOCUMENT),
    },
  };
  const goalWake = vi.fn<(workspaceId: string, goalId: string) => void>();
  const goal = (
    await executeGoalOperation(
      'goal.create',
      { workspaceId: workspace.id, requestId: randomUUID(), intent: 'Read a bounded issue' },
      { actor },
      store,
      db,
      services
    )
  ).goal!;
  const scope = { workspaceId: workspace.id, threadId: goal.threadId, goalId: goal.goalId };
  const coordinator = await store.createTurn(
    workspace.id,
    goal.threadId,
    'Coordinate',
    { kind: 'user', id: userId },
    null,
    { executorKind: 'coordinator', agentId: 'goal-coordinator' }
  );
  const coordinatorContext = { actor, coordinatorTurnId: coordinator.id };
  const cards = await executeGoalOperation(
    'goal.card.create',
    { ...scope, requestId: randomUUID(), description: 'Read an issue', priority: 1 },
    { actor },
    store,
    db,
    services
  );
  const card = cards.cards[0]!;
  const agentId = options.agentId ?? 'issue-worker';
  const resource = {
    kind: 'mcp-tool' as const,
    workspaceId: workspace.id,
    serverId: 'issues',
    toolName: 'read',
  };
  const fileResource = {
    kind: 'container' as const,
    container: {
      owner: { kind: 'workspace' as const, workspaceId: workspace.id },
      kind: 'workspace',
      id: workspace.id,
    },
  };
  const fileMaterial = randomUUID() + randomUUID();
  const fileTarget = `/sandbox/${randomUUID()}`;
  const fileReferenceId = allocateEntityId('vault');
  const fileGrantId = allocateEntityId('grant');
  const fileVault = options.credentialFile
    ? createVaultUnlockState({ backendKind: 'encrypted-file', storeDir: join(dataRoot, 'vault') })
    : null;
  if (fileVault) {
    fileVault.unlock({
      masterKey: Buffer.from(
        randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
        'hex'
      ),
    });
    cleanup.push(() => fileVault.lock());
    fileVault.backend().store({
      referenceId: fileReferenceId,
      material: fileMaterial,
      metadata: { ownerScope: 'workspace', workspaceId: workspace.id },
    });
    await createVaultReference(coreDb, {
      referenceId: fileReferenceId,
      ownerScope: 'workspace',
      workspaceId: workspace.id,
      displayName: 'Synthetic file fixture',
      secretKind: 'opaque',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspace.id}/vault/${fileReferenceId}`,
    });
    await createVaultGrant(coreDb, {
      grantId: fileGrantId,
      vaultReferenceId: fileReferenceId,
      ownerScope: 'workspace',
      workspaceId: workspace.id,
      lifetime: 'workspace',
      allowedInjectionPaths: ['runtime-file'],
    });
  }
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
        permittedAdjustments: 'Refine read method only',
        completionEvidence: ['Read issue'],
        boundaries: 'No writes',
      },
      goalDomain: {
        id: 'issue-domain',
        scope: {
          subjects: [{ kind: 'agent', id: agentId }],
          actions: options.credentialFile ? ['tool.use', 'vault.admin', 'vault.use'] : ['tool.use'],
          resources: options.credentialFile ? [resource, fileResource] : [resource],
        },
        lifetime: {
          ...(options.uses === undefined ? {} : { uses: options.uses }),
          anchor: {
            owner: { kind: 'workspace', workspaceId: workspace.id },
            kind: 'goal',
            id: goal.goalId,
          },
        },
      },
    },
    coordinatorContext,
    store,
    db,
    services
  );
  const plan = proposed.versions[0]!;
  const approval = {
    ...scope,
    pendingRequestId: plan.pendingRequestId,
    decision: 'granted' as const,
  };
  if (options.activation !== 'pending')
    await executeGoalOperation(
      'goal.plan.approve',
      { ...approval, requestId: randomUUID() },
      { actor },
      store,
      db,
      services
    );
  if (!options.activation)
    await executeGoalOperation(
      'goal.plan.approve',
      { ...approval, requestId: randomUUID() },
      coordinatorContext,
      store,
      db,
      options.publish === false ? { coreDb } : services
    );
  const domain = domains.read(scope);
  expect(domain !== null).toBe(options.publish !== false && !options.activation);
  const goalTaskPolicy = (_workspaceDb: typeof db) =>
    createGoalTaskPolicyService({ coreDb, store, ...(options.standalone ? {} : { domains }) });
  const { reporting: _coreReporting, ...request } = createStructuredWorkerDelegationRequest({
    objective: 'Read an issue',
    acceptanceCriteria: ['Read issue'],
    contextRefs: [{ kind: 'workspace', id: workspace.id }],
    resources:
      options.taskGrant === false
        ? []
        : [
            { kind: 'policy', resource, reason: 'Read the exact selected Tool' },
            ...(options.credentialFile
              ? [
                  {
                    kind: 'policy' as const,
                    resource: fileResource,
                    reason: 'Inspect the exact Task binding',
                  },
                ]
              : []),
          ],
    expectedArtifacts: [],
    constraints: { maxContextTokens: 1000, maxWorkerIterations: 1 },
    verification: [{ kind: 'manual', description: 'Inspect issue' }],
    reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect issue' },
    escalationConditions: [],
    reviewContext: null,
  });
  const dispatchInput = {
    cardId: card.cardId,
    cardRevision: card.revision,
    intentRevision: 0,
    planVersionId: plan.planVersionId,
    withinCurrentIntent: true,
    withinPermittedAdjustments: true,
    rationale: 'Read only',
    agentId,
    request,
  };
  const dispatch = async (selectedAgentId = agentId) => {
    const startWorker = vi.fn(async () => {
      throw new Error('SAFE_WORKER_BOUNDARY');
    });
    const tool = createCoordinatorTaskTool({
      store,
      coreDb,
      openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
      inflightCommands: new WeakMap(),
      startWorker,
      goalId: goal.goalId,
      coordinatorTurnId: coordinator.id,
      ...{ goalTaskPolicy },
    });
    const result = await tool.execute(
      { ...dispatchInput, agentId: selectedAgentId },
      { callId: 'goal-task-test', toolOccurrence: 1, signal: new AbortController().signal }
    );
    return { result, startWorker };
  };
  const setupMcp = async (administratorContinuation = false) => {
    const requestId = randomUUID();
    const thread = await store.createThread(
      workspace.id,
      'Issue Task',
      deriveEntityId('th', ['task', requestId]),
      'conversation',
      {
        visibility: 'workspace',
        threadSource: 'worker',
        ...(options.parentLineage ? { parentThreadId: goal.threadId } : {}),
      }
    );
    if (!options.standalone)
      db.sqlite.transaction(() =>
        applyControlAdmission(
          db,
          { goalTaskCitation: { ...dispatchInput, goalId: goal.goalId }, threadId: thread.id },
          store
        )
      )();
    const prompt = serializeStructuredWorkerDelegationRequest(request);
    const agentSessionId = testEntityId('as', requestId);
    const sessionStartedAt = new Date().toISOString();
    await store.createAgentSession({
      id: agentSessionId,
      agentId,
      workspaceId: workspace.id,
      threadId: thread.id,
      status: 'busy',
      message: null,
      createdAt: sessionStartedAt,
      updatedAt: sessionStartedAt,
    });
    let turn = await store.createTurn(
      workspace.id,
      thread.id,
      prompt,
      { kind: 'user', id: userId },
      null,
      {
        startedAt: sessionStartedAt,
        executorKind: 'worker',
        agentId,
        agentSessionId,
        turnId: deriveEntityId('tu', {
          command: 'task.start',
          actorId: userId,
          workspaceId: workspace.id,
          threadId: thread.id,
          requestId,
        }),
      }
    );
    await store.createItem({
      id: deriveEntityId('it', ['task-user', turn.id]),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      status: 'completed',
      actor: turn.triggerActor,
      text: prompt,
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt!,
    });

    if (options.physicalProhibition) {
      await prohibitFixtureThread({ dataRoot, scope, actor, agentId, manager }, thread.id, [
        'network.egress',
        'vault.use',
        'workspace.write',
      ]);
    }
    const catalog = parseWorkspaceMcpServerCatalog({
      schemaVersion: 1 as const,
      servers: [
        {
          id: 'issues',
          enabled: true,
          credentialBindings: [],
          allowedTools: ['read'],
          componentVersionDigest: `sha256:${'6'.repeat(64)}`,
          bindingRevision: 1,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          schemaPolicy: 'tracking' as const,
          pinnedSchemaSnapshotId: null,
          timeoutMs: 2000,
          transport: { kind: 'http' as const, endpoint: 'https://issues.invalid/mcp' },
        },
      ],
    });
    const environmentInput: Parameters<typeof resolveAgentEnvironmentPackage>[0] = {
      captureCoverage: { scope: 'server', value: 'off' },
      agentSessionId,
      agentSetup: createTestAgentSetup({
        agentId,
        mcpIds: ['issues'],
        ...(options.physicalAccess
          ? {
              network: [
                {
                  id: 'p7-egress',
                  host: 'issues.invalid',
                  port: 443,
                  protocol: 'rest' as const,
                  access: 'read-write' as const,
                  binaries: ['/usr/local/bin/node'],
                },
              ],
            }
          : {}),
        ...(fileVault
          ? {
              credentialDeclarations: [
                {
                  id: 'static_file',
                  requirementId: 'static_file',
                  vaultGrantId: fileGrantId,
                  visibility: 'runtime-file' as const,
                  targetPath: fileTarget,
                },
              ],
            }
          : {}),
      }),
      ...(fileVault
        ? {
            coreDb,
            vaultBackend: () => fileVault.backend(),
            runtimeFileCredentialSink: () => {},
            credentialReceiptSink: () => {},
          }
        : {}),
      backend: { kind: 'openshell' },
      createdAt: new Date().toISOString(),
      requestId,
      triggerActor: turn.triggerActor,
      turn,
      workspaceCwd: options.physicalAccess ? '/workspace/repo' : '/workspace',
      workspaceRoots: [],
      workspaceMcpServerCatalog: catalog,
      ...(options.parentLineage || options.physicalAccess
        ? {
            coreDb,
            readRuntimeConfig: () => manager.current(),
          }
        : {}),
    };
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue_${requestId}`,
      requestId,
      triggerActor: turn.triggerActor,
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      text: prompt,
      requestedAgentId: agentId,
    });
    const planned = resolveAgentEnvironmentPackageMetadata(environmentInput);
    const attempt = recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId: testEntityId('attempt', requestId),
      agentSessionId,
      inputRef: planned.snapshotId,
      bindingRef: `binding_${requestId}`,
      sessionCompatibilityKey: 'fixture',
      now: () => new Date().toISOString(),
      operationId: `operation_${requestId}`,
    });
    let environmentPackage = await resolveAgentEnvironmentPackage(environmentInput);
    expect(
      acceptSchedulerExecutionObservation(coreDb, {
        ...schedulerExecutionCorrelation(attempt),
        disposition: 'accepted',
        execution: 'running',
        fenceRef: null,
        outcomeRef: null,
      })?.disposition
    ).toBe('accepted');
    await upsertWorkerCheckpoint(db, {
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      requestId,
      requestInputHash: commandInputHash({ input: prompt }),
      stage: 'running_worker',
      iteration: 0,
      workerSessionId: agentSessionId,
      contextDigest: commandInputHash(request),
    });
    await recordAgentEnvironmentPackageSnapshot(db, {
      environmentPackage,
      createdAt: new Date().toISOString(),
    });
    let administrator: Actor | null = null;
    if (administratorContinuation) {
      // A later native Turn keeps the terminal Task's immutable request and accountability.
      const terminal = recordSchedulerExecutionOperation(coreDb, {
        attemptId: attempt.attemptId,
        operationId: `completed:${turn.id}`,
      });
      const correlation = schedulerExecutionCorrelation(terminal);
      expect(
        acceptSchedulerExecutionObservation(coreDb, {
          ...correlation,
          disposition: 'accepted',
          execution: 'terminal',
          outcomeRef: `completed:${turn.id}`,
          fenceRef: null,
        })
      ).not.toBeNull();
      markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: attempt.attemptId,
        cause: 'turn-completed',
      });
      closeSchedulerExecutionAttemptWithFence(coreDb, {
        correlation,
        fenceRef: `fence:${turn.id}`,
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
      });
      await retainCompletedTaskFixture(store, db, turn.id);
      // Keep the source checkpoint: retained history is not complete backend cleanup proof.
      const now = new Date().toISOString();
      const administratorId = testEntityId('usr', `${requestId}:administrator`);
      coreDb.sqlite
        .prepare(
          "INSERT INTO users (id,kind,display_name,email,email_verified,created_at,updated_at,status) VALUES (?,'human','Continuation administrator','',0,?,?,'active')"
        )
        .run(administratorId, now, now);
      const token = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: administratorId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      administrator = {
        kind: 'token',
        userId: administratorId,
        tokenId: token.tokenId,
        tokenScope: 'server-admin',
      };
      const followupInput = 'Continue the same bounded issue review.';
      const followupSessionId = testEntityId('as', `${requestId}:continuation`);
      const followupStartedAt = new Date().toISOString();
      await store.createAgentSession({
        id: followupSessionId,
        agentId,
        workspaceId: workspace.id,
        threadId: thread.id,
        status: 'busy',
        message: null,
        createdAt: followupStartedAt,
        updatedAt: followupStartedAt,
      });
      turn = await store.createTurn(
        workspace.id,
        thread.id,
        followupInput,
        { kind: 'user', id: administratorId },
        null,
        {
          startedAt: followupStartedAt,
          agentId,
          agentSessionId: followupSessionId,
          executorKind: 'worker',
          triggerSource: { kind: 'user-input', summary: 'Administrator continuation.' },
        }
      );
      await store.createItem({
        id: deriveEntityId('it', ['task-user', turn.id]),
        owner: { kind: 'workspace', workspaceId: workspace.id },
        threadId: thread.id,
        turnId: turn.id,
        type: 'user-message',
        status: 'completed',
        actor: turn.triggerActor,
        text: followupInput,
        createdAt: turn.startedAt!,
        completedAt: turn.startedAt!,
      });

      const followupRequestId = randomUUID();
      environmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSessionId: followupSessionId,
        agentSetup: createTestAgentSetup({
          agentId,
          mcpIds: ['issues'],
          ...(options.physicalAccess
            ? { network: environmentInput.agentSetup.manifest.sandbox?.network ?? [] }
            : {}),
        }),
        backend: { kind: 'openshell' },
        createdAt: now,
        requestId: followupRequestId,
        triggerActor: turn.triggerActor,
        turn,
        workspaceCwd: options.physicalAccess ? '/workspace/repo' : '/workspace',
        workspaceRoots: [],
        workspaceMcpServerCatalog: catalog,
        ...(options.parentLineage || options.physicalAccess
          ? { coreDb, readRuntimeConfig: () => manager.current() }
          : {}),
      });
      const followupEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue_${turn.id}`,
        requestId: followupRequestId,
        triggerActor: turn.triggerActor,
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        text: followupInput,
        requestedAgentId: agentId,
        serverAdminTokenId: token.tokenId,
      });
      const followupAttempt = recordTestExecutionAttempt(coreDb, {
        entry: followupEntry,
        attemptId: testEntityId('attempt', `${requestId}:continuation`),
        agentSessionId: followupSessionId,
        inputRef: environmentPackage.snapshotId,
        bindingRef: `continuation-binding:${requestId}`,
        sessionCompatibilityKey: 'fixture',
        now: () => now,
        operationId: `continuation:${turn.id}`,
      });
      expect(
        acceptSchedulerExecutionObservation(coreDb, {
          ...schedulerExecutionCorrelation(followupAttempt),
          disposition: 'accepted',
          execution: 'running',
          fenceRef: null,
          outcomeRef: null,
        })?.disposition
      ).toBe('accepted');
      await recordAgentEnvironmentPackageSnapshot(db, { environmentPackage, createdAt: now });
    }
    if (!options.standalone)
      expect(
        readGoalTaskPolicyContext({
          coreDb,
          store,
          db,
          lineage: {
            ...environmentPackage.scope,
            packageSnapshotId: environmentPackage.snapshotId,
          },
        })
      ).toMatchObject({
        goalId: goal.goalId,
        agentId,
        responsibleUserId: userId,
        resources:
          options.taskGrant === false
            ? []
            : options.credentialFile
              ? [resource, fileResource]
              : [resource],
      });
    const gateway: WorkerMcpGateway = {
      listTools: vi.fn(async () => ({
        serverVersion: 'fixture',
        tools: [
          {
            name: 'read',
            inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
          },
        ],
      })),
      callTool: vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'ISSUE_RESULT_CANARY' }],
      })),
      close: vi.fn(async () => {}),
      closeServer: vi.fn(async () => {}),
      closeServerIfIdle: vi.fn(async () => {}),
      closeWorkspace: vi.fn(async () => {}),
      getServerHealth: () => 'ready',
    };
    const publishToolCondition = async ({ effect, subject }: McpFixtureCondition) => {
      const policyWorkspaceId =
        subject === 'other Workspace'
          ? (await store.createWorkspace('Other Tool Policy Workspace')).id
          : workspace.id;
      const policy = await admitTestMcpToolCondition({
        coreDb,
        document: manager.current().openKitConfig.policy?.mediation,
        effect,
        workspaceId: policyWorkspaceId,
        serverId: 'issues',
        toolName: 'read',
        userId,
        principal:
          subject === 'human'
            ? { kind: 'human', id: userId }
            : { kind: 'agent', id: subject === 'other Agent' ? 'agent_codex' : agentId },
        threadId: thread.id,
        turnId: turn.id,
      });
      writeFileSync(
        join(dataRoot, 'config/server.jsonc'),
        JSON.stringify({
          ...manager.current().openKitConfig,
          policy: { ...manager.current().openKitConfig.policy, mediation: policy },
        })
      );
      await manager.reload({ mode: 'safe', dryRun: false });
    };
    if (options.toolCondition) await publishToolCondition(options.toolCondition);
    const app = new Hono<{ Variables: AuthVariables }>();
    const interception = new PolicyInterception();
    const routes = {
      app,
      coreDb,
      store,
      interception,
      goalTaskPolicy,
      goalWake,
      workerControlGateway: {
        afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
        authenticatePackageToken: () => environmentPackage,
      } as unknown as WorkerControlGateway,
      workerMcpGateway: gateway,
      runtimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot,
          agentManifests: [],
          openKitConfig: manager.current().openKitConfig,
          workspaceMcpServerCatalogs: [
            { catalog, workspaceId: workspace.id, path: join(dataRoot, 'catalog.json') },
          ],
        }),
    };
    registerWorkerMcpRoutes(routes);
    const client = new Client({ name: 'goal-consumer', version: '1' });
    cleanup.push(async () => {
      await client.close();
      await gateway.close();
    });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL('http://nanocore.test/api/worker-capabilities/mcp/issues'),
        {
          fetch: async (input, init) => app.fetch(new Request(input, init)),
          requestInit: { headers: { authorization: 'Bearer synthetic-worker-package' } },
        }
      )
    );
    const discovery = await client.listTools();
    const call = () => client.callTool({ name: 'read', arguments: {} });
    const decisions = () =>
      listExportableWorkspacePermissionDecisions(db, workspace.id).filter(
        (row) => row.mediation?.role === 'final'
      );
    return {
      client,
      discovery,
      gateway,
      call,
      decisions,
      turn,
      routes,
      catalog,
      interception,
      administrator,
      packageSnapshotId: environmentPackage.snapshotId,
      environmentPackage,
      publishToolCondition,
    };
  };
  return {
    dataRoot,
    manager,
    files,
    goal,
    card,
    approval,
    coordinatorContext,
    dispatchInput,
    goalTaskPolicy,
    coreDb,
    db,
    store,
    actor,
    scope,
    domain,
    domains,
    plan,
    agentId,
    dispatch,
    setupMcp,
    coordinator,
    resource,
    services,
    goalWake,
    fileMaterial,
    fileTarget,
    fileVault,
  };
}

/** Authors current Workspace restrictions through its existing configuration grammar, not native rows. */
async function prohibitFixtureThread(
  f: {
    dataRoot: string;
    scope: { workspaceId: string };
    actor: { userId: string };
    agentId: string;
    manager: ReturnType<typeof createRuntimeConfigManager>;
  },
  threadId: string,
  actions: string[]
) {
  writeManagedThreadPolicyFixture({
    dataRoot: f.dataRoot,
    workspaceId: f.scope.workspaceId,
    threadId,
    userId: f.actor.userId,
    agentId: f.agentId,
    operations: ['workspace.read', 'tool.use', ...actions],
  });
  const path = join(f.dataRoot, 'workspaces', f.scope.workspaceId, 'config/workspace.jsonc');
  const config = WorkspaceConfigSchema.parse(parseJsoncObject(readFileSync(path, 'utf8'), path));
  const document = config.workspace.policy!.mediation!;
  const permission = document.statements.find(
    (statement) => statement.kind === 'permission' && statement.id === `permission-${threadId}`
  );
  if (!permission || permission.kind !== 'permission')
    throw new Error('Expected the native Thread permission fixture.');
  document.statements.push({
    ...permission,
    id: `p7-prohibit-${threadId}`,
    kind: 'permission',
    effect: 'prohibit',
    grant: { kind: 'agent-process', agentId: f.agentId },
    scope: { ...permission.scope, subjects: [{ kind: 'human', id: f.actor.userId }], actions },
  });
  writeFileSync(path, JSON.stringify(WorkspaceConfigSchema.parse(config)));
  await f.manager.reload({ mode: 'safe', dryRun: false });
}

describe('P7 Task lineage and physical access through production consumers', () => {
  it('fails closed when the MCP reader cannot read a same-Workspace Turn anchor', () => {
    const scope = {
      workspaceId: allocateEntityId('ws'),
      threadId: allocateEntityId('th'),
      turnId: allocateEntityId('tu'),
    };
    const anchor = {
      owner: { kind: 'workspace' as const, workspaceId: scope.workspaceId },
      kind: 'turn',
      id: allocateEntityId('tu'),
    };
    const store = new FsStore();
    const readFailure = new Error('The Turn anchor is unreadable.');
    const readTurn = vi.spyOn(store, 'getTurnById').mockImplementationOnce(() => {
      throw readFailure;
    });

    expect(() => readCurrentWorkerMcpPolicyAnchor(anchor, scope, store)).toThrow(readFailure);
    expect(readTurn).toHaveBeenCalledExactlyOnceWith(anchor.id);
  });

  it.each([
    { effect: 'prohibit', subject: 'worker', prohibited: true },
    { effect: 'prohibit', subject: 'other Agent', prohibited: false },
    { effect: 'prohibit', subject: 'other Workspace', prohibited: false },
  ] as const)(
    'checks direct Pi discovery and calls with $effect scoped to $subject',
    async ({ effect, subject, prohibited }) => {
      const f = await fixture({
        agentId: 'agent_pi',
        standalone: true,
        toolCondition: { effect, subject },
      });
      const mcp = await f.setupMcp();
      expect.soft(mcp.discovery.tools.map((tool) => tool.name)).toEqual(prohibited ? [] : ['read']);
      if (prohibited) {
        await expect.soft(mcp.call()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
        expect(mcp.gateway.callTool).not.toHaveBeenCalled();
      } else {
        expect(await mcp.call()).toMatchObject({ content: [{ text: 'ISSUE_RESULT_CANARY' }] });
        expect(mcp.gateway.callTool).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('bounds actual standalone Task and continuation MCP calls without borrowing an unrelated Goal', async () => {
    for (const continuation of [false, true]) {
      const selected = await fixture({ standalone: true });
      const admitted = await selected.setupMcp(continuation);
      const selectedContext = readGoalTaskPolicyContext({
        coreDb: selected.coreDb,
        store: selected.store,
        db: selected.db,
        lineage: {
          ...admitted.environmentPackage.scope,
          packageSnapshotId: admitted.environmentPackage.snapshotId,
        },
      });
      expect(selectedContext).not.toBeNull();
      expect(selectedContext).toMatchObject({ goalId: null, planVersionId: null });
      expect(selectedContext?.environmentRevision).toEqual(expect.any(String));
      expect((await admitted.call()).isError).not.toBe(true);
      expect(admitted.gateway.callTool).toHaveBeenCalledTimes(1);

      const bounded = await fixture({ standalone: true, taskGrant: false });
      const refused = await bounded.setupMcp(continuation);
      const emptyContext = readGoalTaskPolicyContext({
        coreDb: bounded.coreDb,
        store: bounded.store,
        db: bounded.db,
        lineage: {
          ...refused.environmentPackage.scope,
          packageSnapshotId: refused.environmentPackage.snapshotId,
        },
      });
      expect(emptyContext).not.toBeNull();
      expect(emptyContext).toMatchObject({ goalId: null, planVersionId: null, resources: [] });
      const discoveriesBeforeCall = vi.mocked(refused.gateway.listTools).mock.calls.length;
      const blocked = await refused.call().then(
        (result) => result.isError === true,
        () => true
      );
      expect(blocked).toBe(true);
      expect(refused.gateway.callTool).not.toHaveBeenCalled();
      expect(refused.gateway.listTools).toHaveBeenCalledTimes(discoveriesBeforeCall);
      expect(refused.decisions().at(-1)?.result).toBe('deny');
      expect(bounded.goalWake).not.toHaveBeenCalled();
    }
  });
  it.each([false, true])(
    'inherits an ancestor Thread prohibition in the actual Task and its continuation but not an unrelated Thread restriction (standalone=%s)',
    async (standalone) => {
      for (const continuation of [false, true]) {
        const f = await fixture({ parentLineage: true, standalone });
        const mcp = await f.setupMcp(continuation);
        expect(f.store.getThread(f.scope.workspaceId, mcp.turn.threadId)?.parentThreadId).toBe(
          f.goal.threadId
        );
        const unrelated = await f.store.createThread(f.scope.workspaceId, 'Unrelated restriction');
        await prohibitFixtureThread(f, unrelated.id, ['tool.use']);
        expect((await mcp.call()).isError).not.toBe(true);
        vi.mocked(mcp.gateway.callTool).mockClear();
        await prohibitFixtureThread(f, f.goal.threadId, ['tool.use']);
        const blocked = await mcp.call().then(
          (result) => result.isError === true,
          () => true
        );
        expect(blocked).toBe(true);
        expect(mcp.gateway.callTool).not.toHaveBeenCalled();
        expect(mcp.decisions().at(-1)?.result).toBe('deny');
        expect(mcp.decisions().at(-1)?.mediation?.kernel?.reason).toBe('restriction');
      }
    }
  );

  it.each([false, true])(
    'preserves original Task accountability in actual continuation AEP preparation (standalone=%s)',
    async (standalone) => {
      const f = await fixture({ standalone, physicalAccess: true });
      const continued = await f.setupMcp(true);
      const context = readGoalTaskPolicyContext({
        coreDb: f.coreDb,
        store: f.store,
        db: f.db,
        lineage: {
          ...continued.environmentPackage.scope,
          packageSnapshotId: continued.environmentPackage.snapshotId,
        },
      });
      expect(context).not.toBeNull();
      expect(context?.responsibleUserId).toBe(f.actor.userId);
      expect(continued.environmentPackage.scope.triggerActor).toEqual(continued.turn.triggerActor);
      expect(continued.environmentPackage.scope.triggerActor).not.toEqual({
        kind: 'user',
        id: f.actor.userId,
      });
      expect(continued.environmentPackage.policy.network?.rules.length).toBeGreaterThan(0);
      expect(continued.environmentPackage.policy.filesystem?.rules).toContainEqual(
        expect.objectContaining({ id: 'openkit-working-directory', access: 'read-write' })
      );
      const bounded = await fixture({
        standalone,
        physicalAccess: true,
        physicalProhibition: true,
      });
      const refused = (await bounded.setupMcp(true)).environmentPackage;
      expect(refused.policy.network?.rules).toEqual([]);
      expect(refused.policy.filesystem?.rules).toContainEqual(
        expect.objectContaining({ id: 'openkit-working-directory', access: 'read-only' })
      );
      expect(
        refused.policy.filesystem?.rules.every(
          (rule) =>
            rule !== null &&
            typeof rule === 'object' &&
            'access' in rule &&
            rule.access === 'read-only'
        )
      ).toBe(true);
    }
  );

  it.each([false, true])(
    'projects current physical prohibitions into the actual AEP network, Vault and every filesystem rule including CWD (standalone=%s)',
    async (standalone) => {
      const f = await fixture({ credentialFile: true, physicalAccess: true, standalone });
      const mcp = await f.setupMcp();
      const before = mcp.environmentPackage;
      expect(before.policy.network?.rules.length).toBeGreaterThan(0);
      expect(before.vault.grants.length).toBeGreaterThan(0);
      expect(before.policy.filesystem?.rules).toContainEqual(
        expect.objectContaining({
          id: 'openkit-working-directory',
          access: 'read-write',
        })
      );
      const bounded = await fixture({
        credentialFile: true,
        physicalAccess: true,
        physicalProhibition: true,
        standalone,
      });
      const restricted = (await bounded.setupMcp()).environmentPackage;
      expect(restricted.policy.network?.rules).toEqual([]);
      expect(restricted.vault.grants).toEqual([]);
      expect(restricted.policy.filesystem?.rules).toContainEqual(
        expect.objectContaining({
          id: 'openkit-working-directory',
          access: 'read-only',
        })
      );
      expect(
        restricted.policy.filesystem?.rules.every(
          (rule) =>
            rule !== null &&
            typeof rule === 'object' &&
            'access' in rule &&
            rule.access === 'read-only'
        )
      ).toBe(true);
    }
  );
});

describe('Goal Coordinator missing Task grant routing', () => {
  it('preserves the actual Coordinator destination without a human request, effect or finite use', async () => {
    const f = await fixture({ taskGrant: false, uses: 2 });
    const mcp = await f.setupMcp();
    const goalPending = listThreadPendingRequests(
      f.db.sqlite,
      f.scope.workspaceId,
      f.scope.threadId
    );
    const blocked = await mcp.call().then(
      (result) => result.isError === true,
      () => true
    );
    expect(blocked).toBe(true);
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId)).toEqual(
      []
    );
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, f.scope.threadId)).toEqual(
      goalPending
    );
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(0);
    expect(f.goalWake).toHaveBeenCalledExactlyOnceWith(f.scope.workspaceId, f.scope.goalId);
  });

  it('advances the existing Goal wake marker and notifies only its Coordinator after a Task grant gap', async () => {
    const f = await fixture({ taskGrant: false, uses: 2 });
    const mcp = await f.setupMcp();
    const before = readGoalView(f.store, f.db, f.scope.goalId).goal!;
    expect(f.goalWake).not.toHaveBeenCalled();
    await mcp.call().catch(() => undefined);
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId)).toEqual(
      []
    );
    const after = readGoalView(f.store, f.db, f.scope.goalId).goal!;
    expect(after.changeRevision).toBe(before.changeRevision + 1);
    expect(after.consideredRevision).toBe(before.consideredRevision);
    expect(after.disposition).toBeNull();
    expect(f.goalWake).toHaveBeenCalledExactlyOnceWith(f.scope.workspaceId, f.scope.goalId);
  });

  it('rolls back the declined gap fact when its Goal marker update fails and permits a new request', async () => {
    const f = await fixture({ taskGrant: false, uses: 2 });
    const mcp = await f.setupMcp();
    const calls = () =>
      listWorkspaceCapabilityCalls(f.db, f.scope.workspaceId).filter(
        (call) => call.operation === 'mcp.call-tool' && call.turnId === mcp.turn.id
      );
    const before = readGoalView(f.store, f.db, f.scope.goalId).goal!;
    const goalPending = listThreadPendingRequests(
      f.db.sqlite,
      f.scope.workspaceId,
      f.scope.threadId
    );
    expect(calls()).toEqual([]);
    expect(f.goalWake).not.toHaveBeenCalled();
    // A persistent SQLite trigger also faults the real route's separate Workspace connection.
    f.db.sqlite.exec(`CREATE TRIGGER reject_goal_gap_marker BEFORE UPDATE ON goals
      BEGIN SELECT RAISE(ABORT, 'Injected Goal marker update failure'); END`);
    try {
      expect(() =>
        f.db.sqlite
          .prepare('UPDATE goals SET payload_json=payload_json WHERE goal_id=?')
          .run(f.scope.goalId)
      ).toThrow('Injected Goal marker update failure');
      await expect(mcp.call()).rejects.toBeInstanceOf(Error);
    } finally {
      f.db.sqlite.exec('DROP TRIGGER reject_goal_gap_marker');
    }
    expect(readGoalView(f.store, f.db, f.scope.goalId).goal).toEqual(before);
    expect(f.goalWake).not.toHaveBeenCalled();
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId)).toEqual(
      []
    );
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, f.scope.threadId)).toEqual(
      goalPending
    );
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(0);
    const failedCalls = calls();
    expect(failedCalls).toHaveLength(1);
    const failedCall = failedCalls[0]!;
    expect(failedCall.completedAt).not.toBeNull();
    const failedAudit = listWorkspaceAuditEvents(f.db, f.scope.workspaceId).filter(
      (event) => event.action === 'capability.finish' && event.capabilityCallId === failedCall.id
    );
    expect(failedAudit).toHaveLength(1);

    // The failed request is not repaired or replayed; a new MCP request must route independently.
    expect(await mcp.call()).toMatchObject({ isError: true });
    expect(calls()).toHaveLength(2);
    const routedCall = calls().find((call) => call.id !== failedCall.id)!;
    expect(routedCall).toMatchObject({
      status: 'denied',
      errorCode: 'policy_requires_escalation',
    });
    expect(calls().find((call) => call.id === failedCall.id)).toEqual(failedCall);
    expect(
      listWorkspaceAuditEvents(f.db, f.scope.workspaceId).filter(
        (event) => event.action === 'capability.finish' && event.capabilityCallId === failedCall.id
      )
    ).toEqual(failedAudit);
    expect(readGoalView(f.store, f.db, f.scope.goalId).goal).toMatchObject({
      changeRevision: before.changeRevision + 1,
      consideredRevision: before.consideredRevision,
      disposition: null,
    });
    expect(f.goalWake).toHaveBeenCalledExactlyOnceWith(f.scope.workspaceId, f.scope.goalId);
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId)).toEqual(
      []
    );
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(0);
    // A failed operation may remain visible, but a routed decline cannot outlive its rolled-back marker.
    expect({ call: failedCall, audit: failedAudit }).toMatchObject({
      call: { status: 'failed' },
      audit: [{ action: 'capability.finish', outcome: 'failed' }],
    });
  });

  it('reruns ordinary current evaluation after a bounded grant and consumes that grant only on the allowed effect', async () => {
    const f = await fixture({ taskGrant: false, uses: 2 });
    const mcp = await f.setupMcp();
    const blocked = await mcp.call().then(
      (result) => result.isError === true,
      () => true
    );
    expect(blocked).toBe(true);
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId)).toEqual(
      []
    );
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(0);
    // Administration and effect are separate requests to their real existing owners.
    const granted = await f.domains.administer({
      workspaceDb: f.db,
      goalId: f.scope.goalId,
      coordinatorTurnId: f.coordinator.id,
      taskLineage: {
        workspaceId: f.scope.workspaceId,
        threadId: mcp.turn.threadId,
        turnId: mcp.turn.id,
        agentSessionId: mcp.turn.agentSessionId!,
        packageSnapshotId: mcp.packageSnapshotId,
      },
      expectedPolicyRevision: f.services.goalDomain.currentRevision(),
      grant: {
        id: 'one-issue-read-after-escalation',
        effect: 'allow',
        scope: {
          subjects: [{ kind: 'agent', id: f.agentId }],
          actions: ['tool.use'],
          resources: [f.resource],
        },
        lifetime: {
          anchor: {
            owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
            kind: 'thread',
            id: mcp.turn.threadId,
          },
          uses: 1,
        },
        rationale: 'Read this issue once for the exact assigned Task',
      },
    });
    const permission = { id: granted.statement.id, digest: policyDigest(granted.statement) };
    expect(readPolicyStatementUseCount(f.db, permission)).toBe(0);
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    expect(await mcp.call()).toMatchObject({ content: [{ text: 'ISSUE_RESULT_CANARY' }] });
    expect(mcp.gateway.callTool).toHaveBeenCalledTimes(1);
    expect(mcp.decisions().at(-1)).toMatchObject({ result: 'allow' });
    expect(readPolicyStatementUseCount(f.db, permission)).toBe(1);
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(1);
    expect(listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId)).toEqual(
      []
    );
  });
});

describe('Goal-domain Task consumers', () => {
  it.each(['missing-domain', 'wrong-worker'] as const)(
    'refuses %s before Task reservation and Worker entry',
    async (reason) => {
      const f = await fixture({ publish: reason !== 'missing-domain' });
      const before = f.db.sqlite
        .prepare('SELECT thread_id FROM goal_card_tasks ORDER BY thread_id')
        .all();
      const { result, startWorker } = await f.dispatch(
        reason === 'wrong-worker' ? 'unselected-worker' : f.agentId
      );
      expect(result.isError).toBe(true);
      expect(startWorker).not.toHaveBeenCalled();
      expect(
        f.db.sqlite.prepare('SELECT thread_id FROM goal_card_tasks ORDER BY thread_id').all()
      ).toEqual(before);
      const refusal = JSON.parse(result.content[0]!.text);
      expect(refusal.code).toBe('task_admission_failed');
      if (reason === 'missing-domain') {
        expect(refusal.message).toMatch(
          /Goal domain.*(?:not admitted|unavailable)|no admitted Goal domain/i
        );
        expect(refusal.message).toMatch(/retry.*publication|publication.*retry/i);
        expect(refusal.message).toMatch(/recorded.*approval/i);
        expect(refusal.message).toMatch(/current.*authority/i);
      } else {
        expect(refusal.message).toBe(
          'The selected Task Worker or resources are outside the current Goal domain.'
        );
      }
    }
  );

  it('lets an admitted selected Worker reach ordinary Task execution', async () => {
    const f = await fixture();
    const { result, startWorker } = await f.dispatch();
    expect(startWorker).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: 'task_admission_failed',
      message:
        'Task admission failed without a safe result. Inspect current Task records before a new request.',
    });
    expect(JSON.stringify(result)).not.toContain('SAFE_WORKER_BOUNDARY');
  });

  it('blocks a linked live effect without current Goal authority before contacting upstream', async () => {
    const f = await fixture({ publish: false });
    const mcp = await f.setupMcp();
    await expect(mcp.call()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
  });

  it('delivers its own last finite use and refuses the next effect with truthful agent decisions', async () => {
    const f = await fixture({ uses: 1 });
    const mcp = await f.setupMcp();
    expect(await mcp.call()).toMatchObject({ content: [{ text: 'ISSUE_RESULT_CANARY' }] });
    expect(mcp.decisions().at(-1)).toMatchObject({
      result: 'allow',
      mediation: {
        subject: {
          principal: { kind: 'agent', id: f.agentId },
          responsibleHumanId: f.actor.userId,
        },
      },
    });
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(1);
    await expect(mcp.call()).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
    expect(mcp.gateway.callTool).toHaveBeenCalledTimes(1);
    expect(
      readPolicyStatementUseCount(f.db, { id: f.domain!.id, digest: policyDigest(f.domain) })
    ).toBe(1);
  });

  it('withholds an upstream result after the Goal closes during the effect', async () => {
    const f = await fixture();
    const mcp = await f.setupMcp();
    let release!: () => void;
    let entered!: () => void;
    const upstreamEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(mcp.gateway.callTool).mockImplementationOnce(async () => {
      entered();
      await hold;
      return { content: [{ type: 'text', text: 'ISSUE_RESULT_CANARY' }] };
    });
    const result = mcp.call();
    const assertion = expect(result).rejects.toMatchObject({ data: { code: 'mcp-denied' } });
    await upstreamEntered;
    await executeGoalOperation(
      'goal.cancel',
      {
        ...f.scope,
        requestId: randomUUID(),
        expectedRevision: readGoalView(f.store, f.db, f.scope.goalId).goal!.changeRevision,
        reason: 'Withdraw current Goal authority',
      },
      { actor: f.actor },
      f.store,
      f.db,
      { coreDb: f.coreDb }
    );
    release();
    await assertion;
    expect(mcp.gateway.callTool).toHaveBeenCalledTimes(1);
  });

  it('withholds a captured result after Goal closure while preserving the settled effect and usage', async () => {
    const f = await fixture({ toolCondition: { effect: 'require_approval', subject: 'worker' } });
    const mcp = await f.setupMcp();
    expect(await mcp.call()).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    const record = listThreadPendingRequests(
      f.db.sqlite,
      f.scope.workspaceId,
      mcp.turn.threadId
    )[0]!;
    let prepared: PreparedCapturedPendingCall | undefined;
    let executionCall: Awaited<ReturnType<typeof admitCapturedPendingCall>> | undefined;
    let entered!: () => void;
    let release!: () => void;
    const upstreamEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(mcp.gateway.callTool).mockImplementationOnce(async () => {
      entered();
      await hold;
      return { content: [{ type: 'text', text: 'ISSUE_RESULT_CANARY' }] };
    });
    const outcome = respondRecordedApproval({
      store: f.store,
      sqlite: f.db.sqlite,
      workspaceId: f.scope.workspaceId,
      threadId: mcp.turn.threadId,
      approvalRequestId: record.requestId,
      decision: 'granted',
      actorId: f.actor.userId,
      coreDb: f.coreDb,
      requestActor: f.actor,
      dependencies: { coreDb: f.coreDb, openWorkspace: () => f.db },
      prepare: async () => {
        prepared = await prepareCapturedPendingCall({
          actor: f.actor,
          record,
          catalog: mcp.catalog,
          coreDb: f.coreDb,
          vaultBackend: undefined,
          workerMcpGateway: mcp.gateway,
          workspaceDb: f.db,
          reviewPolicy: () =>
            reviewCapturedMcpPolicy({
              record,
              actor: f.actor,
              workspaceDb: f.db,
              routes: mcp.routes,
              catalog: mcp.catalog,
              interception: mcp.interception,
            }),
        });
        expect(prepared.failed).toBe(false);
      },
      evaluate: () =>
        evaluateCapturedPendingCall({
          manifest: createTestAgentSetup({ agentId: f.agentId, mcpIds: ['issues'] }).manifest,
          catalog: mcp.catalog,
          coreDb: f.coreDb,
          record,
          sqlite: f.db.sqlite,
          prepared,
        }),
      admitExecution: async () => {
        executionCall = await admitCapturedPendingCall(record, f.db, randomUUID(), prepared);
      },
      execute: (claimed) =>
        executeCapturedPendingCall({
          catalog: mcp.catalog,
          coreDb: f.coreDb,
          record: claimed,
          workerMcpGateway: mcp.gateway,
          workspaceDb: f.db,
          prepared,
          executionCall,
        }),
    });
    await upstreamEntered;
    await executeGoalOperation(
      'goal.cancel',
      {
        ...f.scope,
        requestId: randomUUID(),
        expectedRevision: readGoalView(f.store, f.db, f.scope.goalId).goal!.changeRevision,
        reason: 'End authority while captured effect runs',
      },
      { actor: f.actor },
      f.store,
      f.db,
      { coreDb: f.coreDb }
    );
    release();
    const settled = await outcome;
    expect(settled).toMatchObject({ claim: 'finished', disposition: 'approved-executed' });
    expect(mcp.gateway.callTool).toHaveBeenCalledTimes(1);
    const callId = executionCallIdForRequest(record.requestId);
    expect(
      f.db.sqlite.prepare('SELECT status FROM capability_calls WHERE call_id = ?').get(callId)
    ).toEqual({ status: 'succeeded' });
    expect(
      f.db.sqlite
        .prepare('SELECT quantity FROM usage_records WHERE capability_call_id = ?')
        .all(callId)
    ).toEqual([{ quantity: 1 }]);
    expect(JSON.stringify(settled.heldResult)).not.toContain('ISSUE_RESULT_CANARY');
  });

  it.each([
    'Goal continuation',
    'direct Pi',
    'direct human',
    'direct Pi with later prohibition',
  ] as const)('revalidates and settles captured Tool approval for %s', async (scenario) => {
    const standalone = scenario !== 'Goal continuation';
    const lateProhibition = scenario === 'direct Pi with later prohibition';
    const f = await fixture({
      ...(standalone ? { agentId: 'agent_pi' } : {}),
      standalone,
      toolCondition: {
        effect: 'require_approval',
        subject: scenario === 'direct human' ? 'human' : 'worker',
      },
    });
    const mcp = await f.setupMcp(!standalone);
    const decider = mcp.administrator ?? f.actor;
    if (!standalone) expect(decider.userId).not.toBe(f.actor.userId);
    expect(mcp.turn.triggerActor).toEqual({ kind: 'user', id: decider.userId });
    expect(await mcp.call()).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
    const pending = listThreadPendingRequests(f.db.sqlite, f.scope.workspaceId, mcp.turn.threadId);
    expect(pending).toHaveLength(1);
    const record = pending[0]!;
    expect(record).toMatchObject({ state: 'pending', kind: 'approval' });
    const principal = standalone
      ? { kind: 'human', id: f.actor.userId }
      : { kind: 'agent', id: f.agentId };
    expect(
      mcp.decisions().find((decision) => decision.decisionId === record.policyDecisionId)
    ).toMatchObject({
      result: 'require_approval',
      mediation: {
        subject: {
          principal,
          onBehalfOf: null,
          actor: { kind: 'agent', id: f.agentId, responsibleUserId: f.actor.userId },
          responsibleHumanId: f.actor.userId,
        },
      },
    });
    let prepared: PreparedCapturedPendingCall | undefined;
    let executionCall: Awaited<ReturnType<typeof admitCapturedPendingCall>> | undefined;
    const settled = await respondRecordedApproval({
      store: f.store,
      sqlite: f.db.sqlite,
      workspaceId: f.scope.workspaceId,
      threadId: mcp.turn.threadId,
      approvalRequestId: record.requestId,
      decision: 'granted',
      actorId: decider.userId,
      coreDb: f.coreDb,
      requestActor: decider,
      dependencies: { coreDb: f.coreDb, openWorkspace: () => f.db },
      prepare: async () => {
        prepared = await prepareCapturedPendingCall({
          actor: decider,
          record,
          catalog: mcp.catalog,
          coreDb: f.coreDb,
          vaultBackend: undefined,
          workerMcpGateway: mcp.gateway,
          workspaceDb: f.db,
          reviewPolicy: () =>
            reviewCapturedMcpPolicy({
              record,
              actor: decider,
              workspaceDb: f.db,
              routes: mcp.routes,
              catalog: mcp.catalog,
              interception: mcp.interception,
            }),
        });
        expect(prepared.failed).toBe(false);
      },
      evaluate: () =>
        evaluateCapturedPendingCall({
          manifest: createTestAgentSetup({ agentId: f.agentId, mcpIds: ['issues'] }).manifest,
          catalog: mcp.catalog,
          coreDb: f.coreDb,
          record,
          sqlite: f.db.sqlite,
          prepared,
        }),
      admitExecution: async () => {
        executionCall = await admitCapturedPendingCall(record, f.db, randomUUID(), prepared);
        if (lateProhibition) {
          expect(executionCall).toMatchObject({ id: executionCallIdForRequest(record.requestId) });
          await mcp.publishToolCondition({ effect: 'prohibit', subject: 'worker' });
        }
      },
      execute: (claimed) =>
        executeCapturedPendingCall({
          catalog: mcp.catalog,
          coreDb: f.coreDb,
          record: claimed,
          workerMcpGateway: mcp.gateway,
          workspaceDb: f.db,
          prepared,
          executionCall,
        }),
    });
    if (lateProhibition) {
      expect(settled).toMatchObject({ claim: 'finished', disposition: 'execution-error' });
      expect(mcp.gateway.callTool).not.toHaveBeenCalled();
      expect(
        listWorkspaceCapabilityCalls(f.db, f.scope.workspaceId).find(
          (call) => call.id === executionCallIdForRequest(record.requestId)
        )
      ).toMatchObject({ status: 'failed', errorCode: 'policy-changed' });
      return;
    }
    expect(settled).toMatchObject({
      claim: 'finished',
      disposition: 'approved-executed',
      responsibleUserId: f.actor.userId,
      authorizationContext: { responsibleUserId: f.actor.userId },
      decidingActor: { kind: 'user', id: decider.userId },
      decidingActorContext: decider,
      heldResult: { content: [{ text: 'ISSUE_RESULT_CANARY' }] },
    });
    expect(mcp.gateway.callTool).toHaveBeenCalledTimes(1);
    expect(mcp.gateway.callTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: record.toolName, arguments: {} })
    );
    const executionDecision = listExportableWorkspacePermissionDecisions(
      f.db,
      f.scope.workspaceId
    ).find((decision) => decision.approvalId === record.requestId)!;
    expect(executionDecision).toMatchObject({
      result: 'allow',
      mediation: {
        subject: {
          principal,
          onBehalfOf: null,
          responsibleHumanId: f.actor.userId,
        },
      },
    });
    expect(
      listWorkspaceAuditEvents(f.db, f.scope.workspaceId).find(
        (event) => event.id === executionDecision.auditEventId
      )
    ).toMatchObject({ actor: { kind: 'user', id: decider.userId } });
    const reloaded = readPendingRequest(f.db.sqlite, record.requestId)!;
    const reopenedStore = new FsStore({ dataRoot: f.store.getDataRoot()! });
    expect(
      validateCanonicalLoad(
        reloaded,
        reopenedStore.listThreadTurns(f.scope.workspaceId, mcp.turn.threadId)
      )
    ).toBeNull();
  });

  it('invalidates a captured human response when Goal authority ends without a Policy revision change', async () => {
    const f = await fixture({ toolCondition: { effect: 'require_approval', subject: 'worker' } });
    const mcp = await f.setupMcp();
    expect(await mcp.call()).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    const record = listThreadPendingRequests(
      f.db.sqlite,
      f.scope.workspaceId,
      mcp.turn.threadId
    )[0]!;
    expect(record.policyDecisionId).toBeTruthy();
    const review = () =>
      reviewCapturedMcpPolicy({
        record,
        actor: f.actor,
        workspaceDb: f.db,
        routes: mcp.routes,
        catalog: mcp.catalog,
        interception: mcp.interception,
      });
    expect(await review()).not.toBeNull();
    await executeGoalOperation(
      'goal.cancel',
      {
        ...f.scope,
        requestId: randomUUID(),
        expectedRevision: readGoalView(f.store, f.db, f.scope.goalId).goal!.changeRevision,
        reason: 'End Goal',
      },
      { actor: f.actor },
      f.store,
      f.db,
      { coreDb: f.coreDb }
    );
    expect(await review()).toBeNull();
    expect(mcp.gateway.callTool).not.toHaveBeenCalled();
  });
});

// Proposal admission must apply the publisher's native meanings before replacing any approval.
it.each([
  'workspace-knowledge',
  'read',
  'knowledge',
  'artifact',
  'foreign-workspace',
  'wrong-goal-anchor',
  'missing-thread',
  'foreign-thread',
] as const)('rejects an unpublishable Goal proposal before effects: %s', async (invalid) => {
  const f = await fixture({ activation: 'pending' });
  const before = readGoalView(f.store, f.db, f.scope.goalId);
  const owner = { kind: 'workspace' as const, workspaceId: f.scope.workspaceId };
  const domain = {
    id: 'bounded-native-domain',
    scope: {
      subjects: [{ kind: 'agent' as const, id: f.agentId }],
      actions: ['knowledge.read'],
      resources: [
        {
          kind: 'container' as const,
          container: { owner, kind: 'workspace', id: f.scope.workspaceId },
        },
      ],
    },
    lifetime: { anchor: { owner: { ...owner }, kind: 'goal', id: f.scope.goalId } },
  };
  const container = domain.scope.resources[0]!.container;
  if (invalid === 'read') domain.scope.actions = ['read'];
  else if (invalid === 'wrong-goal-anchor') domain.lifetime.anchor.id = 'another-goal';
  else if (invalid === 'foreign-workspace')
    container.owner = { ...owner, workspaceId: testEntityId('ws', 'foreign-domain') };
  else if (invalid === 'missing-thread') {
    container.kind = 'thread';
    container.id = testEntityId('th', 'missing-domain');
  } else if (invalid === 'foreign-thread') {
    const foreign = await f.store.createWorkspace('Other Workspace');
    const thread = await f.store.createThread(foreign.id, 'Foreign source');
    container.kind = 'thread';
    container.id = thread.id;
  } else container.kind = invalid;
  const policyBytes = readFileSync(join(f.dataRoot, 'config/server.jsonc'), 'utf8');
  const revision = f.services.goalDomain.currentRevision();
  const reload = vi.spyOn(f.manager, 'reload');
  try {
    const result = await executeGoalOperation(
      'goal.plan.propose',
      {
        ...f.scope,
        requestId: randomUUID(),
        expectedRevision: before.goal!.changeRevision,
        commitment: f.plan.commitment,
        goalDomain: domain as never,
      },
      f.coordinatorContext,
      f.store,
      f.db,
      f.services
    ).then(
      (value) => ({ value, error: null }),
      (error: unknown) => ({ value: null, error })
    );
    expect.soft(result.error).toMatchObject({ code: 'invalid_request' });
    if (result.error instanceof Error)
      expect.soft(result.error.message).toMatch(/action|resource|container|anchor/i);
    expect.soft(readGoalView(f.store, f.db, f.scope.goalId)).toEqual(before);
    expect
      .soft(readPendingRequest(f.db.sqlite, f.plan.pendingRequestId))
      .toMatchObject({ state: 'pending', claim: 'unclaimed' });
    expect.soft(readFileSync(join(f.dataRoot, 'config/server.jsonc'), 'utf8')).toBe(policyBytes);
    expect.soft(f.services.goalDomain.currentRevision()).toBe(revision);
    expect.soft(reload).not.toHaveBeenCalled();
    expect.soft(f.domains.read(f.scope)).toBeNull();
  } finally {
    reload.mockRestore();
  }
});

it.each(['B01', 'RG'] as const)(
  'reads retained unsupported %s domain bytes without activating or rewriting them',
  async (shape) => {
    const f = await fixture({ publish: false });
    const record = readPendingRequest(f.db.sqlite, f.plan.pendingRequestId)!;
    const intent = structuredClone(record.governedIntent!);
    const captured = intent.goalDomain as {
      statement: { scope: { actions: string[]; resources: unknown[] } };
      digest: string;
    };
    captured.statement.scope.actions =
      shape === 'B01'
        ? ['read', 'propose', 'review']
        : ['read', 'propose', 'knowledge-candidate', 'knowledge-review'];
    captured.statement.scope.resources = (
      shape === 'B01'
        ? ['workspace-knowledge', 'goal-artifacts']
        : ['workspace', 'knowledge', 'artifact']
    ).map((kind) => ({
      kind: 'container',
      container: {
        owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
        kind,
        id: kind === 'workspace' ? f.scope.workspaceId : 'retained-descriptive-id',
      },
    }));
    captured.digest = policyDigest(captured.statement as never);
    // A retained-format fixture, not a new proposal or permission grant. Only the reader is invoked.
    const bytes = JSON.stringify(intent);
    expect(
      f.db.sqlite
        .prepare('UPDATE pending_requests SET governed_intent_json=? WHERE request_id=?')
        .run(bytes, record.requestId).changes
    ).toBe(1);
    const view = await executeGoalOperation(
      'goal.read',
      f.scope,
      { actor: f.actor },
      new FsStore({ dataRoot: f.dataRoot }),
      f.db,
      f.services
    );
    expect(view.goal?.activePlanVersionId).toBe(f.plan.planVersionId);
    expect(view.requests).toContainEqual(
      expect.objectContaining({
        requestId: record.requestId,
        claim: 'finished',
        disposition: 'approved-executed',
        exactIntent: intent,
      })
    );
    expect(
      f.db.sqlite
        .prepare('SELECT governed_intent_json FROM pending_requests WHERE request_id=?')
        .get(record.requestId)
    ).toEqual({ governed_intent_json: bytes });
    expect(f.domains.read(f.scope)).toBeNull();
  }
);

// Real Goal/Policy/Task owners; only inference and the unresolved Knowledge dependency are external fixtures.
it.each([
  'activation',
  'publication-retry',
  'refused-dispatch',
  'recovery-required',
  'invalid-call',
  'unresolved-knowledge',
  'model-turns',
  'tool-calls',
  'provider-deadline',
] as const)('retains native Coordinator outcomes across %s', async (mode) => {
  const activates = mode === 'activation' || mode === 'publication-retry';
  if (mode === 'activation') {
    // The simulated executor is the packaged self-check path: the env selects, before the Control
    // worker starts, the Native writer that publishes its final through the admitted owner.
    process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR = '1';
    cleanup.push(() => {
      delete process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR;
    });
  }
  const f = await fixture(activates ? { activation: 'granted' } : {});
  const { store, coreDb, db, scope } = f;
  const gatewayConfig = createTestGatewayConfig();
  gatewayConfig.logicalModels[0]!.contextManagement = [
    { type: 'compaction', compactThreshold: 64000 },
  ];
  const manifest = createTestAgentSetup({ agentId: f.agentId }).manifest;
  store.setWorkspaceAgentCatalogProjection(() => projectAgentCatalogEntries([manifest]));
  const providerRegistry = new ProviderRegistry([
    {
      id: 'agent-openrouter',
      displayName: 'Local fixture',
      kind: 'local',
      models: ['openai/gpt-5.2'],
      defaultModel: 'openai/gpt-5.2',
    },
  ]);
  const limits = {
    maxModelTurns: mode === 'model-turns' ? 1 : mode === 'refused-dispatch' ? 2 : 8,
    maxToolCalls: mode === 'tool-calls' ? 1 : 24,
    deadlineMs: 120000,
  };
  const inflightCommands = new WeakMap();
  const services = { ...f.services, inflightCommands };
  const runtimeConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      dataRoot: f.dataRoot,
      agentManifests: [manifest],
      providerRegistry,
      gatewayConfig,
      openKitConfig: f.manager.current().openKitConfig,
      internalRoleProfiles: {
        schemaVersion: 1,
        profiles: [
          {
            id: 'coordinator-fixture',
            roleId: 'goal-orchestrator',
            preferredLogicalModelId: gatewayConfig.logicalModels[0]!.id,
            compatibleLogicalModelIds: [],
            requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
            limits,
          },
        ],
      },
    });
  const historicalIds: string[] = [];
  if (mode === 'invalid-call' || mode === 'unresolved-knowledge') {
    const historical = await executeGoalOperation(
      'goal.read',
      scope,
      { actor: f.actor },
      store,
      db,
      services
    );
    historicalIds.push(
      (
        await store.createItem({
          id: allocateEntityId('it'),
          owner: f.coordinator.owner,
          threadId: scope.threadId,
          turnId: f.coordinator.id,
          type: 'tool-call',
          tool: 'goal.read',
          server: null,
          causationId: 'previous-goal-read',
          arguments: {},
          result: JSON.stringify([{ type: 'text', text: JSON.stringify(historical) }]),
          error: null,
          status: 'completed',
          durationMs: null,
          createdAt: f.coordinator.startedAt!,
          completedAt: f.coordinator.startedAt!,
        })
      ).id
    );
    await store.updateTurn(f.coordinator.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    f.coordinator = await store.createTurn(
      scope.workspaceId,
      scope.threadId,
      'Continue',
      { kind: 'user', id: f.actor.userId },
      null,
      { executorKind: 'coordinator', agentId: 'goal-coordinator' }
    );
  }
  const originalThreads = store.listThreads(scope.workspaceId).map((thread) => thread.id);
  const beforeRevision = services.goalDomain.currentRevision();
  const taskInput = structuredClone(f.dispatchInput);
  if (mode === 'refused-dispatch')
    taskInput.request.resources = [
      {
        kind: 'policy',
        resource: { ...f.resource, toolName: 'write' },
        reason: 'Outside the exact read grant',
      },
    ];
  const scripts: { name: string; args: unknown }[][] =
    mode === 'activation'
      ? [
          [
            {
              name: 'goal_plan_approve',
              args: { pendingRequestId: f.plan.pendingRequestId, decision: 'granted' },
            },
          ],
          [{ name: 'goal_read', args: {} }],
          [{ name: 'agent_list', args: {} }],
          [{ name: 'goal_task_dispatch', args: taskInput }],
        ]
      : mode === 'publication-retry'
        ? [
            [
              {
                name: 'goal_plan_approve',
                args: { pendingRequestId: f.plan.pendingRequestId, decision: 'granted' },
              },
            ],
            [{ name: 'goal_read', args: {} }],
            [{ name: 'goal_task_dispatch', args: taskInput }],
            [
              {
                name: 'goal_plan_approve',
                args: { pendingRequestId: f.plan.pendingRequestId, decision: 'granted' },
              },
            ],
            [{ name: 'goal_read', args: {} }],
          ]
        : mode === 'refused-dispatch' || mode === 'recovery-required'
          ? [[{ name: 'agent_list', args: {} }], [{ name: 'goal_task_dispatch', args: taskInput }]]
          : mode === 'invalid-call'
            ? [[{ name: 'goal_task_dispatch', args: { ...taskInput, cardId: undefined } }]]
            : mode === 'unresolved-knowledge'
              ? [[{ name: 'knowledge_ask', args: { question: 'Which exact issue is in scope?' } }]]
              : mode === 'tool-calls'
                ? [
                    [
                      { name: 'goal_read', args: {} },
                      { name: 'goal_read', args: {} },
                    ],
                  ]
                : [[{ name: 'goal_read', args: {} }]];
  const requests: { input: unknown; tools: unknown }[] = [];
  let releaseProvider!: (value: unknown) => void;
  let providerEntered!: () => void;
  const providerStarted = new Promise<void>((resolve) => {
    providerEntered = resolve;
  });
  let releaseKnowledge!: (value: {
    threadId: string;
    turnId: string;
    answer: string;
    citations: [];
    uncertainty: null;
  }) => void;
  let knowledgeEntered!: () => void;
  const knowledgeStarted = new Promise<void>((resolve) => {
    knowledgeEntered = resolve;
  });
  const knowledgeAsk = vi.fn(async () => {
    knowledgeEntered();
    return new Promise<{
      threadId: string;
      turnId: string;
      answer: string;
      citations: [];
      uncertainty: null;
    }>((resolve) => {
      releaseKnowledge = resolve;
    });
  });
  const dispatch = vi.fn(
    async (_provider: unknown, request: { input: unknown; tools: unknown }) => {
      const index = requests.length;
      requests.push(structuredClone(request));
      if (mode === 'provider-deadline') {
        providerEntered();
        return new Promise((resolve) => {
          releaseProvider = resolve;
        });
      }
      if (mode === 'publication-retry' && index === 1) {
        expect(readGoalView(store, db, scope.goalId).goal?.activePlanVersionId).toBe(
          f.plan.planVersionId
        );
        expect(readPendingRequest(db.sqlite, f.plan.pendingRequestId)).toMatchObject({
          claim: 'finished',
          disposition: 'approved-executed',
        });
        expect(f.domains.read(scope)).toBeNull();
      }
      const calls = scripts[index];
      return {
        id: `response-${index}`,
        object: 'response',
        output: calls
          ? calls.map((call, ordinal) => ({
              type: 'function_call',
              call_id: `current-${index}-${ordinal}`,
              name: call.name,
              arguments: JSON.stringify(call.args),
            }))
          : [
              {
                type: 'message',
                content: [{ type: 'output_text', text: 'Bounded consideration ended.' }],
              },
            ],
      };
    }
  );
  const checkpointAtAdmission: unknown[] = [];
  const startWorker = vi.fn(
    async (input: Parameters<import('./task-admission.js').TaskWorkerStarter>[0]) => {
      if (mode === 'recovery-required')
        throw new TurnStartValidationError(
          'recovery_required',
          'Inspect the existing admission before retry.',
          409
        );
      await admitTestNativeEnvironmentForRoot(coreDb, manifest);
      await recordTestNativeRuntimeTarget(coreDb);
      const executor = new SimulatedTurnExecutor({
        coreDb,
        fileAdmission: new FileStorageAdmission(f.dataRoot, () => 1_000_000_000n),
      });
      const execution = vi.spyOn(executor, 'startTurn');
      const result = await startProductTurn({
        coreDb,
        store,
        ...(input.commandReceipt ? { commandReceipt: input.commandReceipt } : {}),
        triggerActor: input.triggerActor,
        requestActor: input.requestActor,
        snapshot: runtimeConfig(),
        providerCredentialResolver: () => null,
        workerPlacement: 'local',
        reservedTurnId: input.reservedTurnId,
        input: {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          requestId: input.requestId,
          input: input.prompt,
          agentId: input.requestedAgentId,
        },
        onTurnCreated: (turn, agentSessionId) => {
          input.onTurnCreated(turn, agentSessionId);
          checkpointAtAdmission.push(
            listThreadWorkerCheckpoints(db, scope.workspaceId, input.threadId)[0]
          );
        },
        turnExecutor: executor,
      });
      // Product admission acknowledges before dispatch settles; keep its real executor alive through cleanup.
      await vi.waitFor(() => expect(execution).toHaveBeenCalledTimes(1), { timeout: 10000 });
      await execution.mock.results[0]!.value;
      execution.mockRestore();
      return result.turn;
    }
  );
  const policy = f.goalTaskPolicy(db);
  const policyEvaluation = vi.spyOn(policy, 'evaluateAdmission');
  const fileFailure =
    mode === 'publication-retry'
      ? vi.spyOn(f.files, 'updateFile').mockImplementationOnce(() => {
          throw new Error('Fixture Policy file write refused.');
        })
      : undefined;
  const taskTool = createCoordinatorTaskTool({
    store,
    coreDb,
    openWorkspace: (id) => openWorkspaceDb(f.dataRoot, id),
    inflightCommands,
    startWorker,
    goalId: scope.goalId,
    coordinatorTurnId: f.coordinator.id,
    goalTaskPolicy: () => policy,
  });
  const taskExecute = vi.spyOn(taskTool, 'execute');
  const coordinator = createGoalCoordinator({
    store,
    coreDb,
    openWorkspace: (id) => openWorkspaceDb(f.dataRoot, id),
    runtimeConfig,
    llmGatewayDispatcher: { createResponses: dispatch } as never,
    resolveGatewayProvider: () => ({
      id: 'agent-openrouter',
      displayName: 'Fixture',
      adapterId: 'openai',
      apiKey: null,
      baseUrl: null,
      models: ['openai/gpt-5.2'],
      requiresApiKey: false,
      gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
    }),
    services: () => services,
    taskTool: () => taskTool,
    workerCandidates: () => [
      { agentId: f.agentId, runtime: 'codex', readiness: 'ready', reasons: [] },
    ],
    knowledgeAgent: {
      ask: knowledgeAsk,
      maintain: async () => {
        throw new Error('Unexpected maintenance');
      },
    },
  });
  const deadline = mode === 'provider-deadline' || mode === 'unresolved-knowledge';
  if (deadline) vi.useFakeTimers();
  try {
    const run = coordinator.startTurn(store, f.coordinator.id);
    if (deadline) {
      await Promise.race([
        mode === 'provider-deadline' ? providerStarted : knowledgeStarted,
        run.then(() => {
          throw new Error(
            `Coordinator ended before the dependency: ${JSON.stringify(store.getTurnById(f.coordinator.id).error)}`
          );
        }),
      ]);
      await vi.advanceTimersByTimeAsync(limits.deadlineMs + 1);
    }
    await run;
    const workers = await Promise.allSettled(
      startWorker.mock.results.map((result) => result.value)
    );
    if (mode === 'activation')
      expect(
        workers.map((result) => result.status),
        // Keep failure evidence without printing messages, arguments or provider material.
        JSON.stringify(
          workers.flatMap((result) =>
            result.status === 'rejected'
              ? [
                  {
                    kind:
                      result.reason instanceof ControlStoreWorkerError
                        ? 'native-writer'
                        : result.reason instanceof Error
                          ? 'error'
                          : 'other',
                    code:
                      result.reason instanceof ControlStoreWorkerError
                        ? result.reason.code
                        : [
                              'SQLITE_BUSY',
                              'SQLITE_LOCKED',
                              'recovery_required',
                              'operation_storage_unavailable',
                            ].includes(result.reason?.code)
                          ? result.reason.code
                          : null,
                    commit:
                      result.reason instanceof ControlStoreWorkerError
                        ? result.reason.commit
                        : null,
                    sourceFrames:
                      result.reason instanceof Error
                        ? result.reason.stack
                            ?.split('\n')
                            .filter(
                              (line) =>
                                line.includes('/apps/nanocore/src/') &&
                                line.trim().startsWith('at ')
                            )
                            .slice(0, 6)
                        : [],
                  },
                ]
              : []
          )
        )
      ).toEqual(['fulfilled']);
    const ended = store.getTurnById(f.coordinator.id);
    expect(ended.internalExecution).toMatchObject({ profileId: 'coordinator-fixture', limits });
    const view = readGoalView(store, db, scope.goalId);
    if (mode === 'activation') {
      expect(ended.status, JSON.stringify(ended.error)).toBe('completed');
      expect(startWorker).toHaveBeenCalledTimes(1);
      expect(view.tasks).toEqual([
        expect.objectContaining({
          goalId: scope.goalId,
          cardId: f.card.cardId,
          planVersionId: f.plan.planVersionId,
          cardRevision: f.card.revision,
          admittedAt: expect.any(String),
        }),
      ]);
      expect(checkpointAtAdmission).toEqual([
        expect.objectContaining({
          threadId: view.tasks[0]!.threadId,
          turnId: view.tasks[0]!.turns[0]!.turnId,
          stage: 'preparing',
        }),
      ]);
      expect(store.listThreadAgentSessions(scope.workspaceId, scope.threadId)).toEqual([]);
      expect(view.requests).toHaveLength(1);
      expect(view.versions).toHaveLength(1);
      const readOutput = (
        requests[2]!.input as { type: string; call_id?: string; output?: string }[]
      ).find((value) => value.type === 'function_call_output' && value.call_id === 'current-1-0');
      expect(readOutput).toBeDefined();
      expect(services.goalDomain.currentRevision()).not.toBe(beforeRevision);
      expect(JSON.parse(readOutput!.output!)).toMatchObject({
        policyAdministration: {
          policyRevision: services.goalDomain.currentRevision(),
          domain: f.domains.read(scope),
        },
      });
      expect(f.domains.read(scope)?.state).toBe('active');
    } else {
      expect(view.tasks.every((task) => task.admittedAt === null)).toBe(true);
      expect(listExportableAgentEnvironmentPackageSnapshots(db, scope.workspaceId)).toEqual([]);
      if (mode !== 'recovery-required') {
        expect(view.tasks).toEqual([]);
        expect(startWorker).not.toHaveBeenCalled();
        expect(store.listThreads(scope.workspaceId).map((thread) => thread.id)).toEqual(
          originalThreads
        );
        expect(listExportableWorkerCheckpoints(db, scope.workspaceId)).toEqual([]);
      }
    }
    if (mode === 'publication-retry') {
      expect(ended.status).toBe('completed');
      expect(view.versions).toHaveLength(1);
      expect(view.requests).toEqual([
        expect.objectContaining({
          requestId: f.plan.pendingRequestId,
          claim: 'finished',
          disposition: 'approved-executed',
        }),
      ]);
      expect(f.domains.read(scope)?.state).toBe('active');
      const failedApproval = (
        requests[1]!.input as { type: string; call_id?: string; output?: string }[]
      ).find((value) => value.type === 'function_call_output' && value.call_id === 'current-0-0');
      expect(failedApproval).toBeDefined();
      let failurePayload: unknown = null;
      try {
        failurePayload = JSON.parse(failedApproval!.output!);
      } catch {
        /* Untyped message text is not an owned error result. */
      }
      expect.soft(failurePayload).toMatchObject({ code: 'goal_domain_publication_failed' });
      await f.domains.close(scope);
      expect(f.domains.read(scope)).toBeNull();
      expect(() =>
        f.domains.activate({
          workspaceId: scope.workspaceId,
          requestId: f.plan.pendingRequestId,
          expectedPolicyRevision: services.goalDomain.currentRevision(),
        })
      ).toThrow('new joint approval');
    }
    if (mode === 'refused-dispatch') {
      expect(taskExecute).toHaveBeenCalledTimes(1);
      expect(policyEvaluation.mock.results).toContainEqual(
        expect.objectContaining({
          type: 'return',
          value: expect.objectContaining({ kernel: expect.objectContaining({ effect: 'deny' }) }),
        })
      );
      expect(ended.status).toBe('failed');
      const nativeResult = await taskExecute.mock.results[0]!.value;
      expect(nativeResult.isError).toBe(true);
      expect
        .soft(JSON.parse(nativeResult.content[0].text))
        .toMatchObject({ code: 'task_admission_failed' });
    }
    if (mode === 'recovery-required') {
      expect(startWorker).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(requests.at(-1)!.input)).toContain('recovery_required');
    }
    if (mode === 'invalid-call') {
      expect(taskExecute).not.toHaveBeenCalled();
      expect(policyEvaluation).not.toHaveBeenCalled();
      expect(JSON.stringify(requests.at(-1)!.input)).toContain(
        'The Tool arguments do not match the required schema.'
      );
    }
    if (mode === 'model-turns' || mode === 'tool-calls') {
      expect(ended.status).toBe('failed');
      expect(ended.error?.message).toBe(
        `Coordinator Turn did not finish: limit_reached (${mode === 'model-turns' ? 'model_turns' : 'tool_calls'}).`
      );
    }
    if (deadline) {
      expect(ended.status).toBe('failed');
      const sealed = new FsStore({ dataRoot: f.dataRoot }).getTurnById(ended.id);
      if (mode === 'provider-deadline')
        releaseProvider({
          id: 'late',
          object: 'response',
          output: [
            { type: 'message', content: [{ type: 'output_text', text: 'PRIVATE_LATE_PROVIDER' }] },
          ],
        });
      else
        releaseKnowledge({
          threadId: scope.threadId,
          turnId: ended.id,
          answer: 'PRIVATE_LATE_KNOWLEDGE',
          citations: [],
          uncertainty: null,
        });
      await vi.advanceTimersByTimeAsync(0);
      expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(ended.id)).toEqual(sealed);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect
        .soft(ended.error?.message)
        .toBe('Coordinator Turn did not finish: limit_reached (deadline).');
    }
    if (
      [
        'refused-dispatch',
        'recovery-required',
        'invalid-call',
        'unresolved-knowledge',
        'publication-retry',
      ].includes(mode)
    ) {
      const reopened = new FsStore({ dataRoot: f.dataRoot });
      const invoke = createOperationInvocation({
        coreDb,
        store: reopened,
        repositoryWorkspaceDb: (id) => openWorkspaceDb(f.dataRoot, id),
        inflightCommands,
      });
      const read = await invoke(
        'turn.read',
        { workspaceId: scope.workspaceId, threadId: scope.threadId, turnId: ended.id },
        { kind: 'public', actor: f.actor }
      );
      const items = reopened
        .getTurnById(ended.id)
        .items.filter((item) => item.type === 'tool-call');
      expect(read).toMatchObject({ id: ended.id, items: expect.arrayContaining(items) });
      const expectedCalls = scripts
        .slice(0, mode === 'unresolved-knowledge' ? 1 : scripts.length)
        .flatMap((calls, index) =>
          calls.map((call, ordinal) => ({ ...call, callId: `current-${index}-${ordinal}` }))
        );
      expect(items.map((item) => item.tool)).toEqual(
        expectedCalls.map((call) => call.name.replaceAll('_', '.'))
      );
      for (const [index, item] of items.entries()) {
        expect(item.arguments).toEqual(JSON.parse(JSON.stringify(expectedCalls[index]!.args)));
        expect(item.causationId).toBe(expectedCalls[index]!.callId);
      }
      expect(
        reopened
          .listThreadItems(scope.workspaceId, scope.threadId)
          .filter((item) => item.type === 'tool-call' && item.causationId === 'previous-goal-read')
          .map((item) => item.id)
      ).toEqual(historicalIds);
      expect(items.some((item) => item.causationId === 'previous-goal-read')).toBe(false);
      const refused = items.find((item) => item.tool === 'goal.task.dispatch');
      if (refused) {
        expect(refused.status).toBe('failed');
        if (mode !== 'invalid-call') {
          const nativeResult = await taskExecute.mock.results[0]!.value;
          expect(refused.result).toBe(JSON.stringify(nativeResult.content));
        }
        const evidence = JSON.stringify({ result: refused.result, error: refused.error });
        expect(evidence).toContain(
          mode === 'recovery-required'
            ? 'recovery_required'
            : mode === 'invalid-call'
              ? 'The Tool arguments do not match the required schema.'
              : 'task_admission_failed'
        );
      }
      if (mode === 'publication-retry')
        expect(items[0]!.result).toContain('goal_domain_publication_failed');
      if (mode === 'unresolved-knowledge')
        expect(items).toEqual([
          expect.objectContaining({ tool: 'knowledge.ask', result: null, error: null }),
        ]);
    }
  } finally {
    fileFailure?.mockRestore();
    policyEvaluation.mockRestore();
    taskExecute.mockRestore();
    vi.useRealTimers();
  }
});

// Ruling Emphasis 2: actual Goal Tools reuse operation admission and immutable Task AEP scope.
describe('credential carrier Goal Tools and Task scope acceptance', () => {
  it.each(['scope', 'active-plan-loss', 'finite-use'] as const)(
    'uses real Goal Tools, linked Task plans and current Policy (%s)',
    async (mode) => {
      const f = await fixture({
        credentialFile: true,
        ...(mode === 'finite-use' ? { uses: 2 } : {}),
      });
      const first = await f.setupMcp();
      const sibling = mode === 'scope' ? await f.setupMcp() : null;
      const interception = new PolicyInterception();
      const resolve = vi.spyOn(f.fileVault!.backend(), 'resolve');
      const invoke = createOperationInvocation({
        coreDb: f.coreDb,
        store: f.store,
        repositoryWorkspaceDb: (id) => openWorkspaceDb(f.dataRoot, id),
        inflightCommands: new WeakMap(),
        policyInterception: interception,
        readRuntimePolicy: () => f.manager.current().openKitConfig.policy?.mediation,
        goalTaskPolicy: f.goalTaskPolicy,
        vaultUnlockState: f.fileVault!,
        goalServices: f.services,
      });
      const tools = createGoalTools({
        store: f.store,
        db: f.db,
        actor: f.actor,
        goalId: f.goal.goalId,
        turnId: f.coordinator.id,
        services: f.services,
        invoke,
      });
      const ids = [
        'vault.injection-plan-list',
        'vault.injection-receipt-list',
        'vault.binding-deliver',
        'vault.binding-replace',
        'vault.binding-revoke',
      ];
      expect(ids.every((id) => tools.some((tool) => tool.name === id))).toBe(true);
      const tool = tools.find((entry) => entry.name === 'vault.injection-plan-list')!;
      const execution = {
        callId: randomUUID(),
        toolOccurrence: 1,
        signal: new AbortController().signal,
      };
      const listed = await tool.execute({}, execution);
      expect(listed.isError).not.toBe(true);
      const body = JSON.parse((listed.content[0] as { text: string }).text) as {
        items: { planId: string }[];
      };
      const plans = listVaultInjectionPlans(f.coreDb);
      const own = plans.find((plan) => plan.packageSnapshotId === first.packageSnapshotId)!;
      expect(own !== undefined && body.items.some((plan) => plan.planId === own.planId)).toBe(true);
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual([]);
      expect(listVaultUseRecords(f.coreDb)).toEqual([]);
      const worker = (prepared: typeof first) => ({
        kind: 'worker' as const,
        actor: prepared.environmentPackage.scope.triggerActor,
        lineage: {
          ...prepared.environmentPackage.scope,
          packageSnapshotId: prepared.packageSnapshotId,
        },
        requestId: randomUUID(),
        bindings: { workspaceId: f.scope.workspaceId },
      });
      const read = () =>
        invoke('vault.injection-plan-list', { workspaceId: f.scope.workspaceId }, worker(first));
      const decisions = () =>
        listExportableWorkspacePermissionDecisions(f.db, f.scope.workspaceId).filter(
          (row) => row.enforcementPoint === 'vault.injection-plan-list@decide'
        );
      try {
        if (mode === 'scope') {
          const other = plans.find(
            (plan) => plan.packageSnapshotId === sibling!.packageSnapshotId
          )!;
          expect(
            other !== undefined && body.items.some((plan) => plan.planId === other.planId)
          ).toBe(true);
          const ownRead = await read();
          expect(ownRead.items.some((plan) => plan.planId === own.planId)).toBe(true);
          expect(ownRead.items.some((plan) => plan.planId === other.planId)).toBe(false);
          const siblingRead = await invoke(
            'vault.injection-plan-list',
            { workspaceId: f.scope.workspaceId },
            worker(sibling!)
          );
          expect(siblingRead.items.some((plan) => plan.planId === own.planId)).toBe(false);
          expect(siblingRead.items.some((plan) => plan.planId === other.planId)).toBe(true);
          const outside = (
            await executeGoalOperation(
              'goal.create',
              {
                workspaceId: f.scope.workspaceId,
                requestId: randomUUID(),
                intent: 'Separate Goal',
              },
              { actor: f.actor },
              f.store,
              f.db,
              f.services
            )
          ).goal!;
          const outsideScope = {
            workspaceId: f.scope.workspaceId,
            threadId: outside.threadId,
            goalId: outside.goalId,
          };
          const outsideCardView = await executeGoalOperation(
            'goal.card.create',
            {
              ...outsideScope,
              requestId: randomUUID(),
              description: 'Separate work',
              priority: 1,
            },
            { actor: f.actor },
            f.store,
            f.db,
            f.services
          );
          const card = outsideCardView.cards[0]!;
          const outsideCoordinator = await f.store.createTurn(
            f.scope.workspaceId,
            outside.threadId,
            'Plan separate Goal',
            { kind: 'user', id: f.actor.userId },
            null,
            { executorKind: 'coordinator', agentId: 'goal-coordinator' }
          );
          const outsideProposal = await executeGoalOperation(
            'goal.plan.propose',
            {
              ...outsideScope,
              requestId: randomUUID(),
              expectedRevision: outsideCardView.goal!.changeRevision,
              commitment: {
                intentBasis: { revision: 0, intent: outside.intent },
                cards: [
                  {
                    cardId: card.cardId,
                    revision: card.revision,
                    description: card.description,
                    priority: card.priority,
                  },
                ],
                permittedAdjustments: 'Inspect only separate work',
                completionEvidence: ['Separate result'],
                boundaries: 'Separate Goal',
              },
              goalDomain: {
                id: 'separate-inspection-domain',
                scope: {
                  subjects: [{ kind: 'agent', id: f.agentId }],
                  actions: ['vault.admin'],
                  resources: [
                    {
                      kind: 'container',
                      container: {
                        owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
                        kind: 'workspace',
                        id: f.scope.workspaceId,
                      },
                    },
                  ],
                },
                lifetime: {
                  anchor: {
                    owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
                    kind: 'goal',
                    id: outside.goalId,
                  },
                },
              },
            },
            { actor: f.actor, coordinatorTurnId: outsideCoordinator.id },
            f.store,
            f.db,
            f.services
          );
          const outsideTurn = outsideCoordinator;
          const outsideApproval = {
            ...outsideScope,
            pendingRequestId: outsideProposal.versions[0]!.pendingRequestId,
            decision: 'granted' as const,
            requestId: randomUUID(),
          };
          await executeGoalOperation(
            'goal.plan.approve',
            outsideApproval,
            { actor: f.actor },
            f.store,
            f.db,
            f.services
          );
          await executeGoalOperation(
            'goal.plan.approve',
            { ...outsideApproval, requestId: randomUUID() },
            { actor: f.actor, coordinatorTurnId: outsideTurn.id },
            f.store,
            f.db,
            f.services
          );
          expect(readGoalView(f.store, f.db, outside.goalId).goal!.activePlanVersionId).toBe(
            outsideProposal.versions[0]!.planVersionId
          );
          const outsideTools = createGoalTools({
            store: f.store,
            db: f.db,
            actor: f.actor,
            goalId: outside.goalId,
            turnId: outsideTurn.id,
            services: f.services,
            invoke,
          });
          const outsideRead = await outsideTools
            .find((entry) => entry.name === ids[0])!
            .execute({}, execution);
          // An active Plan on this other Goal sees only its own linked Task plans.
          expect(outsideRead.isError).not.toBe(true);
          expect(JSON.parse((outsideRead.content[0] as { text: string }).text).items).toEqual([]);
          expect(
            listVaultInjectionPlans(f.coreDb).find((plan) => plan.planId === own.planId)?.status
          ).toBe(own.status);
        } else if (mode === 'finite-use') {
          const statement = { id: f.domain!.id, digest: policyDigest(f.domain) };
          expect(readPolicyStatementUseCount(f.db, statement)).toBe(0);
          expect((await read()).items.some((plan) => plan.planId === own.planId)).toBe(true);
          expect(readPolicyStatementUseCount(f.db, statement)).toBe(1);
          const receipts = await invoke(
            'vault.injection-receipt-list',
            { workspaceId: f.scope.workspaceId },
            worker(first)
          );
          expect(receipts.items).toEqual([]);
          expect(readPolicyStatementUseCount(f.db, statement)).toBe(2);
          await expect(read()).rejects.toBeDefined();
          expect(readPolicyStatementUseCount(f.db, statement)).toBe(2);
        } else {
          const before = readGoalView(f.store, f.db, f.goal.goalId);
          const proposed = await executeGoalOperation(
            'goal.plan.propose',
            {
              ...f.scope,
              requestId: randomUUID(),
              expectedRevision: before.goal!.changeRevision,
              commitment: f.plan.commitment,
              goalDomain: {
                id: 'successor-inspection-domain',
                scope: f.domain!.scope,
                lifetime: {
                  anchor: {
                    owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
                    kind: 'goal',
                    id: f.goal.goalId,
                  },
                },
              },
            },
            f.coordinatorContext,
            f.store,
            f.db,
            f.services
          );
          // A proposal alone does not revoke the active Plan.
          expect((await read()).items.some((plan) => plan.planId === own.planId)).toBe(true);
          const successor = proposed.versions.at(-1)!;
          const approval = {
            ...f.scope,
            pendingRequestId: successor.pendingRequestId,
            decision: 'granted' as const,
            requestId: randomUUID(),
          };
          await executeGoalOperation(
            'goal.plan.approve',
            approval,
            { actor: f.actor },
            f.store,
            f.db,
            f.services
          );
          await executeGoalOperation(
            'goal.plan.approve',
            { ...approval, requestId: randomUUID() },
            f.coordinatorContext,
            f.store,
            f.db,
            f.services
          );
          expect(readGoalView(f.store, f.db, f.goal.goalId).goal!.activePlanVersionId).toBe(
            successor.planVersionId
          );
          expect(successor.planVersionId === before.goal!.activePlanVersionId).toBe(false);
          await expect(read()).rejects.toBeDefined();
          const after = await tool.execute({}, execution);
          expect(after.isError).not.toBe(true);
          expect(JSON.parse((after.content[0] as { text: string }).text).items).toEqual([]);
        }
        const final = decisions().find(
          (row) => row.mediation?.role === 'final' && row.result === 'allow'
        );
        expect(final?.action).toBe('vault.admin');
        expect(
          listWorkspaceAuditEvents(f.db, f.scope.workspaceId).some(
            (event) => event.id === final?.auditEventId
          )
        ).toBe(true);
        expect(resolve).not.toHaveBeenCalled();
        expect(listVaultUseRecords(f.coreDb)).toEqual([]);
        expect(
          [f.fileMaterial].some((value) =>
            JSON.stringify([
              listed,
              decisions(),
              listWorkspaceAuditEvents(f.db, f.scope.workspaceId),
            ]).includes(value)
          )
        ).toBe(false);
      } finally {
        resolve.mockRestore();
      }
    }
  );
});
