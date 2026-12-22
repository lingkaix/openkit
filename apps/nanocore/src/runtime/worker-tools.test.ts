// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeToolRestriction } from '../test-support/conversation-policy.js';
import { copyRoot, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';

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

/** A Worker that runs until the test ends it, and the files that it has written. */
async function runningWorker(from = seed) {
  const { workspaceId, owner } = from.team;
  const { core, host } = await openWorkers(from);
  const files = new Map<string, Buffer>();
  host.exported = (path, turn) =>
    path.includes('/outputs/')
      ? (files.get(path.slice(path.indexOf('/outputs/') + '/outputs/'.length)) ?? null)
      : turn.transcript(path);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  const read = async (operation: string, input: object = {}) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session));
  return { core, host, files, task, worker, owner, read, workspaceId };
}

/** What the agent gets: the structured result of the Tool, also when it is a refusal. */
async function use(worker: WorkerTurn, name: string, input: Record<string, unknown>) {
  const reply = await worker.tool('openkit-work', name, input);
  accepted(reply);
  return JSON.parse(reply.text).result.structuredContent;
}

const report = (worker: WorkerTurn, over: Record<string, unknown> = {}) => ({
  requestId: 'report',
  path: `/openkit/sessions/${worker.lineage.launchId}/outputs/report.md`,
  kind: 'report',
  title: 'Report',
  mediaType: 'text/markdown',
  ...over,
});
const SUBMIT = 'work_artifact_submit';

it('A-POL-118: a Worker is offered exactly the Tools that work, and where it may hand in a file', async () => {
  const { worker } = await runningWorker();
  const reply = await worker.tools('openkit-work');
  accepted(reply);
  const { tools } = JSON.parse(reply.text).result;
  expect(tools.map(({ name }: { name: string }) => name).sort()).toEqual([
    SUBMIT,
    'work_input_request',
  ]);
  expect(tools.find(({ name }: { name: string }) => name === SUBMIT).description).toContain(
    `/openkit/sessions/${worker.lineage.launchId}/outputs`
  );
  expect(await use(worker, 'knowledge_ask', { question: 'Which bird?' })).toMatchObject({
    code: 'tool_unavailable',
  });
  expect((await worker.tools('another-server')).status).toBe(404);
});

it.each([
  ['prohibit', [SUBMIT], 'tool_unavailable'],
  ['require_approval', [SUBMIT, 'work_input_request'], 'approval_required'],
] as const)(
  'A-POL-118: a Tool that Policy restricts with %s has no effect',
  async (effect, offered, code) => {
    const { administrator, owner, workspaceId } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const restriction = { serverId: 'openkit-work', toolName: 'work_input_request', effect };
    await arrangeToolRestriction(dataRoot, administrator.userId, {
      ...restriction,
      workspaceId,
      userId: owner.userId,
    });
    const { worker, read } = await runningWorker({ ...seed, team: { ...seed.team, dataRoot } });
    const reply = await worker.tools('openkit-work');
    const names = JSON.parse(reply.text).result.tools.map(({ name }: { name: string }) => name);
    expect(names.sort()).toEqual(offered);
    const question = { id: 'side', header: 'Side', question: 'Left or right?', options: null };
    const questions = [{ ...question, isOther: true, isSecret: false }];
    const input = { requestId: randomUUID(), prompt: 'The path divides.', questions };
    expect(await use(worker, 'work_input_request', input)).toMatchObject({ code });
    const { items } = await read('thread.items', { threadId: worker.lineage.threadId });
    expect(items.map(({ type }: { type: string }) => type)).not.toContain('user-input-request');
  }
);

it('A-PRT-81, A-PRT-104: a submitted file is one Artifact with its Review, whatever a repeat of the call says', async () => {
  const { core, host, files, task, worker, owner, read } = await runningWorker();
  files.set('report.md', Buffer.from('# First'));
  const { artifactId } = await use(worker, SUBMIT, report(worker));
  // The answer got lost and the file changed. The repeat still names what was stored.
  files.set('report.md', Buffer.from('# Second'));
  expect(await use(worker, SUBMIT, report(worker))).toEqual({ artifactId });
  expect(await use(worker, SUBMIT, report(worker, { title: 'Other' }))).toMatchObject({
    code: 'idempotency_key_conflict',
  });
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);

  const { items } = await read('artifact.list');
  expect(items).toMatchObject([
    { id: artifactId, title: 'Report', version: 1, content: { byteLength: 7 } },
  ]);
  const turn = await read('turn.read', { threadId: task.threadId, turnId: task.turnId });
  expect(turn.items).toContainEqual(
    expect.objectContaining({ type: 'artifact-reference', artifactId, artifactVersion: 1 })
  );
  const reviews = await read('artifact.review-list', { artifactId });
  expect(reviews.reviews).toHaveLength(1);
});

it('A-VLT-17: a file outside the output directory, a missing file and one with a credential are refused', async () => {
  const { files, worker, read } = await runningWorker();
  const { launchId } = worker.lineage;
  for (const path of [
    '/etc/passwd',
    `/openkit/sessions/${launchId}/transcript/items.jsonl`,
    `/openkit/sessions/${launchId}/outputs/../config/package.json`,
    `/openkit/sessions/${launchId}/outputs`,
  ])
    expect(await use(worker, SUBMIT, report(worker, { path }))).toMatchObject({
      code: 'invalid_request',
    });
  expect(await use(worker, SUBMIT, report(worker))).toMatchObject({ code: 'not_found' });
  files.set('report.md', Buffer.from(`token=${worker.capabilityToken}`));
  expect(await use(worker, SUBMIT, report(worker))).toMatchObject({
    code: 'invalid_request',
    message: expect.stringContaining('credential'),
  });
  files.set('report.md', Buffer.from('token=removed'));
  const title = `Report of ${worker.capabilityToken}`;
  expect(await use(worker, SUBMIT, report(worker, { title }))).toMatchObject({
    code: 'invalid_request',
  });
  expect((await read('artifact.list')).items).toEqual([]);
  // The same request works once the submission is right.
  expect(await use(worker, SUBMIT, report(worker))).toMatchObject({
    artifactId: expect.any(String),
  });
});

it('A-PRT-63: a question is asked once, never for a secret, and only a bounded number waits', async () => {
  const { worker, read } = await runningWorker();
  const question = { id: 'side', header: 'Side', question: 'Left or right?' };
  const ask = (requestId: string, over: Record<string, unknown> = {}) =>
    use(worker, 'work_input_request', {
      requestId,
      prompt: 'The path divides.',
      questions: [{ ...question, options: null, isOther: true, isSecret: false, ...over }],
    });
  const requestId = randomUUID();
  const pending = { status: 'pending-input', requestId };
  expect(await ask(requestId)).toEqual(pending);
  expect(await ask(requestId)).toEqual(pending);
  expect(await ask(requestId, { question: 'Up or down?' })).toMatchObject({
    code: 'idempotency_key_conflict',
  });
  expect(await ask(randomUUID(), { isSecret: true })).toMatchObject({
    code: 'secret_input_not_supported',
  });
  const { items } = await read('thread.items', { threadId: worker.lineage.threadId });
  expect(items.filter(({ type }: { type: string }) => type === 'user-input-request')).toMatchObject(
    [{ userInputRequestId: requestId, prompt: 'The path divides.' }]
  );
  for (let more = 1; more < 16; more++) await ask(randomUUID());
  expect(await ask(randomUUID())).toMatchObject({ code: 'request_limit_reached' });
});
