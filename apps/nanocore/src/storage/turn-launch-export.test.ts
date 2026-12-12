// openkit-test-platform: posix
import { expect, it } from 'vitest';
import { portableWorkRecord } from './workspace-export.js';
import { assertWorkerTraceCoverage } from './workspace-transfer-routes.js';

it('portable Turn coverage refuses a missing, duplicated or misattributed Worker trace', () => {
  const turn = { threadId: 'thread', turnId: 'turn', packageSnapshotId: 'snapshot' };
  const runs = [{ ...turn, launchId: 'launch' }];
  const path = 'threads/thread/turns/turn/context-package.json';
  const trace = { ...turn, agentSessionId: 'launch' };
  expect(() => assertWorkerTraceCoverage(runs, [], [[path, trace]])).not.toThrow();
  for (const wrong of [
    { threadId: 'other' },
    { turnId: 'other' },
    { agentSessionId: 'other' },
    { packageSnapshotId: 'other' },
  ]) {
    expect(() => assertWorkerTraceCoverage(runs, [], [[path, { ...trace, ...wrong }]])).toThrow(
      /coverage/
    );
  }
  expect(() => assertWorkerTraceCoverage(runs, [], [])).toThrow(/coverage/);
  expect(() =>
    assertWorkerTraceCoverage(
      runs,
      [],
      [
        [path, trace],
        [path, trace],
      ]
    )
  ).toThrow(/coverage/);
  expect(() => assertWorkerTraceCoverage(runs, [], [['other', trace]])).toThrow(/coverage/);
});

it('portable Turn and Thread snapshots omit local runtime authority and preserve descriptive data', () => {
  const record = {
    id: 'thread',
    description: 'keep',
    threadBinding: { sessionRef: 'digest' },
    agentSessionId: 'launch',
    participantClaimRef: 'member',
    retainedStorage: { storageRef: 'disk' },
    runOccurrenceId: 'run',
    storageLocator: 'location',
  };
  expect(portableWorkRecord(record)).toEqual({ id: 'thread', description: 'keep' });
  expect(record.threadBinding.sessionRef).toBe('digest');
});

it('requires coverage from a published context slot even before T1 and reconciles both owners', () => {
  const run = {
    threadId: 'thread',
    turnId: 'turn',
    launchId: 'launch',
    packageSnapshotId: 'snapshot',
  };
  const trace = {
    threadId: 'thread',
    turnId: 'turn',
    agentSessionId: 'launch',
    packageSnapshotId: 'snapshot',
  };
  const path = 'threads/thread/turns/turn/context-package.json';
  // Only the publication coordinates and slot selection enter this coverage check.
  const publication = {
    threadId: trace.threadId,
    turnId: trace.turnId,
    agentSessionId: trace.agentSessionId,
    snapshotId: trace.packageSnapshotId,
    snapshot: { workspace: { inputs: [{ materialization: { slotId: 'context' } }] } },
  } as Parameters<typeof assertWorkerTraceCoverage>[1][number];
  const check = (runs: (typeof run)[]) =>
    assertWorkerTraceCoverage(runs, [publication], [[path, trace]]);
  expect(() => check([])).not.toThrow();
  expect(() => assertWorkerTraceCoverage([], [publication], [])).toThrow(/coverage/);
  expect(() => check([run])).not.toThrow();
  // The trace matches the publication. Overwriting a conflicting T1 would incorrectly accept it.
  for (const field of ['threadId', 'launchId', 'packageSnapshotId'] as const) {
    expect(() => check([{ ...run, [field]: 'other' }])).toThrow(/coverage/);
  }
});
