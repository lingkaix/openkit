// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_DIRECTORY, sameWorkspaceSnapshot } from '../files/workspace-collect-wire.js';
import { serverStoragePath } from '../storage/fs-layout.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import hostCandidates from '../test-support/host-workspace-candidates.json' with { type: 'json' };
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  restart,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { PATIENCE, released } from '../test-support/worker-files.js';

/*
 * After a Workspace restore, a person may choose the earlier directory of a Thread even when the
 * Host already pruned the snapshot base or last collected state named by the backup. Core alone
 * moves the cursor (compare-and-set) and compares against accepted reviews; the Host only reports
 * facts. Anchors: A-RUN-21 (docs/core/runtime-model.md), A-STO-44, A-STO-77, A-STO-122
 * (docs/core/storage.md), A-FLT-59, A-FLT-71 (docs/core/fault-tolerance.md).
 */

const REPOSITORY = 'https://github.com/example/widgets.git';
const COMMIT = 'a'.repeat(40);
const ATTACHED_REPO = {
  id: 'workspace-repository',
  kind: 'git',
  displayName: 'example/widgets',
  locator: { url: REPOSITORY, commit: COMMIT },
  access: 'read-write',
  sensitivity: 'public',
  allowedSlotKinds: ['worktree'],
  status: 'active',
  extensions: { 'openkit.workspace-repository': 1 },
};

const hostPatch = (name: string): Buffer => {
  const step = hostCandidates.find((entry) => entry.name === name);
  if (!step) throw new Error(`Missing Host fixture step: ${name}`);
  return Buffer.from(step.patch, 'utf8');
};

const simpleDiff = (path: string, line: string): Buffer =>
  Buffer.from(
    `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${'1'.repeat(40)}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`,
    'utf8'
  );

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});
afterEach(stopCores);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function attachSources(core: Core, source: typeof ATTACHED_REPO) {
  const { workspaceId, administrator } = seed.team;
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, administrator.session, key);
  await applyStandingConfig(
    core,
    administrator.session,
    key,
    {
      schemaVersion: 2,
      sources: [
        {
          id: source.id,
          kind: 'git',
          displayName: source.displayName,
          status: source.status,
          access: source.access,
          sensitivity: source.sensitivity,
          allowedSlotKinds: source.allowedSlotKinds,
          repository: { role: 'primary', worktreeMode: 'public-readonly' },
          locator: { kind: 'git', url: source.locator.url, commit: source.locator.commit },
        },
      ],
    },
    current,
    'Attach the Workspace repository.'
  );
}

async function sealBackup(core: Core): Promise<string> {
  const { workspaceId, administrator } = seed.team;
  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  await expect
    .poll(
      async () =>
        (
          await core.call(
            'workspace.backup-capture',
            { workspaceId, backupId, purpose: 'backup' },
            administrator.session
          )
        ).body.disposition,
      PATIENCE
    )
    .toBe('sealed');
  return backupId;
}

async function restoreBackup(core: Core, backupId: string): Promise<void> {
  const { workspaceId, owner, administrator } = seed.team;
  ok(await core.call('workspace.archive', { workspaceId }, owner.session));
  const restored = ok(
    await core.call(
      'workspace.backup-restore',
      await reviewedRestore(core, workspaceId, backupId, administrator.session),
      administrator.session
    )
  );
  expect(restored.disposition).toBe('restored');
}

async function runAndLeave(
  core: Core,
  host: OutsideHost,
  patch: Buffer | 'clear' | null,
  threadId?: string,
  extra: Record<string, unknown> = {}
): Promise<{ readonly task: WorkerTask; readonly end: Record<string, unknown> }> {
  const { workspaceId, owner } = seed.team;
  host.worker = async (turn) => {
    if (patch === 'clear') host.clear(turn);
    else if (patch !== null) host.leave(turn, patch);
    await completeTurn(turn);
  };
  const task =
    threadId !== undefined
      ? {
          workspaceId,
          threadId,
          turnId: ok(
            await core.call(
              'task.start',
              { workspaceId, threadId, input: 'Continue the work.', ...extra },
              owner.session
            )
          ).turn.id as string,
        }
      : await startTask(core, workspaceId, owner);
  const end = await endOfTask(core, host, task, owner);
  await released(core, seed);
  return { task, end };
}

async function readTurnChanges(core: Core, task: WorkerTask) {
  const { owner } = seed.team;
  return ok(
    await core.call(
      'sync.turn-changes',
      { workspaceId: task.workspaceId, threadId: task.threadId, turnId: task.turnId },
      owner.session
    )
  );
}

async function acceptTurnReview(core: Core, task: WorkerTask): Promise<string> {
  const { owner } = seed.team;
  const changes = await readTurnChanges(core, task);
  const reviewId = changes.review?.reviewId as string;
  expect(reviewId).toBeTruthy();
  const requestId = randomUUID();
  const decided = ok(
    await core.call(
      'sync.review-decide',
      {
        workspaceId: task.workspaceId,
        reviewId,
        decision: 'accepted',
        requestId,
      },
      owner.session,
      requestId
    )
  );
  expect(decided.review.status).toBe('accepted');
  return reviewId;
}

async function earlierDirectoryChoice(core: Core) {
  const { workspaceId, administrator } = seed.team;
  const { items } = ok(
    await core.call('worker-environment.list', { workspaceId }, administrator.session)
  );
  const first = (items as { storageRef: string; revision: number }[])[0];
  expect(first).toBeDefined();
  const { storageRef, revision } = first!;
  return {
    workerStorageChoice: {
      kind: 'selected' as const,
      purpose: 'work' as const,
      storageRef,
      expectedRevision: revision,
    },
  };
}

describe('a restored Thread continues in its earlier directory', () => {
  it('recovers when the Host pruned the backup base, groups against accepted reviews, continues normally after accept, and keeps accepted removals across a second base loss', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;

    const first = await runAndLeave(core, host, hostPatch('first'));
    expect(first.end.status).toBe('completed');
    await acceptTurnReview(core, first.task);

    const second = await runAndLeave(core, host, hostPatch('second'), first.task.threadId);
    expect(second.end.status).toBe('completed');
    await acceptTurnReview(core, second.task);

    const backup1 = await sealBackup(core);

    // Advance accepted state after backup so the Host prunes `second`.
    const third = await runAndLeave(core, host, hostPatch('before_now'), first.task.threadId);
    expect(third.end.status).toBe('completed');
    await acceptTurnReview(core, third.task);
    const fourth = await runAndLeave(core, host, hostPatch('later'), first.task.threadId);
    expect(fourth.end.status).toBe('completed');

    await restoreBackup(core, backup1);

    // When Core falls back to EMPTY_DIRECTORY, the Host sends the full-directory `now` patch.
    host.collected = (mode, spec) =>
      mode === 'capture' &&
      spec?.acceptedBase &&
      sameWorkspaceSnapshot(spec.acceptedBase as typeof EMPTY_DIRECTORY, EMPTY_DIRECTORY)
        ? hostPatch('now')
        : undefined;

    const beforeCollections = host.collections.length;
    const choice = await earlierDirectoryChoice(core);
    const fifth = await runAndLeave(core, host, null, first.task.threadId, choice);
    expect(fifth.end.status).toBe('completed');

    const fifthCollections = host.collections.slice(beforeCollections);
    expect(fifthCollections.map((entry) => entry.mode)).toEqual(['capture', 'capture']);
    expect(fifthCollections[1]?.acceptedBase).toEqual(EMPTY_DIRECTORY);
    expect(fifthCollections[1]?.lastCaptured).toEqual(EMPTY_DIRECTORY);

    const fifthChanges = await readTurnChanges(core, fifth.task);
    expect(fifthChanges.status).toBe('changed');
    expect(fifthChanges.comparisonScope).toBe('accepted_before_restore');
    expect(fifthChanges.unchangedAcceptedCount).toBe(3);
    expect(fifthChanges.isDirectoryEmpty).toBeUndefined();
    expect(fifthChanges.turnAttribution).toBe('unavailable_prior_turn');
    expect(fifthChanges.turnChangedPaths).toEqual([]);
    expect(fifthChanges.changedPaths).toEqual([
      { path: '.gitignore', status: 'added', binary: false, newPermissions: '0644' },
      { path: 'docs/changed.md', status: 'modified', binary: false },
      { path: 'docs/gone.md', status: 'deleted', binary: false, oldPermissions: '0644' },
      { path: 'docs/new näme.md', status: 'added', binary: false, newPermissions: '0644' },
      { path: 'docs/old name.md', status: 'deleted', binary: false, oldPermissions: '0644' },
      { path: 'new/added.md', status: 'added', binary: false, newPermissions: '0644' },
      { path: 'new/empty.md', status: 'added', binary: false, newPermissions: '0644' },
      { path: 'notes.log', status: 'deleted', binary: false, oldPermissions: '0644' },
      {
        path: 'run.sh',
        status: 'mode_changed',
        binary: false,
        oldPermissions: '0644',
        newPermissions: '0755',
      },
    ]);

    const fifthReviewView = ok(
      await core.call(
        'sync.review-read',
        { workspaceId, reviewId: fifthChanges.review.reviewId },
        owner.session
      )
    );
    expect(fifthReviewView.comparisonScope).toBe('accepted_before_restore');
    expect(fifthReviewView.unchangedAcceptedCount).toBe(3);

    // Accept the restored review, take backup 2, then prove ordinary collection works again.
    await acceptTurnReview(core, fifth.task);
    const backup2 = await sealBackup(core);

    host.collected = () => undefined;
    const beforeSixth = host.collections.length;
    const sixth = await runAndLeave(
      core,
      host,
      simpleDiff('docs/after.md', 'ordinary next run'),
      first.task.threadId
    );
    expect(sixth.end.status).toBe('completed');
    expect(host.collections.slice(beforeSixth).map((entry) => entry.mode)).toEqual(['capture']);
    const sixthChanges = await readTurnChanges(core, sixth.task);
    expect(sixthChanges.comparisonScope).toBe('since_last_accepted');
    expect(sixthChanges.unchangedAcceptedCount).toBeNull();
    expect(sixthChanges.turnAttribution).toBe('exact');
    expect(sixthChanges.changedPaths).toEqual([
      { path: 'docs/after.md', status: 'added', binary: false, newPermissions: '0644' },
    ]);

    // Accept sixth and advance again so the Host prunes fifth's head, then lose base a second time.
    await acceptTurnReview(core, sixth.task);
    const seventh = await runAndLeave(
      core,
      host,
      simpleDiff('docs/extra.md', 'prune fifth'),
      first.task.threadId
    );
    expect(seventh.end.status).toBe('completed');

    await restoreBackup(core, backup2);
    host.collected = (mode, spec) =>
      mode === 'capture' &&
      spec?.acceptedBase &&
      sameWorkspaceSnapshot(spec.acceptedBase as typeof EMPTY_DIRECTORY, EMPTY_DIRECTORY)
        ? hostPatch('later')
        : undefined;

    const eighth = await runAndLeave(
      core,
      host,
      null,
      first.task.threadId,
      await earlierDirectoryChoice(core)
    );
    expect(eighth.end.status).toBe('completed');
    const eighthChanges = await readTurnChanges(core, eighth.task);
    expect(eighthChanges.comparisonScope).toBe('accepted_before_restore');
    expect(eighthChanges.changedPaths).toEqual([
      { path: 'docs/last.md', status: 'added', binary: false, newPermissions: '0644' },
      {
        path: 'new',
        status: 'mode_changed',
        binary: false,
        oldPermissions: '0755',
        newPermissions: '0700',
      },
    ]);
  }, 240_000);

  it('reports an emptied directory after restore from the stored request, and stays immutable after later collections', async () => {
    const { core, host } = await openWorkers(seed);

    const first = await runAndLeave(core, host, hostPatch('first'));
    const firstChanges = await readTurnChanges(core, first.task);
    await acceptTurnReview(core, first.task);
    const second = await runAndLeave(core, host, hostPatch('second'), first.task.threadId);
    const secondChanges = await readTurnChanges(core, second.task);
    await acceptTurnReview(core, second.task);
    const backup = await sealBackup(core);

    const expectedDeleted = [
      ['docs/changed.md', 'deleted'],
      ['docs/gone.md', 'deleted'],
      ['docs/kept.md', 'deleted'],
      ['docs/old name.md', 'deleted'],
      ['docs/private.md', 'deleted'],
      ['docs/second.md', 'deleted'],
      ['notes.log', 'deleted'],
      ['run.sh', 'deleted'],
    ];
    const acceptedBeforeClear = new Set<string>();
    for (const changes of [firstChanges, secondChanges]) {
      for (const entry of changes.changedPaths as { path: string; status: string }[]) {
        if (entry.status === 'deleted') acceptedBeforeClear.delete(entry.path);
        else acceptedBeforeClear.add(entry.path);
      }
    }
    expect([...acceptedBeforeClear].sort().map((path) => [path, 'deleted'])).toEqual(
      expectedDeleted
    );

    const third = await runAndLeave(core, host, hostPatch('before_now'), first.task.threadId);
    await acceptTurnReview(core, third.task);
    await runAndLeave(core, host, hostPatch('later'), first.task.threadId);

    await restoreBackup(core, backup);

    const emptied = await runAndLeave(
      core,
      host,
      'clear',
      first.task.threadId,
      await earlierDirectoryChoice(core)
    );
    expect(emptied.end.status).toBe('completed');

    const emptyChanges = await readTurnChanges(core, emptied.task);
    expect(emptyChanges).toMatchObject({
      status: 'changed',
      sourceKind: 'non_git',
      comparisonScope: 'accepted_before_restore',
      unchangedAcceptedCount: 0,
      isDirectoryEmpty: true,
      turnAttribution: 'unavailable_prior_turn',
      turnChangedPaths: [],
      patchPayload: null,
      review: null,
      diffSummary: { filesChanged: expectedDeleted.length, additions: 0, deletions: 0 },
    });
    expect(
      emptyChanges.changedPaths.map((entry: { path: string; status: string }) => [
        entry.path,
        entry.status,
      ])
    ).toEqual(expectedDeleted);

    // Later collection advances the cursor; the earlier emptied-directory Turn must keep its own truth.
    const next = await runAndLeave(
      core,
      host,
      simpleDiff('recreated.md', 'fresh file'),
      first.task.threadId
    );
    expect(next.end.status).toBe('completed');
    const reread = await readTurnChanges(core, emptied.task);
    expect(reread.isDirectoryEmpty).toBe(true);
    expect(reread.diffSummary).toEqual({
      filesChanged: expectedDeleted.length,
      additions: 0,
      deletions: 0,
    });
    expect(
      reread.changedPaths.map((entry: { path: string; status: string }) => [
        entry.path,
        entry.status,
      ])
    ).toEqual(expectedDeleted);
  }, 180_000);

  it('recovers snapshot_unavailable by resetting head to acceptedBase while keeping acceptedBase intact', async () => {
    const { core, host } = await openWorkers(seed);

    const first = await runAndLeave(core, host, hostPatch('first'));
    await acceptTurnReview(core, first.task);
    const second = await runAndLeave(
      core,
      host,
      simpleDiff('draft1.md', 'v1'),
      first.task.threadId
    );
    expect(second.end.status).toBe('completed');
    // Backup has acceptedBase = first, head = draft1.
    const backup = await sealBackup(core);

    // Two more unaccepted runs advance head twice so Host prunes draft1 while retaining `first`.
    await runAndLeave(core, host, simpleDiff('draft2.md', 'v2'), first.task.threadId);
    await runAndLeave(core, host, simpleDiff('draft3.md', 'v3'), first.task.threadId);

    await restoreBackup(core, backup);

    const before = host.collections.length;
    const recovered = await runAndLeave(
      core,
      host,
      simpleDiff('draft4.md', 'v4'),
      first.task.threadId,
      await earlierDirectoryChoice(core)
    );
    expect(recovered.end.status).toBe('completed');
    const calls = host.collections.slice(before);
    expect(calls.map((entry) => entry.mode)).toEqual(['capture', 'capture']);
    // Second request keeps acceptedBase = first (NOT EMPTY_DIRECTORY) and sets lastCaptured = acceptedBase.
    expect(calls[1]?.acceptedBase).toEqual(calls[0]?.acceptedBase);
    expect(calls[1]?.acceptedBase).not.toEqual(EMPTY_DIRECTORY);
    expect(calls[1]?.lastCaptured).toEqual(calls[1]?.acceptedBase);

    const changes = await readTurnChanges(core, recovered.task);
    expect(changes.comparisonScope).toBe('since_last_accepted');
    expect(changes.unchangedAcceptedCount).toBeNull();
    expect(changes.turnAttribution).toBe('unavailable_prior_turn');
  }, 180_000);

  it('reports unavailable_prior_turn after a restore even when the Host still has both states', async () => {
    const { core, host } = await openWorkers(seed);

    const first = await runAndLeave(core, host, hostPatch('first'));
    await acceptTurnReview(core, first.task);
    const backup = await sealBackup(core);

    // One unaccepted run after backup leaves `first` retained on the Host.
    await runAndLeave(core, host, simpleDiff('after-backup.md', 'secretless'), first.task.threadId);

    await restoreBackup(core, backup);

    const before = host.collections.length;
    const next = await runAndLeave(
      core,
      host,
      simpleDiff('after-restore.md', 'new edit'),
      first.task.threadId,
      await earlierDirectoryChoice(core)
    );
    expect(next.end.status).toBe('completed');
    expect(host.collections.slice(before).map((entry) => entry.mode)).toEqual(['capture']);

    const changes = await readTurnChanges(core, next.task);
    expect(changes.comparisonScope).toBe('since_last_accepted');
    expect(changes.turnAttribution).toBe('unavailable_prior_turn');
    expect(changes.turnChangedPaths).toEqual([]);
  }, 180_000);

  it('handles first use of a directory after backup: auto-initializes non-Git to empty without baseline, keeps baseline after a failed start, and refuses Git before work starts', async () => {
    const { workspaceId, owner } = seed.team;

    // 1. Non-Git first use after backup: backup before first Task, Worker runs after backup, restore, reuse directory.
    {
      const { core, host } = await openWorkers(seed);
      const threadId = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'First use after backup non-Git', visibility: 'workspace' },
          owner.session
        )
      ).id as string;
      const backup = await sealBackup(core);

      const first = await runAndLeave(core, host, hostPatch('first'), threadId);
      expect(first.end.status).toBe('completed');

      await restoreBackup(core, backup);
      const before = host.collections.length;
      const second = await runAndLeave(
        core,
        host,
        hostPatch('first'),
        threadId,
        await earlierDirectoryChoice(core)
      );
      expect(second.end.status).toBe('completed');
      const modes = host.collections.slice(before).map((entry) => entry.mode);
      expect(modes).toEqual(['capture']);
      expect(host.collections[before]?.acceptedBase).toEqual(EMPTY_DIRECTORY);
      const changes = await readTurnChanges(core, second.task);
      expect(changes.status).toBe('changed');
      expect(changes.turnAttribution).toBe('unavailable_prior_turn');
      await stopCores();
    }

    // 2. Failed-before-work directory still runs mode: 'baseline' rather than auto-initializing.
    {
      const { core, host } = await openWorkers(seed);
      const threadId = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Failed before work', visibility: 'workspace' },
          owner.session
        )
      ).id as string;
      const backup = await sealBackup(core);

      // Fail during baseline before the Worker gets its Turn (disposition = not_accepted).
      host.collected = (mode) =>
        mode === 'baseline'
          ? { outcome: 'baseline', head: { tree: 'e'.repeat(40), manifest: 'f'.repeat(40) } }
          : undefined;
      const failed = await runAndLeave(core, host, null, threadId);
      expect(failed.end.status).toBe('failed');

      await restoreBackup(core, backup);
      host.collected = () => undefined;
      const before = host.collections.length;
      const next = await runAndLeave(
        core,
        host,
        hostPatch('first'),
        threadId,
        await earlierDirectoryChoice(core)
      );
      expect(next.end.status).toBe('completed');
      const modes = host.collections.slice(before).map((entry) => entry.mode);
      expect(modes).toEqual(['baseline', 'capture']);
      await stopCores();
    }

    // 3. Git first use after backup refuses before starting a Worker.
    {
      const { core, host } = await openWorkers(seed);
      await attachSources(core, ATTACHED_REPO);
      const threadId = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'First use after backup Git', visibility: 'workspace' },
          owner.session
        )
      ).id as string;
      const backup = await sealBackup(core);

      const first = await runAndLeave(core, host, simpleDiff('repo.txt', 'git edit'), threadId);
      expect(first.end.status).toBe('completed');

      await restoreBackup(core, backup);
      const read = ok(await core.call('thread.read', { workspaceId, threadId }, owner.session));
      expect(read.earlierDirectory).toMatchObject({
        status: 'unavailable',
        reason: 'git_after_backup',
      });
      expect(read.earlierDirectory.choice).toBeUndefined();

      const turnsBefore = host.turns.length;
      const refused = await runAndLeave(
        core,
        host,
        null,
        threadId,
        await earlierDirectoryChoice(core)
      );
      expect(refused.end).toMatchObject({
        status: 'failed',
        error: {
          code: 'workspace_data_source_blocked',
        },
      });
      expect(host.turns).toHaveLength(turnsBefore);
    }
  }, 240_000);

  it('stops without looping on an older Host that refuses EMPTY_DIRECTORY, resumes cleanly after a Core crash with a stale refusal stored, and handles a late single-attempt recovery', async () => {
    const { workspaceId, owner } = seed.team;

    // 1. Older Host refusing EMPTY_DIRECTORY stops after 2 requests without looping.
    {
      const { core, host } = await openWorkers(seed);
      const first = await runAndLeave(core, host, hostPatch('first'));
      await acceptTurnReview(core, first.task);
      const backup = await sealBackup(core);
      const second = await runAndLeave(core, host, hostPatch('second'), first.task.threadId);
      await acceptTurnReview(core, second.task);
      await runAndLeave(core, host, hostPatch('later'), first.task.threadId);

      await restoreBackup(core, backup);
      host.collected = (mode) =>
        mode === 'capture'
          ? { outcome: 'recovery_required', cause: 'accepted_base_unknown' }
          : undefined;
      const before = host.collections.length;
      const refused = await runAndLeave(
        core,
        host,
        null,
        first.task.threadId,
        await earlierDirectoryChoice(core)
      );
      expect(refused.end).toMatchObject({
        status: 'failed',
        error: { message: expect.stringContaining('accepted_base_unknown') },
      });
      const calls = host.collections.slice(before);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.acceptedBase).toEqual(EMPTY_DIRECTORY);
      await stopCores();
    }

    // 2. Core crash right after cursor reset (stale recovery_required stored) + late start (requestsLeft === 1).
    {
      const { core, host } = await openWorkers(seed);
      const first = await runAndLeave(core, host, hostPatch('first'));
      await acceptTurnReview(core, first.task);
      const backup = await sealBackup(core);
      const second = await runAndLeave(core, host, hostPatch('second'), first.task.threadId);
      await acceptTurnReview(core, second.task);
      await runAndLeave(core, host, hostPatch('later'), first.task.threadId);

      await restoreBackup(core, backup);

      // Return transient effect_failed on the first pass so the Turn ends with the Sandbox still
      // held for post-done retry and the cursor still at the pruned backup base.
      host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
      host.worker = completeTurn;
      const choice = await earlierDirectoryChoice(core);
      const lateTask: WorkerTask = {
        workspaceId,
        threadId: first.task.threadId,
        turnId: ok(
          await core.call(
            'task.start',
            { workspaceId, threadId: first.task.threadId, input: 'Late start.', ...choice },
            owner.session
          )
        ).turn.id as string,
      };
      const lateEnd = await endOfTask(core, host, lateTask, owner);
      expect(lateEnd.error?.code).toBe('workspace_collection_failed');
      await core.kill();
      await host.disconnect();

      // Restart Core past COLLECT_MS (10 minutes later, well inside the 24h Host token lifetime)
      // so collectionBound grants requestsLeft === 1.
      const lateCore = await restart(core, { daysLater: 10 / 1_440 });
      host.collected = (mode, spec) =>
        mode === 'capture' &&
        spec?.acceptedBase &&
        sameWorkspaceSnapshot(spec.acceptedBase as typeof EMPTY_DIRECTORY, EMPTY_DIRECTORY)
          ? hostPatch('now')
          : undefined;
      const beforeLate = host.collections.length;
      await host.connect();
      await released(lateCore, seed);
      // Late start sent ONLY the 1 allowed request (which returned accepted_base_unknown), moved cursor to EMPTY_DIRECTORY, and ended without a second request.
      const lateCalls = host.collections.slice(beforeLate);
      expect(lateCalls).toHaveLength(1);
      expect(lateCalls[0]?.acceptedBase).not.toEqual(EMPTY_DIRECTORY);

      // The next Task now finds the cursor already at EMPTY_DIRECTORY and collects on its first request.
      const beforeFollow = host.collections.length;
      const follow = await runAndLeave(lateCore, host, null, first.task.threadId);
      expect(follow.end.status).toBe('completed');
      const followCalls = host.collections.slice(beforeFollow);
      expect(followCalls).toHaveLength(1);
      expect(followCalls[0]?.acceptedBase).toEqual(EMPTY_DIRECTORY);
      expect(followCalls[0]?.lastCaptured).toEqual(EMPTY_DIRECTORY);
      const followChanges = await readTurnChanges(lateCore, follow.task);
      expect(followChanges.comparisonScope).toBe('accepted_before_restore');
      await stopCores();
    }

    // 3. Core crashes after writing the cursor reset while the stale recovery_required answer stays stored.
    {
      const { core, host } = await openWorkers(seed);
      const first = await runAndLeave(core, host, hostPatch('first'));
      await acceptTurnReview(core, first.task);
      const backup = await sealBackup(core);
      const second = await runAndLeave(core, host, hostPatch('second'), first.task.threadId);
      await acceptTurnReview(core, second.task);
      await runAndLeave(core, host, hostPatch('later'), first.task.threadId);

      await restoreBackup(core, backup);

      let firstCaptureSeen = false;
      let secondAttemptBlocked!: () => void;
      const sawSecondAttempt = new Promise<void>((resolve) => {
        secondAttemptBlocked = resolve;
      });
      let releaseBlocked!: () => void;
      const blockedUntilKill = new Promise<void>((resolve) => {
        releaseBlocked = resolve;
      });
      // Allow request 1 to return accepted_base_unknown and let Core write the cursor reset;
      // freeze Host before request 2 completes so we can kill Core while the stale refusal is stored.
      host.collected = (mode, spec) => {
        if (mode !== 'capture') return undefined;
        if (!firstCaptureSeen) {
          firstCaptureSeen = true;
          return undefined;
        }
        return spec?.acceptedBase &&
          sameWorkspaceSnapshot(spec.acceptedBase as typeof EMPTY_DIRECTORY, EMPTY_DIRECTORY)
          ? hostPatch('now')
          : undefined;
      };
      host.beforeChecks = async (mode) => {
        if (mode === 'capture' && firstCaptureSeen) {
          secondAttemptBlocked();
          // Hold until Core is killed so request 2 never settles before the crash.
          await blockedUntilKill;
        }
      };

      const choice = await earlierDirectoryChoice(core);
      host.worker = completeTurn;
      const crashTask: WorkerTask = {
        workspaceId,
        threadId: first.task.threadId,
        turnId: ok(
          await core.call(
            'task.start',
            { workspaceId, threadId: first.task.threadId, input: 'Crash after reset.', ...choice },
            owner.session
          )
        ).turn.id as string,
      };
      await sawSecondAttempt;
      await core.kill();
      releaseBlocked();
      await host.disconnect();

      // Restart Core with Host answering normally: Core skips the stale recovery_required answer and collects.
      host.beforeChecks = async () => {};
      const recoveredCore = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
      });
      await host.connect();
      const crashEnd = await endOfTask(recoveredCore, host, crashTask, owner);
      await released(recoveredCore, seed);
      expect(crashEnd.status).toBe('completed');
      const crashChanges = await readTurnChanges(recoveredCore, crashTask);
      expect(crashChanges.comparisonScope).toBe('accepted_before_restore');
      expect(crashChanges.unchangedAcceptedCount).toBe(2);
    }
  }, 240_000);

  it('keeps Threads and Turn changes readable with unavailable_prior_turn attribution when the Host store is lost', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const first = await runAndLeave(core, host, hostPatch('first'));
    expect(first.end.status).toBe('completed');
    const beforeLoss = await readTurnChanges(core, first.task);
    expect(beforeLoss.status).toBe('changed');
    expect(beforeLoss.turnAttribution).toBe('exact');

    const dataRoot = core.dataRoot;
    await host.disconnect();
    await core.stop();

    // Lose the NanoHost store on disk (A-STO-25).
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(`${nhPath}${suffix}`, { force: true });
    }

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const thread = await restarted.call(
      'thread.read',
      { workspaceId, threadId: first.task.threadId },
      owner.session
    );
    expect(thread.status).toBe(200);

    const timeline = await restarted.call(
      'thread.timeline',
      { workspaceId, threadId: first.task.threadId },
      owner.session
    );
    expect(timeline.status).toBe(200);

    const afterLoss = await readTurnChanges(restarted, first.task);
    expect(afterLoss.status).toBe('changed');
    expect(afterLoss.turnAttribution).toBe('unavailable_prior_turn');
  }, 120_000);

  it('refuses sync.review-decide with 503 recovery_required while leaving the review unchanged when the Host store is lost', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const first = await runAndLeave(core, host, hostPatch('first'));
    expect(first.end.status).toBe('completed');
    const beforeLoss = await readTurnChanges(core, first.task);
    const reviewId = (beforeLoss.review as { reviewId: string } | null)?.reviewId;
    expect(reviewId).toBeTruthy();
    const reviewBefore = ok(
      await core.call('sync.review-read', { workspaceId, reviewId }, owner.session)
    ).review;

    const dataRoot = core.dataRoot;
    await host.disconnect();
    await core.stop();

    // Lose the NanoHost store on disk (A-STO-25).
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(`${nhPath}${suffix}`, { force: true });
    }

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const afterLoss = await readTurnChanges(restarted, first.task);
    const acceptRequestId = randomUUID();
    const decided = await restarted.call(
      'sync.review-decide',
      {
        workspaceId,
        reviewId,
        decision: 'accepted',
        requestId: acceptRequestId,
      },
      owner.session,
      acceptRequestId
    );
    expect([decided.status, decided.body?.code]).toEqual([503, 'recovery_required']);
    const reviewAfter = ok(
      await restarted.call('sync.review-read', { workspaceId, reviewId }, owner.session)
    ).review;
    expect(reviewAfter).toEqual(reviewBefore);
    expect((await readTurnChanges(restarted, first.task)).review).toEqual(afterLoss.review);
  }, 120_000);
});
