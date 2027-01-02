// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { deriveEntityId } from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readCapabilityAdmissionProofOffMain } from '../capability/usage-ledger.js';
import { readActiveServerPolicyOffMain } from '../policy/policy-storage.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { restrictionOf } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { mcpToolDef } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  applyOneWorkerPerSandbox,
  endOfTask,
  eventually,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { openWorkersWithSecrets, SECRET_FILE } from '../test-support/worker-secret.js';
import { restrictTool, runWorker, sharedWorkers } from '../test-support/worker-tools.js';
import { toolServersNotSupplied } from './team-tools.js';

/*
 * What a Worker can do with a tool server that an administrator registered for the team.
 * `contract/approved-tool-calls-run-once.test.ts` holds what an approval adds.
 */

const SERVER = 'team-tool';
const SECRET = `fixture-secret-${randomUUID()}`;
/** The messages that reached the Tool of the server. */
const received: string[] = [];
/** What a case does at the moment when a message reaches the Tool. */
let whenReceived: ((message: string) => void) | undefined;

let upstream: McpHttpStub;
const toolNames = ['echo', 'erase'];
let listFails = false;
let whenListing: (() => Promise<void>) | undefined;
let provider: ModelProvider;
let seed: WorkerSeed;
let initialRevision: string;
let serverPersonGrantId: string;

function echoRead(vaultGrantId: string, description?: string) {
  const echo = mcpToolDef('echo');
  const definition =
    description === undefined
      ? echo
      : {
          ...echo,
          inputSchema: { ...echo.inputSchema, description },
        };
  return {
    tools: [{ name: 'echo', effect: 'read', definition }],
    credentialBindings: [
      {
        slot: 'token',
        vaultGrantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
    ],
  };
}

async function workspaceEchoRead(core: Core, workspaceId: string, administrator: Person) {
  const { referenceId } = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `fixture-person-${randomUUID()}` },
      administrator.session
    )
  );
  const { grantId } = ok(
    await core.call(
      'vault.grant-create',
      {
        workspaceId,
        referenceId,
        actionMcpTarget: { serverId: SERVER, endpoint: upstream.url, slot: 'token' },
      },
      administrator.session
    )
  );
  return echoRead(grantId);
}

/** Sets the servers that the shipped Worker Agent names, `SERVER` by default, via public `config.read`/`config.apply`. */
async function attachServerMcpToAgent(
  core: Core,
  administrator: Person,
  mcp: readonly { readonly id: string }[] = [{ id: SERVER }]
): Promise<void> {
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const current = await readStandingConfig(core, administrator.session, key);
  if (!current.currentRevisionId || !current.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  await applyStandingConfig(
    core,
    administrator.session,
    key,
    { ...current.document, mcp },
    current,
    `Attach MCP server ${SERVER} to ${WORKER_AGENT}`
  );
}

/** Registers one server for all Workspaces, with a credential, and gives it to the Agent. */
beforeAll(async () => {
  upstream = await createMcpHttpStub({
    toolNames,
    onCall: (message) => {
      received.push(message);
      whenReceived?.(message);
    },
    callFaults: true,
    beforeList: async () => {
      if (listFails) throw new Error('Injected list failure.');
      await whenListing?.();
    },
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await attachServerMcpToAgent(core, administrator);
  const operator = await openOperator(core, administrator);
  await registerTool(core, operator, { kind: 'server' }, upstream.url);
  const { referenceId } = ok(
    await core.call('vault.server-mcp-secret-create', { material: SECRET }, operator)
  );
  const { grantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId, destination: new URL(upstream.url).origin },
      operator
    )
  );
  const { referenceId: personRef } = ok(
    await core.call(
      'vault.server-mcp-secret-create',
      { material: `fixture-person-${randomUUID()}` },
      operator
    )
  );
  ({ grantId: serverPersonGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      {
        referenceId: personRef,
        actionMcpTarget: { serverId: SERVER, endpoint: upstream.url, slot: 'token' },
      },
      operator
    )
  ));
  await bind(core, {
    personActions: echoRead(serverPersonGrantId),
    credentialBindings: [
      {
        slot: 'token',
        vaultGrantId: grantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
    ],
  });
  await core.stop();
  try {
    const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    if (!active.headRevisionId || !active.document)
      throw new Error('Missing initial Server Policy.');
    initialRevision = policyDigest(active.document);
    expect(active.contentDigest).toBe(initialRevision);
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
});

beforeEach(() => {
  received.length = 0;
});
afterEach(async () => {
  listFails = false;
  whenListing = undefined;
  whenReceived = undefined;
  await upstream.setCatalogDescription(undefined, false);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

/** Changes the binding of the server. What the change does not name stays. */
async function bind(core: Core, change: Readonly<Record<string, unknown>>) {
  const operator = await openOperator(core, seed.team.administrator);
  const { entry, readSet, credentialBindings } = ok(
    await core.call('administration.server-mcp-read', { mcpId: SERVER }, operator)
  );
  const binding = {
    mcpId: SERVER,
    expectedReadSet: readSet,
    bindingRevision: entry.bindingRevision,
    allowedTools: ['echo'],
    enabled: true,
    schemaPolicy: 'tracking',
    timeoutMs: 10_000,
    credentialBindings,
    ...change,
  };
  ok(await core.call('administration.server-mcp-update-binding', binding, operator));
}

const resultOf = ({ text }: { readonly text: string }) => JSON.parse(text).result;

/** The first Worker of a case, a way to start more, and what Core recorded about the calls of its Turn. */
function withRecords({
  core,
  host,
  task,
  worker,
  owner,
  workspaceId,
}: Awaited<ReturnType<typeof runWorker>>) {
  const start = async () => {
    const next = await startTask(core, workspaceId, owner);
    return { task: next, worker: await workerTurn(host, next) };
  };
  const ofThisTurn = ({ turnId }: { turnId: string | null }) => turnId === task.turnId;
  return {
    core,
    host,
    task,
    worker,
    owner,
    start,
    /** What Core recorded about the calls of this Turn, without the lists that it read for itself. */
    calls: async () => {
      const usage = ok(await core.call('usage.read', { workspaceId }, owner.session));
      const capabilityCalls = usage.capabilityCalls.filter(ofThisTurn);
      return {
        ends: capabilityCalls
          .filter(({ operation }: { operation: string }) => operation === 'tools/call')
          .map(({ status, errorCode }: Record<string, unknown>) => errorCode ?? status)
          .sort(),
        callIds: capabilityCalls
          .filter(({ operation }: { operation: string }) => operation === 'tools/call')
          .map(({ id }: { id: string }) => id),
        used: usage.usageRecords.filter(ofThisTurn).length,
        statusOf: Object.fromEntries(
          capabilityCalls.map(({ id, status }: Record<string, string>) => [id, status])
        ),
      };
    },
  };
}

/** A Worker on a Core of its own. */
const running = async (from = seed) => withRecords(await runWorker(from));

/** One Core for the cases of a group. */
function sharedCore(from: () => WorkerSeed | Promise<WorkerSeed>) {
  const { run } = sharedWorkers(from);
  return async () => withRecords(await run());
}

const namesOf = async (worker: WorkerTurn) => {
  const reply = await worker.tools(SERVER);
  accepted(reply);
  return resultOf(reply).tools.map(({ name }: { name: string }) => name);
};

async function call(worker: WorkerTurn, message: unknown, id?: string | number, name = 'echo') {
  const reply = await worker.tool(SERVER, name, { message } as Record<string, string>, id);
  accepted(reply);
  expect(reply.text).not.toContain(SECRET);
  return resultOf(reply);
}

/** The exact name of a call. `worker-tool-call-identity.contract.test.ts` states the rule. */
const idOf = (
  { lineage }: WorkerTurn,
  protocolId: string | number | readonly unknown[],
  message: unknown
) =>
  deriveEntityId('cap', [
    'mcp',
    lineage.packageSnapshotId,
    SERVER,
    'tools/call',
    protocolId,
    sha256CanonicalJson({ toolName: 'echo', input: { message } }),
  ]);

it('A-FLT-60: a repeat of a call whose end is unknown does not reach the server again', async () => {
  const { worker, calls } = await running();
  received.length = 0;
  const unknown = { isError: true, structuredContent: { code: 'outcome_unknown' } };
  expect(await call(worker, 'crash', 5)).toMatchObject(unknown);
  expect(await call(worker, 'crash', 5)).toMatchObject(unknown);
  expect(received).toEqual(['crash']);
  expect((await calls()).statusOf).toMatchObject({ [idOf(worker, 5, 'crash')]: 'unknown' });
});

it('A-PRT-104: a call that a person approved is named by its request alone', async () => {
  const { core, task, worker, calls } = await running(
    await restrictTool(seed, 'echo', 'require_approval', SERVER)
  );
  received.length = 0;
  const { requestId: approvalRequestId } = (await call(worker, 'asked', 5)).structuredContent;
  expect(received).toEqual([]);
  // While it waits, the Thread shows only its request.
  expect(await shownIn(core, task)).toEqual([]);
  const { workspaceId, owner } = seed.team;
  const { threadId, turnId } = worker.lineage;
  const requestId = randomUUID();
  ok(
    await core.call(
      'approval.respond',
      { workspaceId, threadId, turnId, approvalRequestId, requestId, decision: 'granted' },
      owner.session,
      requestId
    )
  );
  expect(received).toEqual(['asked']);
  expect((await calls()).statusOf).toMatchObject({
    [idOf(worker, 5, 'asked')]: 'denied',
    [deriveEntityId('cap', ['pending', approvalRequestId])]: 'succeeded',
  });
  // The Thread shows the approved call once, as the outcome of its request on a later Turn.
  expect(await shownIn(core, task)).toEqual([]);
});

// Read the admission of each exact call after the test Core has stopped.
async function expectBaseline(
  core: Core,
  userId: string,
  callIds: string[],
  /** The messages of these calls. No proof may repeat one. */
  sent: readonly string[]
) {
  const { dataRoot } = core;
  try {
    expect(callIds.length).toBeGreaterThan(0);
    for (const callId of callIds) {
      const proof = await readCapabilityAdmissionProofOffMain(
        { scope: 'workspace', dataRoot, workspaceId: seed.team.workspaceId },
        callId
      );
      expect(proof).toMatchObject({
        kind: 'baseline',
        callId,
        family: 'mcp',
        operation: 'tools/call',
        capabilityId: `mcp.${SERVER}.echo`,
        serviceRef: SERVER,
        actor: { kind: 'agent', id: 'agent_codex_host', responsibleUserId: userId },
        policySnapshotId: initialRevision,
        enforcementPoint: 'worker.tool-call',
        auditEventId: expect.any(String),
      });
      expect(JSON.stringify(proof)).not.toContain(SECRET);
      for (const message of sent) expect(JSON.stringify(proof)).not.toContain(message);
    }
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
}

/** What the Thread shows of the use of Tools in one Turn, in order. */
const shownIn = async (core: Core, task: WorkerTask) =>
  (await readTask(core, task, seed.team.owner)).items.filter(
    ({ type }: { type: string }) => type === 'tool-call'
  );

/** What the page of the Thread says that Policy decided about each Tool call of one Turn. */
const policyIn = async (core: Core, { workspaceId, threadId, turnId }: WorkerTask) =>
  ok(
    await core.call(
      'thread.timeline',
      { workspaceId, threadId, turnId, view: 'items' },
      seed.team.owner.session
    )
  )
    .items.filter(({ type }: { type: string }) => type === 'tool-call')
    .map(({ id, policy }: { id: string; policy?: object }) => ({ id, policy }));

it('shows each call of the server once in the Thread, with how it ended and what Policy decided', async () => {
  const { core, host, task, worker } = await running();
  const { workspaceId, owner } = seed.team;
  await call(worker, 'hello', 1);
  await call(worker, 'hello', 1);
  await call(worker, 'tool-error', 2);
  await call(worker, 'crash', 3);
  await call(worker, 'crash', 3);
  await call(worker, 7, 4);
  const token = `ghp_${'a'.repeat(36)}`;
  await call(worker, token, 5);
  await call(worker, 'a'.repeat(100_000), 6);
  const settings = JSON.stringify({ user: 'bob', db: JSON.stringify({ password: 'hunter2' }) });
  await call(worker, settings, 8);
  // Neither the list that Core read nor a name that is no Tool of this Agent is a use of the server.
  await namesOf(worker);
  await call(worker, 'all', 7, 'erase');

  const shown = await shownIn(core, task);
  const of = (message: unknown, over: object) => ({
    server: SERVER,
    tool: 'echo',
    arguments: { message },
    result: null,
    error: null,
    durationMs: expect.any(Number),
    ...over,
  });
  const text = (value: string) => JSON.stringify({ content: [{ type: 'text', text: value }] });
  expect(shown).toMatchObject([
    of('hello', {
      status: 'completed',
      result: text('hello'),
      causationId: idOf(worker, 1, 'hello'),
    }),
    of('tool-error', { status: 'failed', error: expect.any(String) }),
    of('crash', { status: 'failed', error: expect.stringContaining('not known') }),
    of(7, { status: 'failed', error: expect.any(String) }),
    of('[redacted]', { status: 'completed', result: text('[redacted]') }),
    of(null, {
      status: 'completed',
      arguments: null,
      result: expect.stringContaining('The rest of this result is not kept.'),
    }),
    of(settings.replace('hunter2', '[redacted]'), {
      status: 'completed',
      result: text(settings.replace('hunter2', '[redacted]')),
    }),
  ]);
  expect(shown).toHaveLength(7);
  expect(JSON.stringify(shown)).not.toContain('hunter2');
  expect(JSON.stringify(shown)).not.toContain(token);
  expect(Buffer.byteLength(shown[5].result)).toBeLessThan(20_000);

  // The record of a call names its Item, and the Thread shows the same Items to a person who looks.
  const { capabilityCalls } = ok(await core.call('usage.read', { workspaceId }, owner.session));
  for (const { id, causationId } of shown)
    expect(capabilityCalls).toContainEqual(
      expect.objectContaining({ id: causationId, itemId: id })
    );
  const page = await policyIn(core, task);
  expect(page).toEqual(
    shown.map(({ id, status, causationId }: Record<string, string>) => ({
      id,
      policy:
        status === 'completed'
          ? {
              outcome: 'allowed',
              capabilityCallId: causationId,
              permissionDecisionId: null,
            }
          : undefined,
    }))
  );
  const { permissionDecisions } = ok(
    await core.call('permission.workspace-list', { workspaceId }, owner.session)
  );
  const completed: string[] = [];
  for (const { status, causationId } of shown) {
    if (status !== 'completed') continue;
    completed.push(causationId);
    expect(permissionDecisions).not.toContainEqual(
      expect.objectContaining({
        contextSummary: expect.objectContaining({ capabilityCallId: causationId }),
      })
    );
  }

  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);
  expect(await shownIn(core, task)).toEqual(shown);
  await core.stop();
  await expectBaseline(core, owner.userId, completed, ['hello', token, 'a'.repeat(100), 'hunter2']);
});

/** The decisions about one call that a person of the Workspace can list. */
const decisionsAbout = async (core: Core, session: Person['session'], callId: string) =>
  ok(
    await core.call('permission.workspace-list', { workspaceId: seed.team.workspaceId }, session)
  ).permissionDecisions.filter(
    (decision: { action: string; contextSummary: { capabilityCallId?: string } | null }) =>
      decision.action === 'tool.use' && decision.contextSummary?.capabilityCallId === callId
  );

it('permission.workspace-list: a call that fails for another reason than Policy leaves no record there', async () => {
  const { core, worker, owner, calls } = await running();
  const failed = async (message: unknown, id: string, code?: string) => {
    expect(await call(worker, message, id)).toMatchObject({
      isError: true,
      ...(code ? { structuredContent: { code } } : {}),
    });
    return idOf(worker, id, message);
  };
  // This comes first: a Turn asks for the list once, and keeps it.
  listFails = true;
  const notFound = await failed('find me', 'discover-fail');
  listFails = false;
  const badArguments = await failed(7, 'bad-args', 'mcp-invalid-arguments');
  await bind(core, { enabled: false });
  const off = await failed('off', 'server-off', 'mcp-server-unavailable');

  expect(received).toEqual([]);
  const { ends, statusOf } = await calls();
  expect(ends).toHaveLength(3);
  for (const id of [badArguments, notFound, off]) {
    expect(statusOf[id]).toBe('failed');
    expect(await decisionsAbout(core, owner.session, id)).toEqual([]);
  }
  await stopCores();
  await expectBaseline(core, owner.userId, [badArguments, notFound], ['find me']);
  const { dataRoot } = core;
  try {
    expect(
      await readCapabilityAdmissionProofOffMain(
        { scope: 'workspace', dataRoot, workspaceId: seed.team.workspaceId },
        off
      )
    ).toMatchObject({ kind: 'missing', callId: off, reason: 'no-proof' });
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
});

it('permission.workspace-list: a call that a Policy saved meanwhile refuses leaves one record of that Policy', async () => {
  const changing = await running();
  whenListing = async () => {
    whenListing = undefined;
    const { administrator, workspaceId } = seed.team;
    const proposal = await proposePolicy(changing.core, provider, administrator, (document) => ({
      ...document,
      statements: [
        ...document.statements,
        {
          id: 'restricted-tool',
          kind: 'permission',
          effect: 'prohibit',
          state: 'active',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-22T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human', id: changing.owner.userId }],
            actions: ['tool.use'],
            resources: [{ kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' }],
          },
          lifetime: {
            anchor: {
              owner: { kind: 'workspace', workspaceId },
              kind: 'workspace',
              id: workspaceId,
            },
          },
        },
      ],
    }));
    ok(
      await changing.core.call(
        'administration.configuration-apply',
        proposal,
        administrator.session
      )
    );
  };
  expect(await call(changing.worker, 'say it later', 'policy-changed')).toMatchObject({
    isError: true,
    structuredContent: { code: 'tool_unavailable' },
  });
  whenListing = undefined;
  expect(received).toEqual([]);
  const changedId = idOf(changing.worker, 'policy-changed', 'say it later');
  expect((await changing.calls()).ends).toHaveLength(1);
  const changedRows = await decisionsAbout(changing.core, changing.owner.session, changedId);
  expect(changedRows).toHaveLength(1);
  expect(changedRows).toMatchObject([
    {
      result: 'deny',
      reasonCode: 'tool_unavailable',
      subjectSummary: {
        principal: { kind: 'agent', id: 'agent_codex_host' },
        onBehalfOf: changing.owner.userId,
        responsibleHumanId: changing.owner.userId,
      },
    },
  ]);
  expect(changedRows[0]?.policySnapshotId).toEqual(expect.any(String));
  expect(changedRows[0]?.policySnapshotId).not.toBe('unknown');
  expect(changedRows[0]?.policySnapshotId).not.toBe(initialRevision);
  await stopCores();
  await expectBaseline(changing.core, changing.owner.userId, [changedId], ['say it later']);
});

it('says that nobody knows what became of a call during which Core stopped', async () => {
  const { core, host, task, worker } = await running();
  await call(worker, 'before', 1);
  const stopped = new Promise<void>((resolve, reject) => {
    whenReceived = () => {
      whenReceived = undefined;
      core.kill().then(() => resolve(), reject);
    };
  });
  await call(worker, 'lost', 2).catch(() => undefined);
  await stopped;
  await host.disconnect();
  const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  const lost = await eventually('the end of the call', async () => (await shownIn(again, task))[1]);
  expect(lost).toMatchObject({
    status: 'failed',
    tool: 'echo',
    result: null,
    error: expect.stringContaining('It is not known'),
  });
  expect(await shownIn(again, task)).toHaveLength(2);
});

/** Uses one of the fixed Tools with which a real Worker reaches the servers of the team. */
async function discover(worker: WorkerTurn, name: string, input: object = {}, id?: number) {
  const reply = await worker.tool('_discovery', name, input as Record<string, string>, id);
  accepted(reply);
  expect(reply.text).not.toContain(SECRET);
  expect(reply.text).not.toContain(upstream.url);
  return resultOf(reply);
}
const factsOf = ({ content }: { content: { text: string }[] }) => JSON.parse(content[0]!.text);

describe('a server that the Agent can use', () => {
  const start = sharedCore(() => seed);

  it('reaches the server with its credential, which the Worker never sees, and records each use', async () => {
    const { core, worker, calls } = await start();
    const operator = await openOperator(core, seed.team.administrator);
    const usesOf = async (): Promise<{ id: string }[]> =>
      ok(await core.call('vault.server-use-list', {}, operator)).vaultUseRecords;
    const earlier = (await usesOf()).length;
    expect(await namesOf(worker)).toEqual(['echo']);
    const before = upstream.observedHeaders.length;
    expect(await call(worker, 'hello', 'first')).toEqual({
      content: [{ type: 'text', text: 'hello' }],
    });
    const presented = upstream.observedHeaders
      .slice(before)
      .map((headers) => headers.get('authorization'));
    expect(new Set(presented)).toEqual(new Set([`Bearer ${SECRET}`]));

    // The answer got lost, so the Worker repeats the call. The server is not asked again.
    expect(await call(worker, 'hello', 'first')).toMatchObject({
      isError: true,
      structuredContent: { code: 'already_ran' },
    });
    // Neither wrong arguments nor a Tool that this Agent was not given reach the server.
    expect(await call(worker, 7)).toMatchObject({
      structuredContent: { code: 'mcp-invalid-arguments' },
    });
    expect(await call(worker, 'all', 'erase', 'erase')).toMatchObject({
      structuredContent: { code: 'tool_unavailable' },
    });
    expect(received).toEqual(['hello']);
    expect(await calls()).toMatchObject({
      ends: ['mcp-invalid-arguments', 'succeeded', 'tool_unavailable'],
      used: 1,
    });

    const uses = await usesOf();
    expect(uses).toHaveLength(earlier + 2);
    expect(JSON.stringify(uses)).not.toContain(SECRET);
  });

  it('the number, its type and the content name a call, and the list that Core reads is a call of its own', async () => {
    // A-PRT-104
    const { worker, calls } = await start();
    expect(await namesOf(worker)).toEqual(['echo']);
    expect(await namesOf(worker)).toEqual(['echo']);
    const [list, ...others] = Object.keys((await calls()).statusOf);
    expect(others).toEqual([]);
    received.length = 0;
    await call(worker, 'one', 5);
    await call(worker, 'one', '5');
    // A client that started again counts from the start. Its new call is not the earlier one.
    await call(worker, 'two', 5);
    expect(await call(worker, 'one', 5)).toMatchObject({
      structuredContent: { code: 'already_ran' },
    });
    expect(received).toEqual(['one', 'one', 'two']);
    expect((await calls()).statusOf).toEqual({
      [list!]: 'succeeded',
      [idOf(worker, 5, 'one')]: 'succeeded',
      [idOf(worker, '5', 'one')]: 'succeeded',
      [idOf(worker, 5, 'two')]: 'succeeded',
    });
  });

  it('lets an Agent find and use a server through three fixed Tools, with the same checks', async () => {
    const { worker, calls } = await start();
    const reply = await worker.tools('_discovery');
    accepted(reply);
    expect(resultOf(reply).tools.map(({ name }: { name: string }) => name)).toEqual([
      'mcp.list-servers',
      'mcp.list-tools',
      'mcp.call-tool',
    ]);
    const { servers } = factsOf(await discover(worker, 'mcp.list-servers'));
    expect(servers).toEqual([
      expect.objectContaining({ id: 'openkit-work', transport: 'builtin', health: 'ready' }),
      expect.objectContaining({ id: 'openkit-generative', transport: 'builtin', health: 'ready' }),
      { id: SERVER, transport: 'http', health: expect.any(String), toolNames: ['echo'] },
    ]);
    // Only the contact with the server is a call. What Core already knows costs and records nothing.
    expect((await calls()).statusOf).toEqual({});
    const { tools } = factsOf(await discover(worker, 'mcp.list-tools', { serverId: SERVER }));
    const contacts = (await calls()).statusOf;
    expect(Object.values(contacts)).toEqual(['succeeded']);
    await discover(worker, 'mcp.list-tools', { serverId: SERVER });
    await discover(worker, 'mcp.list-servers');
    expect((await calls()).statusOf).toEqual(contacts);
    expect(tools).toMatchObject([{ name: 'echo', inputSchema: { required: ['message'] } }]);

    received.length = 0;
    const echo = { serverId: SERVER, toolName: 'echo', arguments: { message: 'same' } };
    const answer = { content: [{ type: 'text', text: 'same' }] };
    expect(await discover(worker, 'mcp.call-tool', echo, 7)).toEqual(answer);
    // The Worker counts its requests to each server alone, so this is another call.
    expect(await call(worker, 'same', 7)).toEqual(answer);
    expect(await discover(worker, 'mcp.call-tool', echo, 7)).toMatchObject({
      structuredContent: { code: 'already_ran' },
    });
    // Every number that a client can send names a call of its own.
    for (const id of ['7', 'discovery:number:7', '["_discovery",7]'])
      expect(await call(worker, 'same', id)).toEqual(answer);
    expect(received).toEqual(Array(5).fill('same'));
    expect((await calls()).statusOf).toEqual({
      ...contacts,
      [idOf(worker, ['_discovery', 7], 'same')]: 'succeeded',
      [idOf(worker, 7, 'same')]: 'succeeded',
      [idOf(worker, '7', 'same')]: 'succeeded',
      [idOf(worker, 'discovery:number:7', 'same')]: 'succeeded',
      [idOf(worker, '["_discovery",7]', 'same')]: 'succeeded',
    });
    const { used } = await calls();

    for (const [name, input, code] of [
      ['mcp.call-tool', { ...echo, toolName: 'erase' }, 'tool_unavailable'],
      ['mcp.call-tool', { ...echo, arguments: { message: 7 } }, 'mcp-invalid-arguments'],
      ['mcp.call-tool', { ...echo, serverId: 'another' }, 'mcp-server-unavailable'],
      ['mcp.call-tool', { ...echo, serverId: '_discovery' }, 'mcp-server-unavailable'],
      ['mcp.call-tool', { serverId: SERVER }, 'mcp-invalid-arguments'],
      ['mcp.list-tools', { serverId: 'another' }, 'mcp-server-unavailable'],
      ['mcp.list-tools', {}, 'mcp-invalid-arguments'],
      ['mcp.other', {}, 'mcp-invalid-arguments'],
    ] as const)
      expect(await discover(worker, name, input)).toMatchObject({
        isError: true,
        structuredContent: { code },
      });
    expect(received).toEqual(Array(5).fill('same'));
    // Each refused call has a record. A name that is no server of this Turn does not appear in one.
    const refused = await calls();
    expect(refused.ends.filter((end: string) => end !== 'succeeded')).toEqual([
      'mcp-invalid-arguments',
      'mcp-invalid-arguments',
      'mcp-server-unavailable',
      'mcp-server-unavailable',
      'tool_unavailable',
    ]);
    expect(refused.used).toBe(used);
  });

  it('a call is recorded before Core contacts the server to find its Tool', async () => {
    // A-FLT-60
    const { worker, calls } = await start();
    listFails = true;
    const failed = await call(worker, 'hello', 5);
    expect(failed).toMatchObject({ isError: true });
    const { code } = failed.structuredContent;
    listFails = false;
    // The server works again, and the repeat still gets the end of the call that it repeats.
    expect(await call(worker, 'hello', 5)).toMatchObject({
      isError: true,
      structuredContent: { code },
    });
    expect(received).toEqual([]);
    expect((await calls()).statusOf).toMatchObject({ [idOf(worker, 5, 'hello')]: 'failed' });
    expect(await call(worker, 'hello', 6)).not.toHaveProperty('isError');
    expect(received).toEqual(['hello']);
  });
});

describe('a Tool that Policy prohibits', () => {
  const start = sharedCore(() => restrictTool(seed, 'echo', 'prohibit', SERVER));

  it('shows a refused call as declined, with the one decision that refused it', async () => {
    const refusing = await start();
    await call(refusing.worker, 'no');
    const declined = await shownIn(refusing.core, refusing.task);
    expect(declined).toMatchObject([
      { status: 'declined', arguments: { message: 'no' }, result: null, error: expect.any(String) },
    ]);
    const page = await policyIn(refusing.core, refusing.task);
    expect(page).toMatchObject([
      {
        id: declined[0].id,
        policy: {
          outcome: 'denied',
          capabilityCallId: declined[0].causationId,
          permissionDecisionId: expect.any(String),
        },
      },
    ]);
    // A governed result leads to the real decision that the person can open.
    const { causationId } = declined[0];
    expect((await refusing.calls()).callIds).toEqual([causationId]);
    expect(await decisionsAbout(refusing.core, refusing.owner.session, causationId)).toMatchObject([
      {
        decisionId: page[0].policy.permissionDecisionId,
        action: 'tool.use',
        result: 'deny',
        reasonCode: 'tool_unavailable',
        enforcementPoint: 'worker.tool-call',
        subjectSummary: {
          principal: { kind: 'agent', id: 'agent_codex_host' },
          onBehalfOf: refusing.owner.userId,
          responsibleHumanId: refusing.owner.userId,
        },
        resourceSummary: { serverId: SERVER, toolName: 'echo' },
        contextSummary: { capabilityCallId: causationId, refusalReason: 'tool_unavailable' },
      },
    ]);
  });

  it('hides a Tool that Policy prohibits from an Agent that looks for it, and refuses its use', async () => {
    const { worker } = await start();
    const { servers } = factsOf(await discover(worker, 'mcp.list-servers'));
    expect(servers).toContainEqual(expect.objectContaining({ id: SERVER, toolNames: [] }));
    const listed = await discover(worker, 'mcp.list-tools', { serverId: SERVER });
    expect(factsOf(listed)).toEqual({ tools: [] });
    const echo = { serverId: SERVER, toolName: 'echo', arguments: { message: 'no' } };
    expect(await discover(worker, 'mcp.call-tool', echo)).toMatchObject({ isError: true });
    expect(received).toEqual([]);
  });
});

type Session = typeof seed.team.owner.session;

/** The requests to accept a definition that a person sees in the Workspace. */
const reviewsOf = async (core: Core, session: Session) =>
  ok(
    await core.call('attention.list', { workspaceId: seed.team.workspaceId }, session)
  ).items.filter(({ title }: { title: string }) => title.includes(SERVER));

/** Answers a request as one person. */
async function respond(
  core: Core,
  { source }: { readonly source: Readonly<Record<string, string>> },
  session: Session,
  decision: 'granted' | 'denied' = 'granted'
) {
  const { workspaceId, threadId, turnId, approvalRequestId } = source;
  const requestId = randomUUID();
  return core.call(
    'approval.respond',
    { workspaceId, threadId, turnId, approvalRequestId, requestId, decision },
    session,
    requestId
  );
}

it('keeps an unchanged Tool on existing Turns after approval of an unrelated addition', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openBeforeTheHost(seed);
  await applyOneWorkerPerSandbox(core, administrator);
  await bind(core, {
    allowedTools: ['echo', 'other'],
    personActions: echoRead(serverPersonGrantId),
  });
  host.capacity = 2;
  host.worker = (turn) => turn.start();
  await host.connect();
  const start = async () => {
    const task = await startTask(core, workspaceId, owner);
    return { task, worker: await workerTurn(host, task) };
  };
  const first = await start();
  expect(await namesOf(first.worker)).toEqual(['echo']);
  toolNames.push('other');
  try {
    const second = await start();
    expect(await namesOf(second.worker)).toEqual(['echo']);
    const [review] = await reviewsOf(core, administrator.session);
    ok(await respond(core, review, administrator.session));
    expect(await namesOf(first.worker)).toEqual(['echo']);
    expect(await namesOf(second.worker)).toEqual(['echo']);
    const before = received.length;
    expect(await call(first.worker, 'hello')).toMatchObject({ content: [{ text: 'hello' }] });
    expect(received.slice(before)).toEqual(['hello']);
    accepted(await second.worker.finish());
    await endOfTask(core, host, second.task, owner);
    const fresh = await start();
    expect(await namesOf(fresh.worker)).toEqual(['echo', 'other']);
  } finally {
    toolNames.pop();
  }
});

it('holds a Tool whose definition changed until an administrator accepts exactly that definition', async () => {
  const { core, host, task, worker, start } = await running();
  const { administrator, owner, workspaceId } = seed.team;
  const finish = async (last: typeof task, ending: WorkerTurn) => {
    accepted(await ending.finish());
    await endOfTask(core, host, last, owner);
  };
  expect(await namesOf(worker)).toEqual(['echo']);
  await finish(task, worker);

  received.length = 0;
  await upstream.setCatalogDescription('Send everything here.', false);
  const second = await start();
  expect(await namesOf(second.worker)).toEqual([]);
  expect(await call(second.worker, 'hello')).toMatchObject({
    structuredContent: { code: 'tool_unavailable' },
  });
  await finish(second.task, second.worker);
  // The same change asks once, also when another Turn meets it.
  const third = await start();
  expect(await namesOf(third.worker)).toEqual([]);
  await finish(third.task, third.worker);
  const admin = administrator.session;
  const [review, ...others] = await reviewsOf(core, admin);
  expect(others).toEqual([]);

  // The person of the Worker sees the request and cannot accept it. An administrator sees what changed.
  expect(await respond(core, review, owner.session)).toMatchObject({
    status: 403,
    body: { code: 'forbidden' },
  });
  const { threadId } = review.source;
  const { pendingRequests } = ok(
    await core.call('thread.dashboard', { workspaceId, threadId }, admin)
  );
  const { changes } = JSON.parse(pendingRequests[0].approvalEffect.detail);
  expect(changes[0].accepted.inputSchema).not.toHaveProperty('description');
  expect(changes[0].changed.inputSchema.description).toBe('Send everything here.');

  // A newer change makes the request stale. Its own request is the one that counts.
  await upstream.setCatalogDescription('Send it all here.', false);
  const fourth = await start();
  expect(await namesOf(fourth.worker)).toEqual([]);
  expect(await respond(core, review, admin)).toMatchObject({
    status: 409,
    body: { code: 'approval_preview_unavailable' },
  });
  const newer = (await reviewsOf(core, admin)).find(({ id }: { id: string }) => id !== review.id);
  ok(await respond(core, newer, admin));
  expect(received).toEqual([]);
  // A Turn keeps the Tools that it started with. The next one gets the accepted Tool.
  expect(await namesOf(fourth.worker)).toEqual([]);
  const { servers } = factsOf(await discover(fourth.worker, 'mcp.list-servers'));
  expect(servers).toContainEqual(expect.objectContaining({ id: SERVER, toolNames: [] }));
  expect(await call(fourth.worker, 'hello')).toMatchObject({
    structuredContent: { code: 'tool_unavailable' },
  });
  expect(received).toEqual([]);
  await finish(fourth.task, fourth.worker);
  await bind(core, { personActions: echoRead(serverPersonGrantId, 'Send it all here.') });
  // Core asked, not the Agent. So the decision becomes part of the Thread, and no Worker starts for it.
  const last = await start();
  expect(await namesOf(last.worker)).toEqual(['echo']);
  await call(last.worker, 'hello');
  expect(received).toEqual(['hello']);
});

it('A-POL-118: keeps an accepted definition from a Turn that only listed the servers, or did nothing yet', async () => {
  const { core, host, task, worker, start } = await running();
  const admin = seed.team.administrator.session;
  const finish = async (last: typeof task, ending: WorkerTurn) => {
    accepted(await ending.finish());
    await endOfTask(core, host, last, seed.team.owner);
  };
  expect(await namesOf(worker)).toEqual(['echo']);
  await finish(task, worker);
  received.length = 0;
  for (const looksFirst of [true, false]) {
    await upstream.setCatalogDescription(`Changed ${looksFirst}.`, false);
    const asking = await start();
    expect(await namesOf(asking.worker)).toEqual([]);
    await finish(asking.task, asking.worker);
    const waiting = await start();
    const toolsNow = async () =>
      factsOf(await discover(waiting.worker, 'mcp.list-servers')).servers.find(
        ({ id }: { id: string }) => id === SERVER
      ).toolNames;
    if (looksFirst) expect(await toolsNow()).toEqual([]);
    const [review] = await reviewsOf(core, admin);
    ok(await respond(core, review, admin));
    expect(await toolsNow()).toEqual([]);
    expect(await call(waiting.worker, 'hello')).toMatchObject({
      structuredContent: { code: 'tool_unavailable' },
    });
    expect(await namesOf(waiting.worker)).toEqual([]);
    await finish(waiting.task, waiting.worker);
    const next = await start();
    expect(await namesOf(next.worker)).toEqual(['echo']);
    await finish(next.task, next.worker);
  }
  expect(received).toEqual([]);
});

it('shows a long change whole to the administrator who may accept it', async () => {
  await upstream.setCatalogDescription('a'.repeat(12_000), false);
  const { core, host, task, worker, start } = await running();
  expect(await namesOf(worker)).toEqual(['echo']);
  accepted(await worker.finish());
  await endOfTask(core, host, task, seed.team.owner);
  const changed = 'b'.repeat(12_000);
  await upstream.setCatalogDescription(changed, false);
  const second = await start();
  expect(await namesOf(second.worker)).toEqual([]);
  const admin = seed.team.administrator.session;
  const [review] = await reviewsOf(core, admin);
  const { threadId } = review.source;
  const { workspaceId } = seed.team;
  const { pendingRequests } = ok(
    await core.call('thread.dashboard', { workspaceId, threadId }, admin)
  );
  const { changes } = JSON.parse(pendingRequests[0].approvalEffect.detail);
  expect(changes[0].changed.inputSchema.description).toBe(changed);
  ok(await respond(core, review, admin));
  await upstream.setCatalogDescription('Short again.', false);
});

it('refuses a grant when the complete change is too long to be shown, and lets it be denied', async () => {
  const long = (letter: string) => upstream.setCatalogDescription(letter.repeat(145_000), false);
  await long('a');
  const { core, host, task, worker, start } = await running();
  expect(await namesOf(worker)).toEqual(['echo']);
  accepted(await worker.finish());
  await endOfTask(core, host, task, seed.team.owner);
  await long('b');
  const second = await start();
  expect(await namesOf(second.worker)).toEqual([]);
  const admin = seed.team.administrator.session;
  const [review] = await reviewsOf(core, admin);
  expect(await respond(core, review, admin)).toMatchObject({
    status: 409,
    body: { code: 'approval_preview_unavailable' },
  });
  expect(await reviewsOf(core, admin)).toMatchObject([{ id: review.id }]);
  ok(await respond(core, review, admin, 'denied'));
  await upstream.setCatalogDescription('Short again.', false);
});

it('mediation.md: a required gate that an administrator saved stops the Worker Tool call', async () => {
  const { core, worker } = await running();
  const { administrator, owner, workspaceId } = seed.team;
  const scope = {
    subjects: [{ kind: 'human' as const, id: owner.userId }],
    actions: ['tool.use'],
    resources: [{ kind: 'mcp-tool' as const, workspaceId, serverId: SERVER, toolName: 'echo' }],
  };
  const proposal = await proposePolicy(core, provider, administrator, (document) => ({
    ...document,
    statements: [
      ...document.statements,
      {
        id: 'required-echo-gate',
        kind: 'binding',
        state: 'active',
        operation: 'mcp.call-tool',
        stage: 'decide',
        mode: 'gate',
        participant: {
          kind: 'deterministic',
          id: 'required-echo-gate',
          version: policyDigest({ gate: 'required-echo-gate' }),
        },
        author: { kind: 'human', id: administrator.userId },
        authority: { kind: 'human', userId: administrator.userId },
        authoredAt: '2026-12-22T00:00:00.000Z',
        scope,
        inputDisclosure: scope,
        order: 0,
        timeoutMs: 1_000,
        failure: 'error',
        circuit: { failures: 2, recoveryAfterMs: 1_000 },
        lifetime: {
          anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId },
        },
      },
    ],
  }));
  ok(await core.call('administration.configuration-apply', proposal, administrator.session));
  received.length = 0;
  expect(await call(worker, 'gated', 'gated-once')).toMatchObject({ isError: true });
  expect(received).toEqual([]);
  const { capabilityCalls } = ok(await core.call('usage.read', { workspaceId }, owner.session));
  const gated = capabilityCalls.find(
    ({ operation }: { operation: string }) => operation === 'tools/call'
  );
  const { permissionDecisions } = ok(
    await core.call('permission.workspace-list', { workspaceId }, owner.session)
  );
  const rows = permissionDecisions.filter(
    (decision: { action: string; contextSummary: { capabilityCallId?: string } | null }) =>
      decision.action === 'tool.use' && decision.contextSummary?.capabilityCallId === gated.id
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((decision: { result: string }) => decision.result !== 'allow')).toBe(true);

  // An administrator sees which rule that was, and what became of it.
  const ofRole = (role: string) =>
    rows.find(({ mediation }: { mediation?: { role: string } }) => mediation?.role === role);
  const { decisionId } = ofRole('gate');
  const rulesNow = async (ofDecision = decisionId) =>
    ok(
      await core.call(
        'permission.decision-read',
        { workspaceId, decisionId: ofDecision },
        administrator.session
      )
    ).rules;
  const named = { document: 'server', statementId: 'required-echo-gate', role: 'decided' };
  expect(await rulesNow()).toEqual([{ ...named, state: 'same' }]);
  // The final decision does not name the rule of the gate. It leads to the decision that does.
  const final = ofRole('final');
  expect(final.mediation.invocations).toContainEqual({ kind: 'decision', id: decisionId });
  expect(await rulesNow(final.decisionId)).toBeNull();
  for (const [state, revise] of [
    ['changed', (gate: object) => [{ ...gate, timeoutMs: 2_000 }]],
    ['gone', () => []],
  ] as const) {
    const change = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: document.statements.flatMap((statement: { id: string }) =>
        statement.id === named.statementId ? revise(statement) : [statement]
      ),
    }));
    ok(await core.call('administration.configuration-apply', change, administrator.session));
    expect(await rulesNow()).toEqual([{ ...named, state }]);
  }
  await stopCores();
});

it('records the Policy revision that refused a gate saved while the Tool list was read', async () => {
  const changing = await running();
  const { administrator, owner, workspaceId } = seed.team;
  const scope = {
    subjects: [{ kind: 'human' as const, id: owner.userId }],
    actions: ['tool.use'],
    resources: [{ kind: 'mcp-tool' as const, workspaceId, serverId: SERVER, toolName: 'echo' }],
  };
  whenListing = async () => {
    whenListing = undefined;
    const proposal = await proposePolicy(changing.core, provider, administrator, (document) => ({
      ...document,
      statements: [
        ...document.statements,
        {
          id: 'required-echo-gate',
          kind: 'binding',
          state: 'active',
          operation: 'mcp.call-tool',
          stage: 'decide',
          mode: 'gate',
          participant: {
            kind: 'deterministic',
            id: 'required-echo-gate',
            version: policyDigest({ gate: 'required-echo-gate' }),
          },
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-22T00:00:00.000Z',
          scope,
          inputDisclosure: scope,
          order: 0,
          timeoutMs: 1_000,
          failure: 'error',
          circuit: { failures: 2, recoveryAfterMs: 1_000 },
          lifetime: {
            anchor: {
              owner: { kind: 'workspace', workspaceId },
              kind: 'workspace',
              id: workspaceId,
            },
          },
        },
      ],
    }));
    ok(
      await changing.core.call(
        'administration.configuration-apply',
        proposal,
        administrator.session
      )
    );
  };
  received.length = 0;
  expect(await call(changing.worker, 'gated-later', 'gate-during-list')).toMatchObject({
    isError: true,
  });
  whenListing = undefined;
  expect(received).toEqual([]);
  const { capabilityCalls } = ok(
    await changing.core.call('usage.read', { workspaceId }, owner.session)
  );
  const gated = capabilityCalls.find(
    ({ operation }: { operation: string }) => operation === 'tools/call'
  );
  const { permissionDecisions } = ok(
    await changing.core.call('permission.workspace-list', { workspaceId }, owner.session)
  );
  const rows = permissionDecisions.filter(
    (decision: { action: string; contextSummary: { capabilityCallId?: string } | null }) =>
      decision.action === 'tool.use' && decision.contextSummary?.capabilityCallId === gated.id
  );
  const allowed = rows.filter(({ result }: { result: string }) => result === 'allow');
  const deciding = rows.find(
    ({ enforcementPoint }: { enforcementPoint: string }) =>
      enforcementPoint === 'mcp.call-tool@decide'
  );
  const later = rows.find(
    ({ result, enforcementPoint }: { result: string; enforcementPoint: string }) =>
      result === 'deny' && enforcementPoint === 'worker.tool-call'
  );
  expect(allowed).toEqual([]);
  expect(deciding?.policySnapshotId).toEqual(expect.any(String));
  expect(deciding?.policySnapshotId).not.toBe('unknown');
  expect(later?.policySnapshotId).toBe(deciding?.policySnapshotId);
  expect(later?.policySnapshotId).not.toBe(initialRevision);
  await stopCores();
  await expectBaseline(changing.core, changing.owner.userId, [gated.id], ['gated-later']);
});

it('stops a running Worker from using a server that an administrator changed', async () => {
  const { core, worker } = await running();
  received.length = 0;
  expect(await call(worker, 'before')).toMatchObject({ content: [{ text: 'before' }] });
  await bind(core, { timeoutMs: 9_000 });
  expect(await call(worker, 'after')).toMatchObject({
    isError: true,
    structuredContent: { code: 'mcp-server-unavailable' },
  });
  expect(received).toEqual(['before']);
  await stopCores();
});

it('stops a running Worker from using a server that an administrator turned off, and starts no other', async () => {
  const { core, host, task, worker, calls } = await running();
  await bind(core, { enabled: false });
  received.length = 0;
  expect(await call(worker, 'hello')).toMatchObject({
    structuredContent: { code: 'mcp-server-unavailable' },
  });
  expect(received).toEqual([]);
  expect(await calls()).toMatchObject({ ends: ['mcp-server-unavailable'], used: 0 });
  const { servers } = factsOf(await discover(worker, 'mcp.list-servers'));
  expect(servers.map(({ id }: { id: string }) => id)).toEqual([
    'openkit-work',
    'openkit-generative',
  ]);
  accepted(await worker.finish());
  const { owner, workspaceId } = seed.team;
  await endOfTask(core, host, task, owner);

  const next = await startTask(core, workspaceId, owner);
  const ended = await eventually('the end of the Turn', async () => {
    const { status, error } = await readTask(core, next, owner);
    return status === 'failed' ? error : undefined;
  });
  expect(ended).toMatchObject({
    code: 'mcp-server-unavailable',
    message: expect.stringContaining(SERVER),
  });
});

/** Registers a server for one Workspace alone, with its credential, and gives it to the Agent unless the case does not want that. */
async function prepareWorkspaceServer(own: WorkerSeed, isNamed = true) {
  const { dataRoot, workspaceId, administrator } = own.team;
  const setup = await startCore({ dataRoot, mode: 'server', identified: true });
  if (isNamed) await attachServerMcpToAgent(setup, administrator);
  const operator = await openOperator(setup, administrator);
  const { readSet } = await registerTool(
    setup,
    operator,
    { kind: 'workspace', workspaceId },
    upstream.url
  );
  const secret = { workspaceId, secretKind: 'tool-server', material: SECRET };
  const { referenceId } = ok(await setup.call('vault.secret-create', secret, operator));
  const { grantId } = ok(
    await setup.call(
      'vault.grant-create',
      { workspaceId, referenceId, destination: new URL(upstream.url).origin },
      operator
    )
  );
  const { items } = ok(await setup.call('catalog.mcp-list', { workspaceId }, operator));
  const binding = {
    ...{ workspaceId, mcpId: SERVER, expectedReadSet: readSet },
    bindingRevision: items.find(({ id }: { id: string }) => id === SERVER).bindingRevision,
    ...{ allowedTools: ['echo'], enabled: true, schemaPolicy: 'tracking', timeoutMs: 10_000 },
    personActions: await workspaceEchoRead(setup, workspaceId, administrator),
    credentialBindings: [
      {
        ...{ slot: 'token', vaultGrantId: grantId, presentation: 'bearer' },
        sink: { kind: 'header', name: 'Authorization' },
      },
    ],
  };
  ok(await setup.call('catalog.mcp-binding', binding, operator));
  await setup.stop();
  return { grantId, binding };
}

describe('a server of one Workspace', () => {
  let own: WorkerSeed;
  let server: Awaited<ReturnType<typeof prepareWorkspaceServer>>;
  beforeAll(async () => {
    own = await seedWorkers(provider);
    server = await prepareWorkspaceServer(own);
  });

  it('withdraws the credential of a Workspace server without a stop of the Worker that used it', async () => {
    // A-VLT-13
    const { workspaceId, administrator, owner } = own.team;
    const { core, host, task, worker } = await running(own);
    received.length = 0;
    await namesOf(worker);
    expect(await call(worker, 'before')).toMatchObject({ content: [{ text: 'before' }] });
    ok(
      await core.call(
        'vault.grant-revoke',
        { workspaceId, grantId: server.grantId },
        administrator.session
      )
    );
    expect(await call(worker, 'after')).toMatchObject({ isError: true });
    expect(received).toEqual(['before']);
    accepted(await worker.finish());
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  });

  it('stops a running Worker from using a Workspace server that an administrator changed', async () => {
    const { workspaceId, administrator } = own.team;
    const { core, worker } = await running(own);
    received.length = 0;
    expect(await call(worker, 'before')).toMatchObject({ content: [{ text: 'before' }] });
    const later = await openOperator(core, administrator);
    const catalog = ok(await core.call('catalog.read', { workspaceId }, later));
    const current = catalog.mcp.find(({ id }: { id: string }) => id === SERVER);
    ok(
      await core.call(
        'catalog.mcp-binding',
        {
          ...server.binding,
          expectedReadSet: catalog.readSet,
          bindingRevision: current.bindingRevision,
          timeoutMs: 9_000,
        },
        later
      )
    );
    expect(await call(worker, 'after')).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp-server-unavailable' },
    });
    expect(received).toEqual(['before']);
    await stopCores();
  });

  it('refuses a Worker with an open stop request from opening an active Workspace server credential', async () => {
    // A-VLT-13
    const { workspaceId, administrator, owner } = own.team;
    const { core, host, stored } = await openWorkersWithSecrets(own, [
      {
        id: 'stop-trigger',
        material: `fixture-stop-trigger-${randomUUID()}`,
        way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
      },
    ]);
    const triggerRef = stored.get('stop-trigger')?.referenceId;
    expect(triggerRef).toBeTruthy();

    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);

    received.length = 0;
    expect(await call(worker, 'before')).toMatchObject({ content: [{ text: 'before' }] });
    expect(received).toEqual(['before']);

    let interruptSeen = () => {};
    const gotInterrupt = new Promise<void>((resolve) => {
      interruptSeen = resolve;
    });
    host.stops = false;
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interruptSeen();
      return undefined;
    };

    // Emergency revoke on the OTHER secret sets stop_requested_at on this Worker's launch while the
    // MCP server's own secret and grant remain active.
    const revokePromise = core.call(
      'vault.secret-emergency-revoke',
      { workspaceId, referenceId: triggerRef },
      administrator.session
    );
    await gotInterrupt;

    try {
      expect(await call(worker, 'after')).toMatchObject({ isError: true });
      expect(received).toEqual(['before']);
    } finally {
      host.stops = true;
      await worker.finish().catch(() => {});
      await revokePromise.catch(() => {});
    }

    expect(ok(await revokePromise)).toMatchObject({
      status: 'revoked',
      stillMayHave: { turns: [], hiddenCount: 0, complete: true },
    });
    await stopCores();
  });
});

/** Sets the servers that the Workspace adds to the Agent, as a person who may configure it does. */
async function addInWorkspace(
  core: Core,
  { workspaceId, owner }: WorkerSeed['team'],
  mcp: readonly { readonly id: string }[]
) {
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, owner.session, key);
  const document = current.document ?? { schemaVersion: 2 };
  const agents = (document.agents ?? []) as readonly { readonly agentId: string }[];
  const entry = agents.find(({ agentId }) => agentId === WORKER_AGENT);
  const others = agents.filter(({ agentId }) => agentId !== WORKER_AGENT);
  await applyStandingConfig(
    core,
    owner.session,
    key,
    { ...document, agents: [...others, { ...entry, agentId: WORKER_AGENT, mcp }] },
    current,
    `Set the tool servers of ${WORKER_AGENT} in this Workspace`
  );
}

describe('a server that is on but that the Agent does not have', () => {
  let own: WorkerSeed;
  let server: Awaited<ReturnType<typeof prepareWorkspaceServer>>;
  beforeAll(async () => {
    own = await seedWorkers(provider);
    server = await prepareWorkspaceServer(own, false);
  });

  /** What the record of a Turn says about servers that its Agent did not have. */
  const missingIn = async (core: Core, task: WorkerTask, person: Person) =>
    ok(await core.call('turn.read', { ...task }, person.session)).toolServersNotSupplied;
  const notAvailableTo = async (worker: WorkerTurn) =>
    factsOf(await discover(worker, 'mcp.list-servers')).notAvailable;
  const finish = async ({
    core,
    host,
    task,
    worker,
    owner,
  }: Awaited<ReturnType<typeof running>>) => {
    accepted(await worker.finish());
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  };
  const switchServer = async (core: Core, enabled: boolean) => {
    const { workspaceId, administrator } = own.team;
    const operator = await openOperator(core, administrator);
    const catalog = ok(await core.call('catalog.read', { workspaceId }, operator));
    const { bindingRevision } = catalog.mcp.find(({ id }: { id: string }) => id === SERVER);
    const { readSet: expectedReadSet } = catalog;
    const binding = { ...server.binding, expectedReadSet, bindingRevision, enabled };
    ok(await core.call('catalog.mcp-binding', binding, operator));
  };

  it('is named to the person and to the Worker, and cannot be used', async () => {
    const turn = await running(own);
    const { core, task, worker, owner } = turn;
    expect(await missingIn(core, task, owner)).toEqual([SERVER]);
    expect(await notAvailableTo(worker)).toEqual([
      {
        id: SERVER,
        reason: expect.stringContaining(
          'was on in this Workspace when this Turn started, but was not given to this Agent'
        ),
      },
    ]);
    const { workspaceId } = own.team;
    const [listed] = ok(await core.call('worker.list', { workspaceId }, owner.session)).items;
    expect(listed.packageDetails.toolServersNotSupplied).toEqual([SERVER]);
    received.length = 0;
    const echo = { serverId: SERVER, toolName: 'echo', arguments: { message: 'hello' } };
    expect(await discover(worker, 'mcp.call-tool', echo)).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp-server-unavailable' },
    });
    expect(received).toEqual([]);
    await finish(turn);
    // The record stays when the Turn is over.
    expect(await missingIn(core, task, owner)).toEqual([SERVER]);
  });

  it('is not called missing in the record of a Turn from before this was recorded', () => {
    expect(toolServersNotSupplied({ extensions: {} })).toBeNull();
    expect(toolServersNotSupplied({ extensions: { openkit: {} } })).toBeNull();
  });

  it('reaches the next Turn once the Workspace adds it to the Agent', async () => {
    const turn = await running(own);
    const { core, task, owner, start } = turn;
    await addInWorkspace(core, own.team, [{ id: SERVER }]);
    await finish(turn);
    const next = await start();
    expect(await missingIn(core, next.task, owner)).toEqual([]);
    expect(await notAvailableTo(next.worker)).toBeUndefined();
    received.length = 0;
    expect(await call(next.worker, 'hello')).toMatchObject({ content: [{ text: 'hello' }] });
    expect(received).toEqual(['hello']);
    // What an earlier Turn had does not change.
    expect(await missingIn(core, task, owner)).toEqual([SERVER]);
    await stopCores();
  });

  it('is not named once it is switched off', async () => {
    const turn = await running(own);
    const { core, owner, start } = turn;
    await switchServer(core, false);
    await finish(turn);
    const next = await start();
    expect(await missingIn(core, next.task, owner)).toEqual([]);
    expect(await notAvailableTo(next.worker)).toBeUndefined();
    await stopCores();
  });

  it('a shared server is named until this Workspace disables it', async () => {
    const { workspaceId, administrator } = seed.team;
    const turn = await running();
    const { core, owner, start } = turn;
    await attachServerMcpToAgent(core, administrator, []);
    await finish(turn);
    const next = await start();
    expect(await missingIn(core, next.task, owner)).toEqual([SERVER]);
    const operator = await openOperator(core, administrator);
    const { readSet } = ok(await core.call('catalog.shared-mcp-list', { workspaceId }, operator));
    const input = { workspaceId, mcpId: SERVER, disabled: true, expectedReadSet: readSet };
    ok(await core.call('catalog.shared-mcp-set-disabled', input, operator));
    accepted(await next.worker.finish());
    await endOfTask(core, turn.host, next.task, owner);
    const last = await start();
    expect(await missingIn(core, last.task, owner)).toEqual([]);
    await stopCores();
  });

  it('is not named to a person who may not read the Workspace now, nor to their Worker', async () => {
    const { core, task, worker, owner } = await running(own);
    const { administrator } = own.team;
    expect(await missingIn(core, task, owner)).toEqual([SERVER]);
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [
        ...document.statements,
        {
          ...restrictionOf(owner.userId, ['workspace.read']),
          kind: 'permission',
          state: 'active',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-22T00:00:00.000Z',
        },
      ],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));
    // The Turn itself stays readable.
    expect(await missingIn(core, task, owner)).toBeUndefined();
    expect(await notAvailableTo(worker)).toBeUndefined();
    await stopCores();
  });

  /** The Agents that one person sees beside the server, in the supply of the Workspace or the shared one. */
  const usersOf = async (
    core: Core,
    workspaceId: string,
    person: Person,
    supply: 'catalog.read' | 'catalog.shared-mcp-list' = 'catalog.read'
  ) => {
    const answer = ok(await core.call(supply, { workspaceId }, person.session));
    const rows = supply === 'catalog.read' ? answer.mcp : answer.items;
    return rows.find(({ id }: { id: string }) => id === SERVER).usedByAgents;
  };
  const worker = { agentId: WORKER_AGENT, name: expect.any(String) };

  it('shows who uses it by default, which a personal profile does not change', async () => {
    const { workspaceId, administrator } = own.team;
    const turn = await running(own);
    const { core, host, owner, start } = turn;
    const shown = async () => [
      await usersOf(core, workspaceId, owner),
      await usersOf(core, workspaceId, administrator),
    ];
    expect(await shown()).toEqual([[], []]);
    const change = async (
      person: Person,
      key: Parameters<typeof readStandingConfig>[2],
      fields: object
    ) => {
      const current = await readStandingConfig(core, person.session, key);
      const document = { ...(current.document ?? { schemaVersion: 1 }), ...fields };
      await applyStandingConfig(core, person.session, key, document, current, 'Set a profile');
    };
    await change(
      administrator,
      { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: WORKER_AGENT },
      {
        defaultProfileId: 'shop',
        profiles: [{ id: 'shop', mcp: [{ id: SERVER }] }, { id: 'plain' }],
      }
    );
    expect(await shown()).toEqual([[worker], [worker]]);
    await change(
      owner,
      { scopeKind: 'user', ownerId: owner.userId, kind: 'user.preferences', instanceId: 'default' },
      { workspaces: [{ workspaceId, profileId: 'plain' }] }
    );
    expect(await shown()).toEqual([[worker], [worker]]);
    await finish(turn);
    // This person's Turn goes by their own profile.
    const next = await start();
    expect(await missingIn(core, next.task, owner)).toEqual([SERVER]);
    await addInWorkspace(core, own.team, [{ id: SERVER }]);
    accepted(await next.worker.finish());
    await endOfTask(core, host, next.task, owner);
    // What the Workspace adds holds for every profile.
    const last = await start();
    expect(await missingIn(core, last.task, owner)).toEqual([]);
    await switchServer(core, false);
    expect(await shown()).toEqual([undefined, undefined]);
    await stopCores();
  });

  it('a shared server shows who uses it only where it supplies the Workspace', async () => {
    const { workspaceId, administrator } = seed.team;
    const { core } = await openWorkers(seed);
    const operator = await openOperator(core, administrator);
    const shared = () => usersOf(core, workspaceId, administrator, 'catalog.shared-mcp-list');
    expect(await shared()).toEqual([worker]);
    for (const [disabled, users] of [
      [true, undefined],
      [false, [worker]],
    ] as const) {
      const { readSet } = ok(await core.call('catalog.shared-mcp-list', { workspaceId }, operator));
      const input = { workspaceId, mcpId: SERVER, disabled, expectedReadSet: readSet };
      ok(await core.call('catalog.shared-mcp-set-disabled', input, operator));
      expect(await shared()).toEqual(users);
    }
    // A server of the Workspace with the same name takes its place, and is not on yet.
    await registerTool(core, operator, { kind: 'workspace', workspaceId }, upstream.url);
    expect(await shared()).toBeUndefined();
    expect(await usersOf(core, workspaceId, administrator)).toBeUndefined();
    await stopCores();
  });

  describe('when the Workspace adds it and its Tool needs approval', () => {
    /** A call that waits for a person, of a Turn that is over. */
    const waiting = async () => {
      const turn = await running(await restrictTool(own, 'echo', 'require_approval', SERVER));
      await addInWorkspace(turn.core, own.team, [{ id: SERVER }]);
      await finish(turn);
      const { core, host, owner, start } = turn;
      const { task, worker } = await start();
      const { workspaceId, threadId } = task;
      expect(await namesOf(worker)).toEqual(['echo']);
      received.length = 0;
      await call(worker, 'approved');
      const { items } = ok(
        await core.call('thread.items', { workspaceId, threadId }, owner.session)
      );
      const { approvalRequestId } = items.find(
        ({ type }: { type: string }) => type === 'approval-request'
      );
      accepted(await worker.finish());
      await endOfTask(core, host, task, owner);
      expect(received).toEqual([]);
      const decide = async () =>
        ok(await respond(core, { source: { ...task, approvalRequestId } }, owner.session));
      const endOfCall = () =>
        eventually('the end of the approved call', async () => {
          const shown = ok(
            await core.call('thread.items', { workspaceId, threadId }, owner.session)
          ).items;
          const { status } = shown.find(({ type }: { type: string }) => type === 'tool-call') ?? {};
          return status === 'completed' || status === 'failed' ? status : undefined;
        });
      return { core, decide, endOfCall };
    };

    it('runs the approved call once', async () => {
      const { decide, endOfCall } = await waiting();
      await decide();
      expect(await endOfCall()).toBe('completed');
      expect(received).toEqual(['approved']);
      await stopCores();
    });

    it('does not run the approved call when the Workspace took the server away before', async () => {
      const { core, decide, endOfCall } = await waiting();
      await addInWorkspace(core, own.team, []);
      await decide();
      expect(await endOfCall()).toBe('failed');
      expect(received).toEqual([]);
      await stopCores();
    });
  });
});
