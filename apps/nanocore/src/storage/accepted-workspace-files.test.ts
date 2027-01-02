import { createHash } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import type { StoredTurnWorkspaceChanges } from '../files/workspace-candidate-diff.js';
import { EMPTY_DIRECTORY, type WorkspaceSnapshotPair } from '../files/workspace-collect-wire.js';
import { createNanoHostEffectRequest } from '../hosts/nanohost-effect-identity.js';
import {
  executionCaptureKey,
  readSandboxCaptureStateOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import hostCandidates from '../test-support/host-workspace-candidates.json' with { type: 'json' };
import { getCoreStorageClient } from './core-write-entry.js';
import { serverStoragePath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { createNanoHostDatabase } from './user-database.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * The review of a directory whose accepted files the Host no longer has. The Host then compares with an
 * empty directory. The differences are the ones that the real Host sends: its own test
 * `candidates_match_the_ones_that_core_is_tested_with` writes and holds them.
 */

const { baselinePublish, capturePublish, syncList } = filesSyncStorageOperations.ops;
const place = { storageRef: allocateEntityId('wst'), workSlot: 'slot_1' };
let fixture: StorageFixture;
let threadId: string;

const hostStep = (name: string) => {
  const found = hostCandidates.find((step) => step.name === name);
  if (!found) throw new Error(`The Host wrote no step ${name}.`);
  return found;
};

function identityOf(name: string, overrides?: { readonly attachmentGeneration?: number }) {
  return {
    workspaceId: fixture.workspaceId,
    ...place,
    scopeDigest: `sha256:${'a'.repeat(64)}`,
    attachmentGeneration: overrides?.attachmentGeneration ?? 1,
    sandboxId: allocateEntityId('sbxi'),
    collectionId: `col_${name}`,
    launchId: allocateEntityId('launch'),
    threadId,
    turnId: allocateEntityId('tu'),
    packageSnapshotId: 'pkg_1',
  };
}

const client = () => getCoreStorageClient(fixture.dataRoot);
const target = (access: 'read' | 'write') =>
  workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access });

/** Says what the Host compares with from now on. */
function setBase(acceptedBase: WorkspaceSnapshotPair, head: WorkspaceSnapshotPair): void {
  fixture.workspace
    .prepare('UPDATE workspace_snapshot_cursors SET accepted_base_json = ?, head_json = ?')
    .run(JSON.stringify(acceptedBase), JSON.stringify(head));
}
const loseBase = () => setBase(EMPTY_DIRECTORY, EMPTY_DIRECTORY);

function readCursor(): { base: WorkspaceSnapshotPair; head: WorkspaceSnapshotPair } {
  const row = fixture.workspace
    .prepare('SELECT accepted_base_json AS base, head_json AS head FROM workspace_snapshot_cursors')
    .get() as { base: string; head: string };
  return { base: JSON.parse(row.base), head: JSON.parse(row.head) };
}

/** Collects one step of the Host and reads what a person then sees of that Turn. */
async function collect(step: string, collection = step) {
  const { head, patch } = hostStep(step);
  const bytes = Buffer.from(patch);
  const identity = identityOf(collection);
  const cursor = readCursor();
  await client().write(await target('write'), capturePublish, {
    workspaceId: fixture.workspaceId,
    caller: CORE_CALLER,
    capture: {
      action: 'accept',
      identity,
      source: null,
      result: {
        outcome: 'candidate',
        head,
        previousHead: cursor.head,
        acceptedBase: cursor.base,
        unstable: false,
        byteLength: bytes.length,
        sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      },
      idleAnchor: null,
    },
    candidateBytes: bytes,
  });
  return readTurn(identity.turnId);
}

async function readTurn(turnId: string): Promise<StoredTurnWorkspaceChanges> {
  return (await client().read(await target('read'), syncList, {
    workspaceId: fixture.workspaceId,
    caller: CORE_CALLER,
    query: { kind: 'turn-changes', threadId, turnId },
  })) as StoredTurnWorkspaceChanges;
}

/** Decides a review, and moves the base as an accept does. */
function decide(changes: StoredTurnWorkspaceChanges, status: 'accepted' | 'rejected') {
  fixture.workspace
    .prepare(
      `UPDATE staged_workspace_reviews
       SET status = ?, payload_json = json_set(payload_json, '$.status', ?) WHERE review_id = ?`
    )
    .run(status, status, changes.review?.reviewId);
  const { head } = readCursor();
  if (status === 'accepted') setBase(head, head);
}

const summaryOf = ({ review }: StoredTurnWorkspaceChanges) =>
  fixture.workspace
    .prepare(
      `SELECT json_extract(payload_json, '$.riskSummary') FROM staged_workspace_reviews WHERE review_id = ?`
    )
    .pluck()
    .get(review?.reviewId);

beforeEach(async () => {
  fixture = createStorageFixture([allocateEntityId('usr')]);
  threadId = allocateEntityId('th');
  const identity = identityOf('baseline');
  for (const baseline of [
    { action: 'initialize' as const, identity },
    {
      action: 'accept' as const,
      identity,
      head: EMPTY_DIRECTORY,
      expectedTree: EMPTY_DIRECTORY.tree,
      acceptedCommit: null,
    },
  ])
    await client().write(await target('write'), baselinePublish, {
      workspaceId: fixture.workspaceId,
      caller: CORE_CALLER,
      baseline,
    });
});
afterEach(() => fixture.close());

describe('a directory whose accepted files the Host no longer has', () => {
  it('shows what changed since the last accept, also what is gone or ignored now', async () => {
    decide(await collect('first'), 'accepted');
    decide(await collect('second'), 'accepted');
    loseBase();

    const changes = await collect('now');

    const plain = { binary: false };
    expect(changes.changedPaths).toEqual([
      { ...plain, path: '.gitignore', status: 'added', newPermissions: '0644' },
      { ...plain, path: 'docs/changed.md', status: 'modified' },
      { ...plain, path: 'docs/gone.md', status: 'deleted', oldPermissions: '0644' },
      { ...plain, path: 'docs/new näme.md', status: 'added', newPermissions: '0644' },
      { ...plain, path: 'docs/old name.md', status: 'deleted', oldPermissions: '0644' },
      { ...plain, path: 'new/added.md', status: 'added', newPermissions: '0644' },
      { ...plain, path: 'new/empty.md', status: 'added', newPermissions: '0644' },
      { ...plain, path: 'notes.log', status: 'deleted', oldPermissions: '0644' },
      {
        ...plain,
        path: 'run.sh',
        status: 'mode_changed',
        oldPermissions: '0644',
        newPermissions: '0755',
      },
    ]);
    // The lines of .gitignore, new näme.md and added.md. The changed file is there in full.
    expect(changes.diffSummary).toEqual({ filesChanged: 9, additions: 3, deletions: 0 });
    expect(changes.patchPayload?.text).toContain('+three');
    for (const same of ['kept', 'private', 'second', '#!/bin/sh'])
      expect(changes.patchPayload?.text).not.toContain(same);
    expect(summaryOf(changes)).toContain('3 files without a change are not listed');
  });

  it('does not bring back a file whose removal was accepted after an earlier loss', async () => {
    decide(await collect('first'), 'accepted');
    decide(await collect('second'), 'accepted');
    loseBase();
    decide(await collect('now'), 'accepted');
    loseBase();

    const changes = await collect('later');

    expect(changes.changedPaths).toEqual([
      { path: 'docs/last.md', status: 'added', binary: false, newPermissions: '0644' },
      {
        path: 'new',
        status: 'mode_changed',
        binary: false,
        oldPermissions: '0755',
        newPermissions: '0700',
      },
    ]);
    expect(changes.comparisonScope).toBe('accepted_before_restore');
    expect(changes.unchangedAcceptedCount).toBe(9);
    expect(changes.isDirectoryEmpty).toBeUndefined();
    expect(changes.turnChangedPaths).toEqual(changes.changedPaths);
  });

  it('has nothing to review when every file is as it was accepted', async () => {
    decide(await collect('now'), 'accepted');
    loseBase();
    expect(await collect('now', 'again')).toMatchObject({
      status: 'unchanged',
      review: null,
      turnChangedPaths: [],
    });
  });

  it('says that it does not know what is new when an accepted review is missing', async () => {
    const first = await collect('first');
    decide(first, 'accepted');
    decide(await collect('second'), 'accepted');
    decide(first, 'rejected');
    loseBase();
    const changes = await collect('now');
    expect(changes.comparisonScope).toBe('accepted_unknown');
    expect(changes.unchangedAcceptedCount).toBeNull();
    expect(summaryOf(changes)).toContain('it cannot tell which of them are new');
    expect(changes.changedPaths).not.toContainEqual(expect.objectContaining({ status: 'deleted' }));
  });

  it('is an ordinary first review when nothing was accepted', async () => {
    decide(await collect('first'), 'rejected');
    loseBase();
    const changes = await collect('now');
    expect(changes.comparisonScope).toBe('since_last_accepted');
    expect(changes.unchangedAcceptedCount).toBeNull();
    // The Host also lists the two new directories. They are not files.
    expect(changes.changedPaths.map(({ path }) => path)).toEqual([
      '.gitignore',
      'docs/changed.md',
      'docs/kept.md',
      'docs/new näme.md',
      'docs/private.md',
      'docs/second.md',
      'new/added.md',
      'new/empty.md',
      'run.sh',
    ]);
    expect(summaryOf(changes)).toBe('Worker changed 9 files (+8 / -0).');
  });

  it('recognises a refused permission change after the base was reset', async () => {
    decide(await collect('first'), 'accepted');
    decide(await collect('second'), 'accepted');
    const refused = await collect('mode_before');
    decide(refused, 'rejected');
    loseBase();

    const changes = await collect('mode_after');

    expect(changes.changedPaths).toEqual([
      {
        path: 'docs/second.md',
        status: 'mode_changed',
        binary: false,
        oldPermissions: '0644',
        newPermissions: '0600',
      },
      {
        path: 'run.sh',
        status: 'mode_changed',
        binary: false,
        oldPermissions: '0644',
        newPermissions: '0755',
      },
    ]);
    const expectedRefused = {
      paths: ['docs/second.md', 'run.sh'],
      reviewIds: [refused.review!.reviewId],
    };
    expect(changes.review?.previouslyRefused).toEqual(expectedRefused);
    const reviewView = (await client().read(await target('read'), syncList, {
      workspaceId: fixture.workspaceId,
      caller: CORE_CALLER,
      query: { kind: 'review', reviewId: changes.review!.reviewId },
    })) as { readonly previouslyRefused?: unknown };
    expect(reviewView.previouslyRefused).toEqual(expectedRefused);
  });

  it('keeps refusals since the last accept across a base reset, and drops refusals before an accept', async () => {
    // Refused before any accept; shares added files with `now` so a missing accept boundary leaks it.
    decide(await collect('now', 'refused_before_accept'), 'rejected');
    decide(await collect('first'), 'accepted');
    decide(await collect('second'), 'accepted');
    const refusedAfterAccept = await collect('before_now');
    decide(refusedAfterAccept, 'rejected');
    loseBase();

    const changes = await collect('now');

    expect(changes.review?.previouslyRefused).toEqual({
      paths: [
        '.gitignore',
        'docs/changed.md',
        'docs/gone.md',
        'docs/new näme.md',
        'docs/old name.md',
        'new/added.md',
        'new/empty.md',
        'run.sh',
      ],
      reviewIds: [refusedAfterAccept.review!.reviewId],
    });
  });

  it('does not silently drop a refused review when its stored acceptedBase is damaged', async () => {
    const refused = await collect('first');
    decide(refused, 'rejected');
    fixture.workspace
      .prepare(
        `UPDATE workspace_snapshot_collections
         SET result_json = json_set(result_json, '$.acceptedBase', 'damaged')
         WHERE collection_id = 'col_first'`
      )
      .run();
    loseBase();

    const changes = await collect('now');
    expect(changes.review?.previouslyRefused).toEqual({
      paths: ['docs/kept.md', 'docs/private.md'],
      reviewIds: [refused.review!.reviewId],
    });
  });

  it('separates an emptied directory from an unchanged non-empty directory using only the stored request', async () => {
    const recordNoNewHead = async (
      name: string,
      specPairs: {
        readonly acceptedBase: WorkspaceSnapshotPair;
        readonly lastCaptured: WorkspaceSnapshotPair;
      } | null
    ) => {
      const identity = identityOf(name);
      await client().write(await target('write'), capturePublish, {
        workspaceId: fixture.workspaceId,
        caller: CORE_CALLER,
        capture: {
          action: 'accept',
          identity,
          source: null,
          result: { outcome: 'no_new_head', unstable: false },
          idleAnchor: null,
        },
        candidateBytes: null,
      });
      if (specPairs) {
        const now = '2026-12-25T07:00:00.000Z';
        const attemptId = `att_${name}`;
        const queueEntryId = `qe_${name}`;
        const { requestId: transferId } = createNanoHostEffectRequest(
          { backendSessionId: identity.sandboxId, packageSnapshotId: identity.packageSnapshotId },
          attemptId,
          'workspace.collect',
          { mode: 'capture', collectionId: identity.collectionId }
        );
        fixture.core
          .prepare(
            `INSERT OR IGNORE INTO host_desired_revisions
               (target_id, revision, updated_at, schema_version)
             VALUES ('host_1', 1, ?, 1)`
          )
          .run(now);
        fixture.core
          .prepare(
            `INSERT INTO scheduler_admission_entries (
               backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
               workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest,
               requested_agent_id, enqueued_at, status, schema_version
             ) VALUES ('nanohost', ?, ?, NULL, '{"kind":"user","id":"usr_1"}', '[]', ?, ?, ?, ?, ?, 'worker', ?, 'admitted', 1)`
          )
          .run(
            `sha256:${'2'.repeat(64)}`,
            queueEntryId,
            identity.workspaceId,
            identity.threadId,
            identity.turnId,
            `in_${name}`,
            '3'.repeat(64),
            now
          );
        fixture.core
          .prepare(
            `INSERT INTO scheduler_execution_attempts (
               attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id, input_ref,
               phase, disposition, created_at, schema_version
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'closed', 'accepted', ?, 1)`
          )
          .run(
            attemptId,
            queueEntryId,
            identity.workspaceId,
            identity.threadId,
            identity.turnId,
            identity.launchId,
            identity.packageSnapshotId,
            now
          );
        const spec = {
          operation: 'collect',
          incarnationId: identity.sandboxId,
          sandboxId: identity.sandboxId,
          mode: 'capture',
          storageRef: identity.storageRef,
          scopeDigest: identity.scopeDigest,
          attachmentGeneration: identity.attachmentGeneration,
          workSlot: identity.workSlot,
          collectionId: identity.collectionId,
          acceptedBase: specPairs.acceptedBase,
          lastCaptured: specPairs.lastCaptured,
          hasCredentialChecks: true,
          attemptNonce: attemptId,
        };
        const epochId = allocateEntityId('hepoch');
        const status = {
          id: transferId,
          kind: 'transfer',
          phase: 'succeeded',
          attempt: 1,
          result: { requestId: transferId, outcome: 'no_new_head', unstable: false },
        };
        const settlementMeta = {
          stagedExport: null,
          stagedCollect: null,
          runSentRevision: 1,
          absentSentRevision: null,
          forgetSentRevision: null,
          refusedEvidence: [],
        };
        fixture.core
          .prepare(
            `INSERT INTO host_desired_objects (
               target_id, object_id, kind, want, spec_json, spec_digest,
               desired_revision, ever_contacted, origin_epoch_id, settlement_meta_json,
               created_at, updated_at, last_observed_epoch, last_observed_seq,
               last_observed_attempt, last_status_json, settled_at, forgotten_at, schema_version
             ) VALUES ('host_1', ?, 'transfer', 'run', ?, ?, 1, 2, NULL, ?, ?, ?, ?, 1, 1, ?, ?, NULL, 1)`
          )
          .run(
            transferId,
            JSON.stringify(spec),
            sha256CanonicalJson(spec),
            JSON.stringify(settlementMeta),
            now,
            now,
            epochId,
            JSON.stringify(status),
            now
          );
      }
      return identity.turnId;
    };

    // 1. Nothing accepted yet, directory has files (`acceptedBase = EMPTY`, `lastCaptured = H_first`):
    //    `no_new_head` means unchanged, NEVER an emptied directory.
    await collect('first', 'unaccepted_first');
    const nonEmptyTurnId = await recordNoNewHead('unchanged_with_files', {
      acceptedBase: EMPTY_DIRECTORY,
      lastCaptured: hostStep('first').head,
    });
    expect(await readTurn(nonEmptyTurnId)).toMatchObject({
      status: 'unchanged',
      comparisonScope: 'since_last_accepted',
      unchangedAcceptedCount: null,
      changedPaths: [],
    });
    expect((await readTurn(nonEmptyTurnId)).isDirectoryEmpty).toBeUndefined();

    // 2. Files accepted earlier, base lost: a non-empty lastCaptured stays unchanged, while an empty lastCaptured reports deleted paths.
    loseBase();
    const acceptedFirst = await collect('first', 'acc_first');
    decide(acceptedFirst, 'accepted');
    decide(await collect('second', 'acc_second'), 'accepted');
    loseBase();
    const postAcceptNonEmptyTurnId = await recordNoNewHead('post_accept_unchanged_with_files', {
      acceptedBase: EMPTY_DIRECTORY,
      lastCaptured: hostStep('first').head,
    });
    expect(await readTurn(postAcceptNonEmptyTurnId)).toMatchObject({
      status: 'unchanged',
      changedPaths: [],
    });
    expect((await readTurn(postAcceptNonEmptyTurnId)).isDirectoryEmpty).toBeUndefined();
    const emptiedTurnId = await recordNoNewHead('emptied_dir', {
      acceptedBase: EMPTY_DIRECTORY,
      lastCaptured: EMPTY_DIRECTORY,
    });
    const emptied = await readTurn(emptiedTurnId);
    expect(emptied).toMatchObject({
      status: 'changed',
      comparisonScope: 'accepted_before_restore',
      unchangedAcceptedCount: 0,
      isDirectoryEmpty: true,
      review: null,
      patchPayload: null,
      diffSummary: { filesChanged: 8, additions: 0, deletions: 0 },
    });
    expect(emptied.changedPaths.map(({ path, status }) => [path, status])).toEqual([
      ['docs/changed.md', 'deleted'],
      ['docs/gone.md', 'deleted'],
      ['docs/kept.md', 'deleted'],
      ['docs/old name.md', 'deleted'],
      ['docs/private.md', 'deleted'],
      ['docs/second.md', 'deleted'],
      ['notes.log', 'deleted'],
      ['run.sh', 'deleted'],
    ]);

    // 3. Cursor moves to non-empty later, and a `no_new_head` with NO stored request never falls back to cursor.
    const noRequestTurnId = await recordNoNewHead('no_stored_request', null);
    expect(await readTurn(noRequestTurnId)).toMatchObject({
      status: 'unchanged',
      changedPaths: [],
    });
    expect((await readTurn(noRequestTurnId)).isDirectoryEmpty).toBeUndefined();

    const laterNonEmpty = await collect('now', 'later_non_empty');
    decide(laterNonEmpty, 'accepted');
    // Re-reading the earlier emptied-directory Turn stays immutable even though cursor moved.
    const rereadEmptied = await readTurn(emptiedTurnId);
    expect(rereadEmptied.isDirectoryEmpty).toBe(true);
    expect(rereadEmptied.changedPaths).toHaveLength(8);

    // 4. Chain gap on an emptied directory reports accepted_unknown without inventing paths.
    decide(laterNonEmpty, 'rejected');
    decide(acceptedFirst, 'rejected');
    loseBase();
    const gapEmptiedTurnId = await recordNoNewHead('gap_emptied', {
      acceptedBase: EMPTY_DIRECTORY,
      lastCaptured: EMPTY_DIRECTORY,
    });
    expect(await readTurn(gapEmptiedTurnId)).toMatchObject({
      status: 'changed',
      comparisonScope: 'accepted_unknown',
      unchangedAcceptedCount: null,
      isDirectoryEmpty: true,
      changedPaths: [],
      review: null,
    });
  });

  it('does not mark attribution unavailable when an intermediate generation already has its own collection row', async () => {
    const now = '2026-12-25T08:00:00.000Z';
    createNanoHostDatabase(fixture.core, fixture.dataRoot);
    const nanohost = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    nanohost.pragma('foreign_keys = OFF');

    const registerWorker = (generation: number, identity: ReturnType<typeof identityOf>) => {
      const queueEntryId = `qe_gen_${generation}`;
      fixture.core
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
             workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest,
             requested_agent_id, enqueued_at, status, schema_version
           ) VALUES ('nanohost', ?, ?, NULL, '{"kind":"user","id":"usr_1"}', '[]', ?, ?, ?, ?, ?, 'worker', ?, 'admitted', 1)`
        )
        .run(
          `sha256:${'4'.repeat(64)}`,
          queueEntryId,
          identity.workspaceId,
          identity.threadId,
          identity.turnId,
          `in_gen_${generation}`,
          '5'.repeat(64),
          now
        );
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id, input_ref,
             phase, disposition, created_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'closed', 'accepted', ?, 1)`
        )
        .run(
          `att_gen_${generation}`,
          queueEntryId,
          identity.workspaceId,
          identity.threadId,
          identity.turnId,
          identity.launchId,
          identity.packageSnapshotId,
          now
        );
      nanohost
        .prepare(
          `INSERT INTO worker_storage_contributors (
             contributor_ref, storage_ref, attachment_generation, workspace_id,
             responsible_user_id, thread_id, reservation_launch_id, purpose, work_slot_ref, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'work', ?, ?)`
        )
        .run(
          `contrib_${generation}`,
          place.storageRef,
          generation,
          fixture.workspaceId,
          fixture.memberIds[0],
          threadId,
          identity.launchId,
          place.workSlot,
          now
        );
    };

    const recordCandidate = async (stepName: string, identity: ReturnType<typeof identityOf>) => {
      const { head, patch } = hostStep(stepName);
      const bytes = Buffer.from(patch);
      const cursor = readCursor();
      await client().write(await target('write'), capturePublish, {
        workspaceId: fixture.workspaceId,
        caller: CORE_CALLER,
        capture: {
          action: 'accept',
          identity,
          source: null,
          result: {
            outcome: 'candidate',
            head,
            previousHead: cursor.head,
            acceptedBase: cursor.base,
            unstable: false,
            byteLength: bytes.length,
            sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          },
          idleAnchor: null,
        },
        candidateBytes: bytes,
      });
    };

    try {
      const gen3 = identityOf('gen3', { attachmentGeneration: 3 });
      const gen4 = identityOf('gen4', { attachmentGeneration: 4 });
      const gen5 = identityOf('gen5', { attachmentGeneration: 5 });
      const gen6Unrecorded = identityOf('gen6_unrecorded', { attachmentGeneration: 6 });
      const gen7 = identityOf('gen7', { attachmentGeneration: 7 });
      registerWorker(3, gen3);
      registerWorker(4, gen4);
      registerWorker(5, gen5);
      registerWorker(6, gen6Unrecorded);
      registerWorker(7, gen7);
      nanohost.close();

      // Record in out-of-order rowid sequence: gen 4, then gen 3, then gen 5.
      // Gen 4 already has its own collection row, so gen 5 must keep exact attribution.
      await recordCandidate('first', gen4);
      await recordCandidate('second', gen3);
      await recordCandidate('now', gen5);
      const gen5Changes = await readTurn(gen5.turnId);
      expect(gen5Changes.turnAttribution).toBe('exact');

      // Gen 6 truly has no collection row, so gen 7 must report unavailable_prior_turn.
      await recordCandidate('later', gen7);
      const gen7Changes = await readTurn(gen7.turnId);
      expect(gen7Changes.turnAttribution).toBe('unavailable_prior_turn');
    } finally {
      if (nanohost.open) nanohost.close();
    }
  });

  it('skips stale recovery_required capture requests only for cursor-recovery causes, never other final causes', async () => {
    const now = '2026-12-25T08:10:00.000Z';
    createNanoHostDatabase(fixture.core, fixture.dataRoot);
    const worker = {
      workspaceId: fixture.workspaceId,
      sandboxRuntimeId: allocateEntityId('sbxi'),
      sandboxBindingRef: 'sbb_1',
      threadId,
      turnId: allocateEntityId('tu'),
      attemptId: 'att_req_1',
      launchId: allocateEntityId('launch'),
      packageSnapshotId: 'pkg_1',
      storageRef: place.storageRef,
      scopeDigest: `sha256:${'a'.repeat(64)}`,
      attachmentGeneration: 2,
      workSlot: place.workSlot,
      runtimeTargetId: 'host_1',
    };
    const req1 = executionCaptureKey(worker, 1);
    const req2 = executionCaptureKey(worker, 2);
    const oldPair = hostStep('first').head;
    const movedPair = hostStep('second').head;
    setBase(movedPair, movedPair);

    const spec = {
      operation: 'collect',
      incarnationId: worker.sandboxRuntimeId,
      sandboxId: worker.sandboxRuntimeId,
      mode: 'capture',
      storageRef: worker.storageRef,
      scopeDigest: `sha256:${'a'.repeat(64)}`,
      attachmentGeneration: worker.attachmentGeneration,
      workSlot: worker.workSlot,
      collectionId: req1.collectionId,
      acceptedBase: oldPair,
      lastCaptured: oldPair,
      hasCredentialChecks: true,
      attemptNonce: worker.attemptId,
    };
    const epochId = allocateEntityId('hepoch');
    const settlementMeta = {
      stagedExport: null,
      stagedCollect: null,
      runSentRevision: 1,
      absentSentRevision: null,
      forgetSentRevision: null,
      refusedEvidence: [],
    };
    const writeStatus = (cause: string) => {
      const status = {
        id: req1.transferId,
        kind: 'transfer',
        phase: 'succeeded',
        attempt: 1,
        result: { requestId: req1.transferId, outcome: 'recovery_required', cause },
      };
      fixture.core
        .prepare(
          `INSERT INTO host_desired_objects (
             target_id, object_id, kind, want, spec_json, spec_digest,
             desired_revision, ever_contacted, origin_epoch_id, settlement_meta_json,
             created_at, updated_at, last_observed_epoch, last_observed_seq,
             last_observed_attempt, last_status_json, settled_at, forgotten_at, schema_version
           ) VALUES ('host_1', ?, 'transfer', 'run', ?, ?, 1, 2, NULL, ?, ?, ?, ?, 1, 1, ?, ?, NULL, 1)
           ON CONFLICT(target_id, object_id) DO UPDATE SET last_status_json = excluded.last_status_json`
        )
        .run(
          req1.transferId,
          JSON.stringify(spec),
          sha256CanonicalJson(spec),
          JSON.stringify(settlementMeta),
          now,
          now,
          epochId,
          JSON.stringify(status),
          now
        );
    };

    // While the cursor still matches the request pairs, cursor-recovery causes must NOT be skipped.
    setBase(oldPair, oldPair);
    for (const cause of ['accepted_base_unknown', 'snapshot_unavailable'] as const) {
      writeStatus(cause);
      const matching = await readSandboxCaptureStateOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        storageRef: place.storageRef,
        workSlot: place.workSlot,
        worker,
      });
      expect(matching.capture?.request.transferId).toBe(req1.transferId);
      expect(
        matching.capture?.request.transfer?.lastStatus?.phase === 'succeeded'
          ? matching.capture.request.transfer.lastStatus.result.cause
          : null
      ).toBe(cause);
    }

    // Non-cursor final cause must NOT be skipped when the cursor later moves.
    setBase(movedPair, movedPair);
    writeStatus('unsafe_path');
    const kept = await readSandboxCaptureStateOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      storageRef: place.storageRef,
      workSlot: place.workSlot,
      worker,
    });
    expect(kept.capture?.request.transferId).toBe(req1.transferId);
    expect(kept.capture?.request.transfer?.lastStatus?.phase).toBe('succeeded');
    expect(
      kept.capture?.request.transfer?.lastStatus?.phase === 'succeeded'
        ? kept.capture.request.transfer.lastStatus.result.cause
        : null
    ).toBe('unsafe_path');

    // The two cursor-recovery causes ARE skipped once the cursor moved away from their spec pairs.
    for (const cause of ['accepted_base_unknown', 'snapshot_unavailable'] as const) {
      writeStatus(cause);
      const advanced = await readSandboxCaptureStateOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        storageRef: place.storageRef,
        workSlot: place.workSlot,
        worker,
      });
      expect(advanced.capture?.request.transferId).toBe(req2.transferId);
      expect(advanced.capture?.request.transfer).toBeNull();
    }
  });

  it('classifies missing or damaged workspace_roots_json as unknown gitSourceState in listAttachedWorkers', async () => {
    const now = '2026-12-25T08:00:00.000Z';
    createNanoHostDatabase(fixture.core, fixture.dataRoot);
    const nanohost = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    nanohost.pragma('foreign_keys = OFF');

    try {
      const launchByGen = new Map<number, string>();
      const addAttachedWorker = (gen: number, rootsJson: string | 'omit_admission'): void => {
        const queueEntryId = `qe_src_${gen}`;
        const identity = identityOf(`src_${gen}`, { attachmentGeneration: gen });
        launchByGen.set(gen, identity.launchId);
        if (rootsJson !== 'omit_admission') {
          fixture.core
            .prepare(
              `INSERT INTO scheduler_admission_entries (
                 backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
                 workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest,
                 requested_agent_id, enqueued_at, status, schema_version
               ) VALUES ('nanohost', ?, ?, NULL, '{"kind":"user","id":"usr_1"}', ?, ?, ?, ?, ?, ?, 'worker', ?, 'admitted', 1)`
            )
            .run(
              `sha256:${String(gen).repeat(64).slice(0, 64)}`,
              queueEntryId,
              rootsJson,
              identity.workspaceId,
              identity.threadId,
              identity.turnId,
              `in_src_${gen}`,
              '5'.repeat(64),
              now
            );
        }
        fixture.core
          .prepare(
            `INSERT INTO scheduler_execution_attempts (
               attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id, input_ref,
               phase, disposition, created_at, schema_version
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'closed', 'accepted', ?, 1)`
          )
          .run(
            `att_src_${gen}`,
            queueEntryId,
            identity.workspaceId,
            identity.threadId,
            identity.turnId,
            identity.launchId,
            identity.packageSnapshotId,
            now
          );
        nanohost
          .prepare(
            `INSERT INTO worker_storage_contributors (
               contributor_ref, storage_ref, attachment_generation, workspace_id,
               responsible_user_id, thread_id, reservation_launch_id, purpose, work_slot_ref, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'work', ?, ?)`
          )
          .run(
            `contrib_src_${gen}`,
            place.storageRef,
            gen,
            fixture.workspaceId,
            fixture.memberIds[0],
            threadId,
            identity.launchId,
            place.workSlot,
            now
          );
      };

      addAttachedWorker(1, '[]');
      addAttachedWorker(2, 'not-json');
      addAttachedWorker(3, '');
      addAttachedWorker(4, '{"not":"array"}');
      addAttachedWorker(5, 'omit_admission');
      addAttachedWorker(6, JSON.stringify([{ kind: 'git', url: 'https://example.com/repo.git' }]));
      nanohost.close();

      const state = await readSandboxCaptureStateOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        storageRef: place.storageRef,
        workSlot: place.workSlot,
      });
      expect(state.attachedWorkers?.map((w) => [w.launchId, w.gitSourceState])).toEqual([
        [launchByGen.get(6), 'git'],
        [launchByGen.get(5), 'unknown'],
        [launchByGen.get(4), 'unknown'],
        [launchByGen.get(3), 'unknown'],
        [launchByGen.get(2), 'unknown'],
        [launchByGen.get(1), 'none'],
      ]);
    } finally {
      if (nanohost.open) nanohost.close();
    }
  });
});
