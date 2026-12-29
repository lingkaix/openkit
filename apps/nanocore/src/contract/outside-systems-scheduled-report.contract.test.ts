// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  disposeCores,
  joinWorkspace,
  ok,
  readStandingConfig,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  scheduleWork,
  seedWorkers,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

const endpoint = 'https://reports.example.test';
const entryId = 'reports';
const catalogScope = { kind: 'server' };
const paginatedDeclaration = {
  kind: 'http-openapi',
  authentication: { kind: 'none' },
  connectionFields: [],
  actions: [
    {
      id: 'list_pages',
      effect: 'read',
      purpose:
        'Read one page of operational items. Pass nextCursor into page; stop when nextCursor is absent.',
      objectType: 'report_page',
      targets: ['page'],
      dataClass: 'workspace',
      openapi: {
        method: 'GET',
        path: '/reports/pages',
        parameters: [
          { name: 'page', in: 'query', required: true, schema: { type: 'string', maxLength: 16 } },
        ],
        response: {
          successStatus: [200],
          schema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                maxItems: 10,
                items: { type: 'string', maxLength: 64 },
              },
              nextCursor: { type: 'string', maxLength: 16 },
            },
            required: ['items'],
            additionalProperties: false,
          },
        },
      },
    },
  ],
};

const pageRequests: string[] = [];
const service = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const page = url.searchParams.get('page') ?? '';
  pageRequests.push(page);
  const payload =
    page === '1' ? { items: ['row-1', 'row-2'], nextCursor: '2' } : { items: ['row-3', 'row-4'] };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
});

function localReportsTransport() {
  const address = service.address();
  if (!address || typeof address === 'string')
    throw new Error('Local reports service did not start.');
  const source = `const fetchLocal=globalThis.fetch;
 globalThis.fetch=(input,init)=>{
  const url=new URL(input instanceof Request?input.url:input);
  if(url.origin===${JSON.stringify(endpoint)}){
   const request=new Request(input,init);
   if(request.redirect==='follow')throw new Error('The Gateway must not follow redirects.');
   const localRequest=new Request('http://127.0.0.1:${address.port}'+url.pathname+url.search,request);
   return fetchLocal(localRequest).then(response=>{
    if(response.redirected||response.url!==localRequest.url||response.status>=300&&response.status<400)throw new Error('Unexpected report redirect.');
    return new Response(response.body,{status:response.status,headers:response.headers});
   });
  }
  if(url.protocol==='http:'&&url.hostname==='127.0.0.1')return fetchLocal(input,init);
  throw new Error('Unexpected external destination in the synthetic reports fixture.');
 };`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

async function waitForScheduledRun(
  core: Awaited<ReturnType<typeof openWorkers>>['core'],
  workspaceId: string,
  session: Readonly<Record<string, string>>,
  automationId: string,
  threadId: string,
  seenTurnIds: ReadonlySet<string>
): Promise<WorkerTask> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { items } = ok(await core.call('automation.history', { automationId }, session));
    const match = items.find(
      (entry: { kind: string; record?: { state?: string; turnId?: string } }) =>
        entry.kind === 'occurrence' &&
        entry.record?.state === 'admission-accepted' &&
        entry.record.turnId &&
        !seenTurnIds.has(entry.record.turnId)
    );
    if (match?.record?.turnId) {
      return { workspaceId, threadId, turnId: match.record.turnId };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('Timed out waiting for scheduled run admission.');
}

async function openReportsFixture() {
  const { workspaceId, administrator } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, {
    env: { NODE_OPTIONS: localReportsTransport() },
  });
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'agent_codex_host',
  };
  const current = await readStandingConfig(core, administrator.session, agentKey);
  if (!current.currentRevisionId || !current.document) {
    throw new Error('Expected selected Server Agent configuration for agent_codex_host.');
  }
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    {
      ...current.document,
      connectors: [entryId],
      requiredFeatures: [
        ...(current.document.requiredFeatures ?? []),
        'openkit.agent-connectors.v1',
      ],
    },
    current,
    'Give the Worker Agent the reports connector.'
  );

  const connection = {
    kind: 'http-openapi',
    connectionId: 'reports-main',
    accountId: 'ops-reports',
    endpoint,
    connectionValues: {},
    audiences: { people: true, workers: true },
    workspaceIds: [workspaceId],
    grants: {},
  };
  const checked = ok(
    await core.call(
      'action.connector-check',
      { workspaceId, endpoint, entryId, declaration: paginatedDeclaration, connection },
      administrator.session
    )
  );
  const stageId = randomUUID();
  const staged = ok(
    await core.call(
      'administration.connector-stage',
      {
        catalogScope,
        entryId,
        requestId: stageId,
        declaration: paginatedDeclaration,
        expectedRevision: checked.catalogRevision,
        expectedPolicyWrites: checked.policyWrites,
        expectedProposalDigest: checked.proposalDigest,
        proposedEndpoint: endpoint,
      },
      administrator.session,
      stageId
    )
  );
  const rechecked = ok(
    await core.call(
      'action.connector-check',
      { workspaceId, endpoint, entryId, declaration: paginatedDeclaration, connection },
      administrator.session
    )
  );
  const selectId = randomUUID();
  ok(
    await core.call(
      'administration.connector-select',
      {
        catalogScope,
        entryId,
        requestId: selectId,
        versionDigest: staged.versionDigest,
        connection,
        expectedRevision: rechecked.catalogRevision,
        expectedPolicyWrites: rechecked.policyWrites,
        expectedProposalDigest: rechecked.proposalDigest,
        confirmedVersionHeaders: [],
      },
      administrator.session,
      selectId
    )
  );

  host.worker = (turn) => turn.start();
  const target = {
    key: { origin: 'connector', scope: catalogScope, entryId, actionId: 'list_pages' },
    bindingRevision: 1,
    version: staged.versionDigest,
  };
  return { core, host, target };
}

let seed: WorkerSeed;
let provider: ModelProvider;

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    service.once('error', reject);
    service.listen(0, '127.0.0.1', resolve);
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
}, 120_000);

afterAll(async () => {
  try {
    await disposeCores();
  } finally {
    service.closeAllConnections();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    await provider?.close();
  }
});

it('A-POL-39/104: two-page scheduled report delivers both pages in exact two calls for its starter', async () => {
  pageRequests.length = 0;
  const { workspaceId, owner } = seed.team;
  const { core, host, target } = await openReportsFixture();
  const seenTurnIds = new Set<string>();

  const schedule = await scheduleWork(
    core,
    workspaceId,
    owner,
    new Date(Date.now() + 800).toISOString()
  );
  const run1 = await waitForScheduledRun(
    core,
    workspaceId,
    owner.session,
    schedule.automationId,
    schedule.threadId,
    seenTurnIds
  );
  seenTurnIds.add(run1.turnId);
  const turn1 = await workerTurn(host, run1);
  accepted(await turn1.tools('openkit-generative'));
  const desc1 = JSON.parse(
    (await turn1.tool('openkit-generative', 'action_describe', target, 'owner-describe')).text
  ).result;
  expect(desc1.isError, JSON.stringify(desc1)).not.toBe(true);
  expect(desc1.structuredContent.authority.invalidatingFacts.responsibleUserId).toBe(owner.userId);
  const p1 = JSON.parse(
    (
      await turn1.tool(
        'openkit-generative',
        'action_read',
        { ...target, arguments: { page: '1' } },
        'owner-page1'
      )
    ).text
  ).result;
  expect(p1.isError).not.toBe(true);
  expect(p1.structuredContent.result).toEqual({ items: ['row-1', 'row-2'], nextCursor: '2' });
  const p2 = JSON.parse(
    (
      await turn1.tool(
        'openkit-generative',
        'action_read',
        { ...target, arguments: { page: '2' } },
        'owner-page2'
      )
    ).text
  ).result;
  expect(p2.isError).not.toBe(true);
  expect(p2.structuredContent.result).toEqual({ items: ['row-3', 'row-4'] });
  expect(pageRequests).toEqual(['1', '2']);
  accepted(await turn1.finish());
  await endOfTask(core, host, run1, owner);
}, 120_000);

it('A-POL-39/104: scheduled report for a non-owner member stops with no second contact when starter changes and original starter loses access', async () => {
  pageRequests.length = 0;
  const { workspaceId, owner, member, administrator } = seed.team;
  const { core, host, target } = await openReportsFixture();
  await joinWorkspace(core, workspaceId, owner, administrator);
  const seenTurnIds = new Set<string>();

  // Occurrence 1 starts for non-owner Workspace member and reads page 1.
  const schedule = await scheduleWork(
    core,
    workspaceId,
    member,
    new Date(Date.now() + 800).toISOString()
  );
  const run1 = await waitForScheduledRun(
    core,
    workspaceId,
    owner.session,
    schedule.automationId,
    schedule.threadId,
    seenTurnIds
  );
  seenTurnIds.add(run1.turnId);
  const turn1 = await workerTurn(host, run1);
  accepted(await turn1.tools('openkit-generative'));
  const desc1 = JSON.parse(
    (await turn1.tool('openkit-generative', 'action_describe', target, 'member-describe')).text
  ).result;
  expect(desc1.isError, JSON.stringify(desc1)).not.toBe(true);
  expect(desc1.structuredContent.authority.invalidatingFacts.responsibleUserId).toBe(member.userId);
  const run1Page1 = JSON.parse(
    (
      await turn1.tool(
        'openkit-generative',
        'action_read',
        { ...target, arguments: { page: '1' } },
        'member-page1'
      )
    ).text
  ).result;
  expect(run1Page1.isError).not.toBe(true);
  expect(pageRequests).toEqual(['1']);

  // Change future starter to administrator and remove member from Workspace while Occurrence 1 is running.
  const pauseId = randomUUID();
  const paused = ok(
    await core.call(
      'automation.update',
      { automationId: schedule.automationId, expectedRevision: 2, status: 'paused' },
      administrator.session,
      pauseId
    )
  );
  const resumeId = randomUUID();
  const resumed = ok(
    await core.call(
      'automation.update',
      {
        automationId: schedule.automationId,
        expectedRevision: paused.revision,
        status: 'active',
        scheduledAt: new Date(Date.now() + 2_500).toISOString(),
      },
      administrator.session,
      resumeId
    )
  );
  expect(resumed.runsForUserId).toBe(administrator.userId);
  const memberList = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
  const memberEntry = memberList.items.find(
    (entry: { userId: string; revision: number }) => entry.userId === member.userId
  );
  expect(memberEntry).toBeTruthy();
  const removeId = randomUUID();
  ok(
    await core.call(
      'workspace.member-remove',
      {
        workspaceId,
        targetUserId: member.userId,
        expectedRevision: memberEntry.revision,
        requestId: removeId,
      },
      owner.session,
      removeId
    )
  );

  // Page 2 must be refused with 0 second contact because Occurrence 1 stays bound to member.
  const deniedPage2 = await turn1.tool(
    'openkit-generative',
    'action_read',
    { ...target, arguments: { page: '2' } },
    'member-page2'
  );
  expect(deniedPage2.status).toBe(403);
  expect(JSON.parse(deniedPage2.text)).toEqual({
    code: 'workspace_access_denied',
    message: 'Workspace access denied.',
  });
  expect(pageRequests).toEqual(['1']);
  await turn1.finish();
  await endOfTask(core, host, run1, owner);

  // Occurrence 2 runs for the new starter (administrator) and reads page 1 cleanly.
  const run2 = await waitForScheduledRun(
    core,
    workspaceId,
    administrator.session,
    schedule.automationId,
    schedule.threadId,
    seenTurnIds
  );
  seenTurnIds.add(run2.turnId);
  const turn2 = await workerTurn(host, run2);
  accepted(await turn2.tools('openkit-generative'));
  const desc2 = JSON.parse(
    (await turn2.tool('openkit-generative', 'action_describe', target, 'admin-next-describe')).text
  ).result;
  expect(desc2.isError, JSON.stringify(desc2)).not.toBe(true);
  expect(desc2.structuredContent.authority.invalidatingFacts.responsibleUserId).toBe(
    administrator.userId
  );
  const run2Page1 = JSON.parse(
    (
      await turn2.tool(
        'openkit-generative',
        'action_read',
        { ...target, arguments: { page: '1' } },
        'admin-next-page1'
      )
    ).text
  ).result;
  expect(run2Page1.isError).not.toBe(true);
  expect(pageRequests).toEqual(['1', '1']);
  accepted(await turn2.finish());
  await endOfTask(core, host, run2, administrator);
}, 180_000);
