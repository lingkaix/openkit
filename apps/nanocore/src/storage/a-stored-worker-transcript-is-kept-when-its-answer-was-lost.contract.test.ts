import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { listEvidenceBundles, listRuntimeEvidence } from '../history/evidence-bundle-reads.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { workerTranscriptOperations } from '../runtime/worker-transcript-evidence.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * A write that was stored is never told as lost. The Turn ends as if that answer was lost, and the
 * evidence still says the files are kept.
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
      closed: EMPTY_CLOSED_THREADS,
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

it('says the files are kept when the Turn ends as if the answer was lost', async () => {
  const events = stage('events.jsonl', 'one line\n');
  const items = stage('items.jsonl', 'the answer\n');
  const files = [events, items];
  await keep(files);
  const stored = await listEvidenceBundles(history());
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    contentDigests: [events.contentDigest, items.contentDigest],
  });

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
        reason: 'recovery_required',
        contentDigest: file.contentDigest,
        byteLength: file.byteLength,
      })),
    },
  });
  const checks = (await listRuntimeEvidence(history())).filter(
    ({ phase }) => phase === 'transcript-collection'
  );
  expect(checks.map((record) => record.transcriptSummary)).toEqual([
    `events.jsonl: kept. items.jsonl: kept. Package ${packageSnapshotId}.`,
  ]);
  const bundles = await listEvidenceBundles(history());
  expect(bundles.filter(({ sourceKind }) => sourceKind === 'worker-transcript')).toEqual(stored);
});

it('keeps the same files once when Core repeats the write', async () => {
  const events = stage('events.jsonl', 'one line\n');
  const items = stage('items.jsonl', 'the answer\n');
  const files = [events, items];
  await keep(files);
  const stored = await listEvidenceBundles(history());
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    sourceKind: 'worker-transcript',
    importStatus: 'verified',
    contentDigests: [events.contentDigest, items.contentDigest],
  });
  await keep(files);
  expect(await listEvidenceBundles(history())).toEqual(stored);
  await expect(keep([stage('events.jsonl', 'another line\n')])).rejects.toMatchObject({
    code: 'sql-failed',
    message: 'Control database writer operation failed.',
  });
  expect(await listEvidenceBundles(history())).toEqual(stored);
});
