// openkit-test-platform: posix

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createPiResidentAdapter } from '../../../../packages/worker-shim/src/adapters/pi.js';
import {
  type SandboxIntegrationClient,
  WorkerHarness,
} from '../../../../packages/worker-shim/src/index.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type HarnessAnswer,
  type OutsideHost,
  openBeforeTheHost,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * A local uncatalogued model declaring only its context size starts a real Pi Worker through the
 * Gateway, even when another logical model is Assistant-only. When model settings
 * prevent a Worker from starting or a model omits limit.context, the exact refusal or warning
 * reaches the caller through the public HTTP seams.
 */

const HOST_BIN = fileURLToPath(
  new URL(
    '../../../../packages/pi-runtime-host/src/bin/openkit-pi-runtime-host.ts',
    import.meta.url
  )
);
const LOCAL_ANSWER = 'The local context-only model finished the Pi Worker task.';

let provider: ModelProvider;
let seed: WorkerSeed;
const roots: string[] = [];
const servers: Array<() => Promise<void>> = [];

beforeAll(async () => {
  provider = await startModelProvider(() => ({ text: LOCAL_ANSWER }));
  seed = await seedWorkers(provider);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  for (const close of servers.splice(0)) await close();
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Runs the real WorkerHarness + PiResidentAdapter + openkit-pi-runtime-host bridged to Core. */
async function installRealPiWorker(host: OutsideHost): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openkit-real-pi-local-')));
  roots.push(root);
  vi.stubEnv('HOME', join(root, 'image-home'));
  const [sandboxRoot, threadRoot, privateRoot, directory, homeRoot] = [
    'openkit',
    'threads',
    'private',
    'files',
    'home',
  ].map((name) => join(root, name)) as [string, string, string, string, string];
  for (const path of [sandboxRoot, threadRoot, privateRoot, directory, homeRoot]) {
    await mkdir(path, { recursive: true });
  }

  let activeTokens: {
    readonly capabilityToken: string;
    readonly inferenceToken: string;
  } | null = null;

  const proxy = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      try {
        if (req.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const path = req.url ?? '/';
        const headers: Record<string, string> = {};
        for (const name of [
          'accept',
          'content-type',
          'mcp-session-id',
          'x-openkit-worker-inference-hint',
        ]) {
          const value = req.headers[name];
          if (typeof value === 'string') headers[name] = value;
        }
        if (path.startsWith('/inference/') && activeTokens) {
          headers.authorization = `Bearer ${activeTokens.inferenceToken}`;
        } else if (path.startsWith('/capabilities/') && activeTokens) {
          headers.authorization = `Bearer ${activeTokens.capabilityToken}`;
        }
        const reply = await host.forward(path, rawBody, headers);
        const contentType =
          reply.text.startsWith('data:') || reply.text.startsWith('event:')
            ? 'text/event-stream'
            : 'application/json';
        res.writeHead(reply.status, { 'content-type': contentType });
        res.end(reply.text);
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bridge failure' } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      })
  );
  const bridgeOrigin = new URL(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);

  const integration = {
    baseUrl: 'http://sandbox',
    ready: Promise.resolve(),
    async workerControlFetch(path: string, init: RequestInit) {
      const body = String(init.body);
      const { pathname } = new URL(path, 'http://sandbox');
      const headers = Object.fromEntries(new Headers(init.headers));
      const { status, text } = await host.forward(pathname, body, headers);
      return { ok: status >= 200 && status < 300, status, text: async () => text };
    },
    registerSessionLoopback() {},
    destroySessionLoopback() {},
    openCredentialAgentSocket: async () => join(root, 'unused.sock'),
    async bindTurnRouteTokens(
      _launchId: string,
      tokens: { readonly capabilityToken: string; readonly inferenceToken: string }
    ) {
      activeTokens = tokens;
    },
    async clearTurnRouteTokens() {
      activeTokens = null;
    },
    drainTurn: async () => 0,
    async close() {},
  } as unknown as SandboxIntegrationClient;

  const piHostCommand = [process.execPath, '--no-warnings', HOST_BIN];
  const software = new WorkerHarness({
    adapters: {
      pi: {
        openSession(input) {
          return createPiResidentAdapter({ hostCommand: piHostCommand }).openSession({
            ...input,
            loopback: {
              ...input.loopback,
              capabilityBaseUrl: new URL('/capabilities', bridgeOrigin).href,
              inferenceBaseUrl: new URL('/inference/v1', bridgeOrigin).href,
            },
          });
        },
      },
    },
    environment: { HOME: homeRoot, PATH: process.env.PATH ?? '' },
    integration,
    rootDirectory: privateRoot,
    sandboxRoot,
    threadRootDirectory: threadRoot,
  });

  host.report = {
    contract: 'openkit-worker-v2',
    adapters: [{ kind: 'pi', nativeVersion: '1.11.0', features: ['turn.steer'] }],
  };
  host.worker = async () => {};
  host.answer = async (command, standIn) => {
    let { body } = command;
    const { packagePath, contextRoot } = workerSessionInputPaths(String(body.launchId));
    const here = (path: string) => join(sandboxRoot, path.slice('/openkit/'.length));
    const isOpening = command.operation === 'session.open';
    for (const { path, bytes } of isOpening ? host.given : []) {
      if (!path.startsWith(`${body.launchId}/`) || bytes.byteLength === 0) continue;
      const file = join(sandboxRoot, 'sessions', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes.toString('utf8').replaceAll('"/workspace', `"${directory}`));
    }
    if (isOpening) {
      await mkdir(here(contextRoot), { recursive: true });
      const kept = standIn();
      if (kept.disposition !== 'succeeded') return kept;
    }
    if (command.operation === 'turn.start') {
      body = { ...body, aepRef: here(packagePath), contextRef: here(contextRoot) };
    }
    const answer = await software.handle({ ...command, body } as never);
    return { disposition: answer.disposition, body: answer.body } as HarnessAnswer;
  };
  host.exported = (path) => readFile(join(threadRoot, path)).catch(() => null);
}

/** Configures a local provider with a context-only model and an image-only Assistant model. */
async function authorLocalModels(
  core: Core,
  administrator: {
    readonly session: { readonly cookie?: string; readonly authorization?: string };
  },
  preferredLogicalModelId: 'local-chat' | 'image-only',
  chatLimit: { readonly context: number; readonly output?: number } = { context: 64_000 }
): Promise<void> {
  const session = administrator.session;
  const runtime = await readStandingConfig(core, session, SERVER_RUNTIME_KEY);
  if (!runtime.currentRevisionId || !runtime.document) {
    throw new Error('Expected selected Server runtime configuration.');
  }
  await applyStandingConfig(
    core,
    session,
    SERVER_RUNTIME_KEY,
    {
      ...runtime.document,
      defaults: { ...(runtime.document.defaults ?? {}), defaultAgentId: 'agent_pi' },
    },
    runtime,
    'Select the Pi Worker as the default Agent.'
  );

  const piKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'agent_pi',
  };
  const pi = await readStandingConfig(core, session, piKey);
  if (!pi.currentRevisionId || !pi.document) {
    throw new Error('Expected selected Server Agent configuration for agent_pi.');
  }
  await applyStandingConfig(
    core,
    session,
    piKey,
    {
      ...pi.document,
      models: {
        preferredLogicalModelId,
        allowedLogicalModelIds: 'all',
      },
    },
    pi,
    'Point the Pi Worker at the local logical model.'
  );

  const providerKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'local-custom',
  };
  await applyStandingConfig(
    core,
    session,
    providerKey,
    {
      schemaVersion: 2,
      id: 'local-custom',
      displayName: 'Local Custom',
      kind: 'local',
      baseUrl: provider.baseUrl,
      models: ['local/context-only', 'local/image-only'],
      defaultModel: 'local/context-only',
      modelMetadata: {
        'local/context-only': {
          limit: chatLimit,
        },
        'local/image-only': {
          limit: { context: 64_000 },
          modalities: { input: ['image'] },
        },
      },
      credentialSource: { kind: 'none' },
    },
    await readStandingConfig(core, session, providerKey),
    'Publish the local custom provider.'
  );

  const rolesKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'internal-roles',
    instanceId: 'default',
  };
  const roles = await readStandingConfig(core, session, rolesKey);
  await applyStandingConfig(
    core,
    session,
    rolesKey,
    {
      schemaVersion: 1,
      defaultLogicalModelId: preferredLogicalModelId,
      profiles: [
        {
          id: 'assistant-default',
          roleId: 'assistant',
          preferredLogicalModelId,
          compatibleLogicalModelIds: ['local-chat', 'image-only'],
          requiredLogicalModelCapabilities: ['chat-completions'],
        },
      ],
    },
    roles,
    'Route the Assistant to the local logical models.'
  );

  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gateway = await readStandingConfig(core, session, gatewayKey);
  if (!gateway.currentRevisionId || !gateway.document) {
    throw new Error('Expected selected Server gateway configuration.');
  }
  const gatewayDocument = { ...gateway.document };
  delete gatewayDocument.titleLogicalModelId;
  await applyStandingConfig(
    core,
    session,
    gatewayKey,
    {
      ...gatewayDocument,
      defaultLogicalModelId: preferredLogicalModelId,
      logicalModels: [
        {
          id: 'local-chat',
          displayName: 'Local Chat',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'local-custom',
              providerModel: 'local/context-only',
            },
          ],
        },
        {
          id: 'image-only',
          displayName: 'Image Only',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'local-custom',
              providerModel: 'local/image-only',
            },
          ],
        },
      ],
    },
    gateway,
    'Publish the local logical models.'
  );
}

it('starts and completes a real Pi Worker against a local context-only model even when an Assistant-only model exists', async () => {
  provider.requests.length = 0;
  provider.answer = () => ({ text: LOCAL_ANSWER });
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openBeforeTheHost(seed);
  await authorLocalModels(core, administrator, 'local-chat');
  await installRealPiWorker(host);
  await host.connect();

  const setup = ok(await core.call('diagnostics.setup', {}, administrator.session));
  const piSetup = setup.agents.find((agent: { id: string }) => agent.id === 'agent_pi');
  expect(piSetup).toMatchObject({
    readiness: { status: 'ready' },
    setup: { status: 'ready', logicalModelId: 'local-chat', diagnostics: [] },
  });

  const targets = ok(await core.call('conversation.targets', { workspaceId }, owner.session));
  const newTaskTarget = targets.targets.find(
    (target: { kind: string }) => target.kind === 'new-task-worker'
  );
  expect(newTaskTarget.availability).toBe('available');
  expect(newTaskTarget.logicalModels.map((model: { id: string }) => model.id)).toEqual([
    'local-chat',
  ]);

  const task = await startTask(core, workspaceId, owner, undefined, 'Say hello from local model.');
  const end = await endOfTask(core, host, task, owner);
  expect(end).toMatchObject({ status: 'completed', error: null });
  const answers = end.items.filter(({ type }: { type: string }) => type === 'assistant-message');
  expect(answers).toContainEqual(expect.objectContaining({ text: LOCAL_ANSWER }));

  expect(provider.requests.length).toBeGreaterThanOrEqual(1);
  const reqBody = provider.requests[0]!.body;
  expect(reqBody.model).toBe('local/context-only');
  const requestedCap = reqBody.max_completion_tokens ?? reqBody.max_tokens;
  expect(requestedCap).toBeGreaterThan(0);
  expect(requestedCap).toBeLessThanOrEqual(16_000);
}, 120_000);

/** Runs one Task on a real Pi Worker whose model states `limit`, and keeps what the Worker asked Core for. */
async function askRealPiWorker(
  limit: { readonly context: number; readonly output: number },
  text: string
) {
  provider.requests.length = 0;
  provider.answer = () => ({ text: LOCAL_ANSWER });
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openBeforeTheHost(seed);
  await authorLocalModels(core, administrator, 'local-chat', limit);
  await installRealPiWorker(host);
  const answers: string[] = [];
  const forward = host.forward.bind(host);
  host.forward = async (path, body, headers) => {
    const reply = await forward(path, body, headers);
    if (path.startsWith('/inference/')) answers.push(reply.text);
    return reply;
  };
  await host.connect();
  const task = await startTask(core, workspaceId, owner, undefined, text);
  return { answers, end: await endOfTask(core, host, task, owner) };
}

it('sends a short Task of a real Pi Worker to a model whose output limit is its whole context window', async () => {
  const { answers, end } = await askRealPiWorker(
    { context: 500_000, output: 500_000 },
    'Say hello.'
  );
  // Without this text a refusal shows only as a failed Turn.
  expect(answers.join('\n')).not.toContain('"error"');
  expect(end).toMatchObject({ status: 'completed', error: null });
  expect(provider.requests).toHaveLength(1);
}, 120_000);

it('sends the separate output limit of a model with the request of a real Pi Worker', async () => {
  const { end } = await askRealPiWorker({ context: 500_000, output: 30_000 }, 'Say hello.');
  expect(end).toMatchObject({ status: 'completed', error: null });
  expect(
    provider.requests.map(({ body }) => body.max_completion_tokens ?? body.max_tokens)
  ).toEqual([30_000]);
}, 120_000);

it('refuses a request of a real Pi Worker that does not fit before the model gets it, and does not name the Provider as the one who refused', async () => {
  const { answers, end } = await askRealPiWorker(
    { context: 32_768, output: 32_768 },
    'word '.repeat(18_000)
  );
  expect(end.status).toBe('failed');
  expect(provider.requests).toEqual([]);
  // Approved V-5 expectation (Q-TEST-OPUS): local admission refusal carries its own code and type without provider attribution.
  expect(answers).toEqual([expect.stringContaining('gateway_request_context_exceeded')]);
  expect(answers[0]).toContain('invalid_request_error');
  expect(answers[0]).not.toMatch(/provider/i);
}, 120_000);

it('surfaces model settings refusals and missing limit.context warnings through public Core seams', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core } = await openBeforeTheHost(seed);
  await authorLocalModels(core, administrator, 'image-only');

  // 1. diagnostics.setup names the incompatible Worker input kinds.
  const setup = ok(await core.call('diagnostics.setup', {}, administrator.session));
  const piSetup = setup.agents.find((agent: { id: string }) => agent.id === 'agent_pi');
  expect(piSetup.setup.status).toBe('blocked');
  expect(piSetup.setup.diagnostics).toContainEqual(
    expect.objectContaining({
      code: 'agent_setup.model_incompatible_inputs',
      message: expect.stringContaining('local-custom/local/image-only (image)'),
    })
  );

  // 2. conversation.targets keeps Assistant available while explaining why New Task cannot start
  //    using only the logical model ID (no provider profile or provider-native model ID, mediation.md).
  const targets = ok(await core.call('conversation.targets', { workspaceId }, owner.session));
  const assistant = targets.targets.find((target: { kind: string }) => target.kind === 'assistant');
  const newTask = targets.targets.find(
    (target: { kind: string }) => target.kind === 'new-task-worker'
  );
  expect(assistant.availability).toBe('available');
  expect(assistant.unavailableCode).toBeNull();
  expect(newTask.availability).toBe('unavailable');
  expect(newTask.unavailableCode).toBe('model_no_text_input');
  expect(newTask.unavailableReason).toContain('image-only');
  expect(newTask.unavailableReason).toContain('text input');
  expect(newTask.unavailableReason).not.toContain('local-custom');
  expect(newTask.unavailableReason).not.toContain('local/image-only');

  // 3. task.start without agentId returns the member-facing model refusal without private route IDs.
  const threadId = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Refused Task', visibility: 'workspace' },
      owner.session
    )
  ).id as string;
  const refused = await core.call(
    'task.start',
    { workspaceId, threadId, input: 'Run with image-only model.' },
    owner.session
  );
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('task_mode_not_delegated');
  expect(refused.body.message).toContain('image-only');
  expect(refused.body.message).toContain('text input');
  expect(refused.body.message).not.toContain('local-custom');
  expect(refused.body.message).not.toContain('local/image-only');

  // 4. Saving a provider listing two uncatalogued chat models without limit.context warns about both.
  const noContextKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'no-context',
  };
  const noContextPrior = await readStandingConfig(core, administrator.session, noContextKey);
  await applyStandingConfig(
    core,
    administrator.session,
    noContextKey,
    {
      schemaVersion: 2,
      id: 'no-context',
      displayName: 'No Context',
      kind: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: ['local/missing-a', 'local/missing-b'],
      credentialSource: { kind: 'none' },
    },
    noContextPrior,
    'Publish uncatalogued local models that omit limit.context.'
  );
  await core.stop();
  const restarted = await startCore({
    dataRoot: core.dataRoot,
    mode: 'server',
    identified: true,
  });
  const appDiag = ok(await restarted.call('diagnostics.app', {}, administrator.session));
  const contextWarnings = (
    (appDiag.providers?.diagnostics as
      | Array<{ code: string; message: string; status: string }>
      | undefined) ?? []
  ).filter((entry) => /local\/missing-[ab]/.test(entry.message));
  expect(contextWarnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'provider.unknown_model_context',
        message: expect.stringContaining('local/missing-a'),
        status: 'degraded',
      }),
      expect.objectContaining({
        code: 'provider.unknown_model_context',
        message: expect.stringContaining('local/missing-b'),
        status: 'degraded',
      }),
    ])
  );
  expect(appDiag.readiness.productWork).not.toBe('blocked');
}, 120_000);

it('keeps the setup an already-admitted Task was accepted with when gateway routes change before launch', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openBeforeTheHost(seed);
  await authorLocalModels(core, administrator, 'local-chat');

  // 1. Admit a Task while local-chat routes to a text-capable model and no Host is connected yet.
  const task = await startTask(core, workspaceId, owner, undefined, 'Wait until setup changes.');
  await expect
    .poll(async () => (await readTask(core, task, owner)).startWait?.reason, { timeout: 30_000 })
    .toBe('no_host_connected');

  // 2. Change local-chat to route only to the image-only model, then restart. The admitted Turn
  //    keeps the gateway revision it was accepted with.
  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gateway = await readStandingConfig(core, administrator.session, gatewayKey);
  if (!gateway.currentRevisionId || !gateway.document) {
    throw new Error('Expected selected Server gateway configuration.');
  }
  await applyStandingConfig(
    core,
    administrator.session,
    gatewayKey,
    {
      ...gateway.document,
      logicalModels: (
        gateway.document.logicalModels as Array<{ id: string; routes: unknown[] }>
      ).map((entry) =>
        entry.id === 'local-chat'
          ? {
              ...entry,
              routes: [
                {
                  id: 'primary',
                  providerProfileId: 'local-custom',
                  providerModel: 'local/image-only',
                },
              ],
            }
          : entry
      ),
    },
    gateway,
    'Route local-chat to the image-only model before the waiting Task launches.'
  );
  await core.stop();
  const restarted = await startCore({
    dataRoot: core.dataRoot,
    mode: 'server',
    identified: true,
  });

  // 3. The waiting Task still launches on the text-capable route it was accepted with.
  expect((await readTask(restarted, task, owner)).status).toBe('pending');
  await host.connect();
  expect(await endOfTask(restarted, host, task, owner)).toMatchObject({
    status: 'completed',
    error: null,
  });
  const admitted = await readTask(restarted, task, owner);
  expect(admitted).toMatchObject({ status: 'completed', id: task.turnId });
  const admittedDashboard = ok(
    await restarted.call(
      'thread.dashboard',
      { workspaceId, threadId: task.threadId },
      owner.session
    )
  );
  expect(admittedDashboard.now).toMatchObject({ turnId: task.turnId, status: 'completed' });
  expect(admittedDashboard.turns[0]).toMatchObject({
    id: task.turnId,
    status: 'completed',
    logicalModelId: 'local-chat',
  });
  const admittedDashboardText = JSON.stringify(admittedDashboard);
  expect(admittedDashboardText).not.toContain('local-custom');
  expect(admittedDashboardText).not.toContain('local/image-only');

  // 4. A new Task sees the live image-only route and the member-facing refusal.
  const afterChange = ok(
    await restarted.call(
      'thread.create',
      { workspaceId, name: 'After route change', visibility: 'workspace' },
      owner.session
    )
  );
  const refused = await restarted.call(
    'task.start',
    {
      workspaceId,
      threadId: afterChange.id,
      input: 'Run after the route change.',
    },
    owner.session
  );
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('task_mode_not_delegated');
  expect(refused.body.message).toContain('local-chat');
  expect(refused.body.message).toContain('text input');
  expect(refused.body.message).not.toContain('local-custom');
  expect(refused.body.message).not.toContain('local/image-only');
  const refusedDashboard = ok(
    await restarted.call(
      'thread.dashboard',
      { workspaceId, threadId: afterChange.id },
      owner.session
    )
  );
  expect(refusedDashboard.now).toMatchObject({ turnId: null, status: 'idle' });
  expect(refusedDashboard.turns).toEqual([]);
  const refusedDashboardText = JSON.stringify(refusedDashboard);
  expect(refusedDashboardText).not.toContain('local-custom');
  expect(refusedDashboardText).not.toContain('local/image-only');

  const setup = ok(await restarted.call('diagnostics.setup', {}, administrator.session));
  const piSetup = setup.agents.find((agent: { id: string }) => agent.id === 'agent_pi');
  expect(piSetup.setup.status).toBe('blocked');
  expect(piSetup.setup.diagnostics).toContainEqual(
    expect.objectContaining({
      code: 'agent_setup.model_incompatible_inputs',
      message: expect.stringContaining('local-custom/local/image-only (image)'),
    })
  );
}, 120_000);
