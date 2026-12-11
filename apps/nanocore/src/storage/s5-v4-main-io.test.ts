/** S5-V4-L2 witnesses for the retirement cover input and the F8 Main boundary. */
import { expect, it, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import { ProviderRegistry } from '../providers/registry.js';
import { DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { observeMainLoop } from '../test-support/load-observe.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { traceMainIo, traceMainIoControls } from '../test-support/main-io-trace.js';
import { createS5LiveCoreFixture } from '../test-support/native-task-admission.js';
import { withStockNanoHostStopPeer } from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { serverStoragePath } from './db.js';
import { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';

vi.mock('better-sqlite3', async (load) => {
  const actual = await load<typeof import('better-sqlite3')>();
  const { traceMainDatabase } = await import('../test-support/main-io-trace.js');
  return { ...actual, default: traceMainDatabase(actual.default) };
});

/** Starts the real Task path with a controllable native peer. */
function createFixture(cleanups: Array<() => Promise<void>>, label: string) {
  return createS5LiveCoreFixture((cleanup) => cleanups.push(cleanup), label, {
    registerMembership: (coreDb) =>
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: DEMO_WORKSPACE_ID,
      }),
    providerRegistry: new ProviderRegistry([
      {
        defaultModel: 'openai/gpt-5.2',
        displayName: 'S5 v4 L2 witness provider',
        id: 'agent-openrouter',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });
}

it('limits a retirement cover request to its original decision coordinates [S5-V4-D12]', () => {
  const cover = ControlHarnessLifecycleInputSchema.options.find(
    ({ shape }) => shape.kind.value === 'worker-retirement.cover'
  );
  expect(Object.keys(cover!.shape).sort()).toEqual([
    'attemptId',
    'expectedRevision',
    'kind',
    'requestDigest',
    'timestamp',
  ]);
});

it('counts every synchronous Main SQLite and physical-identity operation by phase [S5-V4-L2-F8]', async () => {
  const cleanups: Array<() => Promise<void>> = [];
  try {
    const live = await createFixture(cleanups, 'v4-l2-main-io');
    const nativePath = serverStoragePath(live.dataRoot, 'nanohost');
    // Change one call against the no-op control. Preparing a statement before the trace does not hide it.
    expect(await traceMainIoControls(nativePath)).toEqual([
      { identity: 0, open: 0, query: 0 },
      { identity: 0, open: 1, query: 0 },
      { identity: 0, open: 0, query: 1 },
      { identity: 1, open: 0, query: 0 },
    ]);

    const readiness = await traceMainIo(async () => {
      const admitted = await prepareNanoHostOwner(live.coreDb, { enabled: () => true });
      if (admitted.state !== 'ready') throw new Error('Expected admitted NanoHost readiness.');
      const target = await admitted.value.owner.readRuntimeTarget('target_local');
      if (target.state !== 'ready' || !target.value?.physicalEpoch) {
        throw new Error('The readiness probe requires the admitted target.');
      }
      await withStockNanoHostStopPeer(
        live.coreDb,
        { ...target.value, physicalEpoch: target.value.physicalEpoch },
        async () => undefined
      );
    });
    const cold = await traceMainIo(async () => {
      const turnId = await live.startTask(
        '019af588-0201-7000-8000-000000000001',
        'S5 v4 L2 cold Create Main I/O witness'
      );
      await live.native.executionFor(turnId).launched.promise;
      return turnId;
    });
    expect(live.readOpenAttempts().some((attempt) => attempt.turnId === cold.value)).toBe(true);
    const interrupt = await traceMainIo(async () => {
      const response = await live.interruptTurn('019af588-0201-7000-8000-000000000002', cold.value);
      expect(response.status).toBe(200);
      await live.native.executionFor(cold.value).completion.promise;
      await live.native.executionFor(cold.value).execution;
    });
    await vi.waitFor(() => expect(live.readOpenAttempts()).toEqual([]), { timeout: 10_000 });
    expect(live.native.effects.filter(({ kind }) => kind === 'sandbox.create')).toHaveLength(1);
    process.stdout.write(
      `S5-V4-L2-F8-MAIN-IO ${JSON.stringify({ readiness: readiness.counts, cold: cold.counts, interrupt: interrupt.counts })}\n`
    );
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 60_000);

// The full suite runs with competing workers. Select this gate in the dedicated uncontended run.
it.runIf(process.env.OPENKIT_S5_F8_UNCONTENDED === '1')(
  'keeps uncontended normal Task Main-loop p99 at or below 20 ms [S5-V4-L2-F8-P99]',
  async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const live = await createFixture(cleanups, 'v4-l2-main-loop-p99');
      const observation = observeMainLoop();
      if (!observation) throw new Error('The Main-loop observer is required.');
      const turnId = await live.startTask(
        '019af588-0201-7000-8000-000000000005',
        'S5 v4 L2 uncontended normal Task p99 witness'
      );
      await live.native.executionFor(turnId).launched.promise;
      const result = observation.finish();
      process.stdout.write(`S5-V4-L2-F8-P99 ${JSON.stringify(result)}\n`);
      expect(result.samples).toBeGreaterThan(0);
      expect(result.p99Ms).toBeLessThanOrEqual(20);
      const response = await live.interruptTurn('019af588-0201-7000-8000-000000000006', turnId);
      expect(response.status).toBe(200);
      await live.native.executionFor(turnId).completion.promise;
      await live.native.executionFor(turnId).execution;
      await vi.waitFor(() => expect(live.readOpenAttempts()).toEqual([]), { timeout: 10_000 });
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  },
  60_000
);
