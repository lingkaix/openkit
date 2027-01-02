// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  ChatModeOutcomeSchema,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  operationMcpEligible,
  operationToolName,
} from '@openkit/app-api-schemas';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  closeAgents,
  connectAgent,
  type Issue,
  issueToken,
  parsed,
} from '../test-support/outside-agent.js';
import { contentDigest, page } from '../test-support/workspace-content.js';
import { importSkill, skillOperator } from '../test-support/workspace-skills.js';
import { coreDbPath } from './fs-layout.js';
import { APPROVED_STORAGE_REFUSALS } from './storage-refusals.js';

/*
 * A person connects an agent of their own to `/mcp` with a Token. Every case runs a real Core and the
 * client of the MCP SDK, as that agent does.
 */

const definitions: Readonly<Record<string, OperationDefinition>> = OPERATION_DEFINITIONS;

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
/** The deployment that every case uses which leaves its people and its settings as they are. */
let shared: Core;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  shared = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

const connect = connectAgent;
/** The administrator issues a Token for the member. */
const issue = (core: Core, input: Issue) =>
  issueToken(core, team.administrator, team.member, input);

const post = (core: Core, token: string | null, init: RequestInit = {}) =>
  core.request('/mcp', {
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    ...init,
  });

const threadNames = async (core: Core, person: Person) =>
  ok(await core.call('thread.list', { workspaceId: team.workspaceId }, person.session)).items.map(
    ({ name }: { name: string }) => name
  ) as string[];

const own = () => ({ scope: 'workspace', workspaceIds: [team.workspaceId] });

describe('an outside agent of a person', () => {
  it.each(['auto', 'legacy'] as const)(
    'connects, finds an operation and works with it (%s protocol)',
    async (mode) => {
      const { token } = await issue(shared, own());
      const agent = await connect(shared, token, mode);
      const instructions = agent.client.getInstructions() ?? '';
      expect(instructions).toMatch(/Skills/);
      expect(instructions).toContain('openkit_guide');
      expect(instructions).toContain('knowledge.ask');
      expect(instructions).toContain('visible to the team');
      expect(instructions).toContain('read-only connection cannot record');
      expect(instructions.length).toBeLessThan(700);
      const { tools } = await agent.client.listTools();
      expect(tools.map(({ name }) => name)).toEqual([
        'openkit_search',
        'openkit_describe',
        'openkit_guide',
        'openkit_read',
        'openkit_call',
        ...Object.entries(definitions)
          .filter(([, { remoteMcp }]) => remoteMcp === 'native')
          .map(([id]) => operationToolName(id)),
      ]);
      const guideText = (await agent.use('openkit_guide')).texts[0] ?? '';
      expect(guideText).toContain('task_start');
      expect(guideText).toContain('Answer from team Knowledge');
      expect(guideText).toContain('Find recorded work in a later session');

      const { workspaceId } = team;
      const { answer: listed } = await agent.use('workspace_list');
      expect(listed.items.map((item: { workspace: { id: string } }) => item.workspace.id)).toEqual([
        workspaceId,
      ]);
      const requestId = randomUUID();
      const name = `Opened over ${mode}`;
      const input = { workspaceId, name, visibility: 'workspace', requestId };
      const { answer: thread } = await agent.call('thread.create', input);
      // The same request again opens nothing.
      expect((await agent.call('thread.create', input)).answer).toEqual(thread);
      expect((await threadNames(shared, team.owner)).filter((known) => known === name)).toEqual([
        name,
      ]);

      const { answer: found } = await agent.use('openkit_search', { query: 'thread.dashboard' });
      expect(found.items[0]).toMatchObject({ id: 'thread.dashboard', mutating: false });
      expect(found.items[0].inputContract.required).toEqual(['workspaceId', 'threadId']);
      const { answer: described } = await agent.use('openkit_describe', {
        operation: 'thread.dashboard',
      });
      expect(described).toMatchObject({ id: 'thread.dashboard', mutating: false });
      const dashboard = await agent.read('thread.dashboard', { workspaceId, threadId: thread.id });
      expect([dashboard.refused, dashboard.texts[0]]).toEqual([
        false,
        expect.stringContaining(thread.id),
      ]);
    }
  );

  it('finds a Skill of its Workspaces and reads it', async () => {
    const { administrator, member } = team;
    const { id: workspaceId } = ok(
      await shared.call('workspace.create', { name: 'Harbor' }, administrator.session)
    );
    await joinWorkspace(shared, workspaceId, administrator, member);
    const document = await importSkill(shared, await skillOperator(shared, team), workspaceId, {
      id: 'harbor-log',
      name: 'Harbor log',
      description: 'Write the harbor log.',
      body: 'Use knots.',
      files: { 'knots.md': 'Bowline.' },
    });
    const agent = await connect(shared, (await issue(shared, { scope: 'user' })).token);
    for (const scope of [{}, { workspaceId }]) {
      const { answer } = await agent.use('openkit_search', {
        kind: 'skill',
        query: 'harbor',
        ...scope,
      });
      expect(answer.items).toMatchObject([{ workspaceId, skillId: 'harbor-log' }]);
      const { digest } = answer.items[0];
      const { texts } = await agent.use('catalog_skill-content-read', {
        workspaceId,
        skillId: 'harbor-log',
        digest,
        path: 'SKILL.md',
      });
      expect(texts[1]).toBe(document);
      expect(
        parsed(texts[2]!)
          .inventory.map(({ path }: { path: string }) => path)
          .sort()
      ).toEqual(['SKILL.md', 'knots.md']);
    }
  });

  it('reads in the guide only operations that it can use, by the Tool that the guide names (catches MG1)', async () => {
    // Fault caught: MG1 — openkit_guide referencing a typoed, hyphen-family, unwired, or
    // wrong-wire-name operation, an unserved /api/... path, or a multi-underscore Tool that the
    // /mcp server does not offer.
    const { token } = await issue(shared, own());
    const agent = await connect(shared, token);
    const guide = (await agent.use('openkit_guide')).texts[0]!;
    const { tools } = await agent.client.listTools();
    const native = new Set(tools.map(({ name }) => name));
    const nonOperationDotted = new Set(['SKILL.md', 'openapi.json']);
    const named = [
      ...guide.matchAll(/\b([A-Za-z][A-Za-z0-9-]*)\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\b/g),
    ]
      .map(([id]) => id)
      .filter((id) => !nonOperationDotted.has(id));
    expect(named).toEqual(
      expect.arrayContaining(['conversation.submit', 'goal.create', 'goal.read', 'goal.cancel'])
    );
    expect(guide).toMatch(/person does .* in OpenKit/);
    expect(guide).toMatch(/accepts your bearer Token/);
    expect(guide).toContain('/api/openapi.json');
    for (const id of new Set(named)) {
      expect(definitions[id], id).toBeDefined();
      expect(operationMcpEligible(definitions[id]!), id).toBe(true);
      expect(native.has(operationToolName(id)), id).toBe(false);
      // Proves the operation is wired and visible to this caller on the real /mcp seam.
      const described = await agent.use('openkit_describe', { operation: id });
      expect(described.refused, `${id} must be describable over /mcp`).toBe(false);
    }
    const knownErrorCodes = new Set([
      ...Object.keys(APPROVED_STORAGE_REFUSALS),
      'approval_required',
    ]);
    for (const [name] of guide.matchAll(/\b[a-z][a-z-]*(?:_[a-z][a-z-]*)+\b/g)) {
      if (knownErrorCodes.has(name)) continue;
      expect(
        [...native],
        `${name} is neither a known error code nor an offered /mcp Tool`
      ).toContain(name);
    }
    for (const [route] of guide.matchAll(/\/api\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9_-]+)*/g)) {
      const reply = await shared.request(
        route,
        { method: 'GET' },
        { authorization: `Bearer ${token}` }
      );
      expect(reply.status, `route ${route} named in openkit_guide must be served`).toBe(200);
    }
    // Fault caught: MG2 — Talk in a Chat previously taught dead "task-handoff" / "goal-handoff"
    // outcomes that conversation.submit never emits in NanoCore.
    const chatSection = guide.match(/## Talk in a Chat\s+([\s\S]*?)(?=\n## |$)/)?.[1] ?? '';
    expect(chatSection.length).toBeGreaterThan(0);
    const { id: guideWorkspaceId } = ok(
      await shared.call('workspace.create', { name: 'Guide chat check' }, team.member.session)
    );
    const { id: chatThreadId } = ok(
      await shared.call(
        'thread.create',
        { workspaceId: guideWorkspaceId, name: 'Guide chat check', visibility: 'private' },
        team.member.session
      )
    );
    const previousAnswer = provider.answer;
    let answeredCall: Awaited<ReturnType<typeof shared.call>>;
    let clarifyCall: Awaited<ReturnType<typeof shared.call>>;
    try {
      provider.answer = () => ({ text: 'Direct answer.' });
      answeredCall = await shared.call(
        'conversation.submit',
        {
          workspaceId: guideWorkspaceId,
          threadId: chatThreadId,
          targetRef: 'internal-role:assistant',
          input: 'Say hello directly.',
        },
        team.member.session,
        randomUUID()
      );
      let clarifyStep = 0;
      provider.answer = () =>
        clarifyStep++ === 0
          ? { toolCalls: [{ name: 'goal_create', arguments: { intent: 'Plan the harbor.' } }] }
          : { text: 'Shall I start this Goal?' };
      clarifyCall = await shared.call(
        'conversation.submit',
        {
          workspaceId: guideWorkspaceId,
          threadId: chatThreadId,
          targetRef: 'internal-role:assistant',
          input: 'Create a Goal for the harbor.',
        },
        team.member.session,
        randomUUID()
      );
    } finally {
      provider.answer = previousAnswer;
    }
    const answeredBody = ok(answeredCall);
    const clarifyBody = ok(clarifyCall);
    expect(answeredBody.outcome).toBe('answered');
    expect(clarifyBody.outcome).toBe('clarification-needed');
    const namedOutcomes = [...chatSection.matchAll(/"([a-z-]+)"/g)]
      .map(([, value]) => value)
      .filter((value): value is string => value !== undefined);
    // Direct 'answered' and 'clarification-needed' outcomes are observed live above; 'accepted' is separately covered by contract/long-answers-keep-running.test.ts:306,329.
    const expectedOutcomes = [
      String(answeredBody.outcome),
      String(clarifyBody.outcome),
      'accepted',
    ].sort();
    expect([...new Set(namedOutcomes)].sort()).toEqual(expectedOutcomes);
    expect(ChatModeOutcomeSchema.options).toEqual(expect.arrayContaining(expectedOutcomes));
  });

  it('works on a Goal as the guide says, and leaves its decisions to the person', async () => {
    const { workspaceId } = team;
    const agent = await connect(shared, (await issue(shared, own())).token);
    const intent = 'Compare the two harbor plans.';
    const created = await agent.call('goal.create', { workspaceId, intent }, randomUUID());
    expect(created.refused, created.texts[0]).toBe(false);
    const { goalId, threadId } = created.answer.goal;
    const address = { workspaceId, threadId, goalId };
    const { answer: view } = await agent.read('goal.read', { workspaceId, threadId });
    expect(view).toMatchObject({ goal: { goalId, intent }, tasks: [] });

    const decide = { ...address, pendingRequestId: 'pr_1', decision: 'granted' };
    const { intentRevision: expectedRevision } = view.goal;
    for (const [operation, input] of [
      ['goal.intent.revise', { ...address, expectedRevision, intent: 'Compare three plans.' }],
      ['goal.completion.accept', decide],
    ] as const) {
      const refused = await agent.call(operation, input, randomUUID());
      expect([refused.refused, refused.answer.status], operation).toEqual([true, 403]);
    }

    // The Coordinator can change the Goal between the read and the end of it. Then read it again.
    await expect
      .poll(async () => {
        const { answer: now } = await agent.read('goal.read', { workspaceId, threadId });
        const ended = await agent.call(
          'goal.cancel',
          { ...address, expectedRevision: now.goal.changeRevision, reason: 'No longer needed.' },
          randomUUID()
        );
        return ended.refused ? ended.texts[0] : 'cancelled';
      })
      .toBe('cancelled');
    const { answer: afterCancel } = await agent.read('goal.read', { workspaceId, threadId });
    expect(afterCancel.goal).toMatchObject({
      goalId,
      disposition: { kind: 'cancelled' },
    });
  });

  it('gives a change without a requestId of its own its identity beside the input', async () => {
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { administrator, owner } = team;
    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'user',
          ownerUserId: owner.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const agent = await connect(core, token);
    const { id: workspaceId } = ok(
      await core.call('workspace.create', { name: 'Old work' }, owner.session)
    );
    const requestId = randomUUID();
    // SUP-CASCADE-AGENT-RULE-1224: model callers over /mcp are always refused on workspace.archive,
    // leaving the Workspace active.
    expect((await agent.call('workspace.archive', { workspaceId })).refused).toBe(true);
    expect((await agent.call('workspace.archive', { workspaceId }, requestId)).refused).toBe(true);
    expect(ok(await core.call('workspace.read', { workspaceId }, owner.session)).status).toBe(
      'active'
    );

    // Archive as the human owner, then verify an MCP-allowed change without a schema requestId
    // field (`workspace.unarchive`) requires and replays on the beside-the-input requestId.
    ok(await core.call('workspace.archive', { workspaceId }, owner.session, randomUUID()));
    const unarchiveRequestId = randomUUID();
    expect((await agent.call('workspace.unarchive', { workspaceId })).refused).toBe(true);
    const first = await agent.call('workspace.unarchive', { workspaceId }, unarchiveRequestId);
    const second = await agent.call('workspace.unarchive', { workspaceId }, unarchiveRequestId);
    expect(first.refused).toBe(false);
    expect(second.refused).toBe(false);
    expect(second.texts).toEqual(first.texts);
    expect(ok(await core.call('workspace.read', { workspaceId }, owner.session)).status).toBe(
      'active'
    );

    const material = { workspaceId: team.workspaceId, name: 'x', requestId: randomUUID() };
    const { answer } = await agent.call('thread.update', material, randomUUID());
    expect(answer).toMatchObject({ code: 'bound_input_conflict' });
    await core.stop();
  });
});

describe('the authority of a call', () => {
  it('is the Token and its person, for what exists and for what does not', async () => {
    const { workspaceId, owner } = team;
    const reader = await connect(
      shared,
      (await issue(shared, { ...own(), scope: 'workspace-readonly' })).token
    );
    expect((await reader.use('thread_list', { workspaceId })).refused).toBe(false);
    const refused = await reader.call('thread.create', {
      workspaceId,
      name: 'Never opened',
      requestId: randomUUID(),
    });
    expect([refused.refused, refused.answer.status]).toEqual([true, 403]);
    expect(await threadNames(shared, owner)).not.toContain('Never opened');

    // A Workspace of somebody else and one that never existed answer the same.
    const { id: closed } = ok(
      await shared.call('workspace.create', { name: 'Closed' }, owner.session)
    );
    const missing = 'ws_00000000-0000-7000-8000-00000000dead';
    const agent = await connect(shared, (await issue(shared, { scope: 'user' })).token);
    const answers = await Promise.all(
      [closed, missing].map((id) => agent.use('thread_list', { workspaceId: id }))
    );
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]!.answer).toMatchObject({ code: 'workspace_access_denied', status: 403 });
  });

  it('ends at once on an open connection, with the same refusal as elsewhere', async () => {
    const { administrator, member, owner, workspaceId } = team;
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const [revoked, left] = [await issue(core, own()), await issue(core, { scope: 'user' })];
    const [first, second] = [await connect(core, revoked.token), await connect(core, left.token)];
    const list = { workspaceId };
    for (const agent of [first, second])
      expect((await agent.use('thread_list', list)).refused).toBe(false);

    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: revoked.tokenId },
        member.session
      )
    );
    await expect(first.use('thread_list', list)).rejects.toThrow();
    const reply = await post(core, revoked.token);
    expect([reply.status, reply.raw]).toEqual([
      401,
      expect.stringMatching(/www-authenticate: Bearer/i),
    ]);

    await removeMember(core, workspaceId, owner, member);
    const refused = await second.use('thread_list', list);
    const elsewhere = await core.call('thread.list', list, {
      authorization: `Bearer ${left.token}`,
    });
    expect([refused.refused, refused.answer.status, refused.answer.code]).toEqual([
      true,
      elsewhere.status,
      elsewhere.body.code,
    ]);

    ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
    await expect(second.use('workspace_list')).rejects.toThrow();
    expect((await post(core, left.token)).status).toBe(401);
    await core.stop();
  });

  it('never comes from a missing Token, an administrator Token or another method', async () => {
    const { administrator, setup } = team;
    expect((await post(shared, null)).status).toBe(401);
    expect(
      (
        await shared.request(
          '/mcp',
          { headers: { 'content-type': 'application/json' }, body: '{}' },
          administrator.session
        )
      ).status
    ).toBe(401);
    const { token } = await issue(shared, {
      scope: 'server-admin',
      workspaceIds: [],
      ownerUserId: administrator.userId,
    }).catch(() => ({ token: setup.token as string }));
    const refused = await post(shared, token);
    expect([refused.status, refused.body.error.code]).toEqual([403, 'core.auth.scope_forbidden']);
    const member = await issue(shared, own());
    const stream = await post(shared, member.token, { method: 'GET', body: null });
    expect([stream.status, stream.raw]).toEqual([405, expect.stringMatching(/^allow: POST$/m)]);
  });

  it('leaves out what does not fit an agent, and what only a person decides', async () => {
    const { workspaceId } = team;
    const { token } = await issue(shared, { scope: 'user' });
    const agent = await connect(shared, token);
    const openApiReply = await shared.request(
      '/api/openapi.json',
      { method: 'GET' },
      { authorization: `Bearer ${token}` }
    );
    expect(openApiReply.status).toBe(200);
    const openApi = openApiReply.body as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    const published = new Set(
      Object.values(openApi.paths).flatMap((methods) =>
        Object.values(methods).map((operation) => operation.operationId)
      )
    );
    const eligible = Object.keys(definitions).filter((id) =>
      operationMcpEligible(definitions[id]!)
    );
    const excluded: string[] = [];
    for (const [id, definition] of Object.entries(definitions)) {
      if (eligible.includes(id)) continue;
      excluded.push(id);
      const tool = definition.mutating ? agent.call : agent.read;
      const { answer } = await tool(id);
      expect(answer.code, id).toMatch(/^mcp_(secret_returning|streaming|person_only)_operation$/);
      if (definition.binding !== 'json') {
        if (definition.credentials.some((credential) => credential === 'user-bearer')) {
          expect(answer.code, id).toBe('mcp_streaming_operation');
          expect(answer.message, id).toContain('published App API');
          expect(answer.message, id).toContain('/api/openapi.json');
          expect(answer.message, id).not.toContain('Web App');
          expect(published.has(id), id).toBe(true);
        } else {
          expect(answer.code, id).toBe('mcp_person_only_operation');
          expect(answer.message, id).toContain('Only a signed-in person');
          expect(answer.message, id).not.toContain('published App API');
          expect(answer.message, id).not.toContain('/api/openapi.json');
        }
      }
      expect((await agent.use('openkit_search', { query: id })).texts[0], id).not.toContain(
        `"id":"${id}"`
      );
    }
    expect(excluded).toEqual(
      expect.arrayContaining([
        'token.create',
        'token.rotate',
        'vault.secret-reveal',
        'artifact.download',
        'bootstrap.consume',
      ])
    );
    expect((await agent.read('thread.create')).answer.code).toBe('unsupported_operation');
    expect((await agent.read('material.archive')).answer.code).toBe('unsupported_operation');
    expect((await agent.read('no.such-operation')).answer.code).toBe('unsupported_operation');
    expect((await agent.use('no_such_tool')).answer.code).toBe('unsupported_operation');
    expect((await agent.use('openkit_read', { operation: 1 })).answer.code).toBe('invalid_request');

    const decision = await agent.call('approval.respond', {
      workspaceId,
      approvalRequestId: 'pr_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7000-8000-000000000001',
      decision: 'granted',
      requestId: randomUUID(),
    });
    expect([decision.refused, decision.answer.status]).toEqual([true, 403]);
  });

  it('keeps the content of a restricted Material from the agent of a person who can read it', async () => {
    const { workspaceId, owner } = team;
    const asOwner = async (operation: string, input: Issue) =>
      ok(await shared.call(operation, { workspaceId, ...input }, owner.session));
    const { materialId } = await asOwner('material.create', {
      title: 'Plan',
      kind: 'text',
      sensitivity: 'restricted',
    });
    const content = 'The sealed plan.';
    const { revisionId } = await asOwner('material.revision-save', {
      materialId,
      expectedRevisionId: null,
      content,
      contentDigest: contentDigest(content),
    });
    const read = { materialId, revisionId };
    expect(JSON.stringify(await asOwner('material.revision-read', read))).toContain(content);
    const issued = await issue(shared, { ...own(), ownerUserId: owner.userId });
    const agent = await connect(shared, issued.token);
    const refused = await agent.read('material.revision-read', { workspaceId, ...read });
    expect(refused.refused).toBe(true);
    expect(refused.texts.join('\n')).not.toContain(content);
    expect(JSON.stringify(refused.answer)).not.toContain(content);
  });
});

describe('what is recorded', () => {
  it('names the Token and both parties, and nothing that the agent wrote', async () => {
    const { administrator, member, workspaceId } = team;
    const { token, tokenId } = await issue(shared, { scope: 'user', forMcpClient: true });
    const agent = await connect(shared, token);
    const secret = `harbor-${randomUUID()}`;
    await agent.use('openkit_search', { query: secret });
    await agent.read(secret);
    const requestId = randomUUID();
    await agent.call('thread.create', { workspaceId, name: secret, requestId });
    await agent.read('workspace.read', { workspaceId });
    await agent.read('diagnostics.app');

    const { auditEvents } = ok(
      await shared.call('audit.server-list', { limit: 100 }, administrator.session)
    );
    const records = auditEvents.filter(
      ({
        action,
        authentication,
      }: {
        action: string;
        authentication?: { credentialId?: string };
      }) => action === 'remote-mcp.request' && authentication?.credentialId === tokenId
    );
    expect(records).toHaveLength(6);
    expect(JSON.stringify(records)).not.toContain(secret);
    for (const record of records) {
      expect(record.summary).toContain(tokenId);
      expect(record).toMatchObject({
        actor: { kind: 'integration', responsibleUserId: member.userId },
        authentication: { credentialKind: 'token', credentialId: tokenId },
      });
    }
    const of = (resource: string) =>
      records.find((record: { resource: string }) => record.resource === resource);
    const mcpRecords = records.filter((record: { resource: string }) => record.resource === '/mcp');
    expect(mcpRecords.map((record: { outcome: string }) => record.outcome).sort()).toEqual([
      'failed',
      'succeeded',
      'succeeded',
    ]);
    expect(of('operation:thread.create')).toMatchObject({ outcome: 'succeeded', requestId });
    expect(of('operation:workspace.read')).toMatchObject({ outcome: 'succeeded' });
    expect(of('operation:diagnostics.app')).toMatchObject({ outcome: 'denied' });

    const { items: tokens } = ok(await shared.call('credential.list', {}, member.session));
    expect(tokens.find(({ id }: { id: string }) => id === tokenId)).toMatchObject({
      record: { lastUsedEntry: 'remote-mcp' },
    });
  });

  it('is never a failure of a call that was done, when the record cannot be written', async () => {
    const { workspaceId, administrator, owner } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server' });
    const agent = await connect(core, (await issue(core, own())).token);
    const db = new Database(coreDbPath(dataRoot));
    db.exec(`CREATE TRIGGER lose_record BEFORE INSERT ON audit_events
      WHEN NEW.action = 'remote-mcp.request' AND NEW.outcome = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'injected-cause'); END`);
    const input = { workspaceId, name: 'Opened once', visibility: 'workspace' };
    const requestId = randomUUID();
    const done = await agent.call('thread.create', input, requestId);
    expect(done.refused, done.texts[0]).toBe(false);
    expect(done.answer).toMatchObject({ name: 'Opened once' });
    expect(parsed(done.texts[1]!)).toMatchObject({ auditRecord: 'unknown' });
    expect(done.texts.join()).not.toContain('injected-cause');
    expect((await threadNames(core, owner)).filter((name) => name === 'Opened once')).toHaveLength(
      1
    );
    const records = async () =>
      ok(
        await core.call('audit.server-list', { limit: 100 }, administrator.session)
      ).auditEvents.filter((event: { requestId: string }) => event.requestId === requestId);
    // The Audit does not say that the call failed.
    expect(
      (await records()).filter(({ action }: { action: string }) => action === 'remote-mcp.request')
    ).toEqual([]);

    db.exec('DROP TRIGGER lose_record');
    db.close();
    const again = await agent.call('thread.create', input, requestId);
    expect([again.answer.id, again.texts.length]).toEqual([done.answer.id, 1]);
    expect(await records()).toEqual([
      expect.objectContaining({ action: 'remote-mcp.request', outcome: 'succeeded' }),
    ]);
    await core.stop();
  });

  it('marks a conversation that an outside agent writes in as influenced from outside', async () => {
    const { workspaceId, member } = team;
    const agent = await connect(shared, (await issue(shared, own())).token);
    const { answer: thread } = await agent.call('thread.create', {
      workspaceId,
      name: 'Two writers',
      requestId: randomUUID(),
    });
    const message = {
      workspaceId,
      threadId: thread.id,
      targetRef: 'internal-role:assistant',
    };
    const fromPerson = ok(
      await shared.call(
        'conversation.submit',
        { ...message, input: 'Written by the person.' },
        member.session
      )
    );
    const fromAgent = await agent.call('conversation.submit', {
      ...message,
      input: 'Written by the agent.',
      requestId: randomUUID(),
    });
    expect(fromAgent.refused, fromAgent.texts[0]).toBe(false);
    const turnOf = async (turnId: string) =>
      ok(
        await shared.call('turn.read', { workspaceId, threadId: thread.id, turnId }, member.session)
      );
    const [outside, inside] = [
      await turnOf(fromAgent.answer.turn.id),
      await turnOf(fromPerson.turn.id),
    ];
    expect(outside.turn ?? outside).toMatchObject({ externallyInfluenced: true });
    expect(inside.turn ?? inside).toMatchObject({ externallyInfluenced: false });
  });

  it('marks Knowledge that an outside agent writes as influenced from outside', async () => {
    const { workspaceId, owner } = team;
    const agent = await connect(
      shared,
      (await issue(shared, { ...own(), ownerUserId: owner.userId })).token
    );
    const notebook = async () =>
      ok(await shared.call('knowledge.notebook.list', { workspaceId }, owner.session))
        .notebookRevision as string;
    const write = async (path: string, title: string) => ({
      workspaceId,
      path,
      summary: `Write ${title}`,
      baseRevision: await notebook(),
      content: page(title, `Page ${title}`, { kind: 'workspace', workspaceId }),
    });
    /** What the notebook keeps about its newest revision, as its Git commit has it. */
    const kept = async () => {
      const knowledge = join(shared.dataRoot, 'workspaces', workspaceId, 'knowledge');
      const { stdout } = await promisify(execFile)('git', [
        `--git-dir=${join(knowledge, 'notebook.git')}`,
        'log',
        '-1',
        '--format=%B',
        await notebook(),
      ]);
      return parsed(stdout);
    };
    ok(
      await shared.call(
        'knowledge.notebook.create',
        await write('tides.md', 'Tides'),
        owner.session
      )
    );
    expect(await kept()).toMatchObject({ externallyInfluenced: false });
    const written = await agent.call('knowledge.notebook.create', {
      ...(await write('winds.md', 'Winds')),
      requestId: randomUUID(),
    });
    expect(written.refused, written.texts[0]).toBe(false);
    expect(await kept()).toMatchObject({ summary: 'Write Winds', externallyInfluenced: true });
  });
});
