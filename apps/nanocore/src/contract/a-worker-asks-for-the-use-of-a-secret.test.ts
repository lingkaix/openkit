// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Reply,
  readStandingConfig,
  reviewStandingRemoval,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
  takeSecretFromAgent,
  withdrawSecret,
} from '../test-support/worker-secret.js';

/*
 * A Worker asks for the use of a secret, and a person decides. It can ask only for what its own package
 * names: a secret of the Workspace, or the secret of a tool server that it uses. The rules are in the
 * archived 20260703-vault_secret_injection.md, from "Vault grant requests", and in A-VLT-8 and A-POL-118.
 */

const TOOL_SERVER = 'team-tool';
const SLOT = 'token';

let provider: ModelProvider;
let upstream: McpHttpStub;
let seed: WorkerSeed;
/** The secret that the package of the Worker names. */
let named: StoredSecret;
/** A secret of the same Workspace that no package names. */
let other: StoredSecret;
/** The secret of the tool server, which belongs to the deployment. */
let shared: Pick<StoredSecret, 'grantId' | 'referenceId'>;

beforeAll(async () => {
  upstream = await createMcpHttpStub({ toolNames: ['echo', 'erase'] });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  named = await storeSecret(seed, `fixture-secret-${randomUUID()}`);
  other = await storeSecret(seed, `fixture-secret-${randomUUID()}`);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    { ...currentAgent.document, mcp: [{ id: TOOL_SERVER }] },
    currentAgent,
    `Attach MCP server ${TOOL_SERVER} to ${WORKER_AGENT}`
  );
  const operator = await openOperator(core, administrator);
  await registerTool(core, operator, { kind: 'server' }, upstream.url);
  const material = `fixture-secret-${randomUUID()}`;
  const { referenceId } = ok(
    await core.call('vault.server-mcp-secret-create', { material }, operator)
  );
  const { grantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId, destination: new URL(upstream.url).origin },
      operator
    )
  );
  shared = { referenceId, grantId };
  await bindToolServer(core, {
    credentialBindings: [
      {
        slot: SLOT,
        vaultGrantId: grantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
    ],
  });
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

/** Changes how the deployment uses the tool server. What the change does not name stays. */
async function bindToolServer(core: Core, change: Readonly<Record<string, unknown>>) {
  const operator = await openOperator(core, seed.team.administrator);
  const { entry, readSet, credentialBindings } = ok(
    await core.call('administration.server-mcp-read', { mcpId: TOOL_SERVER }, operator)
  );
  const binding = {
    mcpId: TOOL_SERVER,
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

interface Grant {
  readonly grantId: string;
  readonly vaultReferenceId: string;
}

/** A Worker of a member of the Workspace. It works until the case ends it. */
async function openAsking() {
  const { administrator, member, workspaceId } = seed.team;
  const { core, host } = await openWorkersWithSecret(seed, named);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, member);
  const worker = await workerTurn(host, task);
  const operator = await openOperator(core, administrator);
  const grantsOf = async () => {
    const inWorkspace = await core.call('vault.grant-list', { workspaceId }, administrator.session);
    const ofServer = await core.call('vault.server-mcp-grant-list', {}, operator);
    return [...ok(inWorkspace).items, ...ok(ofServer).items] as Grant[];
  };
  const before = (await grantsOf()).map(({ grantId }) => grantId);
  /** The grants that the deployment did not have when the Worker started. */
  const newGrants = async () =>
    (await grantsOf()).filter(({ grantId }) => !before.includes(grantId));
  return { core, host, task, worker, newGrants };
}

const forWorkspace = (referenceId: string) => ({
  referenceId,
  ownerScope: 'workspace',
  lifetime: 'workspace',
  injectionPath: 'gateway-only',
  destination: 'https://tool.example.test',
});

const forToolServer = (over: object = {}) => ({
  referenceId: shared.referenceId,
  ownerScope: 'server',
  lifetime: 'server',
  injectionPath: 'gateway-only',
  destination: new URL(upstream.url).origin,
  mcpSource: { serverId: TOOL_SERVER, slot: SLOT },
  ...over,
});

async function ask(worker: WorkerTurn, terms: object) {
  const reply = await worker.tool('openkit-generative', 'vault_grant-request', { terms });
  accepted(reply);
  return JSON.parse(reply.text).result;
}

/** Asks, and returns what a person can decide about. */
async function asked(worker: WorkerTurn, terms: object): Promise<string> {
  const { isError, structuredContent } = await ask(worker, terms);
  expect(isError, JSON.stringify(structuredContent)).toBeUndefined();
  return structuredContent.approvalRequestId;
}

function approve(core: Core, task: WorkerTask, approvalRequestId: string): Promise<Reply> {
  const requestId = randomUUID();
  const decision = { ...task, approvalRequestId, requestId, decision: 'granted' };
  return core.call('approval.respond', decision, seed.team.administrator.session, requestId);
}

function issue(core: Core, task: WorkerTask, approvalRequestId: string): Promise<Reply> {
  const { threadId, workspaceId } = task;
  const { session } = seed.team.administrator;
  return core.call('vault.grant-issue', { workspaceId, threadId, approvalRequestId }, session);
}

/** The refusal this change is meant to produce, so an unrelated failure cannot pass. */
function refused(reply: Reply, status: number, code: string): void {
  expect([reply.status, reply.body.code]).toEqual([status, code]);
}

it('gets one grant with the terms that an administrator approved, also after the Worker ended', async () => {
  const { core, host, task, worker, newGrants } = await openAsking();
  const { member } = seed.team;
  const terms = forWorkspace(named.referenceId);
  const approvalRequestId = await asked(worker, terms);
  const list = await worker.tool('openkit-generative', 'vault_grant-request-list', {});
  accepted(list);
  expect(JSON.parse(list.text).result.structuredContent.items).toMatchObject([
    { approvalRequestId, requesterKind: 'worker', responsibleUserId: member.userId },
  ]);
  // The person of the Worker sees the request, and cannot decide it.
  const { items } = ok(
    await core.call('attention.list', { workspaceId: task.workspaceId }, member.session)
  );
  expect(items).toMatchObject([{ source: { approvalRequestId } }]);
  const requestId = randomUUID();
  const own = { ...task, approvalRequestId, requestId, decision: 'granted' };
  expect((await core.call('approval.respond', own, member.session, requestId)).status).toBe(403);
  expect(await newGrants()).toEqual([]);

  accepted(await worker.finish());
  await endOfTask(core, host, task, member);
  ok(await approve(core, task, approvalRequestId));
  // The approval permits the grant. The administrator then issues it.
  expect(await newGrants()).toEqual([]);
  const issued = ok(await issue(core, task, approvalRequestId));
  const { grantId } = issued;
  expect(await newGrants()).toMatchObject([
    {
      grantId,
      vaultReferenceId: named.referenceId,
      ownerScope: 'workspace',
      allowedInjectionPaths: ['gateway-only'],
      destination: terms.destination,
      approvalId: approvalRequestId,
    },
  ]);
  // A repeat gets the first answer, and no second grant.
  expect(ok(await issue(core, task, approvalRequestId))).toEqual(issued);
  expect(await newGrants()).toHaveLength(1);
});

it('gets the use of the secret of a tool server that its package has', async () => {
  const { core, task, worker, newGrants } = await openAsking();
  const approvalRequestId = await asked(worker, forToolServer());
  ok(await approve(core, task, approvalRequestId));
  const { grantId } = ok(await issue(core, task, approvalRequestId));
  expect(await newGrants()).toMatchObject([
    { grantId, vaultReferenceId: shared.referenceId, ownerScope: 'server' },
  ]);
});

it('cannot ask for a secret that its package does not name, nor learn whether it exists', async () => {
  const { core, task, worker, newGrants } = await openAsking();
  const noSecret = named.referenceId.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
  const refusals = [
    await ask(worker, forWorkspace(other.referenceId)),
    await ask(worker, forWorkspace(noSecret)),
    // The secret of the tool server without the server, and with a place that the server does not have.
    await ask(worker, forToolServer({ mcpSource: undefined })),
    await ask(worker, forToolServer({ mcpSource: { serverId: TOOL_SERVER, slot: 'absent' } })),
    await ask(worker, forToolServer({ mcpSource: { serverId: 'absent', slot: SLOT } })),
    await ask(worker, forToolServer({ referenceId: named.referenceId })),
  ];
  for (const refusal of refusals)
    expect(refusal).toMatchObject({
      isError: true,
      structuredContent: { code: 'workspace_access_denied' },
    });
  expect(new Set(refusals.map((refusal) => JSON.stringify(refusal))).size).toBe(1);
  const { member } = seed.team;
  const { items } = ok(
    await core.call('attention.list', { workspaceId: task.workspaceId }, member.session)
  );
  expect(items).toEqual([]);
  expect(await newGrants()).toEqual([]);
});

const removeMember = async (core: Core) => {
  const { owner, member, workspaceId } = seed.team;
  const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
  const targetUserId = member.userId;
  const { revision: expectedRevision } = items.find(
    ({ userId }: { userId: string }) => userId === targetUserId
  );
  const removal = { workspaceId, targetUserId, expectedRevision };
  ok(await core.call('workspace.member-remove', removal, owner.session));
};

it.each([
  [
    'the person of the Worker left the Workspace',
    () => forWorkspace(named.referenceId),
    removeMember,
    [409, 'pending_request_already_decided'] as const,
    [409, 'pending_request_already_decided'] as const,
  ],
  [
    'the secret was withdrawn',
    () => forWorkspace(named.referenceId),
    async (core: Core) => ok(await withdrawSecret(core, seed, named, 'vault.secret-revoke')),
    [409, 'vault_reference_not_active'] as const,
    [409, 'pending_request_not_approved'] as const,
  ],
  [
    'the tool server was changed',
    forToolServer,
    (core: Core) => bindToolServer(core, { allowedTools: ['echo', 'erase'] }),
    [403, 'workspace_access_denied'] as const,
    [409, 'pending_request_not_approved'] as const,
  ],
  [
    'the tool server was switched off',
    forToolServer,
    (core: Core) => bindToolServer(core, { enabled: false }),
    [403, 'workspace_access_denied'] as const,
    [409, 'pending_request_not_approved'] as const,
  ],
])(
  'gets no grant when, before the approval, %s',
  async (_what, terms, change, approval, issuing) => {
    const { core, host, task, worker, newGrants } = await openAsking();
    const approvalRequestId = await asked(worker, terms());
    accepted(await worker.finish());
    await endOfTask(core, host, task, seed.team.member);
    await change(core);
    refused(await approve(core, task, approvalRequestId), approval[0], approval[1]);
    refused(await issue(core, task, approvalRequestId), issuing[0], issuing[1]);
    expect(await newGrants()).toEqual([]);
  }
);

it('gets no grant when the person of the Worker left between the approval and the grant', async () => {
  const { core, host, task, worker, newGrants } = await openAsking();
  const approvalRequestId = await asked(worker, forWorkspace(named.referenceId));
  accepted(await worker.finish());
  await endOfTask(core, host, task, seed.team.member);
  ok(await approve(core, task, approvalRequestId));
  await removeMember(core);
  refused(await issue(core, task, approvalRequestId), 403, 'workspace_access_denied');
  expect(await newGrants()).toEqual([]);
});

it('gets no grant when its Agent is not there any more', async () => {
  const { core, host, task, worker } = await openAsking();
  const { dataRoot } = core;
  const { administrator, member, workspaceId } = seed.team;
  const approvalRequestId = await asked(worker, forWorkspace(named.referenceId));
  accepted(await worker.finish());
  await endOfTask(core, host, task, member);
  await takeSecretFromAgent(core, seed);
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
  const removeRequestId = randomUUID();
  ok(
    await core.call(
      'config.apply',
      {
        requestId: removeRequestId,
        key: agentKey,
        expectedReadSet: await reviewStandingRemoval(
          core,
          administrator.session,
          agentKey,
          currentAgent
        ),
        text: null,
        remove: true,
        reason: 'Remove Agent to verify pending secret request refusal',
      },
      administrator.session,
      removeRequestId
    )
  );
  await core.stop();
  const next = await startCore({ dataRoot, mode: 'server', identified: true });
  const list = async () =>
    ok(await next.call('vault.grant-list', { workspaceId }, administrator.session)).items.length;
  const before = await list();
  refused(await approve(next, task, approvalRequestId), 403, 'workspace_access_denied');
  refused(await issue(next, task, approvalRequestId), 409, 'pending_request_not_approved');
  expect(await list()).toBe(before);
});
