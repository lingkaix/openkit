// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeToolRestriction } from '../test-support/conversation-policy.js';
import { copyRoot, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  eventually,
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
async function use(
  worker: WorkerTurn,
  name: string,
  input: Record<string, unknown>,
  protocolId?: string | number
) {
  const reply = await worker.tool('openkit-work', name, input, protocolId);
  accepted(reply);
  const { content, structuredContent } = JSON.parse(reply.text).result;
  // An agent that reads only text gets the same facts.
  expect(JSON.parse(content[0].text)).toEqual(structuredContent);
  return structuredContent;
}

/** A seed whose Policy restricts one Tool for the owner of the Workspace. */
async function restricted(toolName: string, effect: 'prohibit' | 'require_approval') {
  const { administrator, owner, workspaceId } = seed.team;
  const dataRoot = await copyRoot(seed.team.dataRoot);
  await arrangeToolRestriction(dataRoot, administrator.userId, {
    serverId: 'openkit-work',
    toolName,
    effect,
    workspaceId,
    userId: owner.userId,
  });
  return { ...seed, team: { ...seed.team, dataRoot } };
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

it('A-POL-118: a Tool that Policy prohibits is not offered and has no effect', async () => {
  const { worker, read } = await runningWorker(await restricted('work_input_request', 'prohibit'));
  const reply = await worker.tools('openkit-work');
  const names = JSON.parse(reply.text).result.tools.map(({ name }: { name: string }) => name);
  expect(names).toEqual([SUBMIT]);
  const question = { id: 'side', header: 'Side', question: 'Left or right?', options: null };
  const questions = [{ ...question, isOther: true, isSecret: false }];
  const input = { requestId: randomUUID(), prompt: 'The path divides.', questions };
  expect(await use(worker, 'work_input_request', input)).toMatchObject({
    code: 'tool_unavailable',
  });
  const { items } = await read('thread.items', { threadId: worker.lineage.threadId });
  expect(items.map(({ type }: { type: string }) => type)).not.toContain('user-input-request');
  expect((await read('usage.read')).capabilityCalls).toMatchObject([
    { status: 'denied', errorCode: 'tool_unavailable' },
  ]);
});

/** A Worker that asked for one file to be handed in, which a person has to approve. */
async function waitingForApproval() {
  const started = await runningWorker(await restricted(SUBMIT, 'require_approval'));
  const { core, files, worker, owner, read, workspaceId } = started;
  files.set('report.md', Buffer.from('# First'));
  const pending = await use(worker, SUBMIT, report(worker), 7);
  expect(pending).toEqual({
    status: 'pending-approval',
    requestId: expect.any(String),
    nextStep: expect.stringContaining('later Turn'),
  });
  const { threadId, turnId } = worker.lineage;
  const decide = (decision: 'granted' | 'denied', requestId = randomUUID()) =>
    core.call(
      'approval.respond',
      { workspaceId, threadId, turnId, approvalRequestId: pending.requestId, requestId, decision },
      owner.session,
      requestId
    );
  const artifacts = async () => (await read('artifact.list')).items;
  const requests = async () =>
    (await read('thread.items', { threadId })).items.filter(
      ({ type }: { type: string }) => type === 'approval-request'
    );
  return { ...started, pending, decide, artifacts, requests };
}

it('A-POL-118: a call that needs approval waits once, and runs once after a person allows it', async () => {
  const { core, host, worker, task, owner, pending, decide, artifacts, requests } =
    await waitingForApproval();
  expect(await use(worker, SUBMIT, report(worker), 7)).toEqual(pending);
  expect(await use(worker, SUBMIT, report(worker))).toEqual(pending);
  expect(await requests()).toMatchObject([{ approvalRequestId: pending.requestId }]);
  expect(await artifacts()).toEqual([]);

  const requestId = randomUUID();
  ok(await decide('granted', requestId));
  ok(await decide('granted', requestId));
  const [artifact, ...more] = await artifacts();
  expect(more).toEqual([]);
  expect(artifact).toMatchObject({ title: 'Report', content: { byteLength: 7 } });

  // The next Turn tells the Worker what became of its call.
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);
  const next = await eventually(
    'the Turn with the outcome',
    async () => host.turns.find(({ lineage }) => lineage.turnId !== task.turnId),
    host
  );
  expect(next.input).toContain(
    `"call":{"disposition":"approved-executed","reason":null,"result":{"artifactId":"${artifact.id}"}}`
  );
});

it('A-POL-118: a call has no effect when a person refuses it, or allows it after its Turn', async () => {
  const refused = await waitingForApproval();
  ok(await refused.decide('denied'));
  expect(await refused.artifacts()).toEqual([]);

  const late = await waitingForApproval();
  accepted(await late.worker.finish());
  await endOfTask(late.core, late.host, late.task, late.owner);
  ok(await late.decide('granted'));
  expect(await late.artifacts()).toEqual([]);
  const next = await eventually(
    'the Turn with the outcome',
    async () => late.host.turns.find(({ lineage }) => lineage.turnId !== late.task.turnId),
    late.host
  );
  expect(next.input).toContain('"disposition":"execution-error","reason":"turn_not_active"');
});

it('mediation.md, Capability Call: each call is recorded once, apart from what it stored', async () => {
  const { files, worker, read } = await runningWorker();
  files.set('report.md', Buffer.from('# First'));
  const { artifactId } = await use(worker, SUBMIT, report(worker), 1);
  expect(await use(worker, SUBMIT, report(worker), 1)).toEqual({ artifactId });
  // The same number as text is another call, and so is a new one for the same request.
  expect(await use(worker, SUBMIT, report(worker), '1')).toEqual({ artifactId });
  expect(await use(worker, SUBMIT, report(worker, { path: '/etc/passwd' }), 2)).toMatchObject({
    code: 'invalid_request',
  });
  expect((await read('artifact.list')).items).toHaveLength(1);
  const { capabilityCalls, usageRecords } = await read('usage.read');
  const recorded = capabilityCalls.map((call: Record<string, unknown>) => [
    call.status,
    call.capabilityId,
    call.errorCode,
  ]);
  const name = `mcp.openkit-work.${SUBMIT}`;
  expect(recorded.sort()).toEqual([
    ['failed', name, 'invalid_request'],
    ['succeeded', name, null],
    ['succeeded', name, null],
  ]);
  expect(usageRecords).toHaveLength(2);
  const { auditEvents } = await read('audit.workspace-list');
  const actions = auditEvents
    .map(({ action }: { action: string }) => action)
    .filter((action: string) => action.startsWith('capability.'));
  expect(actions.sort()).toEqual([
    ...Array(3).fill('capability.admit'),
    ...Array(3).fill('capability.finish'),
  ]);
});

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
  const pending = {
    status: 'pending-input',
    requestId,
    nextStep: expect.stringContaining('later Turn'),
  };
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
