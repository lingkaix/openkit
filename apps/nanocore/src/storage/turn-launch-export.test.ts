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
