// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import { copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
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
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  reportOf as report,
  runWorker,
  SUBMIT,
  sharedWorkers,
  useTool as use,
} from '../test-support/worker-tools.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { workspaceDbPath } from './db.js';
import { withReadOnlyTxInWorker } from './migrate.js';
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

type Running = Awaited<ReturnType<typeof runWorker>>;
type Row = Readonly<Record<string, unknown>>;

/**
 * Reads one list of the Workspace without what it had before. A case that checks that nothing is stored
 * reads it like this, so that it also sees a record that names no Turn or the wrong one.
 */
async function gainsOf(read: Running['read'], operation: string, key = 'items', idOf = 'id') {
  const list = async (): Promise<Row[]> => (await read(operation))[key];
  const before = new Set((await list()).map((row) => row[idOf]));
  expect(before).not.toContain(undefined);
  return async () => (await list()).filter((row) => !before.has(row[idOf]));
}

/**
 * What is recorded from now on about the Tool calls of a Worker: how each ended, the usage and the Audit.
 * Each new record has to name the Turn of this Worker, because no other Worker calls a Tool meanwhile.
 */
async function callRecordsOf({ read, worker }: Pick<Running, 'read' | 'worker'>) {
  const calls = await gainsOf(read, 'usage.read', 'capabilityCalls');
  const usage = await gainsOf(read, 'usage.read', 'usageRecords');
  const audit = await gainsOf(read, 'audit.workspace-list', 'auditEvents');
  return async () => {
    const [ended, used, events] = [await calls(), await usage(), await audit()];
    const audited = events.filter(({ action }) => String(action).startsWith('capability.'));
    for (const { turnId } of [...ended, ...used, ...audited])
      expect(turnId).toBe(worker.lineage.turnId);
    return {
      ends: ended
        .map(({ status, capabilityId, errorCode }) => `${status}: ${capabilityId} ${errorCode}`)
        .sort(),
      used: used.length,
      audited: audited.map(({ action, outcome }) => `${action}: ${outcome}`).sort(),
    };
  };
}

const KNOWLEDGE = 'knowledge_ask';

/**
 * The seed whose Policy lets a person approve each file that a Worker hands in and each question to the
 * Knowledge Manager, takes away the Tool that asks a person, and lets the member read no Artifact.
 */
let governed: WorkerSeed;
beforeAll(async () => {
  const { administrator, owner, workspaceId } = seed.team;
  const dataRoot = await copyRoot(seed.team.dataRoot);
  const container = { owner: { kind: 'workspace' as const, workspaceId }, id: workspaceId };
  const rule = (effect: 'prohibit' | 'require_approval', ...toolNames: string[]) => ({
    id: `${effect}-tools`,
    effect,
    scope: {
      subjects: [{ kind: 'human' as const, id: owner.userId }],
      actions: ['tool.use' as const],
      resources: toolNames.map((toolName) => ({
        kind: 'mcp-tool' as const,
        workspaceId,
        serverId: 'openkit-work',
        toolName,
      })),
    },
    lifetime: { anchor: { ...container, kind: 'workspace' as const } },
  });
  await arrangePolicy(dataRoot, administrator.userId, [
    rule('require_approval', SUBMIT, KNOWLEDGE),
    rule('prohibit', 'work_input_request'),
    {
      id: 'no-artifacts-for-the-member',
      effect: 'prohibit',
      scope: {
        subjects: [{ kind: 'human', id: seed.team.member.userId }],
        actions: ['artifact.read'],
        resources: [{ kind: 'container', container: { ...container, kind: 'workspace' } }],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    },
  ]);
  governed = { ...seed, team: { ...seed.team, dataRoot } };
});

/** A Worker that may use every Tool, on the one Core of these cases. */
const { opened, run, endWithCase } = sharedWorkers(() => seed);
/** A Worker with the governed Tools, on the one Core of those cases. */
const { run: runGoverned } = sharedWorkers(() => governed);

/** The Turn that Core started in the Thread of a Task after it. */
const laterTurn = (host: OutsideHost, { threadId, turnId }: WorkerTask) =>
  host.turns.find(({ lineage }) => lineage.threadId === threadId && lineage.turnId !== turnId);

it('A-POL-118: a Worker is offered exactly the Tools that work, and where it may hand in a file', async () => {
  const { worker } = await run();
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
  const { description } = tools.find(({ name }: { name: string }) => name === SUBMIT);
  expect(description).toContain(`/openkit/sessions/${worker.lineage.launchId}/outputs`);
  expect(description).toContain(
    'A file that you wrote is not in the file list of the Workspace until this Tool returned its artifactId. Say that a file was saved in the Workspace only after that.'
  );
  expect(await use(worker, 'work_peer_list', {})).toEqual({ peers: [] });
  expect((await worker.tools('another-server')).status).toBe(404);
});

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
 * What the records of the Knowledge calls of one Turn say was delivered. No operation shows it, because
 * usage tells only that a call was made.
 */
const deliveredIn = ({ dataRoot }: { dataRoot: string }, workspaceId: string, turnId: string) =>
  withReadOnlyTxInWorker(workspaceDbPath(dataRoot, workspaceId), (tx) =>
    tx
      .all<{ answer: string | null }>(
        `SELECT json_extract(extensions_json, '$."openkit.knowledge/delivery".answer') AS answer
         FROM capability_calls WHERE turn_id = ? AND capability_id = ?`,
        turnId,
        `mcp.openkit-work.${KNOWLEDGE}`
      )
      .map(({ answer }) => answer)
  );

it('knowledge.md: the record of a call keeps exactly the answer of the Knowledge Manager that the Worker got', async () => {
  const { core, worker, read, workspaceId } = await run();
  const threads = await gainsOf(read, 'thread.list');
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
  const asked = await threads();
  expect(asked.map(({ entryPath }) => entryPath)).toEqual(Array(2).fill('knowledge-manager'));
  for (const { id } of asked)
    expect((await read('thread.items', { threadId: id })).items).toContainEqual(
      expect.objectContaining({ causationId: worker.lineage.turnId })
    );

  const delivered = deliveredIn(core, workspaceId, worker.lineage.turnId);
  expect(delivered).toHaveLength(2);
  expect(delivered.filter(Boolean)).toEqual([JSON.stringify(answer)]);
});

it('knowledge.md: an answer that is too long for the Worker is refused, and its record says that nothing was delivered', async () => {
  const { core, worker, workspaceId } = await run();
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
  expect(deliveredIn(core, workspaceId, worker.lineage.turnId)).toEqual([null]);
});

it('knowledge.md: what a Worker tells becomes a Source of its Turn, and the Worker gets what became of it', async () => {
  const { worker, read } = await run();
  const sources = await gainsOf(read, 'knowledge.source.list');
  provider.answer = () => ({
    toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Nothing changed.' } }],
  });
  const result = await use(worker, 'knowledge_tell', { content: 'The bird is a heron.' });
  expect(result).toMatchObject({ outcome: 'no-change', summary: 'Nothing changed.' });
  const { threadId, turnId } = worker.lineage;
  expect(await sources()).toMatchObject([
    { originatingThreadId: threadId, originatingTurnId: turnId },
  ]);
});

it('knowledge.md: what a Worker tells in a private Thread stays there, and nothing of it is kept', async () => {
  const { core, host } = opened();
  const { owner, workspaceId } = seed.team;
  const call = async (operation: string, input: object) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session));
  host.worker = (turn) => turn.start();
  const threadId = (await call('thread.create', { name: 'Mine' })).id as string;
  const work = { threadId, input: 'Do the work.', agentId: WORKER_AGENT };
  const { id: turnId } = await call('turn.start', work);
  const task = { workspaceId, threadId, turnId };
  endWithCase(task, owner);
  const worker = await workerTurn(host, task);
  const sources = await gainsOf((operation) => call(operation, {}), 'knowledge.source.list');
  provider.requests.length = 0;
  const told = await use(worker, 'knowledge_tell', { content: 'The bird is a heron.' });
  expect(told).toMatchObject({ code: 'shared_conversation_required' });
  expect(provider.requests).toEqual([]);
  expect(await sources()).toEqual([]);
});

it('knowledge.md: an approved question also keeps the answer that the next Turn gets', async () => {
  const { core, host, worker, task, owner, workspaceId } = await runGoverned();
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
    async () => laterTurn(host, task),
    host
  );
  const answers = deliveredIn(core, workspaceId, turnId);
  const [delivered] = answers.filter(Boolean) as string[];
  expect(JSON.parse(delivered ?? '')).toMatchObject({ answer: 'Unknown.', citations: [] });
  expect(next.input).toContain(`"result":${delivered}`);
});

it('A-POL-118: a Tool that Policy prohibits is not offered and has no effect', async () => {
  const { worker, read } = await runGoverned();
  const records = await callRecordsOf({ worker, read });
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
  expect(await records()).toMatchObject({
    ends: ['denied: mcp.openkit-work.work_input_request tool_unavailable'],
    used: 0,
  });
});

/** A Worker that asked for one file to be handed in, which a person has to approve. */
async function waitingForApproval(started: Running) {
  const { core, files, worker, owner, read, workspaceId } = started;
  const artifacts = await gainsOf(read, 'artifact.list');
  const decisions = await gainsOf(
    read,
    'permission.workspace-list',
    'permissionDecisions',
    'decisionId'
  );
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
  const requests = async () =>
    (await read('thread.items', { threadId })).items.filter(
      ({ type }: { type: string }) => type === 'approval-request'
    );
  return { ...started, pending, decide, artifacts, decisions, requests };
}

it('A-POL-118: a call that needs approval waits once, and runs once after a person allows it', async () => {
  const { core, host, worker, task, owner, pending, decide, artifacts, requests } =
    await waitingForApproval(await runGoverned());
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
    async () => laterTurn(host, task),
    host
  );
  expect(next.input).toContain(
    `"call":{"disposition":"approved-executed","reason":null,"result":{"artifactId":"${artifact?.id}"}}`
  );
});

it('a call has no effect when a person refuses it', async () => {
  // A-POL-118
  const refused = await waitingForApproval(await runGoverned());
  ok(await refused.decide('denied'));
  expect(await refused.artifacts()).toEqual([]);
});

it('A-PRT-104, A-FLT-60: a repeat of a call keeps the request that it joined, also after the decision and a restart', async () => {
  const { core, host, worker, owner, workspaceId, pending, decide, requests } =
    await waitingForApproval(await runWorker(governed));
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
  const { files, worker, read } = await run();
  const artifacts = await gainsOf(read, 'artifact.list');
  const records = await callRecordsOf({ worker, read });
  const failed = {
    ends: [`failed: mcp.openkit-work.${SUBMIT} not_found`],
    used: 1,
    audited: ['capability.admit: unknown', 'capability.finish: failed'],
  };
  expect(await use(worker, SUBMIT, report(worker), 9)).toMatchObject({ code: 'not_found' });
  files.set('report.md', Buffer.from('# First'));
  expect(await use(worker, SUBMIT, report(worker), 9)).toMatchObject({ code: 'not_found' });
  expect(await artifacts()).toEqual([]);
  expect(await records()).toEqual(failed);

  // A client that starts again counts from the start: the same number carries another call.
  const other = report(worker, { requestId: 'other', title: 'Other' });
  const { artifactId } = await use(worker, SUBMIT, other, 9);
  expect(await use(worker, SUBMIT, other, 9)).toEqual({ artifactId });
  expect(await artifacts()).toMatchObject([{ id: artifactId }]);
  expect(await records()).toEqual({
    ends: [...failed.ends, `succeeded: mcp.openkit-work.${SUBMIT} null`],
    used: 2,
    audited: ['capability.admit: unknown', ...failed.audited, 'capability.finish: succeeded'],
  });
});

/** Each decision since the case began, with what is stored for the call that it decides. */
const executions = async ({ read, decisions }: Awaited<ReturnType<typeof waitingForApproval>>) => {
  const { auditEvents } = await read('audit.workspace-list');
  const { capabilityCalls, usageRecords } = await read('usage.read');
  return (await decisions()).map((decision) => {
    const { capabilityCallId } = decision.contextSummary as Row;
    const own = (list: readonly Row[] = []) =>
      list.filter((record) => record.capabilityCallId === capabilityCallId);
    return {
      result: decision.result,
      reasonCode: decision.reasonCode,
      approvalId: decision.approvalId,
      call: capabilityCalls.find(({ id }: Row) => id === capabilityCallId)?.status,
      used: own(usageRecords).length,
      audited: own(auditEvents)
        .map(({ action }) => action)
        .sort(),
    };
  });
};
const audited = ['capability.admit', 'capability.finish', 'permission.decision'];

it('the decision about an approved call is stored with its record', async () => {
  // A-POL-118
  const allowed = await waitingForApproval(await runGoverned());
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
});

it('an approved call that a Policy saved meanwhile prohibits does not run, and its decision is stored with its record', async () => {
  // A-POL-118
  const prohibited = await waitingForApproval(await runWorker(governed));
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

it('A-PRT-81, A-PRT-104: a submitted file is one Artifact with its Review, whatever a repeat of the call says', async () => {
  const { core, host, files, task, worker, owner, read } = await run();
  const artifacts = await gainsOf(read, 'artifact.list');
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

  expect(await artifacts()).toMatchObject([
    { id: artifactId, title: 'Report', version: 1, content: { byteLength: 7 } },
  ]);
  const turn = await read('turn.read', { threadId: task.threadId, turnId: task.turnId });
  expect(turn.items).toContainEqual(
    expect.objectContaining({ type: 'artifact-reference', artifactId, artifactVersion: 1 })
  );
  const submitted = [{ artifactId, artifactVersion: 1, title: 'Report' }];
  expect(turn.deliveredFiles.submitted).toEqual(submitted);
  const reviews = await read('artifact.review-list', { artifactId });
  expect(reviews.reviews).toHaveLength(1);

  // The Turn keeps naming what it delivered after a person wrote the next version.
  await read('artifact.version-commit', {
    threadId: task.threadId,
    artifactId,
    expectedArtifactVersion: 1,
    title: 'Edited report',
    summary: null,
    content: { format: 'text', body: 'Edited' },
  });
  expect((await readTask(core, task, owner)).deliveredFiles.submitted).toEqual(submitted);
});

it('a file counts as delivered from the moment the Worker submits it', async () => {
  const { core, files, task, worker, owner } = await run();
  const delivered = async () => (await readTask(core, task, owner)).deliveredFiles.submitted;
  files.set('report.md', Buffer.from('# Found'));
  expect(await delivered()).toEqual([]);
  const { artifactId } = await use(worker, SUBMIT, report(worker));
  expect(await delivered()).toEqual([{ artifactId, artifactVersion: 1, title: 'Report' }]);
});

it('a file that a person gives to a Worker is not a delivery of that Worker, also when its reply says that it was saved', async () => {
  const { core, host, files, task, worker, owner, read } = await run();
  files.set('report.md', Buffer.from('# First'));
  const { artifactId } = await use(worker, SUBMIT, report(worker));
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);

  const { threadId } = task;
  const { targets } = await read('conversation.targets', { threadId });
  const { targetRef } = targets.find(({ kind }: { kind: string }) => kind === 'running-worker');
  await read('conversation.submit', {
    ...{ threadId, targetRef, input: 'Say what it is about.' },
    artifactRefs: [{ artifactId, artifactVersion: 1 }],
  });
  const later = await eventually('the next Turn', async () => laterTurn(host, task), host);
  const next = { ...task, turnId: later.lineage.turnId };
  endWithCase(next, owner);
  later.say('It is about birds. I saved it.');
  accepted(await later.finish());

  const turn = await endOfTask(core, host, next, owner);
  expect(turn.items).toContainEqual(
    expect.objectContaining({ type: 'artifact-reference', artifactId, artifactVersion: 1 })
  );
  expect(turn.items).toContainEqual(
    expect.objectContaining({ type: 'assistant-message', text: 'It is about birds. I saved it.' })
  );
  expect(turn.deliveredFiles.submitted).toEqual([]);
});

it('a submitted file whose version record is lost is unknown, not missing', async () => {
  const { core, host, files, task, worker, owner } = await runWorker(seed);
  files.set('report.md', Buffer.from('# First'));
  const { artifactId } = await use(worker, SUBMIT, report(worker));
  accepted(await worker.finish());
  const before = await endOfTask(core, host, task, owner);
  expect(before.deliveredFiles.submitted).toHaveLength(1);

  const { dataRoot } = core;
  await core.stop();
  const { dbPath } = await workspaceTarget(dataRoot, task.workspaceId, { access: 'read' });
  await shutdownAllCoreStorageClients();
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM artifact_version_heads WHERE artifact_id = ?').run(artifactId); // write-time-exception: damage-class setup loses one version record
  } finally {
    db.close();
  }
  const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
  const turn = await readTask(restarted, task, owner);
  expect(turn.items).toContainEqual(
    expect.objectContaining({ type: 'artifact-reference', artifactId, artifactVersion: 1 })
  );
  expect(turn).not.toHaveProperty('deliveredFiles');
});

it('a person who may read the Turn but no Artifact is not told that nothing was submitted', async () => {
  const { core, task, owner } = await runGoverned();
  expect((await readTask(core, task, owner)).deliveredFiles).toHaveProperty('submitted', []);
  const { deliveredFiles } = await readTask(core, task, seed.team.member);
  expect(deliveredFiles).toHaveProperty('changedByTurn');
  expect(deliveredFiles).not.toHaveProperty('submitted');
});

it('A-VLT-17: a file outside the output directory, a missing file and one with a credential are refused', async () => {
  const { files, worker, read } = await run();
  const artifacts = await gainsOf(read, 'artifact.list');
  const records = await callRecordsOf({ worker, read });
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
  // Each has its record, and none counts as usage, because OpenKit never asked the Host for the file.
  expect(await records()).toEqual({
    ends: Array(4).fill(`failed: mcp.openkit-work.${SUBMIT} invalid_request`),
    used: 0,
    audited: [
      ...Array(4).fill('capability.admit: unknown'),
      ...Array(4).fill('capability.finish: failed'),
    ],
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
  expect(await artifacts()).toEqual([]);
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
  const { worker, read } = await run();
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
  const { core, worker, owner, workspaceId, read } = await run();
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
