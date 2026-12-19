import { existsSync, rmSync } from 'node:fs';
import { workerTurnCapturePaths } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import { residentTurnFixture as fixture, lineage } from './test-support/resident-turn.js';

/** Supplies the exact Core projection without launching a native process. */
function declaration(threadId = lineage.threadId, adapterId = 'codex', turnId = lineage.turnId) {
  const paths = workerTurnCapturePaths(threadId, adapterId, turnId);
  return {
    rawStreamsRoot: paths.rawStreamsRoot,
    streamManifestPath: paths.streamManifestPath,
    nativeOriginIndexPath: paths.nativeOriginIndexPath,
    maxStreamCount: 64,
    maxTotalBytes: 256 * 1024 * 1024,
  };
}

describe('admitted Turn provenance capture', () => {
  it.each(['codex', 'pi', 'opencode', 'deepseek'])(
    'passes only the exact %s capture projection to the resident',
    async (adapterId) => {
      const expected = declaration(lineage.threadId, adapterId);
      const f = fixture(expected, adapterId);
      try {
        await expect(f.run()).resolves.toEqual({ status: 'completed' });
        expect(f.startTurn).toHaveBeenCalledTimes(1);
        expect(f.startTurn.mock.calls[0]?.[0].runtimeProvenance).toEqual({
          ...expected,
          lineage: { ...lineage, requestId: 'request_provenance' },
        });
      } finally {
        rmSync(f.root, { recursive: true, force: true });
      }
    }
  );

  it.each([
    {
      name: 'retired root',
      value: {
        ...declaration(),
        rawStreamsRoot: '/openkit/session/runtime/raw',
        streamManifestPath: '/openkit/session/runtime/raw-streams.json',
        nativeOriginIndexPath: '/openkit/session/runtime/native-origin-index.jsonl',
      },
    },
    { name: 'sibling Thread', value: declaration('th_00000000-0000-78ce-b458-8347d12d1da2') },
    { name: 'other runtime', value: declaration(lineage.threadId, 'pi') },
    {
      name: 'sibling Turn',
      value: declaration(lineage.threadId, 'codex', 'tu_00000000-0000-7bf1-990f-799cdaa2a481'),
    },
    {
      name: 'mixed origin index',
      value: {
        ...declaration(),
        nativeOriginIndexPath: declaration('th_00000000-0000-78ce-b458-8347d12d1da2')
          .nativeOriginIndexPath,
      },
    },
    {
      name: 'native directory',
      value: {
        ...declaration(),
        rawStreamsRoot: `/openkit/threads/${lineage.threadId}/codex/native`,
      },
    },
    { name: 'zero byte bound', value: { ...declaration(), maxTotalBytes: 0 } },
  ])('refuses $name before capture creation or native work', async ({ value }) => {
    const f = fixture(value);
    try {
      await expect(f.run()).rejects.toThrow('Invalid runtime provenance declaration.');
      expect(f.startTurn).not.toHaveBeenCalled();
      expect(existsSync(f.sessionDir)).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
