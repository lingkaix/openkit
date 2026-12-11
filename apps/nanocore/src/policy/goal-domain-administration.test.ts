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
import { evaluateAccess } from '@openkit/policy-kernel';
import {
  allocateEntityId,
  deriveEntityId,
  PolicyPermissionV1Schema,
  PROTOCOL_VERSION,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { FsStore } from '../lib/store.js';
import { executeGoalOperation, readGoalView } from '../runtime/goal-owner.js';
import { readGoalTaskPolicyContext } from '../runtime/goal-task-policy-context.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { readPendingRequest } from '../runtime/pending-requests.js';
import { recordTaskTerminalFact } from '../runtime/task-terminal-fact.js';
import { upsertWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import type { SchedulerExecutionLineage } from '../scheduler-records.js';
import { applyControlAdmission } from '../storage/control-store-admission.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceDbAtRoot,
  type WorkspaceDb,
} from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { loadWorkspaceFileRecords } from '../storage/workspace-file-records.js';
import {
  heldServerPermissionAck,
  releaseCommit,
} from '../test-support/control-native-transport.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { withHumanMcpApproval } from '../test-support/mcp-tool-policy.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createGoalDomainPolicyService } from './goal-domains.js';
import { createGoalTaskPolicyService } from './goal-task-policy.js';
import { PolicyInterception } from './interception.js';
import {
  listServerPermissionDecisions,
  readPolicyStatementUseCount,
} from './permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT, selectHumanToolConditions } from './statements.js';
import { evaluatePolicyKernel } from './workspace-access.js';

/** Rebuilds a stopped private fixture through native history admission, without claiming a live Worker outcome. */
async function retainCompletedTaskFixture(
  store: FsStore,
  db: WorkspaceDb,
  turnId: string,
  closeSession = true
): Promise<void> {
  await shutdownControlStoreWorkerClient();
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

// Keep the actual native owner; hold only this family's exact acknowledged reply on Main.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const cleanups: (() => void)[] = [];
afterEach(async () => {
  releaseCommit();
  vi.restoreAllMocks();
  await shutdownControlStoreWorkerClient();
  for (const close of cleanups.splice(0)) await close();
});

type Permission = ReturnType<typeof PolicyPermissionV1Schema.parse>;
/** The agreed native seam is optional only so baseline collection can prove its absence. */
type Administer = (input: {
  workspaceDb: WorkspaceDb;
  goalId: string;
  coordinatorTurnId: string;
  taskLineage: SchedulerExecutionLineage;
  expectedPolicyRevision: string;
  grant: {
    id: string;
    effect: 'allow' | 'prohibit';
    scope: Permission['scope'];
    lifetime: Permission['lifetime'];
    rationale: string;
  };
}) => Promise<{ statement: Permission; policyRevision: string }>;

/** Real joint approval, linked Task and prepared scheduler package; no backend execution is claimed. */
async function fixture(options: { readonly extendedDomain?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'goal-domain-admin-'));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const actor = { kind: 'local' as const, userId };
  const store = new FsStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Bounded Goal administration');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const db = openWorkspaceDb(root, workspace.id);
  cleanups.push(() => {
    db.sqlite.close();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'config'), { recursive: true });
  const path = join(root, 'config/server.jsonc');
  writeFileSync(path, JSON.stringify({ schemaVersion: 1 }));
  const manager = createRuntimeConfigManager({ dataRoot: root });
  const files = new RuntimeConfigFileService({
    dataRoot: root,
    userId,
    workspaceIds: [workspace.id],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const reload = vi.fn(async () => await manager.reload({ mode: 'safe', dryRun: false }));
  const domains = createGoalDomainPolicyService({
    coreDb,
    store,
    files,
    reload,
    currentPolicy: () => manager.current().openKitConfig.policy?.mediation,
    repositoryWorkspaceDb: () => db,
  });
  const human = { actor };
  const goal = (
    await executeGoalOperation(
      'goal.create',
      {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        intent: 'Review an issue',
      },
      human,
      store,
      db,
      { coreDb }
    )
  ).goal!;
  const scope = { workspaceId: workspace.id, threadId: goal.threadId, goalId: goal.goalId };
  const coordinatorTurn = await store.createTurn(
    workspace.id,
    goal.threadId,
    'Coordinate',
    { kind: 'user', id: userId },
    null,
    { executorKind: 'coordinator', agentId: 'goal-coordinator' }
  );
  const coordinator = { actor, coordinatorTurnId: coordinatorTurn.id };
  const cards = await executeGoalOperation(
    'goal.card.create',
    {
      ...scope,
      requestId: randomUUID(),
      description: 'Review issue',
      priority: 1,
    },
    human,
    store,
    db,
    { coreDb }
  );
  const card = cards.cards[0]!;
  const resource = {
    kind: 'mcp-tool' as const,
    workspaceId: workspace.id,
    serverId: 'issues',
    toolName: 'read',
  };
  const writeResource = { ...resource, toolName: 'write' };
  const domainExpiry = new Date(Date.now() + 3_600_000).toISOString();
  const proposed = await executeGoalOperation(
    'goal.plan.propose',
    {
      ...scope,
      requestId: randomUUID(),
      expectedRevision: cards.goal!.changeRevision,
      goalDomain: {
        id: 'issue-goal-domain',
        scope: {
          subjects: options.extendedDomain
            ? [
                { kind: 'agent', id: 'issue-worker' },
                { kind: 'agent', id: 'issue-worker-2' },
              ]
            : [{ kind: 'agent', id: 'issue-worker' }],
          actions: ['tool.use'],
          resources: options.extendedDomain ? [resource, writeResource] : [resource],
        },
        lifetime: {
          anchor: {
            owner: { kind: 'workspace', workspaceId: workspace.id },
            kind: 'goal',
            id: goal.goalId,
          },
          notAfter: domainExpiry,
        },
      },
      commitment: {
        intentBasis: { revision: 0, intent: goal.intent },
        cards: [{ cardId: card.cardId, revision: 0, description: card.description, priority: 1 }],
        permittedAdjustments: 'Refine the review',
        completionEvidence: ['Reviewed issue'],
        boundaries: 'No deployment',
      },
    },
    coordinator,
    store,
    db,
    { coreDb }
  );
  const plan = proposed.versions[0]!;
  for (const context of [human, coordinator])
    await executeGoalOperation(
      'goal.plan.approve',
      {
        ...scope,
        requestId: randomUUID(),
        pendingRequestId: plan.pendingRequestId,
        decision: 'granted',
      },
      context,
      store,
      db,
      { coreDb }
    );
  const activation = await domains.activate({
    workspaceId: workspace.id,
    requestId: plan.pendingRequestId,
    expectedPolicyRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
  });

  async function createLinkedTask(agentId: string) {
    const requestId = randomUUID();
    const thread = await store.createThread(
      workspace.id,
      'Issue review',
      deriveEntityId('th', ['task', requestId]),
      'conversation',
      { visibility: 'workspace', threadSource: 'worker' }
    );
    db.sqlite.transaction(() =>
      applyControlAdmission(
        db,
        {
          goalTaskCitation: {
            goalId: goal.goalId,
            cardId: card.cardId,
            planVersionId: plan.planVersionId,
            cardRevision: 0,
            intentRevision: 0,
            withinCurrentIntent: true,
            withinPermittedAdjustments: true,
            rationale: 'Review the issue',
          },
          threadId: thread.id,
        },
        store
      )
    )();
    // Missing typed Task resources is the real safe gap; the immutable request must remain unchanged.
    const request = createStructuredWorkerDelegationRequest({
      objective: 'Review issue',
      acceptanceCriteria: ['Review complete'],
      contextRefs: [
        { kind: 'workspace', id: workspace.id },
        { kind: 'thread', id: thread.id },
      ],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens: 12_000, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Inspect review' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect review' },
      escalationConditions: [],
      reviewContext: null,
    });
    const turnInput = serializeStructuredWorkerDelegationRequest(request);
    const agentSessionId = allocateEntityId('as');
    const fixtureSessionStartedAt247 = new Date().toISOString();
    await store.createAgentSession({
      id: agentSessionId,
      agentId,
      workspaceId: workspace.id,
      threadId: thread.id,
      status: 'busy',
      message: null,
      createdAt: fixtureSessionStartedAt247,
      updatedAt: fixtureSessionStartedAt247,
    });
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      turnInput,
      { kind: 'user', id: userId },
      null,
      {
        startedAt: fixtureSessionStartedAt247,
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
      text: turnInput,
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt!,
    });
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue_${requestId}`,
      requestId,
      triggerActor: turn.triggerActor,
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      text: turnInput,
      requestedAgentId: agentId,
    });
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId: allocateEntityId('attempt'),
      agentSessionId,
      inputRef: 'issue-package',
      bindingRef: `issue-binding:${requestId}`,
      sessionCompatibilityKey: 'issue-review',
      now: () => new Date().toISOString(),
    });
    await upsertWorkerCheckpoint(db, {
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      requestId,
      requestInputHash: commandInputHash({ input: turnInput }),
      stage: 'running_worker',
      iteration: 0,
      workerSessionId: agentSessionId,
      contextDigest: commandInputHash(request),
    });
    const taskLineage: SchedulerExecutionLineage = {
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      agentSessionId,
      packageSnapshotId: 'issue-package',
    };
    return { thread, turn, taskLineage };
  }
  const { thread, turn, taskLineage } = await createLinkedTask('issue-worker');
  const subject = {
    principal: { kind: 'agent' as const, id: 'issue-worker' },
    onBehalfOf: null,
    actor: { kind: 'agent' as const, id: 'issue-worker', responsibleUserId: userId },
    process: { workspaceId: workspace.id, threadId: thread.id, turnId: turn.id },
    credentialKind: 'worker-package' as const,
    responsibleHumanId: userId,
  };
  const tasks = createGoalTaskPolicyService({ coreDb, store, domains });
  const effect = {
    workspaceDb: db,
    lineage: taskLineage,
    subject,
    operation: 'tool.use',
    resource,
    humanKernel: evaluatePolicyKernel({
      facts: {
        userId: userId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId: workspace.id, active: true, membership: 'member' },
      operation: 'tool.use',
      mutating: false,
    }),
  };
  const grant: Parameters<Administer>[0]['grant'] = {
    id: 'issue-task-extension',
    effect: 'allow',
    scope: { subjects: [subject.principal], actions: ['tool.use'], resources: [resource] },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId: workspace.id },
        kind: 'thread',
        id: thread.id,
      },
      notAfter: new Date(Date.now() + 1_800_000).toISOString(),
    },
    rationale: 'Allow the assigned Worker to read this issue for its review',
  };
  const input: Parameters<Administer>[0] = {
    workspaceDb: db,
    goalId: goal.goalId,
    coordinatorTurnId: coordinatorTurn.id,
    taskLineage,
    expectedPolicyRevision: activation.policyRevision,
    grant,
  };
  const context = () => readGoalTaskPolicyContext({ coreDb, store, db, lineage: taskLineage });
  function administer(changes: Partial<Parameters<Administer>[0]> = {}) {
    const callable = (domains as typeof domains & { administer?: Administer }).administer;
    expect(
      callable,
      'GoalDomainPolicyService must expose the native bounded administer writer'
    ).toBeTypeOf('function');
    return callable!({ ...input, ...changes });
  }
  function pipeline() {
    const evaluation = tasks.evaluateTask(effect)!;
    return {
      workspaceDb: db,
      document: manager.current().openKitConfig.policy!.mediation!,
      proposal: {
        operation: 'mcp.call-tool' as const,
        workspaceId: workspace.id,
        resource: {
          kind: 'mcp-tool' as const,
          workspaceId: workspace.id,
          serverId: 'issues',
          toolName: 'read',
        },
        inputReferences: {
          argumentsDigest: policyDigest({ issue: 1 }),
          schemaDigest: null,
          packageSnapshotId: 'issue-package',
          catalogRevision: 'issue-catalog',
        },
        inputAttributes: {},
        capabilityCallId: allocateEntityId('cap'),
        subject,
      },
      resourceSummary: { serverId: 'issues', toolName: 'read' },
      contextSummary: {
        packageSnapshotId: 'issue-package',
        catalogRevision: 'issue-catalog',
      },
      authorizationRevision: evaluation.authorizationRevision,
      authorizationUses: evaluation.authorizationUses,
      authorCurrent: () => domains.read(scope) !== null,
      anchorCurrent: () =>
        domains.read(scope) !== null && store.getTurnById(turn.id).status === 'running',
      participantAuthorized: () => false,
      stillCurrent: () =>
        tasks.evaluateTask(effect)?.authorizationRevision === evaluation.authorizationRevision,
      finalKernel: () => tasks.evaluateTask(effect)!,
    };
  }
  return {
    coreDb,
    db,
    store,
    manager,
    files,
    path,
    reload,
    domains,
    tasks,
    effect,
    grant,
    input,
    scope,
    plan,
    context,
    activation,
    actor,
    coordinatorTurn,
    turn,
    createLinkedTask,
    administer,
    pipeline,
    domainExpiry,
  };
}

/** A real Kernel prohibition supplies an independent mandatory human-deny decision. */
function prohibitedHumanKernel() {
  return evaluateAccess(
    {
      elements: [
        { id: 'human', kind: 'user' },
        { id: 'ua', kind: 'userAttribute' },
        { id: 'tool', kind: 'object' },
        { id: 'oa', kind: 'objectAttribute' },
        { id: 'pc', kind: 'policyClass' },
      ],
      assignments: [
        { child: 'human', parent: 'ua' },
        { child: 'ua', parent: 'pc' },
        { child: 'tool', parent: 'oa' },
        { child: 'oa', parent: 'pc' },
      ],
      operations: [{ id: 'tool.use', accessRights: ['tool-use'] }],
      associations: [
        {
          id: 'human-tool',
          userAttribute: 'ua',
          targetAttribute: 'oa',
          accessRights: ['tool-use'],
        },
      ],
      prohibitions: [
        {
          id: 'human-prohibition',
          kind: 'user',
          subject: 'human',
          accessRights: ['tool-use'],
          range: { type: 'disjunctive', include: ['oa'] },
        },
      ],
    },
    { user: 'human', operation: 'tool.use', target: 'tool' }
  );
}

describe('bounded native Goal-domain administration', () => {
  it('establishes completed real approval and exact Task lineage before testing the writer', async () => {
    const f = await fixture();
    expect(readPendingRequest(f.db.sqlite, f.plan.pendingRequestId)).toMatchObject({
      state: 'resolved',
      resolution: 'granted',
      claim: 'finished',
      disposition: 'approved-executed',
      decidingActorContext: f.actor,
    });
    expect(f.domains.read(f.scope)).toEqual(f.activation.statement);
    expect(f.context()).toMatchObject({
      goalId: f.scope.goalId,
      agentId: 'issue-worker',
      resources: [],
      turnId: f.turn.id,
      taskThreadId: f.turn.threadId,
      responsibleUserId: f.actor.userId,
    });
    expect(f.coordinatorTurn.id).not.toBe(f.input.taskLineage.turnId);
    expect(f.store.getTurnById(f.coordinatorTurn.id).status).toBe('running');
    expect(f.store.getTurnExecutor(f.coordinatorTurn.id)).toBe('coordinator');
    const missing = f.tasks.evaluateTask(f.effect)!;
    expect(missing.inGoalEnvelope).toBe(true);
    expect(missing.kernel.effect).toBe('deny');
    expect(missing.kernel.reasons[0]?.code).toBe('missing-privilege');
  });

  it.each(['coordinator-closed', 'task-cancelled'] as const)(
    'refuses %s through its native owner while Policy evidence ACK is held',
    async (change) => {
      const f = await fixture();
      const original = readFileSync(f.path, 'utf8');
      const writes = vi.spyOn(f.files, 'updateFile');
      const reloads = f.reload.mock.calls.length;
      const before = listServerPermissionDecisions(f.coreDb);
      let pending: Promise<unknown> | undefined;
      try {
        const held = await heldServerPermissionAck(
          { kind: 'goal-admin', coordinatorTurnId: f.coordinatorTurn.id },
          () => (pending = Promise.resolve().then(() => f.administer()))
        );
        expect(readFileSync(f.path, 'utf8')).toBe(original);
        expect(writes).not.toHaveBeenCalled();
        const evidence = listServerPermissionDecisions(f.coreDb);
        expect(evidence).toHaveLength(before.length + 1);
        // The ACK is retained on Main, so the same Worker can execute this real authority mutation.
        if (change === 'coordinator-closed') {
          await f.store.updateTurn(f.coordinatorTurn.id, {
            status: 'completed',
            completedAt: new Date().toISOString(),
          });
        } else {
          const card = readGoalView(f.store, f.db, f.scope.goalId).cards[0]!;
          await executeGoalOperation(
            'goal.card.cancel',
            {
              ...f.scope,
              requestId: randomUUID(),
              cardId: card.cardId,
              expectedRevision: card.revision,
              reason: 'Cancel the selected Task during Policy publication',
            },
            { actor: f.actor },
            f.store,
            f.db,
            { coreDb: f.coreDb }
          );
        }
        releaseCommit();
        if (change === 'coordinator-closed')
          await expect(held.result).rejects.toMatchObject({ code: 'coordinator_authority_denied' });
        else
          await expect(held.result).rejects.toThrow(
            'Goal Task Policy context requires current exact owner facts.'
          );
        expect(readFileSync(f.path, 'utf8')).toBe(original);
        expect(writes).not.toHaveBeenCalled();
        expect(f.reload).toHaveBeenCalledTimes(reloads);
        expect(listServerPermissionDecisions(f.coreDb)).toEqual(evidence);
      } finally {
        releaseCommit();
        if (pending) await Promise.allSettled([pending]);
        writes.mockRestore();
      }
    }
  );

  it('refuses a candidate expiring at the held Policy ACK boundary while root, Coordinator, Task and Policy stay current', async () => {
    const f = await fixture();
    const original = readFileSync(f.path, 'utf8');
    const originalPolicy = structuredClone(f.manager.current().openKitConfig.policy!.mediation!);
    const context = f.context();
    const coordinator = f.store.getTurnById(f.coordinatorTurn.id);
    const task = f.store.getTurnById(f.turn.id);
    const candidateExpiry = Date.parse(f.grant.lifetime.notAfter!);
    expect(Date.now()).toBeLessThan(candidateExpiry);
    expect(candidateExpiry).toBeLessThan(Date.parse(f.domainExpiry));
    expect(context).not.toBeNull();
    expect(coordinator.status).toBe('running');
    expect(f.store.getTurnExecutor(coordinator.id)).toBe('coordinator');
    expect(policyDigest(originalPolicy)).toBe(f.input.expectedPolicyRevision);
    const writes = vi.spyOn(f.files, 'updateFile');
    const clock = vi.spyOn(Date, 'now');
    const reloads = f.reload.mock.calls.length;
    const before = listServerPermissionDecisions(f.coreDb);
    const beforeAudit = listServerAuditEvents(f.coreDb);
    let pending: Promise<unknown> | undefined;
    try {
      const held = await heldServerPermissionAck(
        { kind: 'goal-admin', coordinatorTurnId: f.coordinatorTurn.id },
        () => (pending = Promise.resolve().then(() => f.administer()))
      );
      expect(held.completed()).toBe(false);
      expect(readFileSync(f.path, 'utf8')).toBe(original);
      expect(writes).not.toHaveBeenCalled();
      expect(f.reload).toHaveBeenCalledTimes(reloads);
      const evidence = listServerPermissionDecisions(f.coreDb);
      const audits = listServerAuditEvents(f.coreDb);
      expect(evidence).toHaveLength(before.length + 1);
      expect(audits).toHaveLength(beforeAudit.length + 1);
      const decision = evidence.find(
        (row) => !before.some((previous) => previous.decisionId === row.decisionId)
      )!;
      expect(decision).toMatchObject({
        result: 'allow',
        action: 'workspace.configure',
        contextSummary: {
          cause: 'goal-domain.administer',
          turnId: f.coordinatorTurn.id,
          goalId: f.scope.goalId,
        },
      });
      expect(audits.filter((event) => event.permissionDecisionId === decision.decisionId)).toEqual([
        expect.objectContaining({ id: decision.auditEventId }),
      ]);
      // No timers or native clocks change. Only Main's candidate-lifetime read crosses equality.
      clock.mockReturnValue(candidateExpiry);
      expect(Date.now()).toBe(Date.parse(f.grant.lifetime.notAfter!));
      expect(f.domains.read(f.scope)).toEqual(f.activation.statement);
      expect(f.context()).toEqual(context);
      expect(f.store.getTurnById(f.coordinatorTurn.id)).toEqual(coordinator);
      expect(f.store.getTurnById(f.turn.id)).toEqual(task);
      expect(f.manager.current().openKitConfig.policy!.mediation).toEqual(originalPolicy);
      expect(policyDigest(f.manager.current().openKitConfig.policy!.mediation!)).toBe(
        f.input.expectedPolicyRevision
      );
      releaseCommit();
      await expect(held.result).rejects.toThrow(
        'Goal permission exceeds its current delegation, Task identity or lifetime.'
      );
      expect(readFileSync(f.path, 'utf8')).toBe(original);
      expect(writes).not.toHaveBeenCalled();
      expect(f.reload).toHaveBeenCalledTimes(reloads);
      expect(f.manager.current().openKitConfig.policy!.mediation).toEqual(originalPolicy);
      expect(listServerPermissionDecisions(f.coreDb)).toEqual(evidence);
      expect(listServerAuditEvents(f.coreDb)).toEqual(audits);
    } finally {
      releaseCommit();
      if (pending) await Promise.allSettled([pending]);
      clock.mockRestore();
      writes.mockRestore();
    }
  });

  it('publishes one agent-authored delegated allow through native CAS, reload, decision and Audit', async () => {
    const f = await fixture();
    const before = f.tasks.evaluateTask(f.effect)!;
    const writes = vi.spyOn(f.files, 'updateFile');
    const decisionCount = listServerPermissionDecisions(f.coreDb).length;
    const result = await f.administer();
    expect(result.statement).toMatchObject({
      id: f.grant.id,
      kind: 'permission',
      state: 'active',
      effect: 'allow',
      grant: { kind: 'ordinary' },
      author: { kind: 'agent', id: 'goal-coordinator' },
      authority: {
        kind: 'delegation',
        statement: { id: f.activation.statement.id, digest: policyDigest(f.activation.statement) },
      },
      scope: f.grant.scope,
      lifetime: f.grant.lifetime,
    });
    expect(PolicyPermissionV1Schema.parse(result.statement)).toEqual(result.statement);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls[0]?.[0]).toMatchObject({
      id: 'server.jsonc',
      expectedRevision: expect.any(String),
    });
    expect(f.reload).toHaveBeenCalledTimes(2);
    const current = f.manager.current().openKitConfig.policy!.mediation!;
    expect(result.policyRevision).toBe(policyDigest(current));
    expect(current.statements).toContainEqual(result.statement);
    expect(current.statements).toContainEqual(f.activation.statement);
    const decisions = listServerPermissionDecisions(f.coreDb);
    expect(decisions).toHaveLength(decisionCount + 1);
    expect(decisions.at(-1)).toMatchObject({
      result: 'allow',
      contextSummary: { operation: 'policy.write' },
      mediation: {
        subject: {
          principal: { kind: 'agent', id: 'goal-coordinator' },
          responsibleHumanId: f.actor.userId,
        },
        kernel: { effect: 'allow' },
      },
    });
    expect(
      listServerAuditEvents(f.coreDb).find(
        (event) => event.permissionDecisionId === decisions.at(-1)!.decisionId
      )
    ).toMatchObject({
      actor: { kind: 'agent', id: 'goal-coordinator', responsibleUserId: f.actor.userId },
    });
    const after = f.tasks.evaluateTask(f.effect)!;
    expect(after.kernel.effect).toBe('allow');
    expect(after.authorizationRevision).not.toBe(before.authorizationRevision);
    expect(after.kernel.trace.matchedAssociations).toContain('goal-envelope');
    expect(f.context()!.resources).toEqual([]);
    expect(() => f.administer()).toThrow(/revision|stale/i);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('publishes and enforces a Coordinator prohibition inside the Goal envelope', async () => {
    const f = await fixture();
    const allowance = await f.administer();
    const before = f.tasks.evaluateTask(f.effect)!;
    expect(before.kernel.effect).toBe('allow');
    expect(before.kernel.trace.matchedAssociations).toEqual(
      expect.arrayContaining(['goal-envelope', 'goal-task'])
    );
    const decisionsBefore = listServerPermissionDecisions(f.coreDb).length;
    const auditsBefore = listServerAuditEvents(f.coreDb).length;
    const result = await f.administer({
      expectedPolicyRevision: allowance.policyRevision,
      grant: {
        ...f.grant,
        id: 'issue-task-prohibition',
        effect: 'prohibit',
        rationale: 'Stop this Worker reading the issue inside the approved Goal',
      },
    });
    expect(result.statement).toMatchObject({
      id: 'issue-task-prohibition',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'agent', id: 'goal-coordinator' },
      authority: {
        kind: 'delegation',
        statement: { id: f.activation.statement.id, digest: policyDigest(f.activation.statement) },
      },
      scope: f.grant.scope,
      lifetime: f.grant.lifetime,
    });
    const current = f.manager.current().openKitConfig.policy!.mediation!;
    expect(result.policyRevision).toBe(policyDigest(current));
    expect(listServerPermissionDecisions(f.coreDb)).toHaveLength(decisionsBefore + 1);
    expect(listServerAuditEvents(f.coreDb)).toHaveLength(auditsBefore + 1);
    expect(current.statements).toContainEqual(result.statement);
    expect(current.statements).toContainEqual(f.activation.statement);
    const after = f.tasks.evaluateTask(f.effect)!;
    expect(after.kernel.effect).toBe('deny');
    expect(after.kernel.reasons).toEqual([
      { code: 'restriction', prohibitionId: result.statement.id },
    ]);
    expect(after.kernel.trace.matchedProhibitions).toContain(result.statement.id);
    expect(after.escalation).toBeUndefined();
    expect(after.authorizationRevision).not.toBe(before.authorizationRevision);
  });

  it('refuses to overwrite a prohibition across narrowing, Worker, lifetime or allow', async () => {
    const f = await fixture({ extendedDomain: true });
    const secondTask = await f.createLinkedTask('issue-worker-2');
    const decisionsBefore = listServerPermissionDecisions(f.coreDb).length;
    const auditsBefore = listServerAuditEvents(f.coreDb).length;
    const overwriteScope = {
      ...f.grant.scope,
      resources: [f.effect.resource, { ...f.effect.resource, toolName: 'write' }],
    };
    const baseGrant: Parameters<Administer>[0]['grant'] = {
      ...f.grant,
      id: 'issue-task-overwrite-prohibition',
      effect: 'prohibit',
      scope: overwriteScope,
      rationale: 'Stop this Worker using the issue tools inside the approved Goal',
    };
    const allowance = await f.administer();
    const prohibition = await f.administer({
      expectedPolicyRevision: allowance.policyRevision,
      grant: baseGrant,
    });
    expect(listServerPermissionDecisions(f.coreDb)).toHaveLength(decisionsBefore + 2);
    expect(listServerAuditEvents(f.coreDb)).toHaveLength(auditsBefore + 2);
    const original = readFileSync(f.path, 'utf8');
    const originalDenial = () => {
      const evaluation = f.tasks.evaluateTask(f.effect)!;
      expect(evaluation.kernel.effect).toBe('deny');
      expect(evaluation.kernel.reasons).toEqual([
        { code: 'restriction', prohibitionId: prohibition.statement.id },
      ]);
    };
    originalDenial();
    const writes = vi.spyOn(f.files, 'updateFile');
    const reloads = f.reload.mock.calls.length;
    const variants: Array<[string, Partial<Parameters<Administer>[0]>]> = [
      [
        'narrower scope',
        {
          expectedPolicyRevision: prohibition.policyRevision,
          grant: {
            ...baseGrant,
            scope: { ...baseGrant.scope, resources: [f.effect.resource] },
          },
        },
      ],
      [
        'other Worker',
        {
          expectedPolicyRevision: prohibition.policyRevision,
          taskLineage: secondTask.taskLineage,
          grant: {
            ...baseGrant,
            scope: {
              ...baseGrant.scope,
              subjects: [{ kind: 'agent', id: 'issue-worker-2' }],
            },
          },
        },
      ],
      [
        'shorter lifetime anchor',
        {
          expectedPolicyRevision: prohibition.policyRevision,
          grant: {
            ...baseGrant,
            lifetime: {
              ...baseGrant.lifetime,
              anchor: {
                owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
                kind: 'turn',
                id: f.turn.id,
              },
            },
          },
        },
      ],
      [
        'allow overwrite',
        {
          expectedPolicyRevision: prohibition.policyRevision,
          grant: { ...baseGrant, effect: 'allow' },
        },
      ],
      [
        'other Worker over an allow',
        {
          expectedPolicyRevision: prohibition.policyRevision,
          taskLineage: secondTask.taskLineage,
          grant: {
            ...baseGrant,
            id: allowance.statement.id,
            scope: {
              ...baseGrant.scope,
              subjects: [{ kind: 'agent', id: 'issue-worker-2' }],
              resources: [f.effect.resource],
            },
          },
        },
      ],
    ];
    for (const [, variant] of variants) {
      expect(() => f.administer(variant)).toThrow(
        'Goal permission exceeds its current delegation, Task identity or lifetime.'
      );
      expect(readFileSync(f.path, 'utf8')).toBe(original);
      originalDenial();
      expect(listServerPermissionDecisions(f.coreDb)).toHaveLength(decisionsBefore + 2);
      expect(listServerAuditEvents(f.coreDb)).toHaveLength(auditsBefore + 2);
    }
    expect(writes).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledTimes(reloads);
  });

  it('refuses a widening prohibition with the existing refusal and keeps the envelope unchanged', async () => {
    const f = await fixture();
    const allowance = await f.administer();
    const original = readFileSync(f.path, 'utf8');
    const originalPolicy = structuredClone(f.manager.current().openKitConfig.policy!.mediation!);
    const originalRevision = policyDigest(originalPolicy);
    const before = f.tasks.evaluateTask(f.effect)!;
    expect(before.kernel.effect).toBe('allow');
    const writes = vi.spyOn(f.files, 'updateFile');
    const reloads = f.reload.mock.calls.length;
    const decisionsBefore = listServerPermissionDecisions(f.coreDb).length;
    const auditsBefore = listServerAuditEvents(f.coreDb).length;
    expect(() =>
      f.administer({
        expectedPolicyRevision: allowance.policyRevision,
        grant: {
          ...f.grant,
          id: 'issue-task-widening-prohibition',
          effect: 'prohibit',
          scope: { ...f.grant.scope, resources: [{ ...f.effect.resource, toolName: 'delete' }] },
        },
      })
    ).toThrow('Goal permission exceeds its current delegation, Task identity or lifetime.');
    expect(readFileSync(f.path, 'utf8')).toBe(original);
    expect(f.manager.current().openKitConfig.policy!.mediation).toEqual(originalPolicy);
    expect(policyDigest(f.manager.current().openKitConfig.policy!.mediation!)).toBe(
      originalRevision
    );
    expect(f.domains.read(f.scope)).toEqual(f.activation.statement);
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('allow');
    expect(listServerPermissionDecisions(f.coreDb)).toHaveLength(decisionsBefore);
    expect(listServerAuditEvents(f.coreDb)).toHaveLength(auditsBefore);
    expect(writes).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledTimes(reloads);
  });

  it('refuses scope, lifetime, identity and stale-revision widening before a file effect', async () => {
    const f = await fixture();
    // Check availability outside toThrow: an absent method must never pass a refusal oracle.
    expect((f.domains as typeof f.domains & { administer?: Administer }).administer).toBeTypeOf(
      'function'
    );
    const original = readFileSync(f.path, 'utf8');
    const writes = vi.spyOn(f.files, 'updateFile');
    const reloads = f.reload.mock.calls.length;
    const variants: Partial<Parameters<Administer>[0]>[] = [
      { expectedPolicyRevision: `sha256:${'0'.repeat(64)}` },
      { coordinatorTurnId: f.turn.id },
      {
        grant: {
          ...f.grant,
          scope: { ...f.grant.scope, subjects: [{ kind: 'agent', id: 'goal-coordinator' }] },
        },
      },
      {
        grant: {
          ...f.grant,
          scope: { ...f.grant.scope, resources: [{ ...f.effect.resource, toolName: 'delete' }] },
        },
      },
      { grant: { ...f.grant, scope: { ...f.grant.scope, actions: ['workspace.write'] } } },
      {
        grant: {
          ...f.grant,
          lifetime: {
            ...f.grant.lifetime,
            notAfter: new Date(Date.parse(f.domainExpiry) + 1).toISOString(),
          },
        },
      },
      {
        grant: { ...f.grant, lifetime: { ...f.grant.lifetime, notAfter: '2000-01-01T00:00:00Z' } },
      },
      {
        grant: {
          ...f.grant,
          lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
        },
      },
    ];
    for (const variant of variants) {
      expect(() => f.administer(variant)).toThrow();
      expect(readFileSync(f.path, 'utf8')).toBe(original);
    }
    expect(writes).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledTimes(reloads);
  });

  it.each([
    'ended-coordinator',
    'missing-credential',
    'disabled-human',
    'withdrawn-domain',
  ] as const)('refuses current authority loss: %s', async (reason) => {
    const f = await fixture();
    expect((f.domains as typeof f.domains & { administer?: Administer }).administer).toBeTypeOf(
      'function'
    );
    if (reason === 'ended-coordinator')
      await f.store.updateTurn(f.coordinatorTurn.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    if (reason === 'missing-credential')
      f.db.sqlite
        .prepare('UPDATE pending_requests SET deciding_actor_context_json=NULL WHERE request_id=?')
        .run(f.plan.pendingRequestId);
    if (reason === 'disabled-human')
      f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, f.actor.userId))();
    if (reason === 'withdrawn-domain') await f.domains.close(f.scope);
    const original = readFileSync(f.path, 'utf8');
    const writes = vi.spyOn(f.files, 'updateFile');
    const reloads = f.reload.mock.calls.length;
    expect(() =>
      f.administer({
        expectedPolicyRevision: policyDigest(f.manager.current().openKitConfig.policy!.mediation!),
      })
    ).toThrow();
    expect(readFileSync(f.path, 'utf8')).toBe(original);
    expect(writes).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledTimes(reloads);
  });

  it('rereads human authority after validation and preserves bytes on lost authority or CAS failure', async () => {
    const f = await fixture();
    expect((f.domains as typeof f.domains & { administer?: Administer }).administer).toBeTypeOf(
      'function'
    );
    const original = readFileSync(f.path, 'utf8');
    const write = vi.spyOn(f.files, 'updateFile').mockImplementationOnce(() => {
      throw new Error('Injected administration CAS conflict');
    });
    await expect(f.administer()).rejects.toThrow('Injected administration CAS conflict');
    expect(write).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.path, 'utf8')).toBe(original);
    write.mockRestore();
    const validate = f.files.validate.bind(f.files);
    vi.spyOn(f.files, 'validate').mockImplementationOnce((input) => {
      const validation = validate(input);
      f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, f.actor.userId))();
      return validation;
    });
    const writes = vi.spyOn(f.files, 'updateFile');
    await expect(f.administer()).rejects.toThrow();
    expect(writes).not.toHaveBeenCalled();
    expect(readFileSync(f.path, 'utf8')).toBe(original);
    expect(f.reload).toHaveBeenCalledTimes(1);
  });

  it('keeps root scope, the current human Kernel, prohibitions and a human-only gate mandatory', async () => {
    const f = await fixture();
    await f.administer();
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('allow');
    const outside = f.tasks.evaluateTask({
      ...f.effect,
      resource: { ...f.effect.resource, toolName: 'delete' },
    })!;
    expect(outside.inGoalEnvelope).toBe(false);
    expect(outside.kernel.effect).toBe('deny');
    const humanKernel = prohibitedHumanKernel();
    expect(humanKernel.effect).toBe('deny');
    expect(humanKernel.trace.matchedProhibitions).toContain('human-prohibition');
    expect(f.tasks.evaluateTask({ ...f.effect, humanKernel })!.kernel).toEqual(humanKernel);
    const approvalInput = f.pipeline();
    const document = withHumanMcpApproval(approvalInput);
    const decision = await new PolicyInterception().decide({
      ...approvalInput,
      document,
      permissions: selectHumanToolConditions({
        document,
        proposal: { ...approvalInput.proposal, ...approvalInput.proposal.resource },
        authorCurrent: approvalInput.authorCurrent,
      }),
    });
    expect(decision.result).toBe('require_approval');
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('allow');
  });

  it('accounts finite grant use once and recognizes only the same final decision with linked Audit', async () => {
    const f = await fixture();
    const result = await f.administer({
      grant: { ...f.grant, lifetime: { ...f.grant.lifetime, uses: 1 } },
    });
    const reference = { id: result.statement.id, digest: policyDigest(result.statement) };
    const evaluation = f.tasks.evaluateTask(f.effect)!;
    expect(evaluation.authorizationUses).toContainEqual({ statement: reference, limit: 1 });
    const approvalInput = f.pipeline();
    const document = withHumanMcpApproval(approvalInput);
    const pending = await new PolicyInterception().decide({
      ...approvalInput,
      document,
      permissions: selectHumanToolConditions({
        document,
        proposal: { ...approvalInput.proposal, ...approvalInput.proposal.resource },
        authorCurrent: approvalInput.authorCurrent,
      }),
    });
    expect(pending.result).toBe('require_approval');
    expect(readPolicyStatementUseCount(f.db, reference)).toBe(0);
    const decision = await new PolicyInterception().decide(f.pipeline());
    expect(decision.result).toBe('allow');
    expect(readPolicyStatementUseCount(f.db, reference)).toBe(1);
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('deny');
    const current = f.tasks.readTaskDecision({ ...f.effect, decision })!;
    expect(current.kernel.effect).toBe('allow');
    expect(current.authorizationRevision).toBe(decision.authorizationRevision);
    expect(
      f.tasks.readTaskDecision({
        ...f.effect,
        decision: { ...decision, proposalDigest: policyDigest('different-effect') },
      })!.kernel.effect
    ).toBe('deny');
    f.db.sqlite
      .prepare('DELETE FROM audit_events WHERE permission_decision_id=?')
      .run(decision.decisionId);
    expect(f.tasks.readTaskDecision({ ...f.effect, decision })!.kernel.effect).toBe('deny');
    expect(readPolicyStatementUseCount(f.db, reference)).toBe(1);
  });

  it('ends grants on expiry and domain withdrawal and refuses a closed Worker context', async () => {
    const f = await fixture();
    await f.administer({
      grant: {
        ...f.grant,
        lifetime: {
          anchor: {
            owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
            kind: 'turn',
            id: f.turn.id,
          },
          notAfter: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('allow');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('deny');
    clock.mockRestore();
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('allow');
    await f.domains.close(f.scope);
    expect(f.tasks.evaluateTask(f.effect)!.kernel.effect).toBe('deny');
    expect(f.domains.read(f.scope)).toBeNull();
    await retainCompletedTaskFixture(f.store, f.db, f.turn.id, false);
    expect(() => f.tasks.evaluateTask(f.effect)).toThrow(/current exact owner facts/);
  });
});
