import { createHash } from 'node:crypto';
import { UserMessageItemSchema } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { CONVERSATION_FILE_MEDIA_TYPE } from './conversation-file-body.js';
import { DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { assistantWiringFixture } from './test-support/mode-entry-fixture.js';
import { readTestItemSettlement } from './test-support/store.js';

it('I1 preserves the empty text of a verified file-only message on original-key replay', async () => {
  const f = await assistantWiringFixture();
  try {
    const bytes = Buffer.from('one attachment');
    const input = {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: f.thread.id,
      requestId: f.requestId,
      targetRef: 'internal-role:assistant',
      input: '',
      artifactRefs: [],
    };
    const post = (body: BodyInit, contentType = 'application/json') =>
      f.app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: { 'content-type': contentType, 'x-openkit-request-id': f.requestId },
        body,
      });
    expect((await post(JSON.stringify(input))).status).toBe(400);
    const message = {
      ...input,
      fileInputs: [
        {
          name: 'only.txt',
          mediaType: 'text/plain',
          sizeBytes: bytes.byteLength,
          contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        },
      ],
    };
    const json = Buffer.from(JSON.stringify(message));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    const response = await post(new Blob([length, json, bytes]), CONVERSATION_FILE_MEDIA_TYPE);
    expect(response.status, await response.clone().text()).toBe(200);
    const { turn } = await response.json();
    expect(f.store.getThread(DEMO_WORKSPACE_ID, f.thread.id).preview).toBe(f.thread.preview);
    const count = f.dispatchCount();
    const replay = await post(JSON.stringify(message));
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect((await replay.json()).turn).toMatchObject({
      id: turn.id,
      fileInputs: message.fileInputs,
    });
    expect(f.dispatchCount()).toBe(count);
    const items = f.store
      .listThreadItems(DEMO_WORKSPACE_ID, f.thread.id)
      .filter((i) => i.type === 'user-message' && i.turnId === turn.id);
    expect(items).toHaveLength(1);
    expect(UserMessageItemSchema.parse(items[0])).toMatchObject({ text: '', status: 'completed' });
  } finally {
    await f.close();
  }
}, 60000);

it('accepts an Artifact-only message only for an available version', async () => {
  const f = await assistantWiringFixture();
  try {
    const body = 'Pinned context';
    const contentDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    const createdAt = new Date().toISOString();
    const requestId = '0190f4c8-0000-7000-8000-000000000500';
    const artifact = f.store.createArtifact({
      id: 'ar_00000000-0000-74d6-92c6-39a9c2b53457',
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: null,
      turnId: null,
      kind: 'file',
      title: 'Context',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'markdown', body },
      contentDigest,
      lastMutationRequestId: requestId,
      origin: {
        kind: 'imported',
        sourceKind: 'direct-import',
        sourceId: requestId,
        sourceDigest: contentDigest,
        actor: { kind: 'user', id: f.actorUserId },
        requestId,
        recordedAt: createdAt,
      },
      createdAt,
      updatedAt: createdAt,
    });
    const submit = (artifactVersion: number) =>
      f.app.request('/api/app/operations/conversation.submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': f.requestId },
        body: JSON.stringify({
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: f.thread.id,
          requestId: f.requestId,
          targetRef: 'internal-role:assistant',
          input: '',
          artifactRefs: [{ artifactId: artifact.id, artifactVersion }],
        }),
      });
    expect((await submit(2)).status).toBe(409);
    expect(f.dispatchCount()).toBe(0);
    const response = await submit(1);
    expect(response.status, await response.clone().text()).toBe(200);
    const { turn } = await response.json();
    expect(f.store.listThreadItems(DEMO_WORKSPACE_ID, f.thread.id)).toContainEqual(
      expect.objectContaining({
        type: 'user-message',
        turnId: turn.id,
        text: '',
        status: 'completed',
      })
    );
  } finally {
    await f.close();
  }
}, 60000);

it('seals a declined revision as I1 and retains its exact outcome', async () => {
  const f = await assistantWiringFixture();
  try {
    const turn = await f.store.createTurn(DEMO_WORKSPACE_ID, f.thread.id, 'Pending action', {
      kind: 'user',
      id: f.actorUserId,
    });
    const item = await f.store.createItem({
      id: 'it_00000000-0000-73ad-8da6-f6643485b939',
      owner: turn.owner,
      threadId: f.thread.id,
      turnId: turn.id,
      type: 'status',
      level: 'info',
      title: 'Action',
      summary: 'Pending',
      status: 'in_progress',
      createdAt: new Date().toISOString(),
      completedAt: null,
    });
    await f.store.updateItem(item.id, {
      status: 'declined',
      completedAt: new Date().toISOString(),
    });
    expect(f.store.listThreadItems(DEMO_WORKSPACE_ID, f.thread.id)).toContainEqual(
      expect.objectContaining({ id: item.id, status: 'declined' })
    );
    expect(readTestItemSettlement(f.workspaceDb, turn.id, item.id)).toMatchObject({
      edgeId: 'I1',
      committedState: 'Complete',
    });
  } finally {
    await f.close();
  }
}, 60000);
