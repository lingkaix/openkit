import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId, type Item, type Thread } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  artifactContentDigestInTx,
  artifactReferenceItemIdInTx,
  buildArtifactReferenceInTx,
  createArtifactInTx,
  mayReadArtifactInTx,
  openArtifactStoreInTx,
  readArtifactOriginThreadInTx,
  readArtifactVersionInTx,
  readCurrentArtifactVersionInTx,
} from '../history/artifact-tx.js';
import {
  coreAgentDisplayName,
  GOAL_COORDINATOR_AGENT_ID,
  isCoreAgentId,
  KNOWLEDGE_MANAGER_AGENT_ID,
  QUICK_CHAT_AGENT_ID,
} from '../history/core-agent-ids.js';
import { createGate, getGate } from '../history/gate.js';
import {
  authorizeHistoryCallerInTx,
  createThreadInTx,
  createTurnInTx,
  endPendingGateInTx,
  endTurnEffectsInTx,
  endTurnInTx,
  historyDbKeyInTx,
  listPendingGatesInTx,
  openHistoryReaderInTx,
  openHistoryWriterInTx,
  parseHistoryRequestInTx,
  projectTurnStatusInTx,
  readActiveTurnInTx,
  readGateInTx,
  readItemInTx,
  readThreadInTx,
  readTurnInTx,
  readVisibleThreadInTx,
  recordTurnItemsInTx,
  retainedItemStateInTx,
  turnItemEffectsInTx,
} from '../history/history-tx.js';
import { getThread, getTurn, getTurnEvents, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type SealedStorageOperationBundle,
  type StorageReadContext,
  type StorageWriteContext,
} from './core-write-operation-table.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const TIME = '2026-12-27T18:00:00.000Z';
const MEMBER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
const OTHER_MEMBER = { ...MEMBER, userId: 'usr_00000000-0000-7000-8000-000000000002' };

let fixture: WorkspaceFixture;
let owner: { readonly kind: 'workspace'; readonly workspaceId: string };

beforeEach(async () => {
  fixture = await createWorkspaceFixture([MEMBER.userId, OTHER_MEMBER.userId]);
  owner = { kind: 'workspace', workspaceId: fixture.workspaceId };
});

afterEach(() => fixture.close());

const as = (caller: typeof MEMBER | typeof CORE_CALLER) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

it('A-STO-10, A-STO-42, A-EVD-7: commits History writes, Audit, and caller effects in one transaction and rolls back all of them on error', async () => {
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const itemId = allocateEntityId('it');
  const requestId = randomUUID();
  const thread: Thread = {
    id: threadId,
    owner,
    name: 'Transactional work',
    preview: 'Transactional work',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: TIME,
    updatedAt: TIME,
  };
  const answer: Item = {
    id: itemId,
    owner,
    threadId,
    turnId,
    type: 'assistant-message',
    status: 'completed',
    text: 'Committed atomically.',
    createdAt: TIME,
    completedAt: TIME,
  } as Item;

  const runAtomicWrite = (
    ctx: StorageWriteContext,
    input: { readonly owner: typeof owner; readonly failAfterWrite: boolean }
  ) => {
    const writer = openHistoryWriterInTx(ctx, { owner: input.owner, requestId });
    createThreadInTx(writer, thread);
    const createdThread = readThreadInTx(ctx.tx, input.owner, threadId);
    expect(createdThread?.thread.id).toBe(threadId);
    createTurnInTx(writer, createdThread!, {
      turn: {
        id: turnId,
        owner: input.owner,
        threadId,
        triggerActor: { kind: 'user', id: MEMBER.userId },
        error: null,
        configVersion: null,
        startedAt: TIME,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Transactional work',
      start: true,
      captureCoverage: null,
    });
    expect(readActiveTurnInTx(ctx.tx, input.owner, threadId)?.turn.id).toBe(turnId);
    recordTurnItemsInTx(writer, turnId, [answer]);
    expect(readItemInTx(openHistoryReaderInTx(ctx, { owner: input.owner }), itemId)).toMatchObject({
      id: itemId,
      text: 'Committed atomically.',
    });
    endTurnInTx(writer, turnId, { outcome: 'completed', completedAt: TIME });
    appendAuditEvent(
      ctx.tx,
      prepareAuditEvent({
        workspaceId: input.owner.workspaceId,
        threadId,
        turnId,
        itemId,
        requestId,
        actor: { kind: 'user', id: MEMBER.userId },
        category: 'system',
        action: 'test.history-tx.commit',
        resource: `turn:${turnId}`,
        outcome: 'succeeded',
        summary: 'Committed inside caller tx.',
        now: new Date(TIME),
      })
    );
    if (input.failAfterWrite) {
      throw new Error('simulated caller failure before commit');
    }
    return { committed: true };
  };

  const callerBundle = defineOwnerStorageOperations('History', {
    writeWithRollback: {
      kind: 'write',
      op: 'test.history-tx.atomic-write',
      families: ['workspace'] as const,
      lifecycleObjects: ['Turn', 'Item', 'Agent'],
      bindSubject: (input: { readonly owner: typeof owner }) => historyDbKeyInTx(input.owner),
      authorize: (
        ctx: StorageReadContext,
        input: { readonly owner: typeof owner; readonly caller: typeof CORE_CALLER }
      ) => authorizeHistoryCallerInTx(ctx, parseHistoryRequestInTx(input)),
      receipt: { mode: 'none' as const },
      answer: ANSWERS_NO_RECORD,
      validateInput: (payload: unknown) =>
        payload as {
          readonly owner: typeof owner;
          readonly caller: typeof CORE_CALLER;
          readonly failAfterWrite: boolean;
        },
      validateOutput: (value: unknown) => value as { readonly committed: boolean },
      effects: (ctx: StorageReadContext, _input: { readonly owner: typeof owner }) => [
        { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
        ...turnItemEffectsInTx(ctx.tx, [answer]),
      ],
      handler: runAtomicWrite,
    },
  });
  expect(callerBundle.ops.writeWithRollback).toBeDefined();

  // Close the worker before direct transactional execution through the real registered storage engine.
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  await shutdownCoreStorageClient(fixture.dataRoot);
  const registry = createStorageOperationRegistry([
    callerBundle as unknown as SealedStorageOperationBundle,
  ]);
  const db = new Database(target.dbPath);
  const auditCount = () =>
    (
      db
        .prepare(`SELECT count(*) AS c FROM audit_events WHERE action = 'test.history-tx.commit'`)
        .get() as { c: number }
    ).c;

  // Verify rollback leaves zero History or Audit records when caller fails before commit.
  expect(() =>
    executeRegisteredStorageWrite(
      registry,
      db,
      target.dbKey,
      'workspace',
      1,
      'test.history-tx.atomic-write',
      { owner, caller: CORE_CALLER, failAfterWrite: true },
      { dataRoot: fixture.dataRoot }
    )
  ).toThrow('simulated caller failure before commit');
  expect(auditCount()).toBe(0);
  db.close();

  await expect(getThread(as(CORE_CALLER), threadId)).rejects.toThrow();
  await expect(getTurn(as(CORE_CALLER), turnId)).rejects.toThrow();

  // Now commit cleanly inside one transaction and verify restart readback through public History APIs.
  await shutdownCoreStorageClient(fixture.dataRoot);
  const commitDb = new Database(target.dbPath);
  const committed = executeRegisteredStorageWrite(
    registry,
    commitDb,
    target.dbKey,
    'workspace',
    1,
    'test.history-tx.atomic-write',
    { owner, caller: CORE_CALLER, failAfterWrite: false },
    { dataRoot: fixture.dataRoot }
  );
  expect(committed.value).toEqual({ committed: true });
  expect(
    (
      commitDb
        .prepare(`SELECT count(*) AS c FROM audit_events WHERE action = 'test.history-tx.commit'`)
        .get() as { c: number }
    ).c
  ).toBe(1);
  commitDb.close();

  const runner = getCoreStorageClient(fixture.dataRoot);
  expect(runner).toBeDefined();
  expect(target.scope).toBe('workspace');
  expect(await getThread(as(MEMBER), threadId)).toMatchObject({
    id: threadId,
    name: 'Transactional work',
  });
  expect(await getTurn(as(MEMBER), turnId)).toMatchObject({
    id: turnId,
    status: 'completed',
    items: [expect.objectContaining({ id: itemId, text: 'Committed atomically.' })],
  });
  expect((await getTurnEvents(as(MEMBER), turnId)).map((e) => e.event)).toEqual([
    'turn.started',
    'item.created',
    'item.completed',
    'turn.completed',
  ]);
});

it('A-STO-42, A-PRT-58..61: lists and invalidates pending Gates and reads Artifact lineage inside caller tx without raw SQL', async () => {
  const secretThread = await createThread(as(MEMBER), {
    id: allocateEntityId('th'),
    owner,
    name: 'Private work',
    preview: 'Private work',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'private',
    privateOwnerUserId: MEMBER.userId,
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  const turn = await createTurn(as(MEMBER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: secretThread.id,
      triggerActor: { kind: 'user', id: MEMBER.userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Ask approval',
    start: true,
  });
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const gateId = allocateEntityId('ar');
  await createGate(fixture.dataRoot, target, {
    requestId: gateId,
    workspaceId: fixture.workspaceId,
    threadId: secretThread.id,
    raisingTurnId: turn.id,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: MEMBER.userId,
    expectedGeneration: 1,
    expectedTurnRevision: 2,
    approval: { kind: 'permission', title: 'Run tool', description: 'Run governed tool.' },
  });

  await shutdownCoreStorageClient(fixture.dataRoot);
  const artifactId = allocateEntityId('ar');
  const workspaceRoot = join(fixture.dataRoot, 'workspaces', fixture.workspaceId);
  const body = '# Report\nAll clear.\n';
  const digest = artifactContentDigestInTx(body);

  const gateAndArtifactBundle = defineOwnerStorageOperations('History', {
    endGateAndCreateArtifact: {
      kind: 'write',
      op: 'test.history-tx.gate-and-artifact',
      families: ['workspace'] as const,
      lifecycleObjects: ['Gate', 'Turn', 'Item'],
      bindSubject: (input: { readonly owner: typeof owner }) => historyDbKeyInTx(input.owner),
      authorize: (
        ctx: StorageReadContext,
        input: { readonly owner: typeof owner; readonly caller: typeof CORE_CALLER }
      ) => authorizeHistoryCallerInTx(ctx, parseHistoryRequestInTx(input)),
      receipt: { mode: 'none' as const },
      answer: ANSWERS_NO_RECORD,
      validateInput: (payload: unknown) =>
        payload as { readonly owner: typeof owner; readonly caller: typeof CORE_CALLER },
      validateOutput: (value: unknown) => value as { readonly ok: boolean },
      effects: () => [{ object: 'Gate', subjectKey: { requestId: gateId }, endsIn: ['Denied'] }],
      handler: (ctx: StorageWriteContext) => {
        const { tx } = ctx;
        // Visibility check enforces private Thread boundary inside tx.
        expect(() =>
          readVisibleThreadInTx(tx, { owner, caller: OTHER_MEMBER }, secretThread.id)
        ).toThrow();
        expect(
          readVisibleThreadInTx(tx, { owner, caller: MEMBER }, secretThread.id).thread.id
        ).toBe(secretThread.id);
        expect(readTurnInTx(tx, owner, turn.id)?.state).toBe('Waiting');
        expect(projectTurnStatusInTx('Waiting')).toBe('running');
        expect(projectTurnStatusInTx('Cancelled', 'interrupted')).toBe('interrupted');
        expect(retainedItemStateInTx('completed')).toBe('Complete');
        expect(
          endTurnEffectsInTx(openHistoryReaderInTx(ctx, { owner }), turn.id, {
            outcome: 'cancelled',
          }).some((e) => e.object === 'Gate')
        ).toBe(true);

        // List & end pending Gate atomically in tx without raw SQL.
        const pending = listPendingGatesInTx(tx, { threadId: secretThread.id, kind: 'approval' });
        expect(pending.map((row) => row.request_id)).toEqual([gateId]);
        expect(readGateInTx(tx, gateId)?.state).toBe('pending');
        endPendingGateInTx(tx, pending[0]!, {
          reason: 'task-stopped',
          endingActor: { kind: 'system', id: 'system:test' },
          now: TIME,
        });
        expect(listPendingGatesInTx(tx, { threadId: secretThread.id })).toEqual([]);

        // Artifact tx entry enforces private Thread audience and lineage.
        const artifactReq = { workspaceId: fixture.workspaceId, workspaceRoot, caller: MEMBER };
        const store = openArtifactStoreInTx(tx, artifactReq);
        const created = createArtifactInTx(
          tx,
          artifactReq,
          {
            artifactId,
            kind: 'report',
            title: 'Private report',
            content: { format: 'markdown', body },
            contentDigest: digest,
            origin: {
              kind: 'turn-output',
              threadId: secretThread.id,
              turnId: turn.id,
              requestId: randomUUID(),
            },
            producer: { kind: 'user', id: MEMBER.userId },
          },
          TIME
        );
        const refItem = buildArtifactReferenceInTx(created, {
          owner,
          threadId: secretThread.id,
          turnId: turn.id,
          at: TIME,
        });
        expect(refItem.id).toBe(artifactReferenceItemIdInTx(artifactId, turn.id));
        expect(refItem.type).toBe('artifact-reference');

        expect(readArtifactOriginThreadInTx(tx, artifactId)).toBe(secretThread.id);
        expect(readCurrentArtifactVersionInTx(tx, artifactId)).toBe(1);
        expect(readArtifactVersionInTx(store, artifactId, 1)?.artifact.contentDigest).toBe(digest);
        expect(
          mayReadArtifactInTx(tx, { workspaceId: fixture.workspaceId, caller: MEMBER }, artifactId)
        ).toBe(true);
        expect(
          mayReadArtifactInTx(
            tx,
            { workspaceId: fixture.workspaceId, caller: OTHER_MEMBER },
            artifactId
          )
        ).toBe(false);
        return { ok: true };
      },
    },
  });

  const db = new Database(target.dbPath);
  try {
    const res = executeRegisteredStorageWrite(
      createStorageOperationRegistry([
        gateAndArtifactBundle as unknown as SealedStorageOperationBundle,
      ]),
      db,
      target.dbKey,
      'workspace',
      1,
      'test.history-tx.gate-and-artifact',
      { owner, caller: CORE_CALLER },
      { dataRoot: fixture.dataRoot }
    );
    expect(res.value).toEqual({ ok: true });
  } finally {
    db.close();
  }

  expect(
    await getGate(fixture.dataRoot, target, gateId, {
      actorId: MEMBER.userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
    })
  ).toMatchObject({ state: 'ended', ending: 'invalidated', invalidatingEvent: 'task-stopped' });
});

it('gives Quick Chat and built-in Core roles one canonical identity home', () => {
  expect(QUICK_CHAT_AGENT_ID).toBe('quick-chat');
  expect(isCoreAgentId(QUICK_CHAT_AGENT_ID)).toBe(true);
  expect(isCoreAgentId(GOAL_COORDINATOR_AGENT_ID)).toBe(true);
  expect(isCoreAgentId(KNOWLEDGE_MANAGER_AGENT_ID)).toBe(true);
  expect(isCoreAgentId('worker-codex')).toBe(false);
  expect(coreAgentDisplayName(QUICK_CHAT_AGENT_ID)).toBe('Assistant');
  expect(coreAgentDisplayName(GOAL_COORDINATOR_AGENT_ID)).toBe('Coordinator');
  expect(coreAgentDisplayName(KNOWLEDGE_MANAGER_AGENT_ID)).toBe('Knowledge Manager');
  expect(coreAgentDisplayName('worker-codex')).toBeUndefined();
});

it('A-PRT-30: a busy follow-up leaves no Turn, Item, Audit, receipt or scheduler entry', async () => {
  const scope = as(MEMBER);
  const thread = await createThread(scope, {
    id: allocateEntityId('th'),
    owner,
    name: 'Origin conversation',
    preview: 'Origin conversation',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: TIME,
    updatedAt: TIME,
  } as Thread);
  const submit = (preview: string, start: boolean) =>
    createTurn(scope, {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: thread.id,
        triggerActor: { kind: 'user', id: MEMBER.userId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview,
      start,
    });
  await submit('First attempt', true);
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'read' });
  const workspace = new Database(target.dbPath, { readonly: true });
  const core = new Database(coreTarget(fixture.dataRoot).dbPath, { readonly: true });
  try {
    const counts = () => ({
      turns: workspace.prepare('SELECT count(*) FROM control_turns').pluck().get(),
      entries: workspace.prepare('SELECT count(*) FROM control_product_entries').pluck().get(),
      audits: workspace.prepare('SELECT count(*) FROM audit_events').pluck().get(),
      receipts: workspace.prepare('SELECT count(*) FROM idempotency_requests').pluck().get(),
      admissions: core.prepare('SELECT count(*) FROM scheduler_admission_entries').pluck().get(),
    });
    const before = counts();
    await expect(submit('Concurrent follow-up', false)).rejects.toMatchObject({
      code: 'thread_busy',
    });
    expect(counts()).toEqual(before);
  } finally {
    workspace.close();
    core.close();
  }
});
