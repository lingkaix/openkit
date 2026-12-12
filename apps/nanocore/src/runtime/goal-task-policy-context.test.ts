import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  AgentEnvironmentCredentialDeclarationSchema,
  AuthoredAgentCredentialDeclarationSchema,
  parseWorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  deriveEntityId,
  PROTOCOL_VERSION,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { afterEach, expect, it } from 'vitest';
import {
  deriveArtifactReviewFollowUpTurnId,
  deriveArtifactReviewWorkerRequestId,
  executeControlReviewCommand,
  getArtifactReview,
} from '../artifact-reviews.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  createStructuredWorkerDelegationRequest,
  type StructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { FsStore } from '../lib/store.js';
import { createGoalTaskPolicyService } from '../policy/goal-task-policy.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { stageArtifactPayload } from '../storage/artifacts/file-payload.js';
import { applyControlAdmission } from '../storage/control-store-admission.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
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
import { testGoalDomainProposal } from '../test-support/goal-domain.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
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
import { commandInputHash, runIdempotentCommand } from './idempotent-command.js';
import { mcpToolArgumentsContentDigest } from './mcp-tool-schema-snapshots.js';
import { raiseRecordedPendingRequest } from './pending-request-flow.js';
import {
  denyPendingRequest,
  freezeReadyOutcomes,
  frozenPendingOutcomeInput,
  pendingOutcomeBatchDraft,
  pendingRequestSystemActor,
  readPendingRequest,
} from './pending-requests.js';
import { recordTaskTerminalFact } from './task-terminal-fact.js';
import { upsertWorkerCheckpoint } from './worker-checkpoints.js';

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
    'artifact_reviews',
    // Retained Git/schema bytes must keep their exact native SQL selection and Proposal lineage.
    'knowledge_notebook_heads',
    'knowledge_notebook_proposals',
    'pending_requests',
    'worker_turn_checkpoints',
    'workspace_work_inputs',
    'idempotency_requests',
    'audit_events',
    // P04 membership lives in the Workspace generation; the re-import must keep the owner member.
    'workspace_members',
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
    // A fresh import owner cannot retain live Artifact cache identities from the old root.
    await new FsStore({ dataRoot }).importWorkspaceSnapshot({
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

const cleanups: (() => void)[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Retains a real Goal grant, Task link and scheduler package lineage without Worker effects. */
async function fixture(typed = true, linked = true) {
  const root = mkdtempSync(join(tmpdir(), 'goal-task-policy-'));
  let coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  let store = new FsStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Policy context');
  let db = openWorkspaceDb(root, workspace.id);
  applyScopedMigrations(db);
  cleanups.push(() => {
    db.sqlite.close();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  const actor = { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' };
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: actor.userId });
  const human = { actor };
  const goal = (
    await executeGoalOperation(
      'goal.create',
      { workspaceId: workspace.id, requestId: randomUUID(), intent: 'Read an application' },
      human,
      store,
      db
    )
  ).goal!;
  const scope = { workspaceId: workspace.id, threadId: goal.threadId, goalId: goal.goalId };
  const coordinatorTurn = await store.createTurn(
    workspace.id,
    goal.threadId,
    'Coordinate',
    {
      kind: 'user',
      id: actor.userId,
    },
    undefined,
    { executorKind: 'coordinator', agentId: 'goal-coordinator' }
  );
  const coordinator = { actor, coordinatorTurnId: coordinatorTurn.id };
  const cards = await executeGoalOperation(
    'goal.card.create',
    { ...scope, requestId: randomUUID(), description: 'Review application', priority: 1 },
    human,
    store,
    db
  );
  const card = cards.cards[0]!;
  const proposed = await executeGoalOperation(
    'goal.plan.propose',
    {
      ...scope,
      requestId: randomUUID(),
      expectedRevision: cards.goal!.changeRevision,
      goalDomain: testGoalDomainProposal(workspace.id, goal.goalId),
      commitment: {
        intentBasis: { revision: 0, intent: goal.intent },
        cards: [{ cardId: card.cardId, revision: 0, description: card.description, priority: 1 }],
        permittedAdjustments: 'Refine the review',
        completionEvidence: ['Reviewed application'],
        boundaries: 'No writes',
      },
    },
    coordinator,
    store,
    db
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
    human,
    store,
    db
  );
  await executeGoalOperation(
    'goal.plan.approve',
    { ...approval, requestId: randomUUID() },
    coordinator,
    store,
    db
  );
  const requestId = randomUUID();
  const thread = await store.createThread(
    workspace.id,
    'Review',
    deriveEntityId('th', ['task', requestId]),
    'conversation',
    {
      visibility: 'workspace',
      threadSource: 'worker',
    }
  );
  if (linked)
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
            rationale: 'Read only',
          },
          threadId: thread.id,
        },
        store
      )
    )();
  const resource = {
    kind: 'mcp-tool' as const,
    workspaceId: workspace.id,
    serverId: 'sis',
    toolName: 'application.read',
  };
  const resources: StructuredWorkerDelegationRequest['resources'] = [
    { kind: 'external', reference: 'sis/application.read', reason: 'Context only' },
    ...(typed ? [{ kind: 'policy' as const, resource, reason: 'Exact selected Tool' }] : []),
  ];
  const request = createStructuredWorkerDelegationRequest({
    objective: 'Review application',
    acceptanceCriteria: ['The review is complete'],
    contextRefs: [
      { kind: 'workspace', id: workspace.id },
      { kind: 'thread', id: thread.id },
    ],
    resources,
    expectedArtifacts: [],
    constraints: { maxContextTokens: 12_000, maxWorkerIterations: 1 },
    verification: [{ kind: 'manual', description: 'Inspect review' }],
    reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect review' },
    escalationConditions: [],
    reviewContext: null,
  });
  const turnInput = serializeStructuredWorkerDelegationRequest(request);
  const agentId = 'application-worker';
  const agentSessionId = testEntityId('as', root);
  const sessionStartedAt = new Date().toISOString();
  await store.createAgentSession({
    id: agentSessionId,
    agentId: agentId,
    workspaceId: workspace.id,
    threadId: thread.id,
    status: 'busy',
    message: null,
    createdAt: sessionStartedAt,
    updatedAt: sessionStartedAt,
  });
  const turn = await store.createTurn(
    workspace.id,
    thread.id,
    turnInput,
    { kind: 'user', id: actor.userId },
    undefined,
    {
      startedAt: sessionStartedAt,
      triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
      agentId,
      agentSessionId,
      executorKind: 'worker',
      turnId: deriveEntityId('tu', {
        command: 'task.start',
        actorId: actor.userId,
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
  const admission = await createTestQueueEntry(coreDb, {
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
  const environmentPackage = await resolveAgentEnvironmentPackage({
    captureCoverage: { scope: 'server', value: 'off' },
    agentSessionId,
    agentSetup: createTestAgentSetup({ agentId, mcpIds: ['sis'] }),
    backend: { kind: 'openshell' },
    createdAt: sessionStartedAt,
    requestId,
    triggerActor: turn.triggerActor,
    turn,
    workspaceCwd: '/workspace',
    workspaceRoots: [],
    workspaceMcpServerCatalog: parseWorkspaceMcpServerCatalog({
      schemaVersion: 1,
      servers: [
        {
          id: 'sis',
          enabled: true,
          allowedTools: ['application.read'],
          componentVersionDigest: `sha256:${'6'.repeat(64)}`,
          bindingRevision: 1,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          schemaPolicy: 'tracking',
          pinnedSchemaSnapshotId: null,
          timeoutMs: 2000,
          transport: { kind: 'http', endpoint: 'https://sis.invalid/mcp' },
        },
      ],
    }),
  });
  const environmentRecord = recordAgentEnvironmentPackageSnapshot(db, {
    environmentPackage,
    createdAt: sessionStartedAt,
  });
  const attempt = recordTestExecutionAttempt(coreDb, {
    entry: admission,
    attemptId: testEntityId('attempt', root),
    agentSessionId,
    inputRef: environmentPackage.snapshotId,
    bindingRef: `task-binding:${root}`,
    sessionCompatibilityKey: 'task-context',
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
  const lineage = {
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId: turn.id,
    agentSessionId,
    packageSnapshotId: environmentPackage.snapshotId,
  };
  return {
    get coreDb() {
      return coreDb;
    },
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    lineage,
    environmentRevision: environmentRecord.contentDigest,
    scope,
    card,
    plan,
    actor,
    agentId,
    resource,
    admission,
    turnInput,
    read: () => readGoalTaskPolicyContext({ coreDb, store, db, lineage }),
    capture: async () => {
      const requestId = randomUUID();
      const requestItemId = testEntityId('it', requestId);
      const args = { applicationId: '123' };
      const captured = await raiseRecordedPendingRequest(
        store,
        db.sqlite,
        {
          requestId,
          requestItemId,
          workspaceId: workspace.id,
          threadId: thread.id,
          raisingTurnId: turn.id,
          kind: 'approval',
          requesterKind: 'worker',
          agentId,
          agentSessionId,
          responsibleUserId: actor.userId,
          call: {
            serverId: 'sis',
            toolName: 'application.read',
            catalogRevision: 'catalog-current',
            schemaSnapshotId: 'schema-current',
            canonicalArgumentsJson: JSON.stringify(args),
            argumentsDigest: mcpToolArgumentsContentDigest(args),
            packageDigest: lineage.packageSnapshotId,
            policyDecisionId: null,
            authorizationContext: {
              threadId: thread.id,
              turnId: turn.id,
              agentId,
              agentSessionId,
              responsibleUserId: actor.userId,
              packageDigest: lineage.packageSnapshotId,
              policyDecisionId: null,
            },
          },
          approval: { kind: 'permission', title: 'Read application', description: 'Exact read' },
          now: new Date().toISOString(),
        },
        {
          id: requestItemId,
          owner: { kind: 'workspace', workspaceId: workspace.id },
          threadId: thread.id,
          turnId: turn.id,
          type: 'approval-request',
          approvalRequestId: requestId,
          kind: 'permission',
          title: 'Read application',
          description: 'Exact read',
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        }
      );

      return captured;
    },
    closeSource: async () => {
      // Only retained local record owners are exercised; no Worker backend is submitted.
      const operation = recordSchedulerExecutionOperation(coreDb, {
        attemptId: attempt.attemptId,
        operationId: `source:${turn.id}`,
      });
      const correlation = schedulerExecutionCorrelation(operation);
      expect(
        acceptSchedulerExecutionObservation(coreDb, {
          ...correlation,
          disposition: 'accepted',
          execution: 'terminal',
          outcomeRef: `source:${turn.id}:completed`,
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
    },
    outcome: async (pendingRequestId: string, administrator = false) => {
      const now = new Date().toISOString();
      const decidingUserId = administrator ? testEntityId('usr', 'outcome-admin') : actor.userId;
      if (administrator)
        coreDb.sqlite
          .prepare(
            "INSERT INTO users (id,kind,display_name,email,email_verified,created_at,updated_at,status) VALUES (?,'human','Outcome administrator','',0,?,?,'active')"
          )
          .run(decidingUserId, now, now);
      const adminTokenId = administrator
        ? createOpenKitAccessTokenRecord(coreDb, {
            ownerUserId: decidingUserId,
            scope: 'server-admin',
            workspaceIds: [],
            expiresAt: '2099-01-01T00:00:00.000Z',
          }).tokenId
        : null;
      expect(
        denyPendingRequest(
          db.sqlite,
          pendingRequestId,
          { kind: 'user', id: decidingUserId },
          now,
          adminTokenId
            ? {
                kind: 'token',
                userId: decidingUserId,
                tokenId: adminTokenId,
                tokenScope: 'server-admin',
                tokenWorkspaceIds: [],
              }
            : actor
        )
      ).not.toBeNull();
      const outcomeSessionId = testEntityId('as', `${root}:outcome`);
      const outcomeInput = 'Receive pending request outcomes.';
      const sessionStartedAt = new Date().toISOString();
      await store.createAgentSession({
        id: outcomeSessionId,
        agentId: agentId,
        workspaceId: workspace.id,
        threadId: thread.id,
        status: 'busy',
        message: null,
        createdAt: sessionStartedAt,
        updatedAt: sessionStartedAt,
      });
      const outcomeTurn = await store.createTurn(
        workspace.id,
        thread.id,
        'Approval outcomes',
        { kind: 'user', id: actor.userId },
        null,
        {
          startedAt: sessionStartedAt,
          agentId,
          agentSessionId: outcomeSessionId,
          executorKind: 'worker',
          triggerSource: { kind: 'approval-resolution', summary: 'Approval outcomes are ready.' },
        }
      );
      const outcomeScope = {
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: outcomeTurn.id,
      };
      const selected = freezeReadyOutcomes(db.sqlite, {
        ...outcomeScope,
        executor: 'worker',
        agentId,
        cause: 'outcome',
        responsibleUserId: actor.userId,
        now,
      });
      expect(selected).toHaveLength(1);
      const { manifest, members, ...batchScope } = pendingOutcomeBatchDraft(
        outcomeScope,
        selected
      )!;
      const writer = getControlStoreWorkerClient();
      for (const body of [...members, manifest]) {
        await writer.stageWorkspaceQueueInput(root, { ...batchScope, ...body });
      }
      await store.createItem({
        id: deriveEntityId('it', ['task-user', outcomeTurn.id]),
        owner: { kind: 'workspace', workspaceId: workspace.id },
        threadId: thread.id,
        turnId: outcomeTurn.id,
        type: 'user-message',
        status: 'completed',
        actor: pendingRequestSystemActor(actor.userId),
        text: frozenPendingOutcomeInput(db.sqlite, outcomeTurn.id, outcomeInput),
        createdAt: now,
        completedAt: now,
      });
      const outcomeAdmission = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue_${outcomeTurn.id}`,
        requestId: randomUUID(),
        triggerActor: outcomeTurn.triggerActor,
        ...outcomeScope,
        inputRef: manifest.input,
        requestedAgentId: agentId,
        serverAdminTokenId: null,
      });
      recordTestExecutionAttempt(coreDb, {
        entry: outcomeAdmission,
        attemptId: testEntityId('attempt', `${root}:outcome`),
        agentSessionId: outcomeSessionId,
        inputRef: 'outcome-package',
        bindingRef: `outcome-binding:${root}`,
        sessionCompatibilityKey: 'task-context',
        now: () => now,
      });
      return {
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: outcomeTurn.id,
        agentSessionId: outcomeSessionId,
        packageSnapshotId: 'outcome-package',
      };
    },
    reopen: async () => {
      await shutdownControlStoreWorkerClient();
      db.sqlite.close();
      coreDb.sqlite.close();
      store = new FsStore({ dataRoot: root });
      coreDb = openCoreDb(root);
      db = openWorkspaceDb(root, workspace.id);
    },
  };
}

it('refuses unresolved package tokens and authored fabrication of a resolved token grant', () => {
  const requirement = {
    id: 'login',
    requirementId: 'login',
    visibility: 'runtime-token',
    consumer: 'codex-login',
  };
  expect(() => AgentEnvironmentCredentialDeclarationSchema.parse(requirement)).toThrow();
  expect(() =>
    AuthoredAgentCredentialDeclarationSchema.parse({
      ...requirement,
      vaultGrantId: testEntityId('grant', 'unprepared-grant'),
    })
  ).toThrow(/explicit Workspace credential binding/);
});

it('reads only typed resources from exact retained Task lineage after database reopen', async () => {
  const f = await fixture();
  await f.reopen();
  expect(f.read()).toEqual({
    workspaceId: f.lineage.workspaceId,
    goalId: f.scope.goalId,
    taskThreadId: f.lineage.threadId,
    turnId: f.lineage.turnId,
    planVersionId: f.plan.planVersionId,
    agentId: f.agentId,
    responsibleUserId: f.actor.userId,
    resources: [f.resource],
    requestInputHash: f.admission.inputHash,
    environmentRevision: f.environmentRevision,
  });
});

it.each([false, true])(
  'retains original Task bounds for a later outcome Turn (administrator=%s)',
  async (administrator) => {
    const f = await fixture();
    const original = f.read()!;
    const captured = await f.capture();
    await f.closeSource();
    const lineage = await f.outcome(captured.requestId, administrator);
    await f.reopen();
    expect(
      readGoalTaskPolicyContext({ coreDb: f.coreDb, store: f.store, db: f.db, lineage })
    ).toEqual({
      ...original,
      turnId: lineage.turnId,
    });
  }
);

it.each(['turn.start', 'worker_environment.activate'] as const)(
  'retains original Task bounds for an ordinary checkpoint-free user follow-up (%s)',
  async (command) => {
    const f = await fixture();
    const original = f.read()!;
    await f.closeSource();
    const agentId = 'followup-worker';
    const agentSessionId = testEntityId('as', 'ordinary-followup');
    const input = 'Review the next result.';
    const requestId = randomUUID();
    const sessionStartedAt = new Date().toISOString();
    await f.store.createAgentSession({
      id: agentSessionId,
      agentId: agentId,
      workspaceId: f.lineage.workspaceId,
      threadId: f.lineage.threadId,
      status: 'busy',
      message: null,
      createdAt: sessionStartedAt,
      updatedAt: sessionStartedAt,
    });
    const turn = await f.store.createTurn(
      f.lineage.workspaceId,
      f.lineage.threadId,
      input,
      { kind: 'user', id: f.actor.userId },
      null,
      {
        startedAt: sessionStartedAt,
        ...(command === 'worker_environment.activate'
          ? {
              turnId: deriveEntityId('tu', {
                command,
                actorId: f.actor.userId,
                workspaceId: f.lineage.workspaceId,
                threadId: f.lineage.threadId,
                requestId,
              }),
            }
          : {}),
        agentId,
        agentSessionId,
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
      }
    );
    const item = await f.store.createItem({
      id: deriveEntityId('it', ['task-user', turn.id]),
      owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
      threadId: turn.threadId,
      turnId: turn.id,
      type: 'user-message',
      status: 'completed',
      actor: turn.triggerActor,
      text: input,
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt!,
    });
    const admission = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue_${turn.id}`,
      requestId,
      triggerActor: turn.triggerActor,
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId: turn.id,
      text: input,
      requestedAgentId: agentId,
    });
    recordTestExecutionAttempt(f.coreDb, {
      entry: admission,
      attemptId: testEntityId('attempt', 'ordinary-followup'),
      agentSessionId,
      inputRef: 'followup-package',
      bindingRef: 'followup-binding',
      sessionCompatibilityKey: 'task-context',
      now: () => new Date().toISOString(),
    });
    const lineage = {
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId: turn.id,
      agentSessionId,
      packageSnapshotId: 'followup-package',
    };
    await f.reopen();
    const read = () =>
      readGoalTaskPolicyContext({ coreDb: f.coreDb, store: f.store, db: f.db, lineage });
    expect(read()).toEqual({ ...original, turnId: turn.id, agentId });
    await f.store.updateItem(item.id, { text: 'Contradictory follow-up input.' });
    expect(read).toThrow();
  }
);

it('inherits a standalone Task ceiling through its exact native Artifact Review source', async () => {
  const f = await fixture(true, false);
  const original = f.read()!;
  const source = f.lineage;
  const artifactId = allocateEntityId('ar');
  const submitId = randomUUID();
  const body = 'The actual Task output is ready for review.';
  const contentDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const scope = {
    workspaceId: source.workspaceId,
    threadId: source.threadId,
    turnId: source.turnId,
    agentSessionId: source.agentSessionId,
  };
  const fileAdmission = new FileStorageAdmission(f.coreDb.dataRoot, () => 0n);
  const byteLength = Buffer.byteLength(body);
  const reservation = fileAdmission.reserve({
    stagingBytes: BigInt(byteLength),
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: BigInt(byteLength) + 65_536n,
  });
  const staged = await stageArtifactPayload({
    workspaceRoot: join(f.coreDb.dataRoot, 'workspaces', source.workspaceId),
    source: Readable.from([Buffer.from(body)]),
    expectedByteLength: byteLength,
    expectedDigest: contentDigest,
    reservation,
  });
  try {
    await runIdempotentCommand({
      store: f.store,
      inflightCommands: new WeakMap(),
      command: 'artifact.submit',
      requestId: submitId,
      scope,
      input: { artifactId, body },
      responseKind: 'artifact',
      replay: () => f.store.getArtifact(source.workspaceId, artifactId),
      responseId: (artifact) => artifact.id,
      execute: (receipt) =>
        f.store.createArtifact(
          {
            id: artifactId,
            workspaceId: source.workspaceId,
            threadId: source.threadId,
            turnId: source.turnId,
            kind: 'summary',
            title: 'Task review output',
            status: 'ready',
            summary: null,
            version: 1,
            content: { format: 'file', mediaType: 'text/plain', byteLength },
            contentDigest,
            lastMutationRequestId: submitId,
            origin: {
              kind: 'turn-output',
              threadId: source.threadId,
              turnId: source.turnId,
              requestId: submitId,
            },
            createdAt: receipt.createdAt,
            updatedAt: receipt.createdAt,
          },
          staged,
          {
            review: {
              artifactId,
              artifactVersion: 1,
              contentDigest,
              sourceThreadId: source.threadId,
              sourceTurnId: source.turnId,
              sourceAgentId: f.agentId,
              materialProposal: null,
              createdAt: receipt.createdAt,
            },
            receipt: { ...receipt, command: 'artifact.submit', responseKind: 'artifact', scope },
            fileAdmission,
          }
        ),
    });
  } finally {
    await staged.remove();
    reservation.release();
  }
  await f.closeSource();
  const decisionId = randomUUID();
  await executeControlReviewCommand(f.db, {
    mode: 'decide',
    receipt: null,
    input: {
      actorId: f.actor.userId,
      actor: { kind: 'user', id: f.actor.userId },
      artifactId,
      artifactVersion: 1,
      decision: 'redo',
      feedback: 'Review this exact output again.',
      requestId: decisionId,
      decidedAt: new Date().toISOString(),
      artifactContent: body,
      artifactMediaType: 'text/plain',
    },
  });
  const review = getArtifactReview(f.db, artifactId, 1);
  const turnId = deriveArtifactReviewFollowUpTurnId(source.workspaceId, artifactId, 1, decisionId);
  expect(review.followUpTurnId).toBe(turnId);
  const requestId = deriveArtifactReviewWorkerRequestId(decisionId);
  const agentSessionId = allocateEntityId('as');
  const timestamp = new Date().toISOString();
  await f.store.createAgentSession({
    id: agentSessionId,
    agentId: f.agentId,
    workspaceId: source.workspaceId,
    threadId: source.threadId,
    status: 'busy',
    message: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const input = 'Review the exact native Artifact decision.';
  const turn = await f.store.createTurn(
    source.workspaceId,
    source.threadId,
    input,
    { kind: 'user', id: f.actor.userId },
    null,
    {
      turnId,
      agentId: f.agentId,
      agentSessionId,
      executorKind: 'worker',
      triggerSource: { kind: 'approval-resolution', summary: 'Artifact Review follow-up.' },
    }
  );
  await f.store.createItem({
    id: deriveEntityId('it', ['task-user', turnId]),
    owner: turn.owner,
    threadId: source.threadId,
    turnId,
    type: 'user-message',
    status: 'completed',
    actor: turn.triggerActor,
    text: input,
    createdAt: timestamp,
    completedAt: timestamp,
  });
  const entry = await createTestQueueEntry(f.coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_${turnId}`,
    requestId,
    triggerActor: turn.triggerActor,
    workspaceId: source.workspaceId,
    threadId: source.threadId,
    turnId,
    text: input,
    requestedAgentId: f.agentId,
  });
  recordTestExecutionAttempt(f.coreDb, {
    entry,
    attemptId: allocateEntityId('attempt'),
    agentSessionId,
    inputRef: 'review-followup-package',
    bindingRef: `review-followup:${turnId}`,
    sessionCompatibilityKey: 'task-context',
    now: () => timestamp,
  });
  const lineage = {
    workspaceId: source.workspaceId,
    threadId: source.threadId,
    turnId,
    agentSessionId,
    packageSnapshotId: 'review-followup-package',
  };
  const read = () =>
    readGoalTaskPolicyContext({ coreDb: f.coreDb, store: f.store, db: f.db, lineage });
  expect(read()).toEqual({ ...original, turnId, agentId: f.agentId });
  // A valid review row cannot be relabelled as ordinary input to escape its Task source.
  await f.store.updateTurn(turnId, {
    triggerSource: { kind: 'user-input', summary: 'Contradictory source.' },
  });
  expect(read).toThrow('Goal Task Policy context requires current exact owner facts.');
});

it.each([
  'changed-original-input',
  'wrong-current-package',
  'missing-current-attempt',
  'missing-original-attempt',
  'missing-outcome-cause',
  'cancelled-card',
  'closed-goal',
  'stale-plan',
] as const)('refuses later outcome context with %s', async (corruption) => {
  const f = await fixture();
  const captured = await f.capture();
  await f.closeSource();
  const lineage = await f.outcome(captured.requestId, true);
  if (corruption === 'changed-original-input')
    f.coreDb.sqlite
      .prepare('UPDATE scheduler_admission_entries SET input_digest=? WHERE turn_id=?')
      .run('0'.repeat(64), f.lineage.turnId);
  if (corruption === 'wrong-current-package') lineage.packageSnapshotId = 'wrong-package';
  if (corruption === 'missing-current-attempt' || corruption === 'missing-original-attempt')
    f.coreDb.sqlite
      .prepare('DELETE FROM scheduler_execution_attempts WHERE turn_id=?')
      .run(corruption === 'missing-current-attempt' ? lineage.turnId : f.lineage.turnId);
  if (corruption === 'missing-outcome-cause')
    f.db.sqlite
      .prepare('UPDATE pending_requests SET delivery_cause=NULL WHERE request_id=?')
      .run(captured.requestId);
  if (corruption === 'cancelled-card')
    f.db.sqlite
      .prepare(
        "UPDATE goal_cards SET payload_json=json_set(payload_json,'$.cancelled',json('true')) WHERE card_id=?"
      )
      .run(f.card.cardId);
  if (corruption === 'closed-goal')
    f.db.sqlite
      .prepare(
        "UPDATE goals SET payload_json=json_set(payload_json,'$.disposition',json(?)) WHERE goal_id=?"
      )
      .run(
        JSON.stringify({
          kind: 'cancelled',
          reason: 'Stop',
          actorId: f.actor.userId,
          at: new Date().toISOString(),
        }),
        f.scope.goalId
      );
  if (corruption === 'stale-plan')
    f.db.sqlite
      .prepare(
        "UPDATE goals SET payload_json=json_set(payload_json,'$.activePlanVersionId',NULL) WHERE goal_id=?"
      )
      .run(f.scope.goalId);
  expect(() =>
    readGoalTaskPolicyContext({ coreDb: f.coreDb, store: f.store, db: f.db, lineage })
  ).toThrow();
});

it('keeps identical retained context for a real captured request after source closure', async () => {
  const f = await fixture();
  const original = f.read();
  const captured = await f.capture();
  // Warm the old ORM so rebinding must replace its closed-connection view.
  const alias = f.db;
  const oldSqlite = alias.sqlite;
  const oldOrm = alias.db;
  expect(
    oldOrm.query.controlTurns
      .findFirst({ where: (turns, { eq }) => eq(turns.id, f.lineage.turnId) })
      .sync()
  ).toMatchObject({ id: f.lineage.turnId });
  await f.closeSource();
  expect(f.db).toBe(alias);
  expect(oldSqlite.open).toBe(false);
  const currentSqlite = alias.sqlite;
  expect(currentSqlite).not.toBe(oldSqlite);
  expect(currentSqlite.open).toBe(true);
  const orm = alias.db;
  expect('$client' in orm && orm.$client).toBe(currentSqlite);
  expect(
    orm.query.controlTurns
      .findFirst({ where: (turns, { eq }) => eq(turns.id, f.lineage.turnId) })
      .sync()
  ).toMatchObject({ id: f.lineage.turnId, status: 'completed' });
  expect(f.read()).toEqual(original);
  await f.reopen();
  expect(currentSqlite.open).toBe(false);
  const retained = readPendingRequest(f.db.sqlite, captured.requestId)!;
  expect(retained.state).toBe('pending');
  expect(retained.canonicalArgumentsJson).toBe(captured.canonicalArgumentsJson);
  expect(f.store.getTurnById(retained.raisingTurnId).status).toBe('completed');
  expect(
    readGoalTaskPolicyContext({
      coreDb: f.coreDb,
      store: f.store,
      db: f.db,
      lineage: {
        workspaceId: retained.workspaceId,
        threadId: retained.threadId,
        turnId: retained.raisingTurnId,
        agentSessionId: retained.agentSessionId!,
        packageSnapshotId: retained.packageDigest!,
      },
    })
  ).toEqual(original);
});

it.each(['wrong-package', 'missing-attempt', 'missing-close-proof'] as const)(
  'refuses a retained captured source with %s',
  async (corruption) => {
    const f = await fixture();
    const captured = await f.capture();
    if (corruption === 'missing-close-proof') {
      await retainCompletedTaskFixture(f.store, f.db, f.lineage.turnId, false);
    } else await f.closeSource();
    if (corruption === 'missing-close-proof') {
      await shutdownControlStoreWorkerClient();
      // Deliberate loss tests refusal without cleanup authority; it does not prove cleanup.
      expect(
        f.db.sqlite
          .prepare(
            'DELETE FROM worker_turn_checkpoints WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?'
          )
          .run(f.lineage.workspaceId, f.lineage.threadId, f.lineage.turnId).changes
      ).toBe(1);
    }
    if (corruption === 'missing-attempt')
      f.coreDb.sqlite
        .prepare('DELETE FROM scheduler_execution_attempts WHERE turn_id=?')
        .run(captured.raisingTurnId);
    expect(() =>
      readGoalTaskPolicyContext({
        coreDb: f.coreDb,
        store: f.store,
        db: f.db,
        lineage: {
          workspaceId: captured.workspaceId,
          threadId: captured.threadId,
          turnId: captured.raisingTurnId,
          agentSessionId: captured.agentSessionId!,
          packageSnapshotId:
            corruption === 'wrong-package' ? 'wrong-package' : captured.packageDigest!,
        },
      })
    ).toThrow();
  }
);

it('gives descriptive references and context selection no Policy authority', async () => {
  const f = await fixture(false);
  expect(f.read()?.resources).toEqual([]);
});

it('retains exact standalone Task bounds without borrowing a Goal', async () => {
  const f = await fixture(true, false);
  expect(f.read()).toMatchObject({
    goalId: null,
    planVersionId: null,
    taskThreadId: f.lineage.threadId,
    turnId: f.lineage.turnId,
    agentId: f.agentId,
    responsibleUserId: f.actor.userId,
    resources: [f.resource],
    requestInputHash: f.admission.inputHash,
  });
});

it('keeps an unselected standalone Task empty instead of using human authority as its scope', async () => {
  const f = await fixture(false, false);
  expect(f.read()).toMatchObject({ goalId: null, planVersionId: null, resources: [] });
});

it('intersects standalone Task selection with the current human Kernel without Goal authority', async () => {
  const f = await fixture(true, false);
  const noGoal = () => {
    throw new Error('Standalone Task must not read Goal authority.');
  };
  const service = createGoalTaskPolicyService({
    coreDb: f.coreDb,
    store: f.store,
    domains: { read: noGoal, readForDecision: noGoal, readPermissions: noGoal },
  });
  const humanKernel = evaluatePolicyKernel({
    facts: {
      userId: f.actor.userId,
      activeUser: true,
      administrator: false,
      credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
    },
    target: {
      kind: 'workspace',
      workspaceId: f.lineage.workspaceId,
      active: true,
      membership: 'member',
    },
    operation: 'tool.use',
    mutating: false,
  });
  const input = {
    workspaceDb: f.db,
    lineage: f.lineage,
    operation: 'tool.use',
    resource: f.resource,
    humanKernel,
    subject: {
      principal: { kind: 'agent' as const, id: f.agentId },
      actor: { kind: 'agent' as const, id: f.agentId, responsibleUserId: f.actor.userId },
      onBehalfOf: f.actor.userId,
      responsibleHumanId: f.actor.userId,
      credentialKind: 'worker-package',
      process: {
        workspaceId: f.lineage.workspaceId,
        threadId: f.lineage.threadId,
        turnId: f.lineage.turnId,
      },
    },
  };
  const allowed = service.evaluateTask(input)!;
  expect(allowed.kernel.effect).toBe('allow');
  expect(
    createGoalTaskPolicyService({ coreDb: f.coreDb, store: f.store }).evaluateTask(input)
  ).toEqual(allowed);
  expect(allowed.inGoalEnvelope).toBe(false);
  expect(allowed.escalation).toBeUndefined();
  expect(allowed.authorizationUses).toEqual([]);
  expect(allowed.kernel.trace.matchedAssociations).toEqual(['goal-task']);
  const missing = service.evaluateTask({
    ...input,
    resource: { ...f.resource, toolName: 'unselected' },
  })!;
  expect(missing.kernel.effect).toBe('deny');
  expect(missing.escalation).toBeUndefined();
  expect(missing.authorizationRevision).not.toBe(allowed.authorizationRevision);
  expect(
    service.evaluateTask({ ...input, subject: { ...input.subject, onBehalfOf: null } })?.kernel
      .effect
  ).toBe('deny');
  const humanDeny = evaluatePolicyKernel({
    facts: {
      userId: f.actor.userId,
      activeUser: true,
      administrator: false,
      credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
    },
    target: {
      kind: 'workspace',
      workspaceId: f.lineage.workspaceId,
      active: true,
      membership: 'member',
    },
    operation: 'deployment.recover',
    mutating: false,
  });
  expect(humanDeny.effect).toBe('deny');
  expect(service.evaluateTask({ ...input, humanKernel: humanDeny })?.kernel).toEqual(humanDeny);
});

it('keeps a running Task eligible after ordinary card edits', async () => {
  const f = await fixture();
  await executeGoalOperation(
    'goal.card.edit',
    {
      ...f.scope,
      cardId: f.card.cardId,
      expectedRevision: 0,
      requestId: randomUUID(),
      description: 'More precise review',
      priority: 2,
    },
    { actor: f.actor },
    f.store,
    f.db
  );
  expect(f.read()?.resources).toEqual([f.resource]);
});

it.each(['agentSessionId', 'packageSnapshotId', 'turnId', 'threadId'] as const)(
  'refuses a linked Task with wrong %s',
  async (key) => {
    const f = await fixture();
    expect(() =>
      readGoalTaskPolicyContext({
        coreDb: f.coreDb,
        store: f.store,
        db: f.db,
        lineage: {
          ...f.lineage,
          [key]:
            key === 'turnId'
              ? testEntityId('tu', 'wrong')
              : key === 'threadId'
                ? testEntityId('th', 'wrong')
                : key === 'agentSessionId'
                  ? testEntityId('as', 'wrong')
                  : 'wrong-package',
        },
      })
    ).toThrow();
  }
);

it.each([
  'missing-attempt',
  'missing-checkpoint',
  'changed-input',
  'wrong-worker',
  'cancelled-card',
  'closed-goal',
  'stale-plan',
  'wrong-link',
] as const)('refuses a linked Task with %s', async (corruption) => {
  const f = await fixture();
  if (corruption === 'missing-attempt')
    f.coreDb.sqlite
      .prepare('DELETE FROM scheduler_execution_attempts WHERE turn_id=?')
      .run(f.lineage.turnId);
  if (corruption === 'missing-checkpoint')
    f.db.sqlite
      .prepare('DELETE FROM worker_turn_checkpoints WHERE turn_id=?')
      .run(f.lineage.turnId);
  if (corruption === 'changed-input')
    f.coreDb.sqlite
      .prepare('UPDATE scheduler_admission_entries SET input_digest=? WHERE turn_id=?')
      .run('0'.repeat(64), f.lineage.turnId);
  if (corruption === 'wrong-worker')
    await f.store.updateTurn(f.lineage.turnId, { agentId: 'another-worker' });
  if (corruption === 'cancelled-card')
    f.db.sqlite
      .prepare(
        "UPDATE goal_cards SET payload_json=json_set(payload_json,'$.cancelled',json('true')) WHERE card_id=?"
      )
      .run(f.card.cardId);
  if (corruption === 'closed-goal')
    f.db.sqlite
      .prepare(
        "UPDATE goals SET payload_json=json_set(payload_json,'$.disposition',json(?)) WHERE goal_id=?"
      )
      .run(
        JSON.stringify({
          kind: 'cancelled',
          reason: 'Stop',
          actorId: f.actor.userId,
          at: new Date().toISOString(),
        }),
        f.scope.goalId
      );
  if (corruption === 'stale-plan')
    f.db.sqlite
      .prepare(
        "UPDATE goals SET payload_json=json_set(payload_json,'$.activePlanVersionId',NULL) WHERE goal_id=?"
      )
      .run(f.scope.goalId);
  if (corruption === 'wrong-link')
    f.db.sqlite
      .prepare(
        "UPDATE goal_card_tasks SET payload_json=json_set(payload_json,'$.threadId',?) WHERE thread_id=?"
      )
      .run(testEntityId('th', 'wrong'), f.lineage.threadId);
  expect(() => f.read()).toThrow();
});
