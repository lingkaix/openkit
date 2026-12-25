import { createHash } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_DIRECTORY, type WorkspaceSnapshotPair } from '../runtime/workspace-collect-wire.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import hostCandidates from '../test-support/host-workspace-candidates.json' with { type: 'json' };
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import type { StoredTurnWorkspaceChanges } from './workspace-candidate-diff.js';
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

function identityOf(name: string) {
  return {
    workspaceId: fixture.workspaceId,
    ...place,
    scopeDigest: `sha256:${'a'.repeat(64)}`,
    attachmentGeneration: 1,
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
          attemptNonce: `att_${name}`,
        };
        const status = {
          id: `obj_${name}`,
          kind: 'transfer',
          phase: 'succeeded',
          attempt: 1,
          result: { requestId: `obj_${name}`, outcome: 'no_new_head', unstable: false },
        };
        fixture.core
          .prepare(
            `INSERT INTO host_desired_objects (
               target_id, object_id, kind, want, spec_json, spec_digest,
               desired_revision, ever_contacted, origin_epoch_id, settlement_meta_json,
               created_at, updated_at, last_observed_epoch, last_observed_seq,
               last_observed_attempt, last_status_json, settled_at, forgotten_at, schema_version
             ) VALUES ('host_1', ?, 'transfer', 'run', ?, ?, 1, 1, NULL, NULL, ?, ?, 'hepoch_1', 1, 1, ?, ?, NULL, 1)`
          )
          .run(
            `obj_${name}`,
            JSON.stringify(spec),
            `sha256:${'1'.repeat(64)}`,
            now,
            now,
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

    // 2. Files accepted earlier, base lost, directory now empty (`acceptedBase = EMPTY` AND `lastCaptured = EMPTY`).
    loseBase();
    const acceptedFirst = await collect('first', 'acc_first');
    decide(acceptedFirst, 'accepted');
    decide(await collect('second', 'acc_second'), 'accepted');
    loseBase();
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
});
