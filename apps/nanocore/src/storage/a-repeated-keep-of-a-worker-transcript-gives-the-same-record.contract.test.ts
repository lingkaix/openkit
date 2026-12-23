import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { listEvidenceBundles, listRuntimeEvidence } from '../runtime/evidence-bundle-reads.js';
import { openThread } from '../runtime/thread-commands.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createTurn, endTurn } from '../runtime/work-history-writes.js';
import { workerTranscriptOperations } from '../runtime/worker-transcript-evidence.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * A write that was stored is never told as lost. The same keep again gives the first record, including
 * its first time, and says the files are kept. Other content for that bundle is History's conflict.
 */

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';

let fixture: StorageFixture;
let threadId: string;
let turnId: string;
let launchId: string;
const packageSnapshotId = 'package-1';

const history = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);

beforeEach(async () => {
  fixture = createStorageFixture([OWNER]);
  const { dataRoot, workspaceId } = fixture;
  const actor = { kind: 'user' as const, id: OWNER };
  ({ id: threadId } = await openThread(
    workspaceHistory(dataRoot, workspaceId, {
      kind: 'user',
      userId: OWNER,
      isDeploymentAdministrator: false,
    }),
    {
      actor,
      authentication: null,
      userId: OWNER,
      visibility: 'workspace',
      requestId: randomUUID(),
      name: 'A Thread',
    }
  ));
  turnId = allocateEntityId('tu');
  launchId = allocateEntityId('launch');
  await createTurn(history(), {
    turn: {
      id: turnId,
      owner: { kind: 'workspace', workspaceId },
      threadId,
      triggerActor: actor,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
  });
});

afterEach(() => fixture.close());

/** One staged transcript file, named as the Host delivered it. */
function stage(name: 'events.jsonl' | 'items.jsonl', body: string) {
  const bytes = Buffer.from(body);
  const directory = join(fixture.dataRoot, 'staged');
  mkdirSync(directory, { recursive: true });
  const stagingPath = join(directory, `${name}.${randomUUID()}`);
  writeFileSync(stagingPath, bytes);
  return {
    name,
    contentDigest: `sha256:${sha256Hex(bytes)}`,
    byteLength: bytes.length,
    stagingPath,
  };
}

type StagedFile = ReturnType<typeof stage>;

/** Keeps these files through the owner of the transcript. */
async function keep(files: readonly StagedFile[]) {
  const { dataRoot, workspaceId } = fixture;
  await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, workspaceId, { access: 'write' }),
    workerTranscriptOperations.ops.keep,
    {
      caller: CORE_CALLER,
      workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId,
      contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
      verified: true,
      files: files.map((file) => ({ ...file })),
    }
  );
}

it('gives the same record when the same files are kept again, and other content does not replace them', async () => {
  const events = stage('events.jsonl', 'one line\n');
  const items = stage('items.jsonl', 'the answer\n');
  const files = [events, items];
  await keep(files);
  const stored = await listEvidenceBundles(history());
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    contentDigests: [events.contentDigest, items.contentDigest],
  });

  await keep(files);
  expect(await listEvidenceBundles(history())).toEqual(stored);

  await endTurn(history(), turnId, {
    outcome: 'completed',
    transcript: {
      launchId,
      packageSnapshotId,
      policyDigest: null,
      problem: null,
      files: files.map((file) => ({
        name: file.name,
        state: 'delivered' as const,
        reason: null,
        contentDigest: file.contentDigest,
        byteLength: file.byteLength,
      })),
    },
  });
  expect((await listRuntimeEvidence(history())).map((record) => record.transcriptSummary)).toEqual([
    `events.jsonl: kept. items.jsonl: kept. Package ${packageSnapshotId}.`,
  ]);

  await expect(
    keep([stage('events.jsonl', 'other line\n'), stage('items.jsonl', 'another answer\n')])
  ).rejects.toMatchObject({ code: 'conflict', status: 409, message: 'Operation conflict.' });
  expect(await listEvidenceBundles(history())).toEqual(stored);
});
