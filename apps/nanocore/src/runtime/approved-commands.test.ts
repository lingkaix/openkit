import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  approvedCommandOperations,
  type CommandEffect,
  runApprovedCommand,
  settleInterruptedCommands,
} from './approved-commands.js';
import { createGate, respondGate } from './gate.js';
import { workspaceHistory } from './work-history.js';
import { createThread, createTurn } from './work-history-writes.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const TIME = '2026-12-22T00:00:00.000Z';
const OPERATION = 'memory.forget';
const AUTHORITY = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};

let fixture: StorageFixture;
let threadId: string;
let turnId: string;

beforeEach(async () => {
  fixture = createStorageFixture([USER]);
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
      triggerActor: { kind: 'user', id: USER },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Forget it',
    start: true,
  });
});
afterEach(() => fixture.close());

const history = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const target = () =>
  workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' as const });
const turnRevision = () =>
  (
    fixture.workspace.prepare('SELECT revision FROM control_turns WHERE id = ?').get(turnId) as {
      revision: number;
    }
  ).revision;

/** Asks the person to approve the command, and answers for them unless `decision` is left out. */
async function request(decision?: 'granted' | 'denied'): Promise<string> {
  const requestId = allocateEntityId('ar');
  const gate = await createGate(fixture.dataRoot, await target(), {
    requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'person',
    responsibleUserId: USER,
    expectedGeneration: 1,
    expectedTurnRevision: turnRevision(),
    blocking: false,
    policyVersionId: AUTHORITY.policyVersionId,
    approval: { kind: 'destructive-action', title: 'Forget?', description: 'Forget the page.' },
    governedIntent: { operation: OPERATION, page: 'p1' },
  });
  if (decision)
    await respondGate(fixture.dataRoot, await target(), {
      approvalRequestId: requestId,
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      decision,
      actorId: USER,
      actorAuthority: AUTHORITY,
      requestId: allocateEntityId('cap'),
      expectedUpdatedAt: gate.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: turnRevision(),
    });
  return requestId;
}

const stored = (requestId: string) =>
  fixture.workspace
    .prepare(
      `SELECT claim, disposition, disposition_reason AS reason, held_result_json AS held
       FROM pending_requests WHERE request_id = ?`
    )
    .get(requestId);

const run = (
  requestId: string,
  execute: (effect: CommandEffect) => Promise<Record<string, unknown>>,
  operation = OPERATION
) => runApprovedCommand(history(), { requestId, operation }, (_request, effect) => execute(effect));

/** A command whose write succeeds. */
const forget = () => {
  const write = vi.fn(async () => {});
  return {
    write,
    execute: async (effect: CommandEffect) => {
      await effect(write);
      return { page: 'p1' };
    },
  };
};

it('runs an approved command once and keeps its result for the requester', async () => {
  const requestId = await request('granted');
  const { write, execute } = forget();
  const attempts = await Promise.allSettled([run(requestId, execute), run(requestId, execute)]);
  expect(attempts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  await expect(run(requestId, execute)).rejects.toMatchObject({ code: 'pending_request_used' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(stored(requestId)).toEqual({
    claim: 'finished',
    disposition: 'approved-executed',
    reason: null,
    held: '{"page":"p1"}',
  });
});

it('runs nothing without an approval of exactly this command', async () => {
  const { write, execute } = forget();
  await expect(run(await request(), execute)).rejects.toMatchObject({
    code: 'pending_request_not_approved',
  });
  await expect(run(await request('denied'), execute)).rejects.toMatchObject({
    code: 'pending_request_already_decided',
  });
  const granted = await request('granted');
  await expect(run(granted, execute, 'vault.grant-issue')).rejects.toMatchObject({
    code: 'pending_request_not_found',
  });
  expect(write).not.toHaveBeenCalled();
  expect(stored(granted)).toMatchObject({ claim: 'unclaimed', disposition: null });
});

it.each([
  [
    'refused before its effect',
    async () => {
      throw new OperationError('stale', 'The page changed.', 409);
    },
    'execution-error',
  ],
  [
    'refused by the storage of its effect',
    (effect: CommandEffect) =>
      effect(async () => {
        throw new ControlStoreWorkerError('constraint', 'not-committed');
      }),
    'execution-error',
  ],
  [
    'cut off during its effect',
    (effect: CommandEffect) =>
      effect(async () => {
        throw new ControlStoreWorkerError('commit-unknown', 'unknown');
      }),
    'outcome-unknown',
  ],
  [
    'refused after a first effect',
    async (effect: CommandEffect) => {
      await effect(async () => {});
      throw new OperationError('stale', 'The page changed.', 409);
    },
    'outcome-unknown',
  ],
  ['finished without an effect', async () => ({ page: 'p1' }), 'execution-error'],
] as const)(
  'records a command that was %s, and never repeats it',
  async (_name, execute, disposition) => {
    const requestId = await request('granted');
    await expect(run(requestId, execute as never)).rejects.toThrow();
    expect(stored(requestId)).toMatchObject({ claim: 'finished', disposition, held: null });
    const again = forget();
    await expect(run(requestId, again.execute)).rejects.toMatchObject({
      code: 'pending_request_used',
    });
    expect(again.write).not.toHaveBeenCalled();
  }
);

it.each([
  [
    'thread-not-active',
    () => fixture.workspace.prepare("UPDATE control_threads SET status = 'archived'").run(),
  ],
  [
    // The person left the Workspace and joined it again.
    'responsible-user-lost',
    () => fixture.workspace.prepare('UPDATE workspace_members SET revision = revision + 1').run(),
  ],
])('does not run a command after its approval lost its ground: %s', async (reason, lose) => {
  const requestId = await request('granted');
  lose();
  const { write, execute } = forget();
  await expect(run(requestId, execute)).rejects.toMatchObject({
    code: 'pending_request_invalidated',
  });
  expect(write).not.toHaveBeenCalled();
  expect(stored(requestId)).toMatchObject({
    claim: 'finished',
    disposition: 'denied-not-executed',
    reason,
  });
});

it('records a command that a restart interrupted as unknown', async () => {
  const interrupted = await request('granted');
  const waiting = await request('granted');
  await getCoreStorageClient(fixture.dataRoot).write(
    await target(),
    approvedCommandOperations.ops.claim,
    {
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      caller: CORE_CALLER,
      requestId: interrupted,
      operation: OPERATION,
    }
  );
  await settleInterruptedCommands(fixture.dataRoot);
  expect(stored(interrupted)).toMatchObject({
    claim: 'finished',
    disposition: 'outcome-unknown',
    reason: 'restart',
  });
  expect(stored(waiting)).toMatchObject({ claim: 'unclaimed', disposition: null });
});
