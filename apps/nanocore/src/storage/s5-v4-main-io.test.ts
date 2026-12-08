/**
 * S5-V4-L2 witnesses for design v4.1 mechanism 01 and fixed boundary F8.
 * The Main isolate must not open the NanoHost file or query original placement while Boot
 * readiness and the first live sandbox Create decide against the admitted Native owner.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import { ProviderRegistry } from '../providers/registry.js';
import { DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createS5LiveCoreFixture } from '../test-support/native-task-admission.js';
import { withStockNanoHostStopPeer } from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { serverStoragePath } from './db.js';
import { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';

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

describe('S5 v4.1 L2 Main I/O authority', () => {
  it('keeps NanoHost readiness and first sandbox Create placement reads off Main [S5-V4-L2-F8]', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    const live = await createS5LiveCoreFixture(
      (cleanup) => cleanups.push(cleanup),
      'v4-l2-main-io',
      {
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
      }
    );
    const nativePath = serverStoragePath(live.dataRoot, 'nanohost');
    const priorStackTraceLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const sqlObservations: Array<{ sql: string; stack: string }> = [];
    const fileObservations: Array<{ operation: string; path: string; stack: string }> = [];
    const realPrepare = Database.prototype.prepare;
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
      this: Database.Database,
      sql: string
    ) {
      sqlObservations.push({ sql, stack: new Error().stack ?? '' });
      return realPrepare.call(this, sql);
    });
    const realStat = fs.statSync;
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation((...args) => {
      fileObservations.push({
        operation: 'statSync',
        path: String(args[0]),
        stack: new Error().stack ?? '',
      });
      return Reflect.apply(realStat, fs, args);
    });
    const realRealpath = fs.realpathSync;
    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation((...args) => {
      fileObservations.push({
        operation: 'realpathSync',
        path: String(args[0]),
        stack: new Error().stack ?? '',
      });
      return Reflect.apply(realRealpath, fs, args);
    });
    syncBuiltinESMExports();

    try {
      // TA-10 controls: change only the deciding operation to a direct Main read of the same
      // SQL field and physical file. Each spy must observe its prohibited operation.
      expect(() => live.coreDb.sqlite.prepare('SELECT original_placement_json')).toThrow();
      expect(
        prepareSpy.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('original_placement_json')
        )
      ).toBe(true);
      fs.statSync(nativePath);
      expect(statSpy.mock.calls.some(([path]) => String(path) === nativePath)).toBe(true);
      prepareSpy.mockClear();
      statSpy.mockClear();
      realpathSpy.mockClear();
      sqlObservations.length = 0;
      fileObservations.length = 0;

      // Rejoin the real admitted owner, then read the live target through the readiness binding.
      const readiness = await prepareNanoHostOwner(live.coreDb, { enabled: () => true });
      expect(readiness.state).toBe('ready');
      if (readiness.state !== 'ready') throw new Error('Expected admitted NanoHost readiness.');
      const owner = readiness.value.owner;
      type RuntimeTargetRead = Awaited<ReturnType<typeof owner.readRuntimeTarget>>;
      const evolvingOwner = owner as typeof owner & {
        readRuntimeTargetOffMain?: (targetId: string) => Promise<RuntimeTargetRead>;
      };
      // The fallback keeps this exact witness executable and red on the landing parent.
      const runtimeTarget = evolvingOwner.readRuntimeTargetOffMain
        ? await evolvingOwner.readRuntimeTargetOffMain('target_local')
        : await evolvingOwner.readRuntimeTarget('target_local');
      expect(runtimeTarget).toMatchObject({
        state: 'ready',
        value: { targetId: 'target_local' },
      });
      const readinessMainFileReads = fileObservations.filter(
        ({ path, stack }) =>
          path === nativePath &&
          stack.includes('at readCurrent (') &&
          stack.includes('at Object.readRuntimeTarget (')
      );
      expect.soft(readinessMainFileReads.length, 'readiness Main file reads').toBe(0);

      if (runtimeTarget.state !== 'ready' || !runtimeTarget.value?.physicalEpoch)
        throw new Error('The authenticated readiness probe requires the original ready target.');
      fileObservations.length = 0;
      await withStockNanoHostStopPeer(
        live.coreDb,
        { ...runtimeTarget.value, physicalEpoch: runtimeTarget.value.physicalEpoch },
        async () => undefined
      );
      const stockReadinessFiles = fileObservations.filter(
        ({ path, stack }) =>
          path.startsWith(live.dataRoot) &&
          /readRuntimeTarget|readForTransition|inspectRuntimeTargetTransition|readRefusalCore/.test(
            stack
          )
      );
      expect
        .soft(
          [
            ...new Set(
              stockReadinessFiles.map(({ stack }) => stack.split('\n').slice(1, 12).join('\n'))
            ),
          ],
          'Main files during actual readiness'
        )
        .toEqual([]);

      prepareSpy.mockClear();
      statSpy.mockClear();
      realpathSpy.mockClear();
      sqlObservations.length = 0;
      fileObservations.length = 0;

      // Start a real live Task. Its first sandbox Create reaches the stock placement owner.
      const turnId = await live.startTask(
        '019af588-0201-7000-8000-000000000001',
        'S5 v4 L2 first Create Main I/O witness'
      );
      await live.native.executionFor(turnId).launched.promise;
      expect(live.readOpenAttempts().some((attempt) => attempt.turnId === turnId)).toBe(true);

      const createMainPlacementQueries = sqlObservations.filter(
        ({ sql, stack }) =>
          sql.includes('original_placement_json') &&
          stack.includes('at getWorkerBackendSession (') &&
          stack.includes('at beforeDelivery (') &&
          stack.includes('NanoHostWorkerGovernanceBackend.effect (') &&
          !stack.includes('NanoHostWorkerGovernanceBackend.requireCurrentBackendPhysicalEpoch (')
      );
      // This stack window selects the anonymous original-placement callback inside `effect`.
      // It excludes named identity, result-consumption, fixture, and unrelated App readers.
      const createMainFileReads = fileObservations.filter(
        ({ path, stack }) =>
          path === nativePath &&
          stack.includes('NanoHostWorkerGovernanceBackend.readNanoHost (') &&
          stack.includes('NanoHostWorkerGovernanceBackend.effect (') &&
          !stack.includes('NanoHostWorkerGovernanceBackend.requireCurrentBackendPhysicalEpoch (') &&
          !stack.includes('NanoHostWorkerGovernanceBackend.workspaceCollectionIdentity (') &&
          !stack.includes('at consumeResult (')
      );
      expect.soft(createMainPlacementQueries.length, 'Create Main placement queries').toBe(0);
      expect.soft(createMainFileReads.length, 'Create Main file reads').toBe(0);
      const launchMainReads = fileObservations.filter(
        ({ path, stack }) => path === nativePath && stack.includes('at requireCurrentCommand (')
      );
      expect.soft(launchMainReads.length, 'Harness launch Main file reads').toBe(0);
      const baselineWorkspaceOpens = sqlObservations.filter(
        ({ stack }) =>
          stack.includes('openWorkspaceReadDb') &&
          stack.includes('NanoHostWorkerGovernanceBackend.ensureWorkspaceBaseline')
      );
      expect.soft(baselineWorkspaceOpens.length, 'Main Workspace opens in baseline').toBe(0);
    } finally {
      prepareSpy.mockRestore();
      statSpy.mockRestore();
      realpathSpy.mockRestore();
      syncBuiltinESMExports();
      Error.stackTraceLimit = priorStackTraceLimit;
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, 60_000);
});
