// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeActionRules } from '../test-support/conversation-policy.js';
import { copyRoot, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  eventually,
  seedWorkers,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { restrictTool, runWorker } from '../test-support/worker-tools.js';

/*
 * What a Worker can do with the Tools for Light Apps and pages. "Kernel Tools" are the clauses in
 * `Public And Agent Projections` of the archived 20260908-generative_kernel_data_operations.md, and
 * "UI Tools" those in `Standard Messages And Transport Projection` of the archived
 * 20260908-generative_ui_interaction.md.
 */

const SERVER = 'openkit-generative';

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

async function call(worker: WorkerTurn, name: string, input: object, id?: string | number) {
  const reply = await worker.tool(SERVER, name, { ...input }, id);
  accepted(reply);
  return JSON.parse(reply.text).result;
}

const NOTES = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Notes',
  purpose: 'Keep notes.',
  references: [],
  collections: [
    {
      name: 'entries',
      type: 'base',
      description: 'Entries.',
      fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
      indexes: [],
    },
  ],
};

const page = (text: string) => {
  const version = 'v0.9';
  const surfaceId = 'view';
  const catalogId = 'urn:openkit:a2ui:catalog:native:v1';
  const components = [{ id: 'root', component: 'Text', text: { path: '/text' } }];
  return {
    title: 'View',
    fallbackText: `View ${text}`,
    messages: [
      { version, createSurface: { surfaceId, catalogId, sendDataModel: false } },
      { version, updateComponents: { surfaceId, components } },
    ],
    source: { kind: 'answer', text: `Answer ${text}` },
    actions: [],
  };
};

it('Kernel Tools, UI Tools: offers the Tools that work, without the fields that Core fills in itself', async () => {
  const { worker } = await runWorker(seed);
  const reply = await worker.tools(SERVER);
  accepted(reply);
  const { tools } = JSON.parse(reply.text).result;
  const names = tools.map(({ name }: { name: string }) => name);
  expect(names).toEqual(
    expect.arrayContaining(['kernel_apps_create', 'generative-ui_publish', 'action_call'])
  );
  // A Worker can read a pinned Server connector even when an App exports changes only.
  expect(names).toContain('action_read');
  for (const { inputSchema } of tools)
    for (const field of ['workspaceId', 'threadId', 'turnId', 'requestId'])
      expect(Object.keys(inputSchema.properties)).not.toContain(field);
});

it('A-PRT-104: builds a Light App in the Workspace of the Worker, once for each call', async () => {
  const { worker, read } = await runWorker(seed);
  const { structuredContent: app, isError } = await call(worker, 'kernel_apps_create', NOTES, 1);
  expect(isError, JSON.stringify(app)).toBeUndefined();
  const { appId } = app;
  const where = { appId, collection: 'entries', schemaRevision: 1 };
  const record = {
    ...where,
    data: { note: 'teal' },
  };
  expect((await call(worker, 'kernel_records_create', record, 2)).structuredContent).toMatchObject({
    data: record.data,
  });
  // The answer got lost, so the Worker repeats the call. Nothing is written again.
  expect(await call(worker, 'kernel_records_create', record, 2)).toMatchObject({
    isError: true,
    structuredContent: { code: 'already_ran' },
  });
  const { items } = await read('kernel.records.list', where);
  expect(items.map(({ data }: { data: object }) => data)).toEqual([record.data]);
  // The Worker reads the same record, and a wrong revision tells it what to do.
  const listed = await call(worker, 'kernel_records_list', where);
  expect(listed.structuredContent.items).toHaveLength(1);
  expect(
    await call(worker, 'kernel_records_create', { ...record, schemaRevision: 9 })
  ).toMatchObject({ isError: true });
});

/** Creates an App that exports its entries as one Action, and what a call of the Action names. */
async function exportedNotes(worker: WorkerTurn) {
  const action = {
    id: 'add_note',
    purpose: 'Keep one note.',
    objectType: 'note',
    command: 'kernel.records.create',
    collection: 'entries',
    fields: [{ field: 'note', dataClass: 'workspace' }],
  };
  const app = await call(worker, 'kernel_apps_create', { ...NOTES, exports: [action] });
  const { appId, schemaRevision, schemaDigest } = app.structuredContent;
  return {
    where: { appId, collection: 'entries', schemaRevision },
    named: {
      key: { origin: 'app', appId, actionId: action.id },
      version: schemaDigest,
      bindingRevision: schemaRevision,
    },
  };
}

it('runs an Action of an App once for each call of the Worker', async () => {
  const { worker, read } = await runWorker(seed);
  const { named, where } = await exportedNotes(worker);
  const found = await call(worker, 'action_search', { query: 'note', limit: 5 });
  expect(found.structuredContent.items).toEqual([expect.objectContaining(named)]);
  const teal = { ...named, arguments: { note: 'teal' } };
  const { structuredContent, isError } = await call(worker, 'action_call', teal, 'teal');
  expect(isError, JSON.stringify(structuredContent)).toBeUndefined();
  expect(await call(worker, 'action_call', teal, 'teal')).toMatchObject({
    structuredContent: { code: 'already_ran' },
  });
  const { items } = await read('kernel.records.list', where);
  expect(items).toEqual([
    expect.objectContaining({ id: structuredContent.result.id, data: { note: 'teal' } }),
  ]);
});

it('keeps the feedback of a member once, after the member approved the call of the Worker', async () => {
  const { core, host, worker, owner, task, workspaceId, read } = await runWorker(
    await restrictTool(seed, 'action_call', 'require_approval', SERVER)
  );
  const { named, where } = await exportedNotes(worker);
  const feedback = { ...named, arguments: { note: 'The search is slow.' } };
  const held = await call(worker, 'action_call', feedback, 'feedback');
  expect(held.structuredContent).toMatchObject({ status: 'pending-approval' });
  expect((await read('kernel.records.list', where)).items).toEqual([]);
  const { threadId, turnId } = task;
  const shown = await read('thread.dashboard', { threadId });
  expect(shown.pendingRequests[0].approvalEffect.summary).toMatch(
    /^Run the Action add_note of the App "Notes"\n.*"Keep one note\."$/
  );
  const requestId = randomUUID();
  const answer = {
    ...{ workspaceId, threadId, turnId, requestId, decision: 'granted' },
    approvalRequestId: held.structuredContent.requestId,
  };
  ok(await core.call('approval.respond', answer, owner.session, requestId));
  // The answer got lost, so the member sends it again, and the Worker repeats its call.
  await core.call('approval.respond', answer, owner.session, requestId);
  await call(worker, 'action_call', feedback, 'feedback');
  expect((await read('kernel.records.list', where)).items).toEqual([
    expect.objectContaining({ data: { note: 'The search is slow.' } }),
  ]);
  // The next run says what became of the call right after the decision, and not only among its steps.
  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);
  const told = await eventually(
    'the run with the outcome',
    async () => {
      const { runs } = await read('thread.timeline', { threadId });
      return runs.find(({ id }: { id: string }) => id !== turnId);
    },
    host
  );
  expect(told.narrative.slice(0, 2)).toMatchObject([
    { type: 'approval-decision', detail: { value: { decision: 'granted' } } },
    { type: 'tool-call', detail: { value: { result: 'The approved call ran.' } } },
  ]);
});

it('asks nobody to approve a call of an Action that its App no longer exports like this', async () => {
  const { worker, task, read } = await runWorker(
    await restrictTool(seed, 'action_call', 'require_approval', SERVER)
  );
  const { named } = await exportedNotes(worker);
  const stale = { ...named, bindingRevision: 9, arguments: { note: 'teal' } };
  expect(await call(worker, 'action_call', stale)).toMatchObject({
    isError: true,
    structuredContent: { code: 'not_found' },
  });
  const { threadId } = task;
  expect((await read('thread.dashboard', { threadId })).pendingRequests).toEqual([]);
});

it('hides an Action that only the person can ask for from the Worker, and does not run it', async () => {
  const { administrator, owner, workspaceId } = seed.team;
  const dataRoot = await copyRoot(seed.team.dataRoot);
  await arrangeActionRules(dataRoot, administrator.userId, [
    { workspaceId, userId: owner.userId, right: 'action.execute', effect: 'require_approval' },
  ]);
  const { worker, read } = await runWorker({ ...seed, team: { ...seed.team, dataRoot } });
  const { named, where } = await exportedNotes(worker);
  const found = await call(worker, 'action_search', { query: 'note', limit: 5 });
  expect(found.structuredContent.items).toEqual([]);
  expect(
    await call(worker, 'action_call', { ...named, arguments: { note: 'teal' } })
  ).toMatchObject({ isError: true, structuredContent: { code: 'approval_unavailable' } });
  expect((await read('kernel.records.list', where)).items).toEqual([]);
});

it('UI Tools: publishes a page in the Thread of the Worker, and gives a client its content', async () => {
  const { worker, read, task } = await runWorker(seed);
  const result = await call(worker, 'generative-ui_publish', page('teal'));
  const { id } = result.structuredContent;
  expect(result).toMatchObject({
    content: [
      { type: 'text', text: 'View teal' },
      { type: 'resource', resource: { mimeType: 'application/a2ui+json' } },
    ],
    structuredContent: { threadId: task.threadId, turnId: task.turnId },
    _meta: { ui: { resourceUri: `ui://openkit/generative/${id}` } },
  });
  const resourceMessages = JSON.parse(result.content[1].resource.text);
  expect(resourceMessages).toMatchObject([
    { version: 'v0.9', createSurface: { surfaceId: 'view' } },
    { version: 'v0.9', updateComponents: { surfaceId: 'view' } },
  ]);
  expect(await read('generative-ui.get', { presentationId: id })).toMatchObject({
    fallbackText: 'View teal',
    messages: [
      expect.objectContaining({
        version: 'v0.9',
        createSurface: expect.objectContaining({ surfaceId: 'view' }),
      }),
      expect.objectContaining({
        version: 'v0.9',
        updateComponents: expect.objectContaining({ surfaceId: 'view' }),
      }),
      expect.objectContaining({
        version: 'v0.9',
        updateDataModel: { path: '/', surfaceId: 'view', value: { text: 'Answer teal' } },
      }),
    ],
  });
});

it('Kernel Tools: a change that took effect is told as done, and a read is refused, when the answer is too long', async () => {
  const { worker, read } = await runWorker(seed);
  const { structuredContent: app } = await call(worker, 'kernel_apps_create', NOTES);
  const { appId, schemaRevision } = app;
  // The Worker gets the facts as text and as structure, so an answer is longer than its request.
  const note = '"'.repeat(3000);
  const requests = Array.from({ length: 50 }, () => ({
    method: 'POST',
    url: '/api/collections/entries/records',
    body: { data: { note } },
  }));
  const written = await call(worker, 'kernel_records_batch', { appId, schemaRevision, requests });
  expect(written.isError, written.content[0].text.slice(0, 500)).toBeUndefined();
  expect(written.structuredContent.code).toBe('result_too_large');
  const where = { appId, collection: 'entries', schemaRevision };
  expect((await read('kernel.records.list', { ...where, perPage: 100 })).items).toHaveLength(50);

  const all = await call(worker, 'kernel_records_list', { ...where, perPage: 100 });
  expect(all.structuredContent.code).toBe('mcp-result-too-large');
  expect(all.isError).toBe(true);
  const some = await call(worker, 'kernel_records_list', { ...where, perPage: 10 });
  expect(some.structuredContent.items).toHaveLength(10);
});

it('Kernel Tools, UI Tools: refuses a place that the model names, and a Workspace that is not its own', async () => {
  const { worker, read, task } = await runWorker(seed);
  for (const place of [
    { workspaceId: `ws_${randomUUID()}` },
    { threadId: `th_${randomUUID()}` },
    { actor: { kind: 'user', id: 'someone' } },
  ]) {
    expect(await call(worker, 'generative-ui_publish', { ...page('red'), ...place })).toMatchObject(
      { isError: true, structuredContent: { code: 'bound_input_conflict' } }
    );
  }
  expect(
    await call(worker, 'kernel_apps_create', { ...NOTES, workspaceId: `ws_${randomUUID()}` })
  ).toMatchObject({ isError: true, structuredContent: { code: 'bound_input_conflict' } });
  expect((await read('kernel.apps.list')).items).toEqual([]);
  const { items: threadItems } = await read('thread.items', { threadId: task.threadId });
  expect(threadItems.filter((item: { type: string }) => item.type === 'generative-ui')).toEqual([]);
});

it('A-PRT-73, A-PRT-74: waits for the approval of a person, and then runs exactly the call that they saw', async () => {
  const { core, worker, owner, task, workspaceId, read } = await runWorker(
    await restrictTool(seed, 'kernel_apps_create', 'require_approval', SERVER)
  );
  const held = await call(worker, 'kernel_apps_create', NOTES);
  const { requestId: approvalRequestId } = held.structuredContent;
  expect(held.structuredContent).toMatchObject({ status: 'pending-approval' });
  expect((await read('kernel.apps.list')).items).toEqual([]);
  const { threadId, turnId } = task;
  const requestId = randomUUID();
  ok(
    await core.call(
      'approval.respond',
      { workspaceId, threadId, turnId, approvalRequestId, requestId, decision: 'granted' },
      owner.session,
      requestId
    )
  );
  expect((await read('kernel.apps.list')).items).toMatchObject([
    { title: 'Notes', purpose: 'Keep notes.' },
  ]);
});

it('A-PRT-73: a call that its operation would refuse asks nobody for an approval', async () => {
  const { worker, read } = await runWorker(
    await restrictTool(seed, 'kernel_apps_create', 'require_approval', SERVER)
  );
  const place = { ...NOTES, requestId: randomUUID() };
  expect(await call(worker, 'kernel_apps_create', place)).toMatchObject({
    isError: true,
    structuredContent: { code: 'bound_input_conflict' },
  });
  expect(await call(worker, 'kernel_apps_create', { ...NOTES, collections: 3 })).toMatchObject({
    isError: true,
    structuredContent: { code: 'invalid_request' },
  });
  expect((await read('attention.list')).items).toEqual([]);
});

it('A-PRT-59, A-PRT-63: a person sees the effect of every request that waits, and can grant each', async () => {
  const { core, worker, owner, task, workspaceId, read } = await runWorker(
    await restrictTool(seed, 'kernel_apps_create', 'require_approval', SERVER)
  );
  const { threadId, turnId } = task;
  const waiting = new Map<string, string>();
  const bound = 16;
  // Together they are far longer than one answer of the dashboard may be without them.
  const purpose = 'Keep notes. '.repeat(300);
  for (let index = 0; index < bound; index++) {
    const title = `App ${index}`;
    const held = await call(worker, 'kernel_apps_create', { ...NOTES, title, purpose }, index);
    waiting.set(held.structuredContent.requestId, title);
  }
  expect(waiting.size).toBe(bound);
  expect(await call(worker, 'kernel_apps_create', NOTES, bound)).toMatchObject({ isError: true });

  const shown = async () =>
    (await read('thread.dashboard', { threadId })).pendingRequests.filter(
      ({ state }: { state: string }) => state === 'pending'
    ) as { requestId: string; approvalEffect: { status: string; detail: string } }[];
  const first = await shown();
  expect(first.map(({ requestId }) => requestId).sort()).toEqual([...waiting.keys()].sort());
  for (const { requestId, approvalEffect } of first) {
    expect(approvalEffect.status).toBe('available');
    expect(JSON.parse(approvalEffect.detail).arguments).toMatchObject({
      title: waiting.get(requestId),
      purpose,
    });
  }

  const respond = async (approvalRequestId: string, decision: string) => {
    const requestId = randomUUID();
    const input = { workspaceId, threadId, turnId, approvalRequestId, requestId, decision };
    ok(await core.call('approval.respond', input, owner.session, requestId));
  };
  const ids = [...waiting.keys()];
  // The oldest, and one in the middle. Neither needs a decision about another request first.
  await respond(ids[0]!, 'granted');
  await respond(ids[8]!, 'granted');
  const titles = (await read('kernel.apps.list')).items.map(
    ({ title }: { title: string }) => title
  );
  expect(titles.sort()).toEqual(['App 0', 'App 8']);
  // Requests that were decided take no place from those that still wait.
  for (const id of ids.slice(9)) await respond(id, 'denied');
  expect((await shown()).map(({ requestId }) => requestId).sort()).toEqual(ids.slice(1, 8).sort());
});
