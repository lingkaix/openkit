// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Reply,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { mcpToolDef } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  toolResult,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const SERVER = 'team-tool';

let upstream: McpHttpStub;
/** The messages that reached the tool server. */
const received: string[] = [];
let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  upstream = await createMcpHttpStub({ onCall: (message) => received.push(message) });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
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
    { ...current.document, mcp: [{ id: SERVER }] },
    current,
    'Give the Worker Agent the restored tool server.'
  );
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

/** Calls one operation, and waits while a backup of its own or of Core holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** What people see of the tool server in the Workspace. */
async function listed(core: Core, caller: Caller) {
  const { workspaceId } = seed.team;
  const { items } = ok(await call(core, 'catalog.mcp-list', { workspaceId }, caller));
  const { revision } = ok(await call(core, 'catalog.read', { workspaceId }, caller));
  const server = items.find(({ id }: { id: string }) => id === SERVER);
  return { enabled: server.enabled, bindingRevision: server.bindingRevision, revision };
}

/** The input that switches the tool server on, for the state that the caller has read. */
const switchOn = (state: { bindingRevision: number; revision: number }) => ({
  workspaceId: seed.team.workspaceId,
  mcpId: SERVER,
  expectedRevision: state.revision,
  bindingRevision: state.bindingRevision,
  allowedTools: ['echo'],
  enabled: true,
  schemaPolicy: 'tracking',
  timeoutMs: 10_000,
  personActions: {
    tools: [{ name: 'echo', effect: 'read', definition: mcpToolDef('echo') }],
    credentialBindings: [],
  },
});

/** Runs one Worker that calls the Tool, and says whether the call reached the tool server. */
async function reaches(core: Core, host: OutsideHost): Promise<boolean> {
  const { workspaceId, owner } = seed.team;
  const ordinary = host.worker;
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  // Core can refuse the whole Worker, because its agent uses a Tool that the Workspace does not have.
  const turn = await Promise.race([
    workerTurn(host, task),
    endOfTask(core, host, task, owner).then(({ status }) => {
      expect(status).toBe('failed');
      return null;
    }),
  ]);
  if (!turn) {
    host.worker = ordinary;
    return false;
  }
  const message = randomUUID();
  await turn.tools(SERVER);
  const reply = await turn.tool(SERVER, 'echo', { message });
  const reached = received.includes(message);
  if (reached) toolResult(reply);
  else expect(() => toolResult(reply)).toThrow();
  accepted(await turn.finish());
  await endOfTask(core, host, task, owner);
  host.worker = ordinary;
  return reached;
}

describe('a tool server that a restore brings back', () => {
  it('is off until an administrator allows it again, whatever was allowed before', async () => {
    // A-STO-37, A-FLT-71, A-PRT-104
    const { workspaceId, administrator, owner } = seed.team;
    let { core, host } = await openWorkers(seed);
    let operator = await openOperator(core, administrator);
    await registerTool(core, operator, { kind: 'workspace', workspaceId }, upstream.url);
    const before = { input: switchOn(await listed(core, operator)), requestId: randomUUID() };
    ok(await call(core, 'catalog.mcp-binding', before.input, operator, before.requestId));
    expect(await listed(core, operator)).toMatchObject({ enabled: true });
    expect(await reaches(core, host)).toBe(true);

    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    const backup = { workspaceId, backupId };
    ok(await call(core, 'workspace.backup-capture', { ...backup, purpose: 'backup' }, operator));
    const stale = switchOn(await listed(core, operator));
    await expect
      .poll(
        async () =>
          (await call(core, 'workspace.archive', { workspaceId }, owner.session)).body?.state,
        { timeout: 30_000 }
      )
      .toBe('archived');
    const restore = {
      input: await reviewedRestore(core, workspaceId, backupId, operator),
      requestId: randomUUID(),
    };
    const sendRestore = () =>
      call(core, 'workspace.backup-restore', restore.input, operator, restore.requestId);
    const report = ok(await sendRestore());
    expect(report.disposition).toBe('restored');

    // The answer is the same for people and for a Worker, and a later start does not change it.
    expect(await listed(core, operator)).toMatchObject({ enabled: false });
    expect(await reaches(core, host)).toBe(false);
    await host.disconnect();
    await core.stop();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    operator = await openOperator(core, administrator);
    expect(await listed(core, operator)).toMatchObject({ enabled: false });
    expect(await reaches(core, host)).toBe(false);

    // What an administrator allowed before the restore does not allow it now.
    const again = await call(core, 'catalog.mcp-binding', before.input, operator, before.requestId);
    expect(again.status, again.raw).toBeLessThan(500);
    expect(await listed(core, operator)).toMatchObject({ enabled: false });
    const late = await call(core, 'catalog.mcp-binding', stale, operator);
    expect(late.status, late.raw).toBe(409);
    expect(await listed(core, operator)).toMatchObject({ enabled: false });

    // An administrator who read the state of now allows it.
    ok(await call(core, 'catalog.mcp-binding', switchOn(await listed(core, operator)), operator));
    expect(await listed(core, operator)).toMatchObject({ enabled: true });
    expect(await reaches(core, host)).toBe(true);

    // The restore is one act: the same request tells its result and switches nothing off again.
    expect(ok(await sendRestore()).disposition).toBe(report.disposition);
    expect(await listed(core, operator)).toMatchObject({ enabled: true });
    expect(await reaches(core, host)).toBe(true);
    await host.disconnect();
  }, 180_000);
});
