import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createGate,
  expireGate,
  type GateRecord,
  gateStorageOperations,
  respondGate,
  settleEndedTurnGates,
  withdrawGate,
} from '../history/gate.js';
import { getTurn, getTurnEvents, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import { workspaceStorageOperations } from '../workspace/workspace-storage-operations.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type SealedStorageOperationBundle,
} from './core-write-operation-table.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const GUEST_ID = 'usr_00000000-0000-7000-8000-000000000002';
const TIME = '2026-12-22T00:00:00.000Z';
const USER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const AUTHORITY = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};

let fixture: StorageFixture;
let threadId: string;
let turnId: string;

beforeEach(async () => {
  fixture = createStorageFixture([USER_ID, GUEST_ID]);
  const owner = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
  threadId = allocateEntityId('th');
  turnId = allocateEntityId('tu');
  await createThread(history(), {
    id: threadId,
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  await createTurn(history(), {
    turn: {
      id: turnId,
      owner,
      threadId,
      triggerActor: { kind: 'user', id: USER_ID },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
  });
});
afterEach(() => fixture.close());

const history = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const target = () =>
  workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' as const });

function turnRow() {
  return fixture.workspace
    .prepare('SELECT status, revision FROM control_turns WHERE id = ?')
    .get(turnId) as { status: string; revision: number };
}

async function approval(
  options: {
    blocking?: boolean;
    expiresAt?: string;
    responsibleUserId?: string;
    call?: {
      readonly serverId: string;
      readonly toolName: string;
      readonly canonicalArgumentsJson: string;
      readonly argumentsDigest: string;
    };
  } = {}
) {
  return createGate(fixture.dataRoot, await target(), {
    requestId: allocateEntityId('ar'),
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: USER_ID,
    expectedGeneration: 1,
    expectedTurnRevision: turnRow().revision,
    policyVersionId: AUTHORITY.policyVersionId,
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
    ...options,
  });
}

const ending = (gate: GateRecord) => ({
  pendingRequestId: gate.requestId,
  workspaceId: fixture.workspaceId,
  threadId,
  expectedUpdatedAt: gate.updatedAt,
  expectedGeneration: 1,
  expectedTurnRevision: turnRow().revision,
});

function storedGates() {
  return Object.fromEntries(
    (
      fixture.workspace.prepare('SELECT request_id, state FROM pending_requests').all() as Array<{
        request_id: string;
        state: string;
      }>
    ).map((row) => [row.request_id, row.state])
  );
}

it('ends every other pending request when expiry or withdrawal ends the waiting Turn', async () => {
  const other = await approval({ blocking: false });
  const owning = await approval();
  await withdrawGate(fixture.dataRoot, await target(), {
    ...ending(owning),
    actorId: USER_ID,
    actorAuthority: AUTHORITY,
    requestId: allocateEntityId('cap'),
  });
  // [C-T7]
  expect(turnRow().status).toBe('Cancelled');
  expect(storedGates()).toEqual({ [other.requestId]: 'ended', [owning.requestId]: 'ended' });
  expect((await getTurn(history(), turnId)).status).toBe('cancelled');
});

it('ends a request that expires later when an earlier expiry fails the waiting Turn', async () => {
  const soon = new Date(Date.now() + 60_000).toISOString();
  const owning = await approval({ expiresAt: soon });
  const later = await approval({ blocking: false });
  await expireGate(fixture.dataRoot, await target(), {
    ...ending(owning),
    now: new Date(Date.now() + 90_000).toISOString(),
  });
  // [C-T6]
  expect(turnRow().status).toBe('Failed');
  expect(storedGates()).toEqual({ [later.requestId]: 'ended', [owning.requestId]: 'ended' });
});

it('keeps a request that did not block its completed Turn, for a later decision', async () => {
  // A-PRT-59, A-PRT-65, A-PRT-68
  const granted = await approval({ blocking: false });
  const withdrawn = await approval({ blocking: false });
  await endTurn(history(), turnId, { outcome: 'completed' });
  expect(storedGates()).toEqual({
    [granted.requestId]: 'pending',
    [withdrawn.requestId]: 'pending',
  });
  const items = (await getTurnEvents(history(), turnId)).length;

  const { record: decided } = await respondGate(fixture.dataRoot, await target(), {
    approvalRequestId: granted.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    turnId,
    decision: 'granted',
    actorId: USER_ID,
    actorAuthority: AUTHORITY,
    decidingCredential: { kind: 'session', sessionId: 'ses_1', adminTokenId: 'tok_1' },
    requestId: allocateEntityId('cap'),
    expectedUpdatedAt: granted.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: turnRow().revision,
  });
  // The owner of the effect checks this credential again before it runs the effect.
  expect(decided.decidingActorContext).toMatchObject({
    userId: USER_ID,
    kind: 'session',
    sessionId: 'ses_1',
    adminTokenId: 'tok_1',
  });
  await withdrawGate(fixture.dataRoot, await target(), {
    ...ending(withdrawn),
    actorId: USER_ID,
    actorAuthority: AUTHORITY,
    requestId: allocateEntityId('cap'),
  });
  expect(storedGates()).toEqual({
    [granted.requestId]: 'resolved',
    [withdrawn.requestId]: 'ended',
  });
  // The ended Turn keeps the history that it ended with.
  expect((await getTurn(history(), turnId)).status).toBe('completed');
  expect(await getTurnEvents(history(), turnId)).toHaveLength(items);
});

const guestLeaves = async () =>
  getCoreStorageClient(fixture.dataRoot).write(
    await target(),
    workspaceStorageOperations.ops.memberRemove,
    {
      caller: {
        kind: 'user',
        userId: GUEST_ID,
        isDeploymentAdministrator: false,
        activeMemberWorkspaceIds: [fixture.workspaceId],
      },
      remove: {
        mode: 'leave',
        workspaceId: fixture.workspaceId,
        memberUserId: GUEST_ID,
        requestId: randomUUID(),
        expectedRevision: 1,
      },
    } as never
  );

function storedEndings() {
  return fixture.workspace
    .prepare(
      `SELECT request_id AS id, state, invalidating_event AS event, ending_actor_id AS actor
       FROM pending_requests ORDER BY created_at, request_id`
    )
    .all();
}

it('ends the requests of a person who leaves, and leaves a Turn that does not wait for them', async () => {
  // A-PRT-61
  const own = await approval({ blocking: false, responsibleUserId: GUEST_ID });
  const other = await approval({ blocking: false });
  await guestLeaves();
  expect(storedEndings()).toEqual(
    expect.arrayContaining([
      { id: own.requestId, state: 'ended', event: 'member-removed', actor: GUEST_ID },
      { id: other.requestId, state: 'pending', event: null, actor: null },
    ])
  );
  expect(turnRow().status).toBe('Running');
});

it('fails the Turn that waits for a person who leaves, together with its other requests', async () => {
  // A-PRT-61, A-PRT-68
  const other = await approval({ blocking: false });
  const second = await approval({ blocking: false, responsibleUserId: GUEST_ID });
  const owning = await approval({ responsibleUserId: GUEST_ID });
  await guestLeaves();
  expect(storedEndings()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: other.requestId, state: 'ended', event: 'turn_ended' }),
      expect.objectContaining({ id: second.requestId, state: 'ended', event: 'member-removed' }),
      expect.objectContaining({ id: owning.requestId, state: 'ended', event: 'member-removed' }),
    ])
  );
  const turn = await getTurn(history(), turnId);
  expect(turn).toMatchObject({
    status: 'failed',
    error: { code: 'pending_request_invalidated' },
  });
  expect(turn.items.at(-1)).toMatchObject({ type: 'status', title: 'Request ended' });
});

it('ends a request that did not block when its Turn fails', async () => {
  const { requestId } = await approval({ blocking: false });
  await endTurn(history(), turnId, {
    outcome: 'failed',
    error: { code: 'internal', message: 'It broke.' },
  });
  expect(storedGates()).toEqual({ [requestId]: 'ended' });
});

interface RespondInput {
  readonly approvalRequestId: string;
  readonly decision: 'granted' | 'denied';
  readonly expectedUpdatedAt: string;
}
type Handler = (ctx: unknown, input: RespondInput, grant: unknown) => unknown;

/** Runs the real `gate.respond` registration with only its handler replaced. */
async function respondWith(input: RespondInput, replace: (original: Handler) => Handler) {
  const [entries] = Object.getOwnPropertySymbols(gateStorageOperations).map(
    (symbol) => (gateStorageOperations as unknown as Record<symbol, unknown>)[symbol]
  ) as [Array<{ op: string; families: Set<string>; handler: Handler }>];
  const entry = entries.find((candidate) => candidate.op === 'gate.respond');
  if (!entry) throw new Error('gate.respond is not registered.');
  const bundle = defineOwnerStorageOperations('History', {
    respond: {
      ...entry,
      families: [...entry.families],
      handler: replace(entry.handler),
    },
  } as never) as unknown as SealedStorageOperationBundle;
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const sqlite = new Database(target.dbPath);
  try {
    return executeRegisteredStorageWrite(
      createStorageOperationRegistry([bundle]),
      sqlite,
      target.dbKey,
      'workspace',
      1,
      'gate.respond',
      {
        ...input,
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        actorId: USER_ID,
        actorAuthority: AUTHORITY,
        requestId: 'req-1',
        expectedGeneration: 1,
        expectedTurnRevision: turnRow().revision,
      }
    );
  } finally {
    sqlite.close();
  }
}

function footprint() {
  const count = (table: string) =>
    (fixture.workspace.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    gates: storedGates(),
    turn: turnRow(),
    entries: count('control_product_entries'),
    commits: count('lifecycle_original_commits'),
    receipts: count('idempotency_requests'),
    audits: count('audit_events'),
  };
}

it.each([
  [
    'decides another request than the admitted one',
    (other: GateRecord) =>
      (original: Handler): Handler =>
      (ctx, input, grant) =>
        original(
          ctx,
          { ...input, approvalRequestId: other.requestId, expectedUpdatedAt: other.updatedAt },
          grant
        ),
  ],
  [
    'decides the opposite of the admitted decision',
    () =>
      (original: Handler): Handler =>
      (ctx, input, grant) =>
        original(ctx, { ...input, decision: 'denied' }, grant),
  ],
  [
    'reports a decision that it never stored',
    (_other: GateRecord, owning: GateRecord) => (): Handler => () => ({
      ...owning,
      state: 'resolved',
      resolution: 'granted',
      decidingActor: { kind: 'user', id: USER_ID },
      decidedAt: owning.updatedAt,
    }),
  ],
])('commits nothing when the handler %s', async (_name, replacement) => {
  const other = await approval({ blocking: false });
  const owning = await approval();
  const before = footprint();
  const input = {
    approvalRequestId: owning.requestId,
    decision: 'granted' as const,
    expectedUpdatedAt: owning.updatedAt,
  };
  await expect(respondWith(input, replacement(other, owning))).rejects.toMatchObject({
    code: 'integrity',
  });
  expect(footprint()).toEqual(before);

  // The admitted decision is still open, and the unchanged handler completes it.
  await respondWith(input, (original) => original);
  expect(footprint()).toMatchObject({
    gates: { [other.requestId]: 'pending', [owning.requestId]: 'resolved' },
    turn: { status: 'Queued' },
    // The decision Item, with its creation and its completion in the Turn's stream.
    entries: before.entries + 3,
    receipts: before.receipts + 1,
  });
});

it('answers with the decided request when the handler returns another one', async () => {
  const other = await approval({ blocking: false });
  const owning = await approval();
  const input = {
    approvalRequestId: owning.requestId,
    decision: 'granted' as const,
    expectedUpdatedAt: owning.updatedAt,
  };
  const first = await respondWith(input, (original) => (ctx, value, grant) => {
    original(ctx, value, grant);
    return other;
  });
  expect(first).toMatchObject({
    replayed: false,
    value: { requestId: owning.requestId, state: 'resolved', resolution: 'granted' },
  });
  expect(await respondWith(input, (original) => original)).toEqual({
    replayed: true,
    value: first.value,
  });
});

it.each([
  [
    'expiry',
    { status: 'failed', error: { code: 'pending_request_expired' } },
    'error',
    async () => {
      const owning = await approval({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
      await expireGate(fixture.dataRoot, await target(), {
        ...ending(owning),
        now: new Date(Date.now() + 90_000).toISOString(),
      });
    },
  ],
  [
    'withdrawal',
    { status: 'cancelled' },
    'aborted',
    async () => {
      await withdrawGate(fixture.dataRoot, await target(), {
        ...ending(await approval()),
        actorId: USER_ID,
        actorAuthority: AUTHORITY,
        requestId: allocateEntityId('cap'),
      });
    },
  ],
])('closes the stream of a Turn that %s ends', async (_name, turn, stopReason, end) => {
  await end();
  expect(await getTurn(history(), turnId)).toMatchObject(turn);
  expect((await getTurnEvents(history(), turnId)).at(-1)).toMatchObject({
    event: 'turn.completed',
    data: { stopReason },
  });
});

function capturedCall(serverId: string, toolName: string) {
  const canonicalArgumentsJson = '{"x":1}';
  return {
    serverId,
    toolName,
    canonicalArgumentsJson,
    argumentsDigest: sha256CanonicalJson({ x: 1 }),
  };
}

it('A-POL-106: ends open Turn-bound built-in Tool approvals on normal Turn completion while keeping surviving requests open', async () => {
  const workTool = await approval({
    blocking: false,
    call: capturedCall('openkit-work', 'work_artifact_submit'),
  });
  const genTool = await approval({
    blocking: false,
    call: capturedCall('openkit-generative', 'kernel_apps_create'),
  });
  const actionTool = await approval({
    blocking: false,
    call: capturedCall('openkit-generative', 'action_call'),
  });
  const teamTool = await approval({
    blocking: false,
    call: capturedCall('team-tool', 'echo'),
  });
  const plain = await approval({ blocking: false });

  await endTurn(history(), turnId, { outcome: 'completed', limit: 'length' });

  expect(storedEndings()).toEqual(
    expect.arrayContaining([
      {
        id: workTool.requestId,
        state: 'ended',
        event: 'turn_ended',
        actor: 'system:turn-ending',
      },
      {
        id: genTool.requestId,
        state: 'ended',
        event: 'turn_ended',
        actor: 'system:turn-ending',
      },
      { id: actionTool.requestId, state: 'pending', event: null, actor: null },
      { id: teamTool.requestId, state: 'pending', event: null, actor: null },
      { id: plain.requestId, state: 'pending', event: null, actor: null },
    ])
  );
});

it('A-POL-106, A-PRT-72: settles lingering Turn-bound approvals on already-ended Turns at boot and refuses approving them beforehand', async () => {
  const workTool = await approval({
    blocking: false,
    call: capturedCall('openkit-work', 'work_artifact_submit'),
  });
  const actionTool = await approval({
    blocking: false,
    call: capturedCall('openkit-generative', 'action_call'),
  });

  // Simulate a retained database whose Turn completed before this check existed.
  fixture.workspace
    .prepare(`UPDATE control_turns SET status = 'Completed' WHERE id = ?`)
    .run(turnId);

  // Defense-in-depth: even before boot settlement runs, approving the Turn-bound request is refused.
  await expect(
    respondGate(fixture.dataRoot, await target(), {
      approvalRequestId: workTool.requestId,
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      decision: 'granted',
      actorId: USER_ID,
      actorAuthority: AUTHORITY,
      requestId: allocateEntityId('cap'),
      expectedUpdatedAt: workTool.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: turnRow().revision,
    })
  ).rejects.toMatchObject({ code: 'pending_request_parent_invalid' });

  await settleEndedTurnGates(fixture.dataRoot);

  expect(storedEndings()).toEqual(
    expect.arrayContaining([
      {
        id: workTool.requestId,
        state: 'ended',
        event: 'turn_ended',
        actor: 'system:turn-ending',
      },
      { id: actionTool.requestId, state: 'pending', event: null, actor: null },
    ])
  );
});
