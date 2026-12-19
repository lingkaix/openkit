// Contract: docs/core/fault-tolerance.md and docs/core/sandbox.md: a Host's definite refusal of the Worker image
// fails the Turn before any Sandbox exists and releases the image object; an outcome the Host reports as unknown
// is not released as a refusal.
import { randomUUID } from 'node:crypto';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import {
  createTestTaskThread,
  openTestTaskApp,
  prepareTestWorkerEnvironment,
  TEST_WORKER_IMAGE,
  turnReaching,
} from '../test-support/native-turn.js';
import { invoke } from '../test-support/operation-request.js';

async function startTaskAndAnswerImage(answer: (objectId: string) => HostObjectStatus) {
  const fixture = await openTestTaskApp();
  await prepareTestWorkerEnvironment(fixture, TEST_WORKER_IMAGE);
  const ids = await createTestTaskThread(fixture);
  const accepted = invoke(fixture.app, 'task.start', {
    ...ids,
    requestId: randomUUID(),
    input: 'Run one bounded Task.',
  });
  const image = await fixture.host.nextObject(
    'image run',
    (object) => object.kind === 'image' && object.want === 'run'
  );
  await fixture.host.exchange([answer(image.id)]);
  const started = await accepted;
  return { fixture, ids, image, turnId: started.turn.id };
}

async function settleFailedTurn(
  fixture: Awaited<ReturnType<typeof openTestTaskApp>>,
  ids: { workspaceId: string; threadId: string },
  turnId: string
) {
  const turn = await turnReaching(
    fixture,
    { ...ids, turnId },
    (read) => read.status === 'failed',
    fixture.host
  );
  await fixture.host.exchange();
  return turn;
}

describe('Worker image refusal', () => {
  it('fails the Turn and releases the image when the Host refuses it definitively', async () => {
    const { fixture, ids, image, turnId } = await startTaskAndAnswerImage((id) => ({
      id,
      kind: 'image',
      phase: 'failed',
      attempt: 1,
      cause: 'image_refused',
      residue: 'none',
    }));
    const turn = await settleFailedTurn(fixture, ids, turnId);
    expect(turn).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('image_refused') },
    });
    expect(fixture.host.received.some((object) => object.kind === 'sandbox')).toBe(false);
    expect(fixture.host.desired.find((object) => object.id === image.id)).toMatchObject({
      want: 'absent',
    });
  }, 90_000);

  it('fails the Turn naming the unknown outcome when the Host cannot say what became of the image', async () => {
    const { fixture, ids, turnId } = await startTaskAndAnswerImage((id) => ({
      id,
      kind: 'image',
      phase: 'unknown',
      attempt: 1,
      what: 'image_acquire_reply_lost',
      inspection: 'host_inspection_required',
    }));
    const turn = await settleFailedTurn(fixture, ids, turnId);
    expect(turn.error?.message).toContain('image_acquire_reply_lost');
    expect(fixture.host.received.some((object) => object.kind === 'sandbox')).toBe(false);
  }, 90_000);
});
