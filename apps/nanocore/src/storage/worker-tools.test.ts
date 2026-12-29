// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  askingTask,
  endOfTask,
  eventually,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  reportOf as report,
  restrictTool,
  runWorker,
  SUBMIT,
  useTool as use,
} from '../test-support/worker-tools.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { workspaceTarget } from './workspace-target.js';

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

const runningWorker = (from = seed) => runWorker(from);
const restricted = (toolName: string, effect: 'prohibit' | 'require_approval') =>
  restrictTool(seed, toolName, effect);

type Row = Readonly<Record<string, unknown>>;

it('A-POL-118: a Worker is offered exactly the Tools that work, and where it may hand in a file', async () => {
  const { worker } = await runningWorker();
  const reply = await worker.tools('openkit-work');
  accepted(reply);
  const { tools } = JSON.parse(reply.text).result;
  expect(tools.map(({ name }: { name: string }) => name).sort()).toEqual([
    'automation_event-admit',
    'knowledge_ask',
    'knowledge_tell',
    SUBMIT,
    'work_input_request',
    'work_peer_list',
    'work_peer_read',
  ]);
  expect(tools.find(({ name }: { name: string }) => name === SUBMIT).description).toContain(
    `/openkit/sessions/${worker.lineage.launchId}/outputs`
  );
  expect(await use(worker, 'work_peer_list', {})).toEqual({ peers: [] });
  expect((await worker.tools('another-server')).status).toBe(404);
});

const KNOWLEDGE = 'knowledge_ask';
/** A model of the Knowledge Manager that searches once and finds nothing. */
const findsNothing: ModelProvider['answer'] = (request) =>
  lastToolResult(request) === undefined
    ? { toolCalls: [{ name: 'knowledge_retrieval', arguments: { query: 'bird' } }] }
    : {
        toolCalls: [
          {
            name: 'knowledge_result',
            arguments: { answer: 'Unknown.', citationIds: [], uncertainty: 'No page tells.' },
          },
        ],
      };

/**
 * What the records of the Knowledge calls of one Turn say was delivered, after Core has stopped. No
 * operation shows it, because usage tells only that a call was made.
 */
async function deliveredIn(
  { dataRoot }: { dataRoot: string },
  workspaceId: string,
  turnId: string
) {
  const { dbPath } = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  await shutdownAllCoreStorageClients();
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT json_extract(extensions_json, '$."openkit.knowledge/delivery".answer') AS answer
         FROM capability_calls WHERE turn_id = ? AND capability_id = ?`
      )
      .pluck()
      .all(turnId, `mcp.openkit-work.${KNOWLEDGE}`);
  } finally {
    db.close();
  }
}

it('knowledge.md: the record of a call keeps exactly the answer of the Knowledge Manager that the Worker got', async () => {
  const { core, host, worker, owner, read, workspaceId } = await runningWorker();
  provider.answer = findsNothing;
  const answer = await use(worker, KNOWLEDGE, { question: 'Which bird?' });
  expect(answer).toMatchObject({
    answer: 'Unknown.',
    citations: [],
    uncertainty: 'No page tells.',
  });
  const { threadId, turnId } = answer;
  expect(await read('turn.read', { threadId, turnId })).toMatchObject({
    status: 'completed',
    agentId: 'knowledge-manager',
  });
  expect(await read('thread.read', { threadId })).toMatchObject({ visibility: 'workspace' });

  // A question that fails before any search still names the Turn that asked.
  provider.answer = () => ({ status: 503, message: 'Overloaded.' });
  expect(await use(worker, KNOWLEDGE, { question: 'Which tree?' })).toMatchObject({
    code: 'knowledge_unavailable',
  });
  const asked = (await read('thread.list')).items.filter(
    ({ entryPath }: { entryPath: string }) => entryPath === 'knowledge-manager'
  );
  expect(asked).toHaveLength(2);
  for (const { id } of asked)
    expect((await read('thread.items', { threadId: id })).items).toContainEqual(
      expect.objectContaining({ causationId: worker.lineage.turnId })
    );

  await core.stop();
  await host.disconnect();
  const delivered = await deliveredIn(core, workspaceId, worker.lineage.turnId);
  expect(delivered).toHaveLength(2);
  expect(delivered.filter(Boolean)).toEqual([JSON.stringify(answer)]);
});

it('knowledge.md: an answer that is too long for the Worker is refused, and its record says that nothing was delivered', async () => {
  const { core, host, worker, workspaceId } = await runningWorker();
  // The Worker gets the facts as text and as structure, so this answer takes twice its length.
  const answer = 'heron '.repeat(50_000);
  provider.answer = (request) =>
    lastToolResult(request) === undefined
      ? findsNothing(request)
      : {
          toolCalls: [
            {
              name: 'knowledge_result',
              arguments: { answer, citationIds: [], uncertainty: 'No page tells.' },
            },
          ],
        };
  expect(await use(worker, KNOWLEDGE, { question: 'Which birds?' })).toEqual({
    code: 'knowledge_query_failed',
    message: 'The answer is too long. Ask a narrower question.',
  });
  await core.stop();
  await host.disconnect();
  expect(await deliveredIn(core, workspaceId, worker.lineage.turnId)).toEqual([null]);
});

it('knowledge.md: what a Worker tells becomes a Source of its Turn, and the Worker gets what became of it', async () => {
  const { worker, read } = await runningWorker();
  provider.answer = () => ({
    toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Nothing changed.' } }],
  });
  const result = await use(worker, 'knowledge_tell', { content: 'The bird is a heron.' });
  expect(result).toMatchObject({ outcome: 'no-change', summary: 'Nothing changed.' });
  const { threadId, turnId } = worker.lineage;
  expect((await read('knowledge.source.list')).items).toMatchObject([
    { originatingThreadId: threadId, originatingTurnId: turnId },
  ]);
});

it('knowledge.md: what a Worker tells in a private Thread stays there, and nothing of it is kept', async () => {
  const { core, host } = await openWorkers(seed);
  const { owner, workspaceId } = seed.team;
  const call = async (operation: string, input: object) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session));
  host.worker = (turn) => turn.start();
  const threadId = (await call('thread.create', { name: 'Mine' })).id as string;
  const work = { threadId, input: 'Do the work.', agentId: WORKER_AGENT };
  const { id: turnId } = await call('turn.start', work);
  const worker = await workerTurn(host, { workspaceId, threadId, turnId });
  provider.requests.length = 0;
  const told = await use(worker, 'knowledge_tell', { content: 'The bird is a heron.' });
  expect(told).toMatchObject({ code: 'shared_conversation_required' });
  expect(provider.requests).toEqual([]);
  expect((await call('knowledge.source.list', {})).items).toEqual([]);
});

it('knowledge.md: an approved question also keeps the answer that the next Turn gets', async () => {
  const { core, host, worker, task, owner, read, workspaceId } = await runningWorker(
    await restricted(KNOWLEDGE, 'require_approval')
  );
  provider.answer = findsNothing;
  const pending = await use(worker, KNOWLEDGE, { question: 'Which bird?' });
  expect(pending).toMatchObject({ status: 'pending-approval' });
  const { threadId, turnId } = worker.lineage;
  const answer = { approvalRequestId: pending.requestId, decision: 'granted' };
  ok(
    await core.call('approval.respond', { workspaceId, threadId, turnId, ...answer }, owner.session)
  );
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);
  const next = await eventually(
    'the Turn with the answer',
    async () => host.turns.find(({ lineage }) => lineage.turnId !== task.turnId),
    host
  );
  await core.stop();
  await host.disconnect();
  const answers = await deliveredIn(core, workspaceId, turnId);
  const [delivered] = answers.filter(Boolean) as string[];
  expect(JSON.parse(delivered ?? '')).toMatchObject({ answer: 'Unknown.', citations: [] });
  expect(next.input).toContain(`"result":${delivered}`);
});

it('A-POL-118: a Tool that Policy prohibits is not offered and has no effect', async () => {
  const { worker, read } = await runningWorker(await restricted('work_input_request', 'prohibit'));
  const reply = await worker.tools('openkit-work');
  const names = JSON.parse(reply.text).result.tools.map(({ name }: { name: string }) => name);
  expect(names.sort()).toEqual([
    'automation_event-admit',
    'knowledge_ask',
    'knowledge_tell',
    SUBMIT,
    'work_peer_list',
    'work_peer_read',
  ]);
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
    nextStep: expect.stringContaining('This request ends when this Turn ends.'),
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

it('A-POL-106, A-POL-118: a call has no effect when a person refuses it, and its approval ends with its Turn', async () => {
  const refused = await waitingForApproval();
  ok(await refused.decide('denied'));
  expect(await refused.artifacts()).toEqual([]);

  const late = await waitingForApproval();
  accepted(await late.worker.finish());
  await endOfTask(late.core, late.host, late.task, late.owner);
  const reply = await late.decide('granted');
  expect(reply.status, reply.raw).toBe(409);
  expect(reply.body).toMatchObject({ code: 'pending_request_already_decided' });
  expect(await late.artifacts()).toEqual([]);
});

it('A-PRT-104, A-FLT-60: a repeat of a call keeps the request that it joined, also after the decision and a restart', async () => {
  const { core, host, worker, owner, workspaceId, pending, decide, requests } =
    await waitingForApproval();
  // The answer to call 8 got lost, and the person decided before the Worker repeated it.
  expect(await use(worker, SUBMIT, report(worker), 8)).toEqual(pending);
  ok(await decide('denied'));
  expect(await use(worker, SUBMIT, report(worker), 8)).toEqual(pending);
  expect(await use(worker, SUBMIT, report(worker), 7)).toEqual(pending);
  expect(await requests()).toHaveLength(1);
  // A new call after the decision is a new occurrence, so the person is asked again.
  expect((await use(worker, SUBMIT, report(worker), 9)).requestId).not.toBe(pending.requestId);
  const [request, ...later] = await requests();
  expect(later).toHaveLength(1);

  // A restart ends the Turn, so nobody can repeat its calls. Their records still name the request.
  await core.stop();
  await host.disconnect();
  const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  const { capabilityCalls } = ok(await next.call('usage.read', { workspaceId }, owner.session));
  expect(
    capabilityCalls.filter(({ itemId }: { itemId: string }) => itemId === request.id)
  ).toHaveLength(2);
});

it('mediation.md, Capability Call: a call that failed stays failed, and a new call has its own record', async () => {
  const { files, worker, read } = await runningWorker();
  const calls = async () => {
    const { capabilityCalls, usageRecords } = await read('usage.read');
    return {
      ends: capabilityCalls
        .map(({ status, errorCode }: Record<string, unknown>) => [status, errorCode])
        .sort(),
      used: usageRecords.length,
    };
  };
  expect(await use(worker, SUBMIT, report(worker), 9)).toMatchObject({ code: 'not_found' });
  files.set('report.md', Buffer.from('# First'));
  expect(await use(worker, SUBMIT, report(worker), 9)).toMatchObject({ code: 'not_found' });
  expect((await read('artifact.list')).items).toEqual([]);
  expect(await calls()).toEqual({ ends: [['failed', 'not_found']], used: 1 });

  // A client that starts again counts from the start: the same number carries another call.
  const other = report(worker, { requestId: 'other', title: 'Other' });
  const { artifactId } = await use(worker, SUBMIT, other, 9);
  expect(await use(worker, SUBMIT, other, 9)).toEqual({ artifactId });
  expect((await read('artifact.list')).items).toMatchObject([{ id: artifactId }]);
  expect(await calls()).toEqual({
    ends: [
      ['failed', 'not_found'],
      ['succeeded', null],
    ],
    used: 2,
  });
  const { auditEvents } = await read('audit.workspace-list');
  expect(
    auditEvents
      .filter(({ action }: { action: string }) => action === 'capability.finish')
      .map(({ outcome }: { outcome: string }) => outcome)
      .sort()
  ).toEqual(['failed', 'succeeded']);
});

it('A-POL-118: the decision about an approved call is stored with its record, also when it may not run', async () => {
  const executions = async ({
    read,
  }: {
    read: (operation: string) => Promise<Record<string, Row[]>>;
  }) => {
    const { permissionDecisions } = await read('permission.workspace-list');
    const { auditEvents } = await read('audit.workspace-list');
    const { capabilityCalls, usageRecords } = await read('usage.read');
    return (permissionDecisions ?? []).map((decision) => {
      const { capabilityCallId } = decision.contextSummary as Row;
      const own = (list: readonly Row[] = []) =>
        list.filter((record) => record.capabilityCallId === capabilityCallId);
      return {
        result: decision.result,
        reasonCode: decision.reasonCode,
        approvalId: decision.approvalId,
        call: capabilityCalls?.find(({ id }) => id === capabilityCallId)?.status,
        used: own(usageRecords).length,
        audited: own(auditEvents)
          .map(({ action }) => action)
          .sort(),
      };
    });
  };
  const audited = ['capability.admit', 'capability.finish', 'permission.decision'];

  const allowed = await waitingForApproval();
  expect(await executions(allowed)).toEqual([]);
  ok(await allowed.decide('granted'));
  expect(await executions(allowed)).toEqual([
    {
      result: 'allow',
      reasonCode: 'mcp_approval_grant_reauthorized',
      approvalId: allowed.pending.requestId,
      call: 'succeeded',
      used: 1,
      audited: ['artifact.publish', ...audited],
    },
  ]);

  const prohibited = await waitingForApproval();
  const { workspaceId, administrator, owner } = seed.team;
  const anchor = { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId };
  const proposal = await eventually('the end of a backup that Core takes by itself', () =>
    proposePolicy(prohibited.core, provider, administrator, (document) => ({
      ...document,
      statements: [
        ...document.statements,
        {
          id: 'prohibit-submit-before-grant',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-22T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human', id: owner.userId }],
            actions: ['tool.use'],
            resources: [
              { kind: 'mcp-tool', workspaceId, serverId: 'openkit-work', toolName: SUBMIT },
            ],
          },
          lifetime: { anchor },
        },
      ],
    })).catch((error) => {
      if (!String(error).includes('workspace_frozen')) throw error;
      return undefined;
    })
  );
  ok(
    await prohibited.core.call(
      'administration.configuration-apply',
      proposal,
      administrator.session
    )
  );
  ok(await prohibited.decide('granted'));
  expect(await executions(prohibited)).toEqual([
    {
      result: 'deny',
      reasonCode: 'mcp_approval_submission_refused',
      approvalId: prohibited.pending.requestId,
      call: 'denied',
      used: 0,
      audited,
    },
  ]);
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

it('keeps the rest of the Workspace dashboard when a question record is unreadable', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const damaged = await askingTask(core, host, workspaceId, owner);
  const other = await askingTask(core, host, workspaceId, owner);
  const dashboard = async (client: typeof core) =>
    ok(await client.call('workspace.dashboard', { workspaceId }, owner.session)).attentionNeeded;
  const row = (threadId: string) => expect.objectContaining({ kind: 'question', threadId });
  expect(await dashboard(core)).toEqual(
    expect.arrayContaining([row(damaged.task.threadId), row(other.task.threadId)])
  );
  const { dataRoot } = core;
  await core.stop();
  const { dbPath } = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  await shutdownAllCoreStorageClients();
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    db.prepare('UPDATE pending_requests SET questions_json = ? WHERE request_id = ?').run(
      '[',
      damaged.requestId
    ); // write-time-exception: damage-class setup truncates one stored question
  } finally {
    db.close();
  }
  const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
  const remaining = await dashboard(restarted);
  expect(remaining).toContainEqual(row(other.task.threadId));
  expect(remaining).not.toContainEqual(row(damaged.task.threadId));
  const { items } = ok(await restarted.call('attention.list', { workspaceId }, owner.session));
  const question = items.find(
    (item: { threadId?: string; kind: string }) =>
      item.kind === 'question' && item.threadId === damaged.task.threadId
  );
  expect(question.actions.filter((action: { disabled?: boolean }) => !action.disabled)).toEqual([
    expect.objectContaining({ kind: 'open_thread' }),
  ]);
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
    nextStep: expect.stringContaining('The outcome arrives as input of a later Turn.'),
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
  const another = (more: number) => ask(randomUUID(), { question: `Which of the ${more} ways?` });
  for (let more = 1; more < 16; more++)
    expect(await another(more)).toMatchObject({ status: 'pending-input' });
  expect(await another(16)).toMatchObject({ code: 'request_limit_reached' });
  // An equal question needs no place of its own, and neither does a repeat of it.
  const joined = randomUUID();
  expect(await ask(joined)).toEqual(pending);
  expect(await ask(joined)).toEqual(pending);
  expect(await ask(joined, { question: 'Up or down?' })).toMatchObject({
    code: 'idempotency_key_conflict',
  });
});

it('A-PRT-104: a question that joined another keeps that request after the answer', async () => {
  const { core, worker, owner, workspaceId, read } = await runningWorker();
  const { threadId, turnId } = worker.lineage;
  const question = { id: 'side', header: 'Side', question: 'Left or right?', options: null };
  const questions = [{ ...question, isOther: true, isSecret: false }];
  const ask = (requestId: string) =>
    use(worker, 'work_input_request', { requestId, prompt: 'The path divides.', questions });
  const [first, joined] = [randomUUID(), randomUUID()];
  const pending = await ask(first);
  expect(await ask(joined)).toEqual(pending);
  const requestId = randomUUID();
  ok(
    await core.call(
      'question.answer',
      {
        workspaceId,
        threadId,
        turnId,
        userInputRequestId: first,
        requestId,
        answers: { side: ['Left'] },
      },
      owner.session,
      requestId
    )
  );
  // Each repeat is a new call of the protocol, because the Worker lost the answer to the first.
  expect(await ask(joined)).toEqual(pending);
  expect(await ask(first)).toEqual(pending);
  const { items } = await read('thread.items', { threadId });
  const asked = () =>
    items.filter(({ type }: { type: string }) => type === 'user-input-request').length;
  expect(asked()).toBe(1);
  // The same question under a new id is a new question once the first has its answer.
  expect((await ask(randomUUID())).requestId).not.toBe(first);
});
