// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  openWorkers,
  readTask,
  restart,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { PATIENCE, released } from '../test-support/worker-files.js';
import { filesSyncStorageOperations } from './files-storage-operations.js';
import { parseWorkspaceCandidateDiff } from './workspace-candidate-parser.js';

/*
 * #1114 contract: Worker changed files become visible per Turn (read-only for Git and non-Git),
 * and non-Git changes become one durable review that a person can accept or refuse.
 * A refused change stays refused across a Core restart.
 */

const NON_GIT_DIFF = Buffer.from(
  [
    'diff --git a/notes/summary.md b/notes/summary.md',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/notes/summary.md',
    '@@ -0,0 +1,2 @@',
    '+First line of notes',
    '+Second line of notes',
    'diff --git a/README.md b/README.md',
    'index 2222222..3333333 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-Old heading',
    '+New heading',
    ' Body line',
    '',
  ].join('\n')
);

const SECOND_TURN_DIFF = Buffer.from(
  [
    'diff --git a/notes/follow-up.md b/notes/follow-up.md',
    'new file mode 100644',
    'index 0000000..4444444',
    '--- /dev/null',
    '+++ b/notes/follow-up.md',
    '@@ -0,0 +1 @@',
    '+Follow-up note',
    '',
  ].join('\n')
);

const GIT_DIFF = Buffer.from(
  [
    'diff --git a/src/app.ts b/src/app.ts',
    'index aaaaaaa..bbbbbbb 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1 +1,2 @@',
    ' export const ready = true;',
    '+export const version = 2;',
    '',
  ].join('\n')
);

describe('parseWorkspaceCandidateDiff', () => {
  it('parses added, modified, deleted, binary, and mode-delta records', () => {
    const raw = Buffer.concat([
      Buffer.from(
        [
          'diff --git a/added.txt b/added.txt',
          'new file mode 100755',
          '--- /dev/null',
          '+++ b/added.txt',
          '@@ -0,0 +1,2 @@',
          '+hello',
          '+world',
          'diff --git a/gone.txt b/gone.txt',
          'deleted file mode 100644',
          '--- a/gone.txt',
          '+++ /dev/null',
          '@@ -1 +0,0 @@',
          '-bye',
          'diff --git a/img.png b/img.png',
          'Binary files a/img.png and b/img.png differ',
          '',
        ].join('\n')
      ),
      Buffer.from('openkit-full-mode-delta\n0644 0755 9 script.sh\n'),
    ]);
    const parsed = parseWorkspaceCandidateDiff(raw);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.changedPaths).toEqual([
      { path: 'added.txt', status: 'added', binary: false, newPermissions: '0755' },
      { path: 'gone.txt', status: 'deleted', binary: false, oldPermissions: '0644' },
      { path: 'img.png', status: 'modified', binary: true },
      {
        path: 'script.sh',
        status: 'mode_changed',
        binary: false,
        oldPermissions: '0644',
        newPermissions: '0755',
      },
    ]);
    expect(parsed.patchPayload?.mediaType).toBe('text/x-diff');
    expect(parsed.patchPayload?.text).toContain('diff --git a/added.txt b/added.txt');
    expect(parsed.patchPayload?.text).not.toContain('openkit-full-mode-delta');
  });
});

describe('#1114 Worker file changes and non-Git review contract', () => {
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

  it('turns non-Git Worker file changes into a visible Turn diff, one pending review, and an attention row, and advances accepted base on accept', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;

    host.worker = (turn) => {
      host.leave(turn, NON_GIT_DIFF);
      return completeTurn(turn);
    };
    const task1 = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task1, owner)).status).toBe('completed');
    await released(core, seed);

    // 1. Per-Turn changes read model returns exact paths, diff, and pending non-Git review.
    const turnChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        owner.session
      )
    );
    expect(turnChanges.status).toBe('changed');
    expect(turnChanges.sourceKind).toBe('non_git');
    expect(turnChanges.changedPaths).toEqual([
      { path: 'README.md', status: 'modified', binary: false },
      { path: 'notes/summary.md', status: 'added', binary: false, newPermissions: '0644' },
    ]);
    expect(turnChanges.diffSummary).toEqual({ filesChanged: 2, additions: 3, deletions: 1 });
    expect(turnChanges.patchPayload?.text).toContain('+First line of notes');
    expect((await readTask(core, task1, owner)).deliveredFiles).toEqual({
      submitted: [],
      changedByTurn: { status: 'changed', count: 2 },
    });
    expect(turnChanges.review).toMatchObject({
      status: 'pending',
      canDecide: true,
    });

    // 2. Thread timeline keeps filesChanged for file-change Items (0) and reports collectedFilesChanged separately (N2).
    const timeline = ok(
      await core.call('thread.timeline', { workspaceId, threadId: task1.threadId }, owner.session)
    );
    const run1 = timeline.runs.find((r: { id: string }) => r.id === task1.turnId);
    expect(run1?.statistics.filesChanged).toBe(0);
    expect(run1?.statistics.collectedFilesChanged).toBe(2);

    // 3. sync.review-list and attention.list expose the exact pending review with Thread/Turn lineage.
    const reviews = ok(await core.call('sync.review-list', { workspaceId }, owner.session));
    expect(reviews.items).toHaveLength(1);
    const reviewId = reviews.items[0].review.id;
    expect(reviewId).toBe(turnChanges.review.reviewId);

    const attention = ok(await core.call('attention.list', { workspaceId }, owner.session));
    expect(attention.items).toContainEqual(
      expect.objectContaining({
        kind: 'workspace_review',
        threadId: task1.threadId,
        turnId: task1.turnId,
        source: expect.objectContaining({
          type: 'workspace_review',
          reviewId,
          status: 'pending',
        }),
      })
    );

    // 4. Accepting the non-Git review marks it accepted, records an apply result, and advances acceptedBase.
    const acceptReqId = randomUUID();
    const accepted = ok(
      await core.call(
        'sync.review-decide',
        {
          workspaceId,
          reviewId,
          decision: 'accepted',
          requestId: acceptReqId,
        },
        owner.session,
        acceptReqId
      )
    );
    expect(accepted.review.status).toBe('accepted');
    expect(accepted.workspaceApplyResult).toMatchObject({
      reviewId,
      status: 'applied',
      appliedPaths: ['README.md', 'notes/summary.md'],
    });

    const afterAccept = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        owner.session
      )
    );
    expect(afterAccept.review).toMatchObject({
      reviewId,
      status: 'accepted',
      superseded: false,
      canDecide: false,
    });
    const acceptedRead = ok(
      await core.call('sync.review-read', { workspaceId, reviewId }, owner.session)
    );
    expect(acceptedRead).toMatchObject({
      superseded: false,
      review: { status: 'accepted' },
    });

    // 5. A second Turn on the same Thread receives the updated accepted base and creates a second review.
    host.worker = (turn) => {
      host.leave(turn, SECOND_TURN_DIFF);
      return completeTurn(turn);
    };
    const task2 = await startTask(core, workspaceId, owner, task1.threadId);
    expect((await endOfTask(core, host, task2, owner)).status).toBe('completed');
    await released(core, seed);

    // N4-A2: An accepted review stays accepted (never superseded) even after later Turns.
    const afterTask2 = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        owner.session
      )
    );
    expect(afterTask2.review).toMatchObject({
      reviewId,
      status: 'accepted',
      superseded: false,
      canDecide: false,
    });

    const turn2Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task2.threadId, turnId: task2.turnId },
        owner.session
      )
    );
    expect(turn2Changes.changedPaths).toEqual([
      { path: 'notes/follow-up.md', status: 'added', binary: false, newPermissions: '0644' },
    ]);
    expect(turn2Changes.review?.status).toBe('pending');
  }, 120_000);

  it('keeps a refused non-Git change refused after a Core restart and leaves acceptedBase unchanged', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;

    host.worker = (turn) => {
      host.leave(turn, NON_GIT_DIFF);
      return completeTurn(turn);
    };
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    await released(core, seed);

    const before = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task.threadId, turnId: task.turnId },
        owner.session
      )
    );
    const reviewId = before.review.reviewId;

    const rejectReqId = randomUUID();
    const refused = ok(
      await core.call(
        'sync.review-decide',
        {
          workspaceId,
          reviewId,
          decision: 'rejected',
          requestId: rejectReqId,
        },
        owner.session,
        rejectReqId
      )
    );
    expect(refused.review.status).toBe('rejected');
    expect(refused.workspaceApplyResult).toBeNull();

    // Restart Core and verify the refusal persists and cannot be reopened.
    await core.kill();
    await host.disconnect();
    const again = await restart(core, { host });

    const afterRestart = ok(
      await again.call(
        'sync.turn-changes',
        { workspaceId, threadId: task.threadId, turnId: task.turnId },
        owner.session
      )
    );
    expect(afterRestart.review).toMatchObject({
      reviewId,
      status: 'rejected',
      canDecide: false,
    });

    const reviewRead = ok(
      await again.call('sync.review-read', { workspaceId, reviewId }, owner.session)
    );
    expect(reviewRead.review.status).toBe('rejected');

    const attention = ok(await again.call('attention.list', { workspaceId }, owner.session));
    expect(
      attention.items.some(
        (row: { source?: { reviewId?: string } }) => row.source?.reviewId === reviewId
      )
    ).toBe(false);

    // Accepting an already-refused review fails closed.
    const lateReqId = randomUUID();
    const lateAccept = await again.call(
      'sync.review-decide',
      {
        workspaceId,
        reviewId,
        decision: 'accepted',
        requestId: lateReqId,
      },
      owner.session,
      lateReqId
    );
    expect(lateAccept.status).toBe(404);
  }, 120_000);

  it('creates no review when a Turn changes no files or hits a credential', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;

    host.worker = completeTurn;
    const cleanTask = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, cleanTask, owner)).status).toBe('completed');
    await released(core, seed);

    const cleanChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: cleanTask.threadId, turnId: cleanTask.turnId },
        owner.session
      )
    );
    expect(cleanChanges.status).toBe('unchanged');
    expect(cleanChanges.changedPaths).toEqual([]);
    expect(cleanChanges.review).toBeNull();
    expect((await readTask(core, cleanTask, owner)).deliveredFiles.changedByTurn).toEqual({
      status: 'unchanged',
      count: 0,
    });
    expect(ok(await core.call('sync.review-list', { workspaceId }, owner.session)).items).toEqual(
      []
    );

    // Credential hit -> unavailable, zero review.
    host.collected = (mode) =>
      mode === 'capture' ? { outcome: 'credential_hit', file: 'secret.env' } : undefined;
    const credTask = await startTask(core, workspaceId, owner, cleanTask.threadId);
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'turn.read',
              { workspaceId, threadId: credTask.threadId, turnId: credTask.turnId },
              owner.session
            )
          ).status,
        PATIENCE
      )
      .toBe('failed');
    await released(core, seed);

    const credChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: credTask.threadId, turnId: credTask.turnId },
        owner.session
      )
    );
    expect(credChanges.status).toBe('unavailable');
    expect(credChanges.unavailableCause).toBe('credential_in_files');
    expect(credChanges.review).toBeNull();
    expect((await readTask(core, credTask, owner)).deliveredFiles.changedByTurn).toEqual({
      status: 'unavailable',
      count: null,
    });
    expect(ok(await core.call('sync.review-list', { workspaceId }, owner.session)).items).toEqual(
      []
    );
  }, 120_000);

  it('exposes Git-source Turn changes read-only with no staged review and enforces replay idempotency', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;

    // Run one ordinary Turn to create a real Thread + Turn, then publish a Git-pinned capture via Files storage owner.
    host.worker = completeTurn;
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    await released(core, seed);

    const base = { tree: 'a'.repeat(40), manifest: 'b'.repeat(40) };
    const head = { tree: 'c'.repeat(40), manifest: 'd'.repeat(40) };
    const gitIdentity = {
      workspaceId,
      storageRef: allocateEntityId('wst'),
      scopeDigest: `sha256:${'1'.repeat(64)}`,
      workSlot: 'git-slot',
      attachmentGeneration: 1,
      sandboxId: allocateEntityId('sbxi'),
      collectionId: 'col_git_turn',
      launchId: allocateEntityId('launch'),
      threadId: task.threadId,
      turnId: task.turnId,
      packageSnapshotId: 'pkg_git',
    };
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const client = getCoreStorageClient(core.dataRoot);
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: gitIdentity },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: gitIdentity,
        head: base,
        expectedTree: null,
        acceptedCommit: 'f'.repeat(40),
      },
    });
    const capturePayload = {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept' as const,
        identity: gitIdentity,
        source: null,
        result: {
          outcome: 'candidate' as const,
          head,
          previousHead: base,
          acceptedBase: base,
          unstable: false,
          byteLength: GIT_DIFF.length,
          sha256: `sha256:${createHash('sha256').update(GIT_DIFF).digest('hex')}`,
        },
        idleAnchor: null,
      },
      candidateBytes: GIT_DIFF,
    };
    // Publish twice (idempotent replay).
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, capturePayload);
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, capturePayload);

    const changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task.threadId, turnId: task.turnId },
        owner.session
      )
    );
    expect(changes.status).toBe('changed');
    expect(changes.sourceKind).toBe('git');
    expect(changes.changedPaths).toEqual([
      { path: 'src/app.ts', status: 'modified', binary: false },
    ]);
    expect(changes.diffSummary).toEqual({ filesChanged: 1, additions: 1, deletions: 0 });
    expect(changes.patchPayload?.text).toContain('+export const version = 2;');
    // Git changes NEVER create an in-product review.
    expect(changes.review).toBeNull();
    expect(ok(await core.call('sync.review-list', { workspaceId }, owner.session)).items).toEqual(
      []
    );
  }, 120_000);

  it('hides private Thread file changes, reviews, attention rows, and sync lineage from other Workspace members (B3 + A2)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner, member, administrator } = seed.team;

    const privateDiff = Buffer.from(
      [
        'diff --git a/private/secret-plan.md b/private/secret-plan.md',
        'new file mode 100644',
        'index 0000000..9999999',
        '--- /dev/null',
        '+++ b/private/secret-plan.md',
        '@@ -0,0 +1 @@',
        '+Owner private strategy',
        '',
      ].join('\n')
    );

    const privateThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Private work', visibility: 'private' },
        owner.session
      )
    ).id as string;
    const msgReqId = randomUUID();
    const appended = ok(
      await core.call(
        'thread.message-append',
        {
          workspaceId,
          threadId: privateThreadId,
          text: 'Private task work',
          requestId: msgReqId,
        },
        owner.session,
        msgReqId
      )
    );
    const privateTurnId = (appended.turnId ?? appended.turn?.id) as string;

    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const head = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
    const privateIdentity = {
      workspaceId,
      storageRef: allocateEntityId('wst'),
      scopeDigest: `sha256:${'5'.repeat(64)}`,
      workSlot: 'private-slot',
      attachmentGeneration: 1,
      sandboxId: allocateEntityId('sbxi'),
      collectionId: 'col_private_turn',
      launchId: allocateEntityId('launch'),
      threadId: privateThreadId,
      turnId: privateTurnId,
      packageSnapshotId: 'pkg_private',
    };
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const client = getCoreStorageClient(core.dataRoot);
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: privateIdentity },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: privateIdentity,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: privateIdentity,
        source: null,
        result: {
          outcome: 'candidate',
          head,
          previousHead: base,
          acceptedBase: base,
          unstable: false,
          byteLength: privateDiff.length,
          sha256: `sha256:${createHash('sha256').update(privateDiff).digest('hex')}`,
        },
        idleAnchor: null,
      },
      candidateBytes: privateDiff,
    });

    const ownerChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: privateThreadId, turnId: privateTurnId },
        owner.session
      )
    );
    expect(ownerChanges.status).toBe('changed');
    expect(ownerChanges.changedPaths).toEqual([
      { path: 'private/secret-plan.md', status: 'added', binary: false, newPermissions: '0644' },
    ]);
    const reviewId = ownerChanges.review.reviewId as string;

    // Member cannot see the private Thread's changes, review, attention row, or sync lineage.
    const memberTurnChanges = await core.call(
      'sync.turn-changes',
      { workspaceId, threadId: privateThreadId, turnId: privateTurnId },
      member.session
    );
    expect([403, 404]).toContain(memberTurnChanges.status);

    expect(ok(await core.call('sync.review-list', { workspaceId }, member.session)).items).toEqual(
      []
    );
    const memberReviewRead = await core.call(
      'sync.review-read',
      { workspaceId, reviewId },
      member.session
    );
    expect([403, 404]).toContain(memberReviewRead.status);

    const memberAttention = ok(await core.call('attention.list', { workspaceId }, member.session));
    expect(
      memberAttention.items.some(
        (row: { source?: { reviewId?: string } }) => row.source?.reviewId === reviewId
      )
    ).toBe(false);

    expect(
      ok(await core.call('sync.staged-review-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    expect(
      ok(await core.call('sync.change-set-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    expect(
      ok(await core.call('sync.output-manifest-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    expect(
      ok(await core.call('sync.input-snapshot-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    expect(
      ok(await core.call('sync.materialization-list', { workspaceId }, member.session)).items
    ).toEqual([]);

    // Member cannot decide the private Thread's review.
    const memberDecideReqId = randomUUID();
    const memberDecide = await core.call(
      'sync.review-decide',
      {
        workspaceId,
        reviewId,
        decision: 'rejected',
        requestId: memberDecideReqId,
      },
      member.session,
      memberDecideReqId
    );
    expect([403, 404]).toContain(memberDecide.status);

    // Owner accepts the review, creating apply plan and apply result.
    const ownerAcceptReqId = randomUUID();
    const accepted = ok(
      await core.call(
        'sync.review-decide',
        {
          workspaceId,
          reviewId,
          decision: 'accepted',
          requestId: ownerAcceptReqId,
        },
        owner.session,
        ownerAcceptReqId
      )
    );
    expect(accepted.review.status).toBe('accepted');
    const applyResultId = accepted.workspaceApplyResult.id as string;

    // Member still cannot see apply plans or apply results of the private Thread.
    expect(
      ok(await core.call('sync.apply-plan-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    expect(
      ok(await core.call('sync.apply-result-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    const memberApplyRead = await core.call(
      'sync.apply-result-read',
      { workspaceId, applyResultId },
      member.session
    );
    expect([403, 404]).toContain(memberApplyRead.status);

    // Owner and deployment administrator CAN see the private Thread's review and apply records.
    expect(
      ok(await core.call('sync.review-list', { workspaceId }, owner.session)).items
    ).toHaveLength(1);
    expect(
      ok(await core.call('sync.apply-result-read', { workspaceId, applyResultId }, owner.session))
        .id
    ).toBe(applyResultId);
    expect(
      ok(await core.call('sync.review-list', { workspaceId }, administrator.session)).items
    ).toHaveLength(1);
    expect(
      ok(
        await core.call(
          'sync.apply-result-read',
          { workspaceId, applyResultId },
          administrator.session
        )
      ).id
    ).toBe(applyResultId);
  }, 120_000);

  it('derives superseded status on replaced reviews, refuses both accept and reject on older or empty-reverted reviews, and allows accept on a settled staying slot (B1 + Q1)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Superseded review check', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const appendTurn = async (text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };

    const turn1Id = await appendTurn('Turn 1 edits a.txt');
    const turn2Id = await appendTurn('Turn 2 edits b.txt');
    const turn3Id = await appendTurn('Turn 3 edits c.txt after accept');
    const turn4Id = await appendTurn('Turn 4 reverts everything back to acceptedBase');

    const storageRef = allocateEntityId('wst');
    const scopeDigest = `sha256:${'7'.repeat(64)}`;
    const workSlot = 'slot-superseded-q1';
    const sandboxId = allocateEntityId('sbxi');
    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const head1 = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
    const head2 = { tree: '5'.repeat(40), manifest: '6'.repeat(40) };
    const head3 = { tree: '7'.repeat(40), manifest: '8'.repeat(40) };

    const client = getCoreStorageClient(core.dataRoot);
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });

    const id1 = {
      workspaceId,
      storageRef,
      scopeDigest,
      workSlot,
      attachmentGeneration: 1,
      sandboxId,
      collectionId: 'col_q1_turn1',
      launchId: allocateEntityId('launch'),
      threadId,
      turnId: turn1Id,
      packageSnapshotId: 'pkg_q1_1',
    };
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: id1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: id1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });

    const diff1 = Buffer.from(
      'diff --git a/a.txt b/a.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+one\n'
    );
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id1,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: base,
          head: head1,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff1).digest('hex')}`,
          byteLength: diff1.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff1,
    });

    const id2 = {
      ...id1,
      collectionId: 'col_q1_turn2',
      launchId: allocateEntityId('launch'),
      turnId: turn2Id,
      packageSnapshotId: 'pkg_q1_2',
    };
    const diff2 = Buffer.from(
      `${diff1.toString('utf8')}diff --git a/b.txt b/b.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..2222222222222222222222222222222222222222\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+two\n`
    );
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id2,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: head1,
          head: head2,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff2).digest('hex')}`,
          byteLength: diff2.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff2,
    });

    const turn1Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId, turnId: turn1Id },
        owner.session
      )
    );
    const turn2Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId, turnId: turn2Id },
        owner.session
      )
    );
    const r1Id = turn1Changes.review.reviewId as string;
    const r2Id = turn2Changes.review.reviewId as string;

    // Case (a): R1 is derived superseded on read, stored status remains 'pending',
    // R1 is removed from attention.list, and BOTH accept and reject on R1 return 409 review_superseded.
    expect(turn1Changes.review.status).toBe('pending');
    expect(turn1Changes.review.superseded).toBe(true);
    expect(turn1Changes.review.canDecide).toBe(false);
    expect(turn2Changes.review.superseded).toBe(false);
    expect(turn2Changes.review.canDecide).toBe(true);

    const r1Read = ok(
      await core.call('sync.review-read', { workspaceId, reviewId: r1Id }, owner.session)
    );
    expect(r1Read).toMatchObject({
      superseded: true,
      review: { status: 'pending' },
    });
    const r2Read = ok(
      await core.call('sync.review-read', { workspaceId, reviewId: r2Id }, owner.session)
    );
    expect(r2Read).toMatchObject({
      superseded: false,
      review: { status: 'pending' },
    });

    const attentionBefore = ok(await core.call('attention.list', { workspaceId }, owner.session));
    const reviewRows = attentionBefore.items.filter(
      (row: { kind?: string }) => row.kind === 'workspace_review'
    );
    expect(reviewRows.map((row: { source: { reviewId: string } }) => row.source.reviewId)).toEqual([
      r2Id,
    ]);

    const acceptR1Req = randomUUID();
    const acceptR1 = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId: r1Id, decision: 'accepted', requestId: acceptR1Req },
      owner.session,
      acceptR1Req
    );
    expect(acceptR1.status).toBe(409);
    expect(acceptR1.body.code).toBe('review_superseded');

    const rejectR1Req = randomUUID();
    const rejectR1 = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId: r1Id, decision: 'rejected', requestId: rejectR1Req },
      owner.session,
      rejectR1Req
    );
    expect(rejectR1.status).toBe(409);
    expect(rejectR1.body.code).toBe('review_superseded');

    // Case (d): Accepting current R2 succeeds on an idle settled slot, advances acceptedBase to head2,
    // and Turn 3's next capture on that staying slot uses acceptedBase = head2 cleanly.
    const acceptR2Req = randomUUID();
    const acceptedR2 = ok(
      await core.call(
        'sync.review-decide',
        { workspaceId, reviewId: r2Id, decision: 'accepted', requestId: acceptR2Req },
        owner.session,
        acceptR2Req
      )
    );
    expect(acceptedR2.review.status).toBe('accepted');

    const id3 = {
      ...id1,
      collectionId: 'col_q1_turn3',
      launchId: allocateEntityId('launch'),
      turnId: turn3Id,
      packageSnapshotId: 'pkg_q1_3',
    };
    const diff3 = Buffer.from(
      'diff --git a/c.txt b/c.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..3333333333333333333333333333333333333333\n--- /dev/null\n+++ b/c.txt\n@@ -0,0 +1 @@\n+three\n'
    );
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id3,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: head2,
          head: head3,
          acceptedBase: head2,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff3).digest('hex')}`,
          byteLength: diff3.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff3,
    });
    const turn3Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId, turnId: turn3Id },
        owner.session
      )
    );
    const r3Id = turn3Changes.review.reviewId as string;
    expect(turn3Changes.review.superseded).toBe(false);

    // Case (b): Turn 4 reverts everything back to acceptedBase (outcome: 'empty').
    // R3 becomes superseded, disappears from attention.list, and both accept and reject return 409 review_superseded.
    const id4 = {
      ...id1,
      collectionId: 'col_q1_turn4',
      launchId: allocateEntityId('launch'),
      turnId: turn4Id,
      packageSnapshotId: 'pkg_q1_4',
    };
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id4,
        source: null,
        result: {
          outcome: 'empty',
          previousHead: head3,
          head: head2,
          acceptedBase: head2,
          unstable: false,
        },
        idleAnchor: null,
      },
      candidateBytes: null,
    });

    const turn3AfterEmpty = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId, turnId: turn3Id },
        owner.session
      )
    );
    expect(turn3AfterEmpty.review.status).toBe('pending');
    expect(turn3AfterEmpty.review.superseded).toBe(true);
    expect(turn3AfterEmpty.review.canDecide).toBe(false);

    const attentionAfterEmpty = ok(
      await core.call('attention.list', { workspaceId }, owner.session)
    );
    expect(
      attentionAfterEmpty.items.some(
        (row: { source?: { reviewId?: string } }) => row.source?.reviewId === r3Id
      )
    ).toBe(false);

    const acceptR3Req = randomUUID();
    const acceptR3 = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId: r3Id, decision: 'accepted', requestId: acceptR3Req },
      owner.session,
      acceptR3Req
    );
    expect(acceptR3.status).toBe(409);
    expect(acceptR3.body.code).toBe('review_superseded');

    const rejectR3Req = randomUUID();
    const rejectR3 = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId: r3Id, decision: 'rejected', requestId: rejectR3Req },
      owner.session,
      rejectR3Req
    );
    expect(rejectR3.status).toBe(409);
    expect(rejectR3.body.code).toBe('review_superseded');
  }, 120_000);

  it('attributes per-Turn changes including partial and empty reverts, separates timeline collectedFilesChanged, and flags previously refused changes live (B2 + B-1 + B-4 + N2)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Attribution and refused reappearance', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const appendTurn = async (text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };

    const t1 = await appendTurn('Turn 1 adds a.txt');
    const t2 = await appendTurn('Turn 2 adds b.txt while a.txt remains');
    const t3 = await appendTurn('Turn 3 reverts a.txt while keeping b.txt');
    const t4 = await appendTurn('Turn 4 reverts b.txt (empty outcome)');
    const t5 = await appendTurn('Turn 5 adds c.txt and is accepted');
    const t6 = await appendTurn('Turn 6 adds d.txt after accept');

    const storageRef = allocateEntityId('wst');
    const scopeDigest = `sha256:${'8'.repeat(64)}`;
    const workSlot = 'slot-b2-b4';
    const sandboxId = allocateEntityId('sbxi');
    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const h1 = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
    const h2 = { tree: '5'.repeat(40), manifest: '6'.repeat(40) };
    const h3 = { tree: '7'.repeat(40), manifest: '8'.repeat(40) };
    const h5 = { tree: '9'.repeat(40), manifest: 'a'.repeat(40) };
    const h6 = { tree: 'b'.repeat(40), manifest: 'c'.repeat(40) };

    const client = getCoreStorageClient(core.dataRoot);
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const mkId = (collectionId: string, turnId: string) => ({
      workspaceId,
      storageRef,
      scopeDigest,
      workSlot,
      attachmentGeneration: 1,
      sandboxId,
      collectionId,
      launchId: allocateEntityId('launch'),
      threadId,
      turnId,
      packageSnapshotId: `pkg_${collectionId}`,
    });

    /** How many files one Turn changed, as the read of a Turn gets it. */
    const changedBy = async (turnId: string) => {
      const query = { kind: 'turn-deliveries' as const, threadId, turnId, mayReadArtifacts: false };
      return client.read(target, filesSyncStorageOperations.ops.syncList, {
        ...{ workspaceId, caller: CORE_CALLER, query },
      });
    };

    const id1 = mkId('col_b2_1', t1);
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: id1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: id1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });

    const diffA =
      'diff --git a/a.txt b/a.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+alpha\n';
    const diffB =
      'diff --git a/b.txt b/b.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+beta\n';
    const diffC =
      'diff --git a/c.txt b/c.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..cccccccccccccccccccccccccccccccccccccccc\n--- /dev/null\n+++ b/c.txt\n@@ -0,0 +1 @@\n+gamma\n';
    const diffD =
      'diff --git a/d.txt b/d.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..dddddddddddddddddddddddddddddddddddddddd\n--- /dev/null\n+++ b/d.txt\n@@ -0,0 +1 @@\n+delta\n';

    const publishCandidate = async (
      identity: ReturnType<typeof mkId>,
      previousHead: { tree: string; manifest: string },
      head: { tree: string; manifest: string },
      acceptedBase: { tree: string; manifest: string },
      diffText: string
    ) => {
      const buf = Buffer.from(diffText);
      await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
        workspaceId,
        caller: CORE_CALLER,
        capture: {
          action: 'accept',
          identity,
          source: null,
          result: {
            outcome: 'candidate',
            previousHead,
            head,
            acceptedBase,
            unstable: false,
            sha256: `sha256:${createHash('sha256').update(buf).digest('hex')}`,
            byteLength: buf.byteLength,
          },
          idleAnchor: null,
        },
        candidateBytes: buf,
      });
    };

    // Turn 1: adds a.txt, then person REJECTS R1.
    await publishCandidate(id1, base, h1, base, diffA);
    const tc1 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t1 }, owner.session)
    );
    expect(tc1.comparisonScope).toBe('since_last_accepted');
    expect(tc1.turnAttribution).toBe('exact');
    expect(tc1.turnChangedPaths.map((p: { path: string }) => p.path)).toEqual(['a.txt']);
    expect(tc1.review.previouslyRefused).toEqual({ paths: [], reviewIds: [] });
    const r1Id = tc1.review.reviewId as string;

    // N2: thread.timeline separates filesChanged (file-change Items = 0) from collectedFilesChanged (= 1).
    const timeline = ok(
      await core.call('thread.timeline', { workspaceId, threadId }, owner.session)
    );
    const run1 = timeline.runs.find((r: { id: string }) => r.id === t1);
    expect(run1?.statistics.filesChanged).toBe(0);
    expect(run1?.statistics.collectedFilesChanged).toBe(1);

    const rejectR1Req = randomUUID();
    ok(
      await core.call(
        'sync.review-decide',
        { workspaceId, reviewId: r1Id, decision: 'rejected', requestId: rejectR1Req },
        owner.session,
        rejectR1Req
      )
    );

    // Turn 2: adds b.txt while refused a.txt remains in Sandbox.
    await publishCandidate(mkId('col_b2_2', t2), h1, h2, base, `${diffA}${diffB}`);
    // N4-A2: rejected R1 keeps status 'rejected' and superseded: false even after Turn 2 arrives.
    const tc1AfterT2 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t1 }, owner.session)
    );
    expect(tc1AfterT2.review).toMatchObject({
      reviewId: r1Id,
      status: 'rejected',
      superseded: false,
      canDecide: false,
    });
    const r1ReadAfterT2 = ok(
      await core.call('sync.review-read', { workspaceId, reviewId: r1Id }, owner.session)
    );
    expect(r1ReadAfterT2).toMatchObject({
      superseded: false,
      review: { status: 'rejected' },
    });

    const tc2 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t2 }, owner.session)
    );
    expect(tc2.comparisonScope).toBe('since_last_accepted');
    expect(tc2.turnAttribution).toBe('exact');
    expect(tc2.turnChangedPaths.map((p: { path: string }) => p.path)).toEqual(['b.txt']);
    expect(tc2.changedPaths.map((p: { path: string }) => p.path)).toEqual(['a.txt', 'b.txt']);
    expect(tc2.review.previouslyRefused).toEqual({ paths: ['a.txt'], reviewIds: [r1Id] });
    expect(await changedBy(t2)).toEqual({ changedByTurn: { status: 'changed', count: 1 } });
    // No Worker ran in this Turn, so it has no delivery to read.
    expect(
      ok(await core.call('turn.read', { workspaceId, threadId, turnId: t2 }, owner.session))
    ).not.toHaveProperty('deliveredFiles');

    // N4-B2: timeline collectedFilesChanged counts THIS Turn's attributed files (1 for b.txt, not 2).
    const timelineAfterT2 = ok(
      await core.call('thread.timeline', { workspaceId, threadId }, owner.session)
    );
    const run2 = timelineAfterT2.runs.find((r: { id: string }) => r.id === t2);
    expect(run2?.statistics.collectedFilesChanged).toBe(1);

    const r2Id = tc2.review.reviewId as string;
    const r2Read = ok(
      await core.call('sync.review-read', { workspaceId, reviewId: r2Id }, owner.session)
    );
    expect(r2Read.previouslyRefused).toEqual({ paths: ['a.txt'], reviewIds: [r1Id] });
    // B-4: stored riskSummary must NEVER embed "refused".
    expect(r2Read.review.riskSummary.toLowerCase()).not.toContain('refused');

    // Turn 3: reverts a.txt back to acceptedBase while keeping b.txt -> previouslyRefused clears!
    await publishCandidate(mkId('col_b2_3', t3), h2, h3, base, diffB);
    const tc3 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t3 }, owner.session)
    );
    expect(tc3.turnAttribution).toBe('exact');
    expect(tc3.turnChangedPaths).toEqual([
      expect.objectContaining({ path: 'a.txt', status: 'reverted' }),
    ]);
    expect(tc3.changedPaths.map((p: { path: string }) => p.path)).toEqual(['b.txt']);
    expect(tc3.review.previouslyRefused).toEqual({ paths: [], reviewIds: [] });

    // Turn 4: reverts b.txt completely (outcome: 'empty') -> B-1 lists b.txt as reverted!
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: mkId('col_b2_4', t4),
        source: null,
        result: {
          outcome: 'empty',
          previousHead: h3,
          head: base,
          acceptedBase: base,
          unstable: false,
        },
        idleAnchor: null,
      },
      candidateBytes: null,
    });
    const tc4 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t4 }, owner.session)
    );
    expect(tc4.status).toBe('changed');
    expect(tc4.turnAttribution).toBe('exact');
    expect(tc4.changedPaths).toEqual([]);
    expect(tc4.turnChangedPaths).toEqual([
      expect.objectContaining({ path: 'b.txt', status: 'reverted' }),
    ]);
    expect(tc4.review).toBeNull();
    expect(await changedBy(t4)).toEqual({ changedByTurn: { status: 'changed', count: 1 } });
    // N4-B2: an empty-revert Turn still counts the 1 file it reverted in timeline collectedFilesChanged.
    const timelineAfterT4 = ok(
      await core.call('thread.timeline', { workspaceId, threadId }, owner.session)
    );
    const run4 = timelineAfterT4.runs.find((r: { id: string }) => r.id === t4);
    expect(run4?.statistics.collectedFilesChanged).toBe(1);

    // Turn 5: adds c.txt -> accept moves acceptedBase to h5 -> Turn 6 adds d.txt (post-accept comparison).
    await publishCandidate(mkId('col_b2_5', t5), base, h5, base, diffC);
    const tc5 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t5 }, owner.session)
    );
    const r5Id = tc5.review.reviewId as string;
    const acceptR5Req = randomUUID();
    ok(
      await core.call(
        'sync.review-decide',
        { workspaceId, reviewId: r5Id, decision: 'accepted', requestId: acceptR5Req },
        owner.session,
        acceptR5Req
      )
    );
    await publishCandidate(mkId('col_b2_6', t6), h5, h6, h5, diffD);
    const tc6 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t6 }, owner.session)
    );
    expect(tc6.comparisonScope).toBe('since_last_accepted');
    expect(tc6.turnAttribution).toBe('exact');
    expect(tc6.turnChangedPaths.map((p: { path: string }) => p.path)).toEqual(['d.txt']);
    expect(tc6.changedPaths.map((p: { path: string }) => p.path)).toEqual(['d.txt']);
  }, 120_000);

  it('allows accepting a review after backup, second Task, archive, restore, and third Task on the same Thread (N4-A1)', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;

    // Task 1 changes a file on Thread T.
    host.worker = (turn) => {
      host.leave(turn, NON_GIT_DIFF);
      return completeTurn(turn);
    };
    const task1 = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task1, owner)).status).toBe('completed');
    await released(core, seed);

    // Back up the Workspace (generation 1).
    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    const captureDeadline = Date.now() + 30_000;
    let capturedBody: { disposition?: string; code?: string } = {};
    for (;;) {
      const res = await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      );
      capturedBody = res.body ?? {};
      if (capturedBody.code !== 'workspace_frozen' || Date.now() > captureDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(capturedBody.disposition).toBe('sealed');

    // Task 2 runs on the SAME Thread after the backup, leaving an attempt in Core whose collection
    // belongs only to generation 1.
    host.worker = (turn) => {
      host.leave(turn, SECOND_TURN_DIFF);
      return completeTurn(turn);
    };
    const task2 = await startTask(core, workspaceId, owner, task1.threadId);
    expect((await endOfTask(core, host, task2, owner)).status).toBe('completed');
    await released(core, seed);

    // Archive and restore from the backup (generation 2).
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const restored = ok(
      await core.call(
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, administrator.session),
        administrator.session
      )
    );
    expect(restored.disposition).toBe('restored');

    // Task 3 runs on the SAME Thread in generation 2 and changes a file.
    host.worker = (turn) => {
      host.leave(turn, SECOND_TURN_DIFF);
      return completeTurn(turn);
    };
    const task3 = await startTask(core, workspaceId, owner, task1.threadId);
    expect((await endOfTask(core, host, task3, owner)).status).toBe('completed');
    await released(core, seed);

    const turn3Changes = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: task3.threadId, turnId: task3.turnId },
        owner.session
      )
    );
    const reviewId = turn3Changes.review?.reviewId as string;
    expect(reviewId).toBeTruthy();

    // Accepting Task 3's review MUST succeed (must NOT be blocked by generation 1's Task 2 attempt).
    const acceptReqId = randomUUID();
    const accepted = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId, decision: 'accepted', requestId: acceptReqId },
      owner.session,
      acceptReqId
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.review.status).toBe('accepted');
  }, 120_000);
});
