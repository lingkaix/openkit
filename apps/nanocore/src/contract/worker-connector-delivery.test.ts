// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
  removeMember,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  endOfTask,
  eventually,
  firstRun,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';
import { invalidateSession } from '../vault/vault-storage.js';

const endpoint = 'https://orders.example.test';
const entryId = 'orders';
const catalogScope = { kind: 'server' };
const publicOrders = {
  kind: 'http-openapi',
  authentication: { kind: 'none' },
  connectionFields: [],
  actions: ['read', 'write'].map((effect) => ({
    id: effect === 'read' ? 'lookup' : 'submit',
    effect,
    purpose: 'Check one order.',
    objectType: 'order',
    targets: ['orderId'],
    dataClass: 'workspace',
    openapi: {
      method: effect === 'read' ? 'GET' : 'POST',
      path: '/orders/{orderId}',
      parameters: [
        { name: 'orderId', in: 'path', required: true, schema: { type: 'string', maxLength: 20 } },
        { name: 'edition', in: 'query', required: true, schema: { const: 'one' } },
      ],
      ...(effect === 'write'
        ? {
            requestBody: {
              contentType: 'application/json',
              schema: {
                type: 'object',
                properties: { title: { type: 'string', maxLength: 60 } },
                required: ['title'],
              },
            },
          }
        : {}),
      response: {
        successStatus: [200],
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    },
  })),
};
const title = 'synthetic-payload-must-not-be-in-audit';
const calls: { method: string | undefined; route: boolean; body: boolean }[] = [];
let holdPost: Promise<void> | undefined;
const service = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  calls.push({
    method: req.method,
    route: req.url === '/orders/42?edition=one',
    body: req.method === 'POST' ? body === JSON.stringify({ title }) : body === '',
  });
  if (req.method === 'POST') await holdPost;
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
});

/** As in fresh-server-defaults, replace only the synthetic transport in this Core child. */
function localOrders() {
  const address = service.address();
  if (!address || typeof address === 'string')
    throw new Error('Local orders service did not start.');
  const source = `const fetchLocal=globalThis.fetch;
 globalThis.fetch=(input,init)=>{
  const url=new URL(input instanceof Request?input.url:input);
  if(url.origin===${JSON.stringify(endpoint)}){
   const request=new Request(input,init);
   if(request.redirect==='follow')throw new Error('The Gateway must not follow redirects.');
   const localRequest=new Request('http://127.0.0.1:${address.port}'+url.pathname+url.search,request);
   return fetchLocal(localRequest).then(response=>{
    if(response.redirected||response.url!==localRequest.url||response.status>=300&&response.status<400)throw new Error('Unexpected order redirect.');
    return new Response(response.body,{status:response.status,headers:response.headers});
   });
  }
  if(url.protocol==='http:'&&url.hostname==='127.0.0.1')return fetchLocal(input,init);
  throw new Error('Unexpected external destination in the synthetic order fixture.');
 };`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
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
  const { workspaceId, administrator, owner, dataRoot } = seed.team;
  const anchor = {
    kind: 'workspace' as const,
    owner: { kind: 'workspace' as const, workspaceId },
    id: workspaceId,
  };
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'ask-before-read',
      effect: 'require_approval',
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['action.read'],
        resources: [{ kind: 'container', container: anchor }],
      },
      lifetime: { anchor },
    },
  ]);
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

async function launch(
  mode: 'ordinary' | 'protected' | 'scheduled' | 'direct' = 'ordinary',
  starter = seed.team.owner
) {
  const secure = mode === 'protected';
  const authentication = secure
    ? { kind: 'header', headerName: 'Authorization', scheme: 'bearer' }
    : publicOrders.authentication;
  const declaration = { ...publicOrders, authentication };
  const { workspaceId, administrator, owner } = seed.team;
  const { core, host } = await openWorkers(
    seed,
    async (root) => {
      if (mode === 'direct') await arrangePolicy(root, administrator.userId, []);
    },
    { env: { NODE_OPTIONS: localOrders() } }
  );
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
  if (!currentAgent.currentRevisionId || !currentAgent.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  const agentId: string | undefined = currentAgent.document.id ?? WORKER_AGENT;
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    {
      ...currentAgent.document,
      connectors: [entryId],
      requiredFeatures: [
        ...new Set([
          ...(currentAgent.document.requiredFeatures ?? []),
          'openkit.agent-connectors.v1',
        ]),
      ],
    },
    currentAgent,
    'Bind orders connector to Worker Agent.'
  );
  const binding = {
    kind: 'http-openapi',
    connectionId: 'orders',
    accountId: 'original',
    endpoint,
    connectionValues: {},
    audiences: { people: true, workers: true },
    workspaceIds: [workspaceId],
  };
  const grants: Record<string, { secret: string }> = {};
  const connection = { ...binding, grants };
  const check = async (accountId: string) =>
    ok(
      await core.call(
        'action.connector-check',
        { workspaceId, endpoint, entryId, declaration, connection: { ...connection, accountId } },
        administrator.session
      )
    );
  const reviewed = await check(connection.accountId);
  const requestId = randomUUID();
  const { versionDigest: version } = ok(
    await core.call(
      'administration.connector-stage',
      {
        catalogScope,
        entryId,
        requestId,
        declaration,
        expectedRevision: reviewed.catalogRevision,
        expectedPolicyWrites: reviewed.policyWrites,
        expectedProposalDigest: reviewed.proposalDigest,
        proposedEndpoint: endpoint,
      },
      administrator.session,
      requestId
    )
  );
  const provision = async () => {
    const operator = await openOperator(core, administrator);
    const requestId = randomUUID();
    const secret = { material: randomUUID(), destinations: [endpoint], requestId };
    let reviewed: { currentVersion: number } | undefined;
    const grantFor = (audience: string, expectedVersion: number) => {
      const requestId = randomUUID();
      const grant = {
        referenceId,
        requestId,
        connectorTarget: {
          entryId,
          versionDigest: version,
          slot: 'secret',
          expectedVersion,
          authentication,
          audience,
          connection: connectionTarget,
        },
      };
      return async () =>
        ok(await core.call('vault.server-mcp-grant-create', grant, operator, requestId)).grantId;
    };
    const store = async () =>
      ok(await core.call('vault.server-mcp-secret-create', secret, operator, requestId))
        .referenceId;
    const referenceId = await store();
    const replaySecret = async () => {
      expect((await store()) === referenceId).toBe(true);
    };
    const repeatGrants: (() => Promise<void>)[] = [];
    const { audiences, ...connectionTarget } = binding;
    for (const audience of Object.keys(audiences)) {
      if (!reviewed) {
        const { items } = ok(await core.call('vault.server-mcp-reference-list', {}, operator));
        reviewed = items.find((item: { referenceId: string }) => item.referenceId === referenceId);
        if (!reviewed) throw new Error('Missing connector reference.');
      }
      const issue = grantFor(audience, reviewed.currentVersion);
      const id = await issue();
      repeatGrants.push(async () => {
        expect((await issue()) === id).toBe(true);
      });
      connection.grants[audience] = { secret: id };
    }
    return {
      replaySecret,
      replayGrants: async () => {
        for (const repeat of repeatGrants) await repeat();
      },
      rotate: async () => {
        if (!reviewed) throw new Error('Expected a reviewed connector reference.');
        const rotated = ok(
          await core.call(
            'vault.server-mcp-secret-rotate',
            { referenceId, expectedVersion: reviewed.currentVersion, material: randomUUID() },
            operator
          )
        );
        expect(rotated.referenceId).toBe(referenceId);
        expect(rotated.currentVersion).toBeGreaterThan(reviewed.currentVersion);
        return async () => {
          for (const audience of Object.keys(audiences)) {
            const id = await grantFor(audience, rotated.currentVersion)();
            expect(id).not.toBe(connection.grants[audience]!.secret);
            connection.grants[audience] = { secret: id };
          }
          await select(binding.accountId);
        };
      },
      revoke: async () =>
        ok(
          await core.call(
            'vault.server-mcp-grant-revoke',
            { grantId: connection.grants.workers!.secret },
            operator
          )
        ),
    };
  };
  const credential = secure ? await provision() : undefined;
  const select = async (accountId: string) => {
    const review = await check(accountId);
    const requestId = randomUUID();
    ok(
      await core.call(
        'administration.connector-select',
        {
          catalogScope,
          entryId,
          requestId,
          versionDigest: version,
          connection: { ...connection, accountId },
          expectedRevision: review.catalogRevision,
          expectedPolicyWrites: review.policyWrites,
          expectedProposalDigest: review.proposalDigest,
          confirmedVersionHeaders: [],
        },
        administrator.session,
        requestId
      )
    );
  };
  await select(connection.accountId);
  host.worker = (turn) => turn.start();
  const task =
    mode === 'scheduled'
      ? await firstRun(
          core,
          workspaceId,
          starter,
          await scheduleWork(core, workspaceId, starter, new Date(Date.now() + 1000).toISOString())
        )
      : await startTask(core, workspaceId, starter);
  const turn = await workerTurn(host, task);
  const server = 'openkit-generative';
  accepted(await turn.tools(server));
  const target = (actionId: string) => ({
    key: { origin: 'connector', scope: catalogScope, entryId, actionId },
    bindingRevision: 1,
    version,
  });
  const invoke = async (name: string, args: Record<string, unknown>, id: string) => {
    const reply = await turn.tool(server, name, args, id);
    accepted(reply);
    return JSON.parse(reply.text).result;
  };
  const asks = async () => {
    const { items } = ok(
      await core.call('thread.items', { workspaceId, threadId: task.threadId }, owner.session)
    );
    return items
      .filter(({ type }: { type: string }) => type === 'approval-request')
      .map(({ approvalRequestId }: { approvalRequestId: string }) => approvalRequestId) as string[];
  };
  const ask = async (action: 'submit' | 'lookup', id: string) => {
    const before = await asks();
    const write = action === 'submit';
    await invoke(
      write ? 'action_call' : 'action_read',
      { ...target(action), arguments: { orderId: '42', ...(write ? { title } : {}) } },
      id
    );
    const ids = (await asks()).filter((value) => !before.includes(value));
    expect(ids).toHaveLength(1);
    return ids[0]!;
  };
  const decide = (
    approvalRequestId: string,
    decision: 'granted' | 'denied',
    requestId: string = randomUUID()
  ) =>
    core.call(
      'approval.respond',
      { ...task, approvalRequestId, decision, requestId },
      owner.session,
      requestId
    );
  const finish = async (end?: Record<string, string>) => {
    accepted(await turn.finish(end));
    await endOfTask(core, host, task, owner);
  };
  const freshDescription = async () => {
    const fresh = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, fresh);
    try {
      accepted(await worker.tools(server));
      const reply = await worker.tool(
        server,
        'action_describe',
        {
          ...target('submit'),
          bindingRevision: 2,
        },
        randomUUID()
      );
      accepted(reply);
      return JSON.parse(reply.text).result;
    } finally {
      accepted(await worker.finish());
      await endOfTask(core, host, fresh, owner);
    }
  };
  const checkCurrent = async (usable: boolean) => {
    const input = { workspaceId, agentId };
    expect(
      ok(await core.call('administration.connector-worker-check', input, administrator.session))
    ).toEqual({
      ...input,
      selections: [{ entryId, usable }],
    });
  };
  return {
    ask,
    decide,
    finish,
    select,
    target,
    invoke,
    core,
    asks,
    credential,
    freshDescription,
    checkCurrent,
    turn,
    task,
    host,
  };
}

it('A-PRT-58–61: Worker consent sends one read while running and one write after completion; refusal and retries send nothing', async () => {
  const from = calls.length;
  const { ask, decide, finish, core } = await launch();
  const read = await ask('lookup', 'read');
  const denied = await ask('submit', 'refused');
  ok(await decide(denied, 'denied'));
  expect(calls).toHaveLength(from);
  const grant = async (id: string) => {
    const requestId = randomUUID();
    ok(await decide(id, 'granted', requestId));
    ok(await decide(id, 'granted', requestId));
  };
  await grant(read);
  expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
  const write = await ask('submit', 'write');
  await finish();
  await grant(write);
  expect(calls.slice(from)).toEqual([
    { method: 'GET', route: true, body: true },
    { method: 'POST', route: true, body: true },
  ]);
  const { administrator, workspaceId, outsider } = seed.team;
  const usage = ok(await core.call('usage.read', { workspaceId }, administrator.session));
  const delivered = usage.capabilityCalls.filter(
    ({ operation }: { operation: string }) =>
      operation === 'action.read' || operation === 'action.call'
  );
  expect(
    delivered
      .map(({ operation, status }: { operation: string; status: string }) => [operation, status])
      .sort()
  ).toEqual([
    ['action.call', 'succeeded'],
    ['action.read', 'succeeded'],
  ]);
  const events = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 200 }, administrator.session)
  );
  expect((await core.call('audit.workspace-list', { workspaceId }, outsider.session)).status).toBe(
    403
  );
  expect(events.auditEvents).toContainEqual(
    expect.objectContaining({
      action: 'capability.admit',
      actor: expect.objectContaining({ kind: 'agent' }),
    })
  );
  for (const [approvalRequestId, operation] of [
    [read, 'action.read'],
    [write, 'action.call'],
  ] as const) {
    const selected = events.actionLinks.filter(
      (link: import('@openkit/app-api-schemas').ActionLink) =>
        link.gate?.approvalRequestId === approvalRequestId &&
        link.call?.admitEventId === link.eventId
    );
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      operation,
      actor: { kind: 'agent' },
      requestId: approvalRequestId.slice('ap_cap_'.length),
      gate: {
        resolution: 'granted',
        disposition: 'approved-executed',
        answer: { actor: { kind: 'user' } },
      },
      call: { status: 'succeeded', finishEventId: expect.any(String) },
    });
    expect(selected[0]).not.toHaveProperty('incomplete');
    const actual = delivered.find((call: { operation: string }) => call.operation === operation);
    expect(selected[0].call.capabilityCallId).toBe(actual.id);
    expect(selected[0].turnId).toBe(actual.turnId);
    expect(selected[0].threadId).toBe(actual.threadId);
    expect(selected[0].pin.key.actionId).toBe(operation === 'action.call' ? 'submit' : 'lookup');
    const single = ok(
      await core.call(
        'audit.workspace-list',
        {
          workspaceId,
          capabilityCallId: actual.id,
          limit: 1,
        },
        administrator.session
      )
    );
    expect(single.auditEvents).toHaveLength(1);
    const event = single.auditEvents[0];
    expect(event.capabilityCallId).toBe(actual.id);
    expect([selected[0].call.admitEventId, selected[0].call.finishEventId]).toContain(event.id);
    expect(single.actionLinks).toEqual([{ ...selected[0], eventId: event.id }]);
  }
  const refusal = events.actionLinks.find(
    (link: import('@openkit/app-api-schemas').ActionLink) => link.gate?.approvalRequestId === denied
  );
  expect(refusal).toMatchObject({ gate: { resolution: 'denied' } });
  expect(refusal).not.toHaveProperty('call');
  expect(JSON.stringify([events, usage]).includes(title)).toBe(false);
}, 120_000);

it('A-POL-104, A-PRT-58: the signed-in person can recover an approved call and its redacted history, not repeat it', async () => {
  const { core, finish, target } = await launch();
  await finish();
  const { owner, administrator, workspaceId, outsider } = seed.team;
  const from = calls.length;
  for (const action of ['lookup', 'submit']) {
    const write = action === 'submit';
    const requestId = randomUUID();
    const operation = write ? 'action.call' : 'action.read';
    const input = {
      workspaceId,
      requestId,
      ...target(action),
      arguments: { orderId: '42', ...(write ? { title } : {}) },
    };
    const invoke = () => core.call(operation, input, owner.session, requestId);
    const reply = await invoke();
    expect(reply.body.code).toBe('approval_required');
    const { threadId, turnId, approvalRequestId } = reply.body.details;
    const decision = randomUUID();
    const respond = () =>
      core.call(
        'approval.respond',
        {
          threadId,
          turnId,
          workspaceId,
          approvalRequestId,
          decision: 'granted',
          requestId: decision,
        },
        owner.session,
        decision
      );
    ok(await respond());
    ok(await respond());
    expect(ok(await invoke())).toMatchObject({ result: { ok: true } });
    expect(ok(await invoke())).toMatchObject({ result: { ok: true } });
    const report = ok(
      await core.call('audit.workspace-list', { workspaceId, limit: 200 }, administrator.session)
    );
    const belongs = report.auditEvents.filter(
      (event: { action: string; threadId: string; turnId: string; requestId: string }) =>
        event.action === 'turn.start' &&
        event.threadId === threadId &&
        event.turnId === turnId &&
        event.requestId === requestId
    );
    expect(belongs.length).toBe(1);
    expect(belongs[0].actor).toMatchObject({ kind: 'user', id: owner.userId });
    expect(JSON.stringify(report).includes(title)).toBe(false);
    expect(
      (await core.call('audit.workspace-list', { workspaceId }, outsider.session)).status
    ).toBe(403);
  }
  expect(calls.slice(from)).toEqual([
    { method: 'GET', route: true, body: true },
    { method: 'POST', route: true, body: true },
  ]);
}, 120_000);

it('A-POL-104: a changed binding neither executes waiting consent nor unlocks a new version for the accepted Worker', async () => {
  const from = calls.length;
  const { ask, decide, select, target, invoke, finish, asks } = await launch();
  const write = await ask('submit', 'old-binding');
  await select('other');
  const refused = await decide(write, 'granted');
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('approval_preview_unavailable');
  expect(await asks()).toEqual([write]);
  expect(calls).toHaveLength(from);
  for (const bindingRevision of [1, 2]) {
    const input = { ...target('submit'), bindingRevision };
    expect((await invoke('action_describe', input, `describe-${bindingRevision}`)).isError).toBe(
      true
    );
    expect(
      (
        await invoke(
          'action_call',
          { ...input, arguments: { orderId: '42', title } },
          `retry-${bindingRevision}`
        )
      ).isError
    ).toBe(true);
  }
  expect(await asks()).toEqual([write]);
  await finish();
  expect(calls).toHaveLength(from);
}, 120_000);

it('A-PRT-58, A-EVD-7: a direct Worker read has one original Tool and no consent', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, invoke, target, finish, asks } = await launch('direct');
  const from = calls.length;
  await invoke('action_read', { ...target('lookup'), arguments: { orderId: '42' } }, 'direct-read');
  expect(await asks()).toEqual([]);
  await finish();
  const usage = ok(await core.call('usage.read', { workspaceId }, seed.team.administrator.session));
  const tools = usage.capabilityCalls.filter(
    (call: { capabilityId: string }) => call.capabilityId === 'mcp.openkit-generative.action_read'
  );
  expect(tools).toHaveLength(1);
  const page = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 200 }, owner.session)
  );
  const links = page.actionLinks.filter(
    (link: import('@openkit/app-api-schemas').ActionLink) => link.operation === 'action.read'
  );
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link).toMatchObject({
      requestId: tools[0].id.slice('cap_'.length),
      representedPerson: owner.userId,
      threadId: tools[0].threadId,
      turnId: tools[0].turnId,
      call: { status: 'succeeded' },
    });
    expect(link).not.toHaveProperty('gate');
    expect(link).not.toHaveProperty('pin');
  }
  expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
}, 120_000);

it('A-POL-65/104: a scheduled Worker reads for a non-owner member only while membership is current', async () => {
  const { workspaceId, member, owner } = seed.team;
  const { core, invoke, target, turn, task, host } = await launch('scheduled', member);
  const from = calls.length;
  const input = { ...target('lookup'), arguments: { orderId: '42' } };
  const result = await invoke('action_read', input, 'member-read');
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined();
  expect(result.structuredContent.result).toEqual({ ok: true });
  expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
  const description = await invoke('action_describe', target('lookup'), 'member-lookup');
  expect(description.structuredContent.authority.invalidatingFacts.responsibleUserId).toBe(
    member.userId
  );
  await removeMember(core, workspaceId, owner, member);
  const denied = await turn.tool('openkit-generative', 'action_read', input, 'removed-member-read');
  expect(denied.status).toBe(403);
  expect(JSON.parse(denied.text)).toEqual({
    code: 'workspace_access_denied',
    message: 'Workspace access denied.',
  });
  await turn.finish();
  expect((await endOfTask(core, host, task, owner)).completedAt).not.toBeNull();
  expect(calls).toHaveLength(from + 1);
}, 120_000);

it('A-POL-39/104: scheduled work uses its fixed starter for all four Action operations', async () => {
  const { owner } = seed.team;
  const { ask, decide, finish, invoke, target } = await launch('scheduled');
  const from = calls.length;
  const search = await invoke('action_search', { query: '', limit: 50 }, 'scheduled-search');
  expect(
    search.structuredContent.items.filter(
      (item: { key: { entryId: string } }) => item.key.entryId === entryId
    )
  ).toHaveLength(2);
  const description = await invoke('action_describe', target('lookup'), 'scheduled-lookup');
  expect(description.structuredContent.authority.invalidatingFacts.responsibleUserId).toBe(
    owner.userId
  );
  const read = await ask('lookup', 'scheduled-read');
  ok(await decide(read, 'granted'));
  const write = await ask('submit', 'scheduled-write');
  ok(await decide(write, 'denied'));
  await finish();
  expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
}, 120_000);

for (const change of ['rotate', 'revoke'] as const) {
  it(`A-POL-104, A-VLT-13: ${change} invalidates a waiting Worker write before transport`, async () => {
    const from = calls.length;
    const {
      ask,
      asks,
      decide,
      finish,
      credential,
      invoke,
      target,
      core,
      freshDescription,
      checkCurrent,
    } = await launch('protected');
    await checkCurrent(true);
    if (!credential) throw new Error('Expected an issued connector grant.');
    const describe = (bindingRevision: number) =>
      invoke('action_describe', { ...target('submit'), bindingRevision }, randomUUID());
    const before = (await describe(1)).structuredContent.authority.invalidatingFacts.connectionId;
    expect(typeof before).toBe('string');
    const waiting = await ask('submit', 'write');
    const blocked = async (bindingRevision: number) => {
      const reply = await describe(bindingRevision);
      expect(reply.isError).toBe(true);
      expect(reply.structuredContent?.authority?.invalidatingFacts?.connectionId).toBeUndefined();
    };
    const refuseGrant = async () => {
      const refused = await decide(waiting, 'granted');
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('approval_preview_unavailable');
      expect(await asks()).toEqual([waiting]);
      expect(calls).toHaveLength(from);
    };
    if (change === 'rotate') {
      const reselect = await credential.rotate();
      await checkCurrent(false);
      await blocked(1);
      await refuseGrant();
      await reselect();
      await checkCurrent(true);
      await blocked(1);
      await blocked(2);
      await refuseGrant();
    } else {
      await credential.revoke();
      await checkCurrent(false);
      await blocked(1);
      await refuseGrant();
    }
    await finish();
    if (change === 'rotate') {
      const fresh = await freshDescription();
      expect(fresh.isError).not.toBe(true);
      const after = fresh.structuredContent.authority.invalidatingFacts.connectionId;
      expect(typeof after).toBe('string');
      expect(after !== before).toBe(true);
    }
    expect(calls).toHaveLength(from);
    const { workspaceId, administrator } = seed.team;
    const usage = ok(await core.call('usage.read', { workspaceId }, administrator.session));
    expect(
      usage.capabilityCalls.some(
        ({ operation }: { operation: string }) => operation === 'action.call'
      )
    ).toBe(false);
  }, 120_000);
}

for (const replay of ['replaySecret', 'replayGrants'] as const) {
  it(`A-PRT-104/105: ${replay} returns the original identities after a lost activation reply`, async () => {
    const from = calls.length;
    const { credential, finish } = await launch('protected');
    await finish();
    if (!credential) throw new Error('Expected an issued connector grant.');
    await credential[replay]();
    expect(calls).toHaveLength(from);
  }, 120_000);
}

for (const end of [CANCELLED, { status: 'failed', stopReason: 'model_error' }]) {
  it(`A-PRT-60: a ${end.status} Turn ends both pending Actions without contact`, async () => {
    const from = calls.length;
    const { ask, decide, finish } = await launch();
    const read = await ask('lookup', 'read');
    const write = await ask('submit', 'write');
    await finish(end);
    for (const id of [read, write]) expect((await decide(id, 'granted')).status).toBe(409);
    expect(calls).toHaveLength(from);
  }, 120_000);
}

async function endDeliveredSession(core: Awaited<ReturnType<typeof launch>>['core']) {
  const uses = ok(await core.call('vault.server-use-list', {}, seed.team.administrator.session))
    .vaultUseRecords as Array<{
    grantId: string | null;
    capabilityCallId: string | null;
    materialVersion: number | null;
    useId: string;
    vaultReferenceId: string;
    deliveredAt?: string | null;
    outcome: string;
  }>;
  const delivered = uses.find(
    (record) =>
      record.grantId != null &&
      record.outcome === 'succeeded' &&
      record.deliveredAt != null &&
      record.capabilityCallId != null
  );
  expect(delivered).toBeDefined();
  expect(
    await invalidateSession(core.dataRoot, {
      owner: { ownerScope: 'server' },
      referenceId: delivered!.vaultReferenceId,
      materialVersion: delivered!.materialVersion!,
      grantId: delivered!.grantId!,
      capabilityCallId: delivered!.capabilityCallId!,
      useId: delivered!.useId,
    })
  ).toBe('ended');
}

const loginStop = { status: 'login-required', outcome: 'failed', renewer: null };

it('stops a lapsed Worker read and write without asking for approval or contacting the server', async () => {
  const from = calls.length;
  const { core, target, asks, finish, ask, decide, invoke } = await launch('protected');
  const read = await ask('lookup', 'before-lapse');
  ok(await decide(read, 'granted'));
  expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
  await endDeliveredSession(core);
  for (const action of ['lookup', 'submit'] as const) {
    const write = action === 'submit';
    const reply = await invoke(
      write ? 'action_call' : 'action_read',
      { ...target(action), arguments: { orderId: '42', ...(write ? { title } : {}) } },
      `after-lapse-${action}`
    );
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent).toEqual(loginStop);
    expect(reply.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    expect(JSON.parse(reply.content[0].text)).toEqual(loginStop);
    expect(await asks()).toEqual([read]);
    expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
  }
  await finish();
}, 120_000);

it('keeps a waiting write unapproved when login ends before the decision', async () => {
  const from = calls.length;
  const { core, ask, decide, finish, asks } = await launch('protected');
  const read = await ask('lookup', 'before-lapse');
  ok(await decide(read, 'granted'));
  const write = await ask('submit', 'waiting');
  await finish();
  await endDeliveredSession(core);
  const refused = await decide(write, 'granted');
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('approval_preview_unavailable');
  expect(JSON.stringify(refused.body).includes('login-required')).toBe(false);
  expect(await asks()).toEqual([read, write]);
  expect(calls.slice(from)).toEqual([{ method: 'GET', route: true, body: true }]);
}, 120_000);

it('delivers an uncertain login stop to the next Worker Turn after the approved write reached the server', async () => {
  const from = calls.length;
  const { core, host, task, ask, decide, finish, asks, credential, checkCurrent } =
    await launch('protected');
  const read = await ask('lookup', 'before-lapse');
  ok(await decide(read, 'granted'));
  const write = await ask('submit', 'waiting');
  const release = Promise.withResolvers<void>();
  holdPost = release.promise;
  const requestId = randomUUID();
  const decision = decide(write, 'granted', requestId);
  try {
    await expect.poll(() => calls.at(from + 1)?.method, { timeout: 10_000 }).toBe('POST');
    await endDeliveredSession(core);
  } finally {
    holdPost = undefined;
    release.resolve();
    ok(await decision);
  }
  ok(await decide(write, 'granted', requestId));
  // The next Turn needs a usable selection. Restore it only after the decision is final.
  await checkCurrent(false);
  const reselect = await credential!.rotate();
  await reselect();
  await checkCurrent(true);
  await finish();
  const next = await eventually(
    'the approved write outcome',
    async () =>
      host.turns.find(
        ({ lineage, input }) =>
          lineage.threadId === task.threadId &&
          lineage.turnId !== task.turnId &&
          input.includes(write)
      ),
    host
  );
  const outcome = next.input
    .split('\n')
    .find((line) => line.startsWith('[') && line.includes(write));
  expect(outcome).toBeDefined();
  const delivered = JSON.parse(outcome!).find(
    (item: { requestId: string }) => item.requestId === write
  );
  expect(delivered?.call).toEqual({
    disposition: 'outcome-unknown',
    reason: 'outcome_unknown',
    result: { status: 'login-required', outcome: 'unknown', renewer: null },
  });
  expect(await asks()).toEqual([read, write]);
  expect(calls.slice(from)).toEqual([
    { method: 'GET', route: true, body: true },
    { method: 'POST', route: true, body: true },
  ]);
  accepted(await next.consume(next.input));
  accepted(await next.finish());
}, 120_000);

it('refuses a revoked Worker credential before Tool contact and keeps a later authorized read distinct', async () => {
  const from = calls.length;
  const { invoke, target, credential, finish, asks } = await launch('protected');
  await credential!.revoke();
  const refused = await invoke(
    'action_read',
    { ...target('lookup'), arguments: { orderId: '42' } },
    'revoked-read'
  );
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused)).not.toContain('login-required');
  expect(await asks()).toEqual([]);
  expect(calls.slice(from)).toEqual([]);
  await finish();
  const laterFrom = calls.length;
  const later = await launch('protected');
  const laterRead = await later.ask('lookup', 'later-authorized-read');
  ok(await later.decide(laterRead, 'granted'));
  expect(calls.slice(laterFrom)).toEqual([{ method: 'GET', route: true, body: true }]);
  await later.finish();
}, 120_000);
