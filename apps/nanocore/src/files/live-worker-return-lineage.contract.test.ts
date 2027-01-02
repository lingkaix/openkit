// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { PATIENCE, released } from '../test-support/worker-files.js';

/*
 * M7 Slice D (A-STO-42, A-STO-45, A-EVD-4, A-EVD-7):
 * Original Worker live return stays distinct from earlier accepted and backed-up copies,
 * and missing or uncollected Worker bytes remain explicitly unavailable without substituting
 * older copies.
 */

const TURN_ONE_DIFF = Buffer.from(
  [
    'diff --git a/reports/live.md b/reports/live.md',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/reports/live.md',
    '@@ -0,0 +1,2 @@',
    '+Turn 1 original live output',
    '+Preserved baseline line',
    '',
  ].join('\n')
);

const TURN_TWO_DIFF = Buffer.from(
  [
    'diff --git a/reports/live.md b/reports/live.md',
    'index 1111111..2222222 100644',
    '--- a/reports/live.md',
    '+++ b/reports/live.md',
    '@@ -1,2 +1,2 @@',
    '-Turn 1 original live output',
    '+Turn 2 fresh live Worker return',
    ' Preserved baseline line',
    'diff --git a/reports/artifact.txt b/reports/artifact.txt',
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    '+++ b/reports/artifact.txt',
    '@@ -0,0 +1 @@',
    '+Fresh Worker artifact bytes',
    '',
  ].join('\n')
);

describe('M7 live Worker return lineage and missing-bytes unknown contract (A-STO-42, A-EVD-4)', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;

  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  });

  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  it('keeps original Worker live returns distinct from earlier backups and reports uncollected bytes as explicitly unavailable', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;

    // 1. Turn 1 produces an original Worker return; accept it so it becomes the Workspace baseline.
    host.worker = (turn) => {
      host.leave(turn, TURN_ONE_DIFF);
      return completeTurn(turn);
    };
    const task1 = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task1, owner)).status).toBe('completed');
    await released(core, seed);

    const turn1Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        owner.session
      )
    );
    expect(turn1Changes.status).toBe('changed');
    expect(turn1Changes.patchPayload?.text).toContain('+Turn 1 original live output');
    const review1Id = turn1Changes.review?.reviewId as string;
    expect(review1Id).toBeTruthy();

    const acceptReqId = randomUUID();
    const accepted1 = ok(
      await core.call(
        'sync.review-decide',
        { workspaceId, reviewId: review1Id, decision: 'accepted', requestId: acceptReqId },
        owner.session,
        acceptReqId
      )
    );
    expect(accepted1.review.status).toBe('accepted');

    // 2. Capture a preservation backup holding Turn 1's accepted copy.
    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    const backup = ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    expect(backup.backupId ?? backupId).toBe(backupId);

    // 3. Turn 2 produces a new live Worker return on the same Thread; it must stay distinct from
    //    Turn 1's earlier accepted and backed-up copy.
    host.worker = (turn) => {
      host.leave(turn, TURN_TWO_DIFF);
      return completeTurn(turn);
    };
    const task2 = await startTask(core, workspaceId, owner, task1.threadId);
    expect((await endOfTask(core, host, task2, owner)).status).toBe('completed');
    await released(core, seed);

    const turn2Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task2.threadId, turnId: task2.turnId },
        owner.session
      )
    );
    expect(turn2Changes.status).toBe('changed');
    expect(turn2Changes.patchPayload?.text).toContain('+Turn 2 fresh live Worker return');
    expect(turn2Changes.patchPayload?.text).toContain('+Fresh Worker artifact bytes');
    expect(turn2Changes.patchPayload?.text).not.toContain('+Turn 1 original live output');
    const review2Id = turn2Changes.review?.reviewId as string;
    expect(review2Id).toBeTruthy();
    expect(review2Id).not.toBe(review1Id);

    // Turn 1's accepted return remains intact and distinct from Turn 2's live return.
    const turn1Again = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        owner.session
      )
    );
    expect(turn1Again.review?.reviewId).toBe(review1Id);
    expect(turn1Again.review?.status).toBe('accepted');
    expect(turn1Again.patchPayload?.text).toContain('+Turn 1 original live output');
    expect(turn1Again.patchPayload?.text).not.toContain('+Turn 2 fresh live Worker return');

    // 4. Turn 3 fails collection (missing/uncollected bytes from Host): Turn fails and
    //    sync.turn-changes reports no files ('none') without substituting Turn 1 or Turn 2 copies.
    host.worker = completeTurn;
    host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
    const task3 = await startTask(core, workspaceId, owner, task1.threadId);
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'turn.read',
              { workspaceId, threadId: task3.threadId, turnId: task3.turnId },
              owner.session
            )
          ).status,
        PATIENCE
      )
      .toBe('failed');
    host.collected = () => undefined;

    const turn3Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task3.threadId, turnId: task3.turnId },
        owner.session
      )
    );
    expect(turn3Changes.status).toBe('none');
    expect(turn3Changes.changedPaths).toEqual([]);
    expect(turn3Changes.patchPayload).toBeNull();
    expect(turn3Changes.review).toBeNull();

    // 5. Turn 4 hits a collection refusal (credential_hit): Core marks the Turn's files
    //    explicitly unavailable with a named cause and creates no review.
    host.collected = (mode) =>
      mode === 'capture' ? { outcome: 'credential_hit', file: 'secret.env' } : undefined;
    const task4 = await startTask(core, workspaceId, owner, task1.threadId);
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'turn.read',
              { workspaceId, threadId: task4.threadId, turnId: task4.turnId },
              owner.session
            )
          ).status,
        PATIENCE
      )
      .toBe('failed');
    host.collected = () => undefined;

    const turn4Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task4.threadId, turnId: task4.turnId },
        owner.session
      )
    );
    expect(turn4Changes.status).toBe('unavailable');
    expect(turn4Changes.unavailableCause).toBe('credential_in_files');
    expect(turn4Changes.changedPaths).toEqual([]);
    expect(turn4Changes.patchPayload).toBeNull();
    expect(turn4Changes.review).toBeNull();

    // Once Turn 3's Sandbox has ended, its deferred uncollected-bytes record reports an explicit unavailable cause instead of staying 'none'.
    await released(core, seed);
    const turn3AfterRelease = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task3.threadId, turnId: task3.turnId },
        owner.session
      )
    );
    expect(turn3AfterRelease.status).toBe('unavailable');
    expect(turn3AfterRelease.unavailableCause).toBe('host_could_not_read');
    expect(turn3AfterRelease.changedPaths).toEqual([]);
    expect(turn3AfterRelease.patchPayload).toBeNull();
    expect(turn3AfterRelease.review).toBeNull();

    // No bogus third review was synthesized from earlier backup or prior Turn copies.
    const reviews = ok(await core.call('sync.review-list', { workspaceId }, owner.session));
    expect(reviews.items.map((item: { review: { id: string } }) => item.review.id)).toEqual(
      expect.arrayContaining([review1Id, review2Id])
    );
    expect(reviews.items).toHaveLength(2);
  }, 180_000);
});
