import { createHash, randomUUID } from 'node:crypto';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { WorkerObservationDataSchema } from '@openkit/worker-protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openThread } from '../history/thread-commands.js';
import { recordTurnObservation } from '../history/turn-observations.js';
import { createTurnOperations } from '../history/turn-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { createWorkerObservationKeeper } from '../runtime/worker-observations.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { openWorkspaceDbBesideCore } from './test-support/databases-beside-core.js';

const owner = 'usr_00000000-0000-7000-8000-000000000001';
const member = 'usr_00000000-0000-7000-8000-000000000002';
let fixture: WorkspaceFixture;

beforeEach(async () => {
  fixture = await createWorkspaceFixture([owner, member]);
});
afterEach(() => fixture.close());

const time = (sequence: number) => new Date(1_800_000_000_000 + sequence).toISOString();

async function worker() {
  const { dataRoot, workspaceId } = fixture;
  const context = (userId: string) =>
    ({
      caller: {
        kind: 'user',
        userId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      },
      scope: { kind: 'workspace', workspaceId },
    }) as AdmittedOperationContext;
  const { id: threadId } = await openThread(
    workspaceHistory(dataRoot, workspaceId, context(owner).caller),
    {
      actor: { kind: 'user', id: owner },
      authentication: null,
      userId: owner,
      visibility: 'private',
      requestId: randomUUID(),
      name: 'Private',
    }
  );
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const { id: turnId } = await createTurn(history, {
    turn: {
      id: allocateEntityId('tu'),
      owner: history.owner,
      threadId,
      agentId: 'worker',
      triggerActor: { kind: 'user', id: owner },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Work',
    start: true,
  });
  const keep = createWorkerObservationKeeper(history, turnId, []);
  let sequence = 0;
  const emit = async (fact: Record<string, unknown>, body?: string) => {
    const observationId = `obs-${++sequence}`;
    await keep({
      type: 'observation.recorded',
      data: WorkerObservationDataSchema.parse({
        observationId,
        sourceRef: 'source',
        sourceSequence: sequence,
        observedAt: time(sequence),
        fact,
        content: body
          ? {
              state: 'expected',
              mediaType: 'text/plain',
              boundary: 'runtime.assistant.text',
              bytes: Buffer.byteLength(body),
              chunkCount: 1,
              sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
            }
          : { state: 'not-applicable' },
      }),
    });
    if (body)
      await keep({
        type: 'observation.content.chunk',
        data: {
          observationId,
          chunkIndex: 0,
          byteOffset: 0,
          encoding: 'base64',
          data: Buffer.from(body).toString('base64'),
        },
      });
  };
  return {
    history,
    turnId,
    threadId,
    context,
    emit,
    coverage: (coverage: string, reason?: string) =>
      emit({
        kind: 'coverage',
        runtimeOriginRef: null,
        family: 'child-metadata',
        coverage,
        ...(reason && { reason }),
      }),
    origin: (runtimeOriginRef: string, phase: string, parentRuntimeOriginRef?: string) =>
      emit({
        kind: 'origin',
        runtimeOriginRef,
        phase,
        ...(parentRuntimeOriginRef && { parentRuntimeOriginRef }),
      }),
    async read(userId = owner) {
      const result = await createTurnOperations(dataRoot)['turn.read'](
        { workspaceId, threadId, turnId },
        context(userId)
      );
      expect(JSON.stringify(result)).not.toContain('private-');
      return OPERATION_DEFINITIONS['turn.read'].outputSchema.parse(result).childActivity;
    },
  };
}

it('distinguishes missing observations from Pi without child reporting', async () => {
  const pi = await worker();
  expect(await pi.read()).toEqual({ reporting: 'unknown' });
  await pi.coverage('unsupported');
  expect(await pi.read()).toEqual({ reporting: 'unsupported' });
});

it('reports zero only after positive collection', async () => {
  const codex = await worker();
  await codex.coverage('collecting');
  expect(await codex.read()).toEqual({
    reporting: 'complete',
    counts: { running: 0, ended: 0, failed: 0, unknown: 0 },
    children: [],
  });
});

it('keeps each child once across status-only updates and never discloses private activity (A-RUN-17)', async () => {
  const w = await worker();
  await w.coverage('collecting');
  await w.origin('parent', 'running');
  await w.origin('private-id', 'observed', 'parent');
  await w.origin('private-id', 'running');
  await w.origin('private-id', 'running', 'parent');
  await w.emit({
    kind: 'tool',
    runtimeOriginRef: 'private-id',
    callRef: 'tool',
    toolName: 'private-name',
    phase: 'failed',
  });
  await w.emit(
    {
      kind: 'assistant',
      runtimeOriginRef: 'private-id',
      messageRef: 'private-message',
      representation: 'snapshot',
      phase: 'completed',
    },
    'private-response'
  );
  expect(await w.read()).toEqual({
    reporting: 'complete',
    counts: { running: 1, ended: 0, failed: 0, unknown: 0 },
    children: [{ state: 'running', firstObservedAt: time(3), lastObservedAt: time(5) }],
  });
  await w.origin('private-id', 'failed');
  await w.origin('private-id', 'closed');
  await w.origin('second', 'closed', 'parent');
  await w.coverage('ended');
  expect(await w.read()).toEqual({
    reporting: 'complete',
    counts: { running: 0, ended: 1, failed: 1, unknown: 0 },
    children: [
      { state: 'failed', firstObservedAt: time(3), lastObservedAt: time(9) },
      { state: 'ended', firstObservedAt: time(10), lastObservedAt: time(10) },
    ],
  });
  await expect(w.read(member)).rejects.toMatchObject({ code: 'not_found' });
});

it('does not close a child on native Turn completion or keep it running after its parent Turn', async () => {
  const w = await worker();
  await w.coverage('collecting');
  await w.origin('one', 'started', 'root');
  await w.origin('one', 'completed');
  await w.origin('two', 'running', 'root');
  await w.coverage('ended');
  expect(await w.read()).toMatchObject({ counts: { running: 1, ended: 0, failed: 0, unknown: 1 } });
  await endTurn(w.history, w.turnId, {
    outcome: 'failed',
    error: { code: 'internal_error', message: 'Stopped.' },
  });
  expect(await w.read()).toMatchObject({ counts: { running: 0, ended: 0, failed: 0, unknown: 2 } });
});

it.each(['collecting', 'off'])(
  'excludes OpenCode origins before the %s marker',
  async (coverage) => {
    const w = await worker();
    await w.origin('old', 'unknown', 'root');
    await w.coverage(coverage);
    if (coverage === 'off') expect(await w.read()).toEqual({ reporting: 'unknown' });
    await w.origin('new', 'unknown', 'root');
    expect(await w.read()).toMatchObject({
      counts: { running: 0, ended: 0, failed: 0, unknown: 1 },
      children: [{ state: 'unknown', firstObservedAt: time(3), lastObservedAt: time(3) }],
    });
  }
);

it('keeps a failed baseline partial when collection ends, without claiming any earlier child', async () => {
  const w = await worker();
  await w.origin('old', 'unknown', 'root');
  await w.coverage('unavailable', 'collector-failed');
  await w.coverage('ended');
  expect(await w.read()).toEqual({
    reporting: 'partial',
    counts: { running: 0, ended: 0, failed: 0, unknown: 0 },
    children: [],
  });
});

it('retains source gaps after collection ends', async () => {
  const w = await worker();
  await w.coverage('collecting');
  await w.origin('one', 'running', 'root');
  await w.coverage('unavailable', 'limit-exceeded');
  await w.coverage('ended');
  expect(await w.read()).toMatchObject({ reporting: 'partial', counts: { running: 1 } });
});

it('reports a partial list at the Turn observation cutoff', async () => {
  const cut = await worker();
  await cut.coverage('collecting');
  expect(
    await recordTurnObservation(cut.history, cut.turnId, {
      id: 'wide',
      ts: time(2),
      type: 'model.observed',
      obs: 'llm-gateway',
      payload: { text: 'x'.repeat(66_000) },
    })
  ).toBe('full');
  expect(await cut.read()).toMatchObject({ reporting: 'partial' });
});

it('counts beyond the 32 shown, prioritizing running, failed, unknown, ended and then recency', async () => {
  const w = await worker();
  await w.coverage('collecting');
  await w.origin('c', 'running', 'root');
  await w.origin('b', 'failed', 'root');
  await w.origin('a', 'observed', 'root');
  for (let i = 0; i < 32; i++) await w.origin(`child-${i}`, 'closed', 'root');
  const summary = await w.read();
  expect(summary).toMatchObject({
    reporting: 'complete',
    counts: { running: 1, failed: 1, unknown: 1, ended: 32 },
  });
  if (!summary || !('children' in summary)) throw new Error('Missing children');
  expect(summary.children).toHaveLength(32);
  expect(summary.children.slice(0, 4).map((child) => child.state)).toEqual([
    'running',
    'failed',
    'unknown',
    'ended',
  ]);
  expect(summary.children[0]?.lastObservedAt).toBe(time(2));
  expect(summary.children[3]?.lastObservedAt).toBe(time(36));
  expect(summary.children.at(-1)?.lastObservedAt).toBe(time(8));
});

it('allows a child without reported times and rejects invented identity or text in the App read', async () => {
  const w = await worker();
  const turn = await createTurnOperations(fixture.dataRoot)['turn.read'](
    {
      workspaceId: fixture.workspaceId,
      threadId: w.threadId,
      turnId: w.turnId,
    },
    w.context(owner)
  );
  const schema = OPERATION_DEFINITIONS['turn.read'].outputSchema;
  const result = (child: object) => ({
    ...turn,
    childActivity: {
      reporting: 'partial',
      counts: { running: 0, ended: 0, failed: 0, unknown: 1 },
      children: [child],
    },
  });
  const observed = { state: 'unknown' };
  expect(schema.parse(result(observed)).childActivity).toEqual(result(observed).childActivity);
  expect(schema.safeParse(result({ ...observed, name: 'private-name' })).success).toBe(false);
  expect(schema.safeParse(result({ ...observed, prompt: 'private-content' })).success).toBe(false);
});

// Only the storage fixture can damage a row after normal admission.
it.each([
  ['unreadable JSON', "'{'"],
  ['a missing envelope', "'{}'"],
  ['a missing timestamp', "json_remove(record_json, '$.ts')"],
  ['an unsupported version', "json_set(record_json, '$.v', 0)"],
  ['a missing fact', "json_remove(record_json, '$.payload.fact')"],
  ['a different Turn', "json_set(record_json, '$.turnId', 'other')"],
  ['a different sequence', "json_set(record_json, '$.seq', 8)"],
])('keeps the Turn and observed children when a row has %s', async (_, damage) => {
  const w = await worker();
  await w.coverage('collecting');
  await w.origin('damaged', 'running', 'root');
  await w.origin('healthy', 'failed', 'root');
  expect(await w.read()).toMatchObject({
    reporting: 'complete',
    counts: { running: 1, failed: 1 },
  });

  const { sqlite } = openWorkspaceDbBesideCore(fixture.dataRoot, fixture.workspaceId);
  try {
    if (damage === "'{'") sqlite.pragma('ignore_check_constraints = ON');
    const change = sqlite
      .prepare(
        `UPDATE control_work_observations SET record_json = ${damage}
       WHERE turn_id = ? AND id = 'worker:obs-2'`
      )
      .run(w.turnId);
    expect(change.changes).toBe(1);
  } finally {
    sqlite.close();
  }
  expect(await w.read()).toEqual({
    reporting: 'partial',
    counts: { running: 0, ended: 0, failed: 1, unknown: 0 },
    children: [{ state: 'failed', firstObservedAt: time(3), lastObservedAt: time(3) }],
  });
  await expect(w.read(member)).rejects.toMatchObject({ code: 'not_found' });
});
