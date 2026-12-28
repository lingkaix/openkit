import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordServerAuditEvent, recordWorkspaceAuditEvent } from '../audit-events.js';
import { createAuditOperations } from '../entry/audit-operations.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { openThread } from './thread-commands.js';
import { createTurnOperations } from './turn-operations.js';
import { getTurn, workspaceHistory } from './work-history.js';
import { createTurn, endTurn } from './work-history-writes.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';

let fixture: WorkspaceFixture;
let privateThread: string;
let turnId: string;

const contextOf = (userId: string) => {
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  return {
    kind: 'public',
    actor: { userId, kind: 'session' },
    actorRef: { kind: 'user', id: userId },
    caller,
    scope: { kind: 'workspace', workspaceId: fixture.workspaceId },
  } as AdmittedOperationContext;
};

beforeEach(async () => {
  fixture = await createWorkspaceFixture([OWNER, MEMBER]);
  const { dataRoot, workspaceId } = fixture;
  ({ id: privateThread } = await openThread(
    workspaceHistory(dataRoot, workspaceId, contextOf(OWNER).caller),
    {
      actor: { kind: 'user', id: OWNER },
      authentication: null,
      userId: OWNER,
      visibility: 'private',
      requestId: randomUUID(),
      name: 'Mine',
    }
  ));
  ({ id: turnId } = await createTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
    turn: {
      id: allocateEntityId('tu'),
      owner: { kind: 'workspace', workspaceId },
      threadId: privateThread,
      triggerActor: { kind: 'user', id: OWNER },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
  }));
});
afterEach(() => fixture.close());

it('leaves the audit of a private Thread out of the list of another member', async () => {
  const { dataRoot, workspaceId } = fixture;
  const event = { action: 'probe', outcome: 'succeeded', summary: 'Probe.', workspaceId } as const;
  const [inPrivate, general] = [
    await recordWorkspaceAuditEvent(dataRoot, { ...event, threadId: privateThread }),
    await recordWorkspaceAuditEvent(dataRoot, event),
  ];
  const list = createAuditOperations(dataRoot)['audit.workspace-list'];
  const ids = async (userId: string) =>
    (await list({ workspaceId }, contextOf(userId))).auditEvents.map(({ id }) => id);
  expect(await ids(OWNER)).toEqual(expect.arrayContaining([inPrivate.id, general.id]));
  const seen = await ids(MEMBER);
  expect(seen).toContain(general.id);
  expect(seen).not.toContain(inPrivate.id);
});

it('leaves a server event of a private Thread out of the list of another member', async () => {
  const { dataRoot, workspaceId } = fixture;
  const event = {
    action: 'probe.server',
    outcome: 'succeeded' as const,
    summary: 'Server probe.',
    workspaceId,
  };
  const [hidden, open, gone] = await Promise.all([
    recordServerAuditEvent(dataRoot, { ...event, threadId: privateThread }),
    recordServerAuditEvent(dataRoot, event),
    recordServerAuditEvent(dataRoot, { ...event, threadId: allocateEntityId('th') }),
  ]);
  const list = createAuditOperations(dataRoot)['audit.workspace-list'];
  const ids = async (userId: string) =>
    (await list({ workspaceId }, contextOf(userId))).auditEvents.map(({ id }) => id);
  const owner = await ids(OWNER);
  expect(owner).toEqual(expect.arrayContaining([hidden.id, open.id]));
  expect(owner).not.toContain(gone.id);
  const seen = await ids(MEMBER);
  expect(seen).toContain(open.id);
  expect(seen).not.toContain(hidden.id);
  expect(seen).not.toContain(gone.id);
});

it('gives every audit event once over the pages, newest first', async () => {
  const { dataRoot, workspaceId } = fixture;
  for (let index = 0; index < 205; index += 1)
    await recordWorkspaceAuditEvent(dataRoot, {
      action: `probe.${index}`,
      outcome: 'succeeded',
      summary: 'Probe.',
      workspaceId,
    });
  const list = createAuditOperations(dataRoot)['audit.workspace-list'];
  const whole = (await list({ workspaceId }, contextOf(OWNER))).auditEvents.map(({ id }) => id);
  const paged: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ workspaceId, limit: 60, cursor }, contextOf(OWNER));
    paged.push(...page.auditEvents.map(({ id }) => id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(whole.length).toBeGreaterThanOrEqual(205);
  expect(paged).toEqual(whole);
  await expect(
    Promise.resolve(list({ workspaceId, cursor: 'x' }, contextOf(OWNER)))
  ).rejects.toMatchObject({ code: 'invalid_request' });
});

it('keeps each feedback of a Turn, also of two at once, and hides the Turn from others', async () => {
  const feedback = createTurnOperations(fixture.dataRoot)['turn.feedback'];
  await Promise.all([
    feedback({ turnId, requestId: randomUUID(), rating: 'good', note: 'First' }, contextOf(OWNER)),
    feedback({ turnId, requestId: randomUUID(), rating: 'bad', note: 'Second' }, contextOf(OWNER)),
  ]);
  const last = await feedback(
    { turnId, requestId: randomUUID(), rating: null, note: null },
    contextOf(OWNER)
  );
  expect(last).toMatchObject({ turnId, rating: null, note: null });
  expect(last.history.map(({ note }) => note)).toEqual(['First', 'Second', null]);
  await expect(
    Promise.resolve(
      feedback({ turnId, requestId: randomUUID(), rating: 'good', note: null }, contextOf(MEMBER))
    )
  ).rejects.toMatchObject({ code: 'not_found', status: 404 });
});

it('reads a Turn only through its own Thread', async () => {
  const read = createTurnOperations(fixture.dataRoot)['turn.read'];
  const input = { workspaceId: fixture.workspaceId, threadId: privateThread, turnId };
  expect(await read(input, contextOf(OWNER))).toMatchObject({
    id: turnId,
    status: 'running',
    contextPackageDigest: null,
  });
  for (const attempt of [
    read({ ...input, threadId: allocateEntityId('th') }, contextOf(OWNER)),
    read(input, contextOf(MEMBER)),
  ])
    await expect(attempt).rejects.toMatchObject({ code: 'not_found' });
});

it('reads one state of a Turn that ends during the read', async () => {
  const { dataRoot, workspaceId } = fixture;
  const read = createTurnOperations(dataRoot, async () => {
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    await endTurn(history, turnId, {
      outcome: 'failed',
      error: { code: 'internal_error', message: 'Stopped.' },
    });
    const turn = await getTurn(history, turnId);
    return { contextPackageDigest: null, prepared: { turn, preparation: { state: 'failed' } } };
  })['turn.read'];
  const input = { workspaceId, threadId: privateThread, turnId };
  const turn = await read(input, contextOf(OWNER));
  expect(turn).toMatchObject({ status: 'failed', preparation: { state: 'failed' } });
  expect(turn.completedAt).not.toBeNull();
});
