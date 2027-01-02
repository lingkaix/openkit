import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { ListHumanAttentionResponseSchema } from '@openkit/app-api-schemas';
import { deriveEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { ArtifactMaterialProposal } from '@openkit/protocol/retained';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAttentionOperations } from '../entry/attention.js';
import { withUploadedFile } from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { executeControlMaterialCommand } from '../files/materials.js';
import {
  getWorkspaceMaterialAsync,
  saveWorkspaceMaterialRevision,
} from '../files/workspace-materials.js';
import {
  decideArtifactReview,
  listArtifactReviews,
  listOpenArtifactReviews,
  selectReviewCandidate,
} from '../history/artifact-reviews.js';
import { createArtifactReview } from '../history/artifacts.js';
import { artifactReviewAttention } from '../history/history-attention.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { commitArtifactVersion, importArtifact } from '../history/workspace-artifacts.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const TIME = '2026-12-22T00:00:00.000Z';
const BASE = '# Base\n';
const PROPOSED = '# Proposed\n';

let fixture: StorageFixture;
let artifactId: string;

const as = (userId: string) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  });
const actor = (id: string) => ({ kind: 'user' as const, id });
const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;

/** Arranges rows through their owner's functions, without the storage worker. */
function arrange<T>(work: (tx: StorageWriteTx) => T): T {
  const { workspace } = fixture;
  const tx = {
    get: (sql: string, ...values: unknown[]) => workspace.prepare(sql).get(...values),
    all: (sql: string, ...values: unknown[]) => workspace.prepare(sql).all(...values),
    run: (sql: string, ...values: unknown[]) => workspace.prepare(sql).run(...values),
  } as unknown as StorageWriteTx;
  // Take the write lock first, so a storage worker write in between cannot make the upgrade fail.
  return workspace.transaction(() => work(tx)).immediate();
}

/** Receives one file and hands over its private path with what describes it. */
function upload<T>(
  bytes: Buffer,
  accept: (file: { payloadPath: string; byteLength: number; contentDigest: string }) => Promise<T>
) {
  const { dataRoot, workspaceId } = fixture;
  const file = { byteLength: bytes.byteLength, contentDigest: `sha256:${sha256Hex(bytes)}` };
  return withUploadedFile(
    {
      dataRoot,
      workspaceId,
      admission: new FileStorageAdmission(dataRoot, () => 0n),
      source: Readable.from([bytes]),
      ...file,
    },
    (payloadPath) => accept({ payloadPath, ...file })
  );
}

/** Opens the Review of version 2: the text `PROPOSED`, or a Markdown file with the given bytes. */
async function review(proposal: ArtifactMaterialProposal | null = null, bytes?: Buffer) {
  const { id: threadId } = await openThread(as(OWNER), {
    actor: actor(OWNER),
    authentication: null,
    userId: OWNER,
    visibility: 'workspace',
    requestId: randomUUID(),
    name: 'Work',
  });
  const next = {
    actor: actor(OWNER),
    requestId: randomUUID(),
    threadId,
    artifactId,
    expectedArtifactVersion: 1,
    title: 'Plan',
    summary: null,
  };
  const record = bytes
    ? await upload(bytes, ({ byteLength, ...file }) =>
        commitArtifactVersion(as(OWNER), {
          ...next,
          ...file,
          content: { format: 'file', mediaType: 'text/markdown', byteLength },
        })
      )
    : await commitArtifactVersion(as(OWNER), {
        ...next,
        content: { format: 'markdown', body: PROPOSED },
      });
  const request = {
    workspaceId: fixture.workspaceId,
    caller: as(OWNER).caller,
    workspaceRoot: '/unused',
  };
  arrange((tx) => createArtifactReview(tx, request, { record, agentId: 'writer', proposal }));
}

/** Creates a Material whose first revision is `BASE`. */
async function material(): Promise<ArtifactMaterialProposal> {
  const requestId = randomUUID();
  const created = await executeControlMaterialCommand(
    { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
    {
      mode: 'create',
      input: {
        requestId,
        title: 'Plan',
        kind: 'markdown',
        sensitivity: 'internal',
        acceptedAt: TIME,
        actor: actor(OWNER),
      },
      receipt: {
        command: 'material.create',
        requestId,
        scope: { workspaceId: fixture.workspaceId },
        responseKind: 'material',
        createdAt: TIME,
        expiresAt: '2026-12-29T00:00:00.000Z',
      },
    },
    as(OWNER).caller
  );
  const { materialId } = created.value;
  return {
    materialId,
    baseRevisionId: save(materialId, null, BASE),
    baseContentDigest: digestOf(BASE),
  };
}

function save(materialId: string, expectedRevisionId: string | null, content: string): string {
  return arrange((tx) =>
    saveWorkspaceMaterialRevision(
      { tx, workspaceId: fixture.workspaceId },
      {
        acceptedAt: TIME,
        actor: actor(OWNER),
        content,
        contentDigest: digestOf(content),
        expectedRevisionId,
        materialId,
        requestId: randomUUID(),
      }
    )
  ).revisionId;
}

async function decide(
  decision: 'accepted' | 'rejected' | 'deferred',
  input: Partial<Parameters<typeof decideArtifactReview>[1]> = {},
  user = OWNER
) {
  const { response } = await decideArtifactReview(as(user), {
    actor: actor(user),
    requestId: 'decision-1',
    artifactId,
    artifactVersion: 2,
    decision,
    feedback: null,
    rangeFeedback: null,
    ...input,
  });
  return response;
}

const stored = async () => (await listArtifactReviews(as(MEMBER), artifactId))[0]!;

beforeEach(async () => {
  fixture = createStorageFixture([OWNER, MEMBER]);
  ({ artifactId } = await upload(Buffer.from('First'), (file) =>
    importArtifact(as(OWNER), {
      actor: actor(OWNER),
      requestId: randomUUID(),
      title: 'Plan',
      mediaType: 'text/plain',
      ...file,
    })
  ));
});
afterEach(() => fixture.close());

it('keeps the first decision, answers it again, and refuses every other one', async () => {
  await review();
  const first = await decide('rejected', { feedback: 'Too short' });
  expect(first).toMatchObject({ artifactId, artifactVersion: 2, decision: 'rejected' });
  expect(await decide('rejected', { feedback: 'Too short' })).toEqual(first);
  await expect(decide('accepted')).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  // A-PRT-105: the Review itself tells both when the receipt is gone.
  fixture.workspace.prepare('DELETE FROM idempotency_requests').run();
  expect(await decide('rejected', { feedback: 'Too short' })).toEqual(first);
  await expect(decide('rejected')).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  await expect(decide('accepted', { requestId: 'decision-2' }, MEMBER)).rejects.toMatchObject({
    code: 'stale',
    status: 409,
  });
  expect(await stored()).toMatchObject({
    decision: 'rejected',
    decisionActorId: OWNER,
    feedback: 'Too short',
    followUpTurnId: null,
  });
});

it('saves an accepted proposal as the next Material revision with the decision', async () => {
  const proposal = await material();
  await review(proposal);
  await decide('accepted', {}, MEMBER);
  const { appliedMaterialRevisionId } = await stored();
  const { workspaceId, dataRoot } = fixture;
  const current = await getWorkspaceMaterialAsync(
    dataRoot,
    workspaceId,
    proposal.materialId,
    as(MEMBER).caller
  );
  expect(appliedMaterialRevisionId).not.toBeNull();
  expect(current).toMatchObject({ currentRevisionId: appliedMaterialRevisionId });
});

it('saves the exact text of a proposed file', async () => {
  const proposal = await material();
  const text = '\uFEFF# File\r\n';
  await review(proposal, Buffer.from(text));
  await decide('accepted');
  expect(
    fixture.workspace
      .prepare('SELECT content FROM workspace_material_revisions WHERE revision_id = ?')
      .get((await stored()).appliedMaterialRevisionId)
  ).toEqual({ content: text });
});

it('leaves a proposal open when its file is not text', async () => {
  await review(await material(), Buffer.from([0x23, 0xff, 0xfe]));
  await expect(decide('accepted')).rejects.toMatchObject({ code: 'invalid_request' });
  expect((await stored()).decision).toBeNull();
});

it('changes neither the Review nor the Material when the Material moved on', async () => {
  const proposal = await material();
  await review(proposal);
  const newer = save(proposal.materialId, proposal.baseRevisionId, '# Newer\n');
  await expect(decide('accepted')).rejects.toMatchObject({ code: 'conflict' });
  expect(await stored()).toMatchObject({ decision: null, appliedMaterialRevisionId: null });
  expect(
    fixture.workspace.prepare('SELECT current_revision_id AS id FROM workspace_materials').get()
  ).toEqual({ id: newer });
});

it('accepts feedback on a range only for the exact text of the proposed base', async () => {
  const proposal = await material();
  await review(proposal);
  const range = {
    materialId: proposal.materialId,
    revisionId: proposal.baseRevisionId,
    contentDigest: proposal.baseContentDigest,
    start: 2,
    end: 6,
    originalText: 'Base',
  };
  for (const wrong of [
    { ...range, originalText: 'Else' },
    { ...range, contentDigest: digestOf('Else') },
  ])
    await expect(decide('rejected', { rangeFeedback: wrong })).rejects.toBeDefined();
  expect((await stored()).decision).toBeNull();
  await decide('rejected', { rangeFeedback: range });
  expect((await stored()).rangeFeedback).toEqual(range);
});

it('records who chose an exact version, and leaves the Review open', async () => {
  await review();
  const choice = {
    actor: actor(MEMBER),
    requestId: 'choice-1',
    artifactId,
    artifactVersion: 2,
    contentDigest: digestOf(PROPOSED),
    reason: 'Clearer',
  };
  await expect(
    selectReviewCandidate(as(MEMBER), {
      ...choice,
      requestId: 'choice-0',
      contentDigest: digestOf('Else'),
    })
  ).rejects.toMatchObject({ code: 'stale' });
  const chosen = await selectReviewCandidate(as(MEMBER), choice);
  expect(await selectReviewCandidate(as(MEMBER), choice)).toEqual(chosen);
  expect(chosen).toMatchObject({
    decision: null,
    candidateSelections: [{ actorId: MEMBER, requestId: 'choice-1', reason: 'Clearer' }],
  });
});

it('refuses to decide a version that is no longer the current one', async () => {
  await review();
  fixture.workspace
    .prepare('UPDATE artifact_reviews SET artifact_version = 1, review_id = ?')
    .run(deriveEntityId('arev', [fixture.workspaceId, artifactId, 1]));
  await expect(decide('accepted', { artifactVersion: 1 })).rejects.toMatchObject({ code: 'stale' });
});

it('hides the Reviews of an Artifact that the caller may not see', async () => {
  await review();
  const hidden = await openThread(as(OWNER), {
    actor: actor(OWNER),
    authentication: null,
    userId: OWNER,
    visibility: 'private',
    requestId: randomUUID(),
    name: 'Private',
  });
  fixture.workspace
    .prepare(
      `UPDATE artifact_version_heads SET thread_id = ?, turn_id = 'tu_x', reference_id = 'it_x'
       WHERE artifact_id = ? AND accepted_version_id = 1`
    )
    .run(hidden.id, artifactId);
  await expect(listArtifactReviews(as(MEMBER), artifactId)).rejects.toMatchObject({
    code: 'not_found',
  });
  await expect(decide('accepted', {}, MEMBER)).rejects.toMatchObject({ code: 'not_found' });
  expect(await listArtifactReviews(as(OWNER), artifactId)).toHaveLength(1);
});

it('keeps annotations that it does not know, and refuses a later record format', async () => {
  await review();
  const { workspace } = fixture;
  const row = () => workspace.prepare('SELECT judgements FROM artifact_reviews').get();
  const judgement = {
    schemaVersion: 1,
    workspaceId: fixture.workspaceId,
    requestId: 'choice-0',
    actor: actor(OWNER),
    recordedAt: TIME,
    note: null,
    extensions: {},
    kind: 'accept',
    choice: null,
    target: {
      kind: 'artifact-version',
      artifactId,
      artifactVersion: 2,
      contentDigest: digestOf(PROPOSED),
    },
    added: 'later',
  };
  workspace.prepare('UPDATE artifact_reviews SET judgements = ?').run(JSON.stringify([judgement]));
  await selectReviewCandidate(as(OWNER), {
    actor: actor(OWNER),
    requestId: 'choice-1',
    artifactId,
    artifactVersion: 2,
    contentDigest: digestOf(PROPOSED),
    reason: null,
  });
  const kept = JSON.parse((row() as { judgements: string }).judgements);
  expect(kept[0]).toEqual(judgement);
  expect(kept).toHaveLength(2);
  workspace.prepare('UPDATE artifact_reviews SET schema_version = 2').run();
  await expect(listArtifactReviews(as(OWNER), artifactId)).rejects.toMatchObject({
    code: 'recovery_required',
  });
});

it('asks for a decision while the Review is open, from whoever may see its Thread', async () => {
  const { dataRoot, workspaceId } = fixture;
  const operations = createAttentionOperations(dataRoot, [
    (request) => artifactReviewAttention(dataRoot, request),
  ]);
  const listed = async (userId: string) =>
    ListHumanAttentionResponseSchema.parse(
      await operations['attention.list']({ workspaceId }, { caller: as(userId).caller } as never)
    ).items;
  await review();
  const { reviewId } = await stored();
  expect(await listed(MEMBER)).toMatchObject([
    { reviewId, artifactId, artifactVersion: 2, title: 'Review Plan' },
  ]);
  fixture.workspace
    .prepare(
      `UPDATE control_threads
       SET record_json = json_set(record_json, '$.visibility', 'private', '$.privateOwnerUserId', ?)`
    )
    .run(OWNER);
  expect(await listed(MEMBER)).toEqual([]);
  expect(await listed(OWNER)).toHaveLength(1);
  await decide('rejected');
  expect(await listed(OWNER)).toEqual([]);
});

it('asks for no decision about a version that another one replaced', async () => {
  await review();
  const { threadId } = (await listOpenArtifactReviews(as(OWNER)))[0]!;
  await commitArtifactVersion(as(OWNER), {
    actor: actor(OWNER),
    requestId: randomUUID(),
    threadId,
    artifactId,
    expectedArtifactVersion: 2,
    title: 'Plan',
    summary: null,
    content: { format: 'markdown', body: 'Third' },
  });
  expect(await listOpenArtifactReviews(as(OWNER))).toEqual([]);
});
