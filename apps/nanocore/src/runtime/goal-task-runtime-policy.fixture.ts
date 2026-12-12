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
import { afterEach, expect, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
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
import type { FsStore } from '../lib/store.js';
import { createGoalDomainPolicyService } from '../policy/goal-domains.js';
import { createGoalTaskPolicyService } from '../policy/goal-task-policy.js';
import { PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { applyControlAdmission } from '../storage/control-store-admission.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import {
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceDbAtRoot,
  type WorkspaceDb,
} from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { loadWorkspaceFileRecords } from '../storage/workspace-file-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestMcpToolCondition } from '../test-support/mcp-tool-policy.js';
import {
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadata,
} from '../test-support/prepared-agent-environment.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { registerWorkerMcpRoutes } from '../worker-mcp-routes.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionOperation,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { executeGoalOperation } from './goal-owner.js';
import { readGoalTaskPolicyContext } from './goal-task-policy-context.js';
import { commandInputHash } from './idempotent-command.js';
import { createCoordinatorTaskTool } from './task-admission.js';
import { recordTaskTerminalFact } from './task-terminal-fact.js';
import { upsertWorkerCheckpoint } from './worker-checkpoints.js';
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
  if (original.triggerActor.kind !== 'user') throw new Error('Expected a user-triggered Task.');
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

/** Authors current Workspace restrictions through its existing configuration grammar, not native rows. */
export async function prohibitFixtureThread(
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

export const cleanup: (() => void | Promise<void>)[] = [];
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
export async function fixture(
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
      kind: 'workspace' as const,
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
    cleanup.push(() => {
      fileVault.lock();
    });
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
                  purpose: 'Read issues',
                  scope: 'session' as const,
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
      const document = manager.current().openKitConfig.policy?.mediation;
      const policy = await admitTestMcpToolCondition({
        coreDb,
        ...(document && { document }),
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
