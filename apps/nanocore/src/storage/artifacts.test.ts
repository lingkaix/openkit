// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { deriveEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openArtifactContent, withUploadedFile } from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { artifactFilePayloadPath } from '../files/file-records.js';
import { readArtifactFolder } from '../history/artifact-folders.js';
import { openThread } from '../history/thread-commands.js';
import { listThreadItems, workspaceHistory } from '../history/work-history.js';
import {
  commitArtifactVersion,
  importArtifact,
  introduceArtifact,
  listArtifacts,
  listArtifactVersions,
  mayReadArtifact,
  readArtifact,
} from '../history/workspace-artifacts.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const OUTSIDER = 'usr_00000000-0000-7000-8000-000000000003';

let fixture: StorageFixture;
let threadId: string;

const as = (userId: string) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  });
const actor = (id: string) => ({ kind: 'user' as const, id });
const digestOf = (bytes: string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const root = () => join(fixture.dataRoot, 'workspaces', fixture.workspaceId);
const staged = () => {
  try {
    return readdirSync(join(fixture.dataRoot, 'workspaces', '.staging'));
  } catch {
    return [];
  }
};

function upload<T>(bytes: string, accept: (payloadPath: string) => Promise<T>, declared = bytes) {
  const { dataRoot, workspaceId } = fixture;
  return withUploadedFile(
    {
      dataRoot,
      workspaceId,
      admission: new FileStorageAdmission(dataRoot, () => 0n),
      source: Readable.from([Buffer.from(bytes)]),
      byteLength: Buffer.byteLength(declared),
      contentDigest: digestOf(declared),
    },
    accept
  );
}

function importFile(
  bytes: string,
  { user = OWNER, requestId = randomUUID(), title = 'Plan' } = {}
) {
  return upload(bytes, (payloadPath) =>
    importArtifact(as(user), {
      actor: actor(user),
      requestId,
      title,
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(bytes),
      contentDigest: digestOf(bytes),
      payloadPath,
    })
  );
}

function commit(
  artifactId: string,
  expectedArtifactVersion: number,
  body: string,
  { user = OWNER, requestId = randomUUID(), thread = threadId } = {}
) {
  return commitArtifactVersion(as(user), {
    actor: actor(user),
    requestId,
    threadId: thread,
    artifactId,
    expectedArtifactVersion,
    title: 'Plan',
    summary: null,
    content: { format: 'text', body },
  });
}

async function contents(artifactId: string): Promise<string[]> {
  const versions = await listArtifactVersions(as(OWNER), artifactId);
  return Promise.all(
    versions.map(async ({ artifactVersion }) =>
      text(
        await openArtifactContent(
          as(OWNER),
          await readArtifact(as(OWNER), artifactId, artifactVersion)
        )
      )
    )
  );
}

async function open(visibility: 'private' | 'workspace'): Promise<string> {
  const { id } = await openThread(as(OWNER), {
    actor: actor(OWNER),
    authentication: null,
    userId: OWNER,
    visibility,
    requestId: randomUUID(),
    name: visibility,
  });
  return id;
}

beforeEach(async () => {
  fixture = createStorageFixture([OWNER, MEMBER]);
  threadId = await open('workspace');
});
afterEach(() => fixture.close());

it('keeps every version, and presents a new one in the Thread that made it', async () => {
  // A-STO-11, A-STO-43
  const { artifactId } = await importFile('First');
  const second = await commit(artifactId, 1, 'Second');
  expect(second.artifact).toMatchObject({ id: artifactId, version: 2 });
  expect(await contents(artifactId)).toEqual(['First', 'Second']);
  const items = await listThreadItems(as(MEMBER), threadId);
  expect(items).toEqual([
    expect.objectContaining({ type: 'artifact-reference', artifactId, artifactVersion: 2 }),
  ]);
  expect(staged()).toEqual([]);
});

it('accepts a file as the next version, and the same request once', async () => {
  const { artifactId } = await importFile('First');
  const requestId = randomUUID();
  const next = () =>
    upload('Second', (payloadPath) =>
      commitArtifactVersion(as(OWNER), {
        actor: actor(OWNER),
        requestId,
        threadId,
        artifactId,
        expectedArtifactVersion: 1,
        title: 'Plan',
        summary: null,
        content: { format: 'file', mediaType: 'text/plain', byteLength: 6 },
        contentDigest: digestOf('Second'),
        payloadPath,
      })
    );
  const second = await next();
  expect(await next()).toEqual(second);
  expect(await contents(artifactId)).toEqual(['First', 'Second']);
  expect(staged()).toEqual([]);
});

it('answers a repeated request with the first result, and refuses it with another meaning', async () => {
  const requestId = randomUUID();
  const first = await importFile('First', { requestId });
  expect(await importFile('First', { requestId })).toEqual(first);
  await expect(importFile('First', { requestId, title: 'Other' })).rejects.toMatchObject({
    code: 'idempotency_key_conflict',
  });
  const { artifactId } = first;
  const commitId = randomUUID();
  const second = await commit(artifactId, 1, 'Second', { requestId: commitId });
  await commit(artifactId, 2, 'Third');
  expect(await commit(artifactId, 1, 'Second', { requestId: commitId })).toEqual(second);
  expect(await contents(artifactId)).toEqual(['First', 'Second', 'Third']);
  expect(await listArtifacts(as(OWNER))).toHaveLength(1);
});

it('A-PRT-105: tells an exact repeat from a changed one after the receipts are gone', async () => {
  const [importId, commitId, introduceId] = [randomUUID(), randomUUID(), randomUUID()];
  const { artifactId } = await importFile('First', { requestId: importId });
  const introduce = (expectedArtifactVersion: number) =>
    introduceArtifact(as(OWNER), {
      actor: actor(OWNER),
      requestId: introduceId,
      threadId,
      artifactId,
      expectedArtifactVersion,
    });
  const introduced = await introduce(1);
  const second = await commit(artifactId, 1, 'Second', { requestId: commitId });
  await commit(artifactId, 2, 'Third');
  fixture.workspace.prepare('DELETE FROM idempotency_requests').run();

  expect(await importFile('First', { requestId: importId })).toMatchObject({ artifactId });
  expect(await commit(artifactId, 1, 'Second', { requestId: commitId })).toEqual(second);
  expect(await introduce(1)).toEqual(introduced);
  for (const changed of [
    () => importFile('First', { requestId: importId, title: 'Other' }),
    () => commit(artifactId, 1, 'Changed', { requestId: commitId }),
    () => commit(artifactId, 3, 'Second', { requestId: commitId }),
    () => introduce(3),
  ])
    await expect(changed()).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  expect(await contents(artifactId)).toEqual(['First', 'Second', 'Third']);
  expect(await listArtifacts(as(OWNER))).toHaveLength(1);
});

it('lets one of two writers follow a version, and nobody follow an older one', async () => {
  // A-FLT-58
  const { artifactId } = await importFile('First');
  const outcomes = await Promise.allSettled([
    commit(artifactId, 1, 'Left'),
    commit(artifactId, 1, 'Right'),
  ]);
  expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  await expect(commit(artifactId, 1, 'Late')).rejects.toMatchObject({
    code: 'conflict',
    status: 409,
  });
  expect(await contents(artifactId)).toHaveLength(2);
});

it('accepts nothing when the content cannot be stored, and accepts the same request later', async () => {
  // A-FLT-57
  const { artifactId } = await importFile('First');
  const requestId = randomUUID();
  // A file in the place of the directory, as after damage; the write cannot replace it.
  const versions = dirname(dirname(artifactFilePayloadPath(root(), artifactId, 1)));
  const moved = `${versions}-moved`;
  renameSync(versions, moved);
  writeFileSync(versions, '');
  await expect(commit(artifactId, 1, 'Second', { requestId })).rejects.toBeDefined();
  rmSync(versions);
  renameSync(moved, versions);
  expect(await contents(artifactId)).toEqual(['First']);
  expect(await listThreadItems(as(OWNER), threadId)).toEqual([]);

  await commit(artifactId, 1, 'Second', { requestId });
  expect(await contents(artifactId)).toEqual(['First', 'Second']);
});

it('refuses bytes that differ from what the upload declares or from what was accepted', async () => {
  // A-FLT-58
  await expect(upload('Actual', async () => 'accepted', 'Stated')).rejects.toMatchObject({
    code: 'source_digest_mismatch',
  });
  expect(staged()).toEqual([]);
  const { artifactId } = await importFile('Original');
  writeFileSync(artifactFilePayloadPath(root(), artifactId, 1), 'Modified');
  await expect(
    openArtifactContent(as(OWNER), await readArtifact(as(OWNER), artifactId))
  ).rejects.toMatchObject({ code: 'recovery_required' });
});

it('shows an imported file to every member, and no Artifact to anybody else', async () => {
  const { artifactId } = await importFile('Shared');
  expect((await listArtifacts(as(MEMBER))).map(({ id }) => id)).toEqual([artifactId]);
  await expect(listArtifacts(as(OUTSIDER))).rejects.toMatchObject({ status: 403 });
  await expect(importFile('Theirs', { user: OUTSIDER })).rejects.toMatchObject({ status: 403 });
});

it('hides the output of a private Thread from other members everywhere', async () => {
  const thread = await open('private');
  const { artifactId } = await importFile('Draft');
  // The first version decides who may see an Artifact; this one now comes from the private Thread.
  fixture.workspace
    .prepare(
      `UPDATE artifact_version_heads SET thread_id = ?, turn_id = 'tu_x', reference_id = 'it_x'
       WHERE artifact_id = ?`
    )
    .run(thread, artifactId);
  expect(await listArtifacts(as(MEMBER))).toEqual([]);
  expect(await mayReadArtifact(as(MEMBER), artifactId)).toBe(false);
  expect(await mayReadArtifact(as(OWNER), artifactId)).toBe(true);
  for (const attempt of [
    readArtifact(as(MEMBER), artifactId),
    listArtifactVersions(as(MEMBER), artifactId),
    commit(artifactId, 1, 'Taken over', { user: MEMBER }),
  ])
    await expect(attempt).rejects.toMatchObject({ code: 'not_found' });
  expect(await listArtifactVersions(as(OWNER), artifactId)).toHaveLength(1);
});

it('presents an imported file in an idle Thread once per request', async () => {
  const { artifactId } = await importFile('Brief');
  const request = {
    actor: actor(OWNER),
    requestId: randomUUID(),
    threadId,
    artifactId,
    expectedArtifactVersion: 1,
  };
  const shown = await introduceArtifact(as(OWNER), request);
  expect(await introduceArtifact(as(OWNER), request)).toEqual(shown);
  expect((await listThreadItems(as(OWNER), threadId)).map(({ id }) => id)).toEqual([shown.itemId]);
  await expect(
    introduceArtifact(as(OWNER), { ...request, requestId: randomUUID(), threadId: 'th_missing' })
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    introduceArtifact(as(OWNER), {
      ...request,
      requestId: randomUUID(),
      threadId: deriveEntityId('th', ['missing']),
    })
  ).rejects.toMatchObject({ code: 'not_found' });
});

it('lists the files of an archive after it is unpacked, and never without the original', async () => {
  const { archives } = JSON.parse(
    readFileSync(
      new URL('../../../../tests/fixtures/large-context/cases.json', import.meta.url),
      'utf8'
    )
  ) as { archives: { id: string; base64: string }[] };
  const archive = Buffer.from(archives.find(({ id }) => id === 'valid-file')!.base64, 'base64');
  const contentDigest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
  const { dataRoot, workspaceId } = fixture;
  const admission = new FileStorageAdmission(dataRoot, () => 0n);
  const file = { byteLength: archive.byteLength, contentDigest };
  const { artifactId } = await withUploadedFile(
    { dataRoot, workspaceId, admission, source: Readable.from([archive]), ...file },
    (payloadPath) =>
      importArtifact(as(OWNER), {
        actor: actor(OWNER),
        requestId: randomUUID(),
        title: 'Archive',
        mediaType: 'application/zip',
        ...file,
        payloadPath,
      })
  );
  const page = { workspaceId, artifactId, artifactVersion: 1, offset: 0 };
  expect(await readArtifactFolder(as(MEMBER), page)).toMatchObject({ reason: 'not_extracted' });
  const ready = await readArtifactFolder(as(OWNER), page, { admission });
  expect(ready).toMatchObject({
    status: 'ready',
    fileCount: 1,
    directoryCount: 0,
    expandedBytes: 9,
    entries: [
      {
        relativePath: 'note.txt',
        byteLength: 9,
        contentDigest: 'sha256:15e2b0d3c33891ebb0f1ef609ec419420c20e320ce94c65fbc8c3312448eb225',
      },
    ],
    nextOffset: null,
  });
  expect(await readArtifactFolder(as(MEMBER), page)).toEqual(ready);
  await expect(readArtifactFolder(as(OUTSIDER), page)).rejects.toMatchObject({ status: 403 });
  writeFileSync(artifactFilePayloadPath(root(), artifactId, 1), Buffer.alloc(archive.byteLength));
  await expect(readArtifactFolder(as(OWNER), page)).rejects.toMatchObject({
    code: 'recovery_required',
  });
});
