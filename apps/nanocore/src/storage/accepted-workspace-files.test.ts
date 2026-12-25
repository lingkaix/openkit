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
    expect(summaryOf(changes)).toContain('it cannot tell which of them are new');
    expect(changes.changedPaths).not.toContainEqual(expect.objectContaining({ status: 'deleted' }));
  });

  it('is an ordinary first review when nothing was accepted', async () => {
    decide(await collect('first'), 'rejected');
    loseBase();
    const changes = await collect('now');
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
});
