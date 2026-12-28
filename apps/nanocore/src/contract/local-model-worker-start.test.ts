// openkit-test-platform: posix

import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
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
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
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
 * Gateway, even when another logical model in gateway.jsonc is Assistant-only. When model settings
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
  dataRoot: string,
  preferredLogicalModelId: 'local-chat' | 'image-only'
): Promise<void> {
  await unlink(join(dataRoot, 'config', 'providers', 'stand-in.provider.jsonc')).catch(() => {});
  for (const name of ['codex.agent.jsonc', 'opencode.agent.jsonc', 'deepseek.agent.jsonc']) {
    await unlink(join(dataRoot, 'config', 'agents', name)).catch(() => {});
  }
  const serverPath = join(dataRoot, 'config', 'server.jsonc');
  const server = JSON.parse(await readFile(serverPath, 'utf8'));
  await writeFile(
    serverPath,
    JSON.stringify({
      ...server,
      defaults: { ...(server.defaults ?? {}), defaultAgentId: 'agent_pi' },
    })
  );

  const piPath = join(dataRoot, 'config', 'agents', 'pi.agent.jsonc');
  const pi = JSON.parse(await readFile(piPath, 'utf8'));
  await writeFile(
    piPath,
    JSON.stringify({
      ...pi,
      models: {
        preferredLogicalModelId,
        allowedLogicalModelIds: 'all',
      },
    })
  );

  await writeFile(
    join(dataRoot, 'config', 'providers', 'local-custom.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'local-custom',
      displayName: 'Local Custom',
      kind: 'local',
      baseUrl: provider.baseUrl,
      models: ['local/context-only', 'local/image-only'],
      defaultModel: 'local/context-only',
      modelMetadata: {
        'local/context-only': {
          limit: { context: 64_000 },
        },
        'local/image-only': {
          limit: { context: 64_000 },
          modalities: { input: ['image'] },
        },
      },
      readiness: { status: 'ready' },
    })
  );

  await writeFile(
    join(dataRoot, 'config', 'internal-role-profiles.jsonc'),
    JSON.stringify({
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
      extensions: {},
    })
  );

  await writeFile(
    join(dataRoot, 'config', 'gateway.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: ['gateway.routing.v1'],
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
    })
  );
}

it('starts and completes a real Pi Worker against a local context-only model even when an Assistant-only model exists in gateway.jsonc', async () => {
  provider.requests.length = 0;
  provider.answer = () => ({ text: LOCAL_ANSWER });
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openBeforeTheHost(seed, (root) =>
    authorLocalModels(root, 'local-chat')
  );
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

it('surfaces model settings refusals and missing limit.context warnings through public Core seams', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core } = await openBeforeTheHost(seed, (root) => authorLocalModels(root, 'image-only'));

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
  expect(newTask.availability).toBe('unavailable');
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
  const created = ok(
    await core.call(
      'runtime.file-create',
      {
        id: 'providers/no-context.provider.jsonc',
        kind: 'provider',
        content: JSON.stringify({
          schemaVersion: 1,
          id: 'no-context',
          displayName: 'No Context',
          kind: 'local',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: ['local/missing-a', 'local/missing-b'],
        }),
      },
      administrator.session
    )
  );
  const contextWarnings = created.diagnostics.filter(
    (entry: { code: string }) => entry.code === 'provider.unknown_model_context'
  );
  expect(contextWarnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('local/missing-a'),
      }),
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('local/missing-b'),
      }),
    ])
  );
}, 120_000);

it('ends an already-admitted Task with the member-facing refusal when setup changes before launch', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core } = await openBeforeTheHost(seed, (root) => authorLocalModels(root, 'local-chat'));

  // 1. Admit a Task while local-chat routes to a text-capable model and no Host is connected yet.
  const task = await startTask(core, workspaceId, owner, undefined, 'Wait until setup changes.');
  await expect
    .poll(async () => (await readTask(core, task, owner)).startWait?.reason, { timeout: 30_000 })
    .toBe('no_host_connected');

  // 2. Stop Core, change local-chat to route only to the image-only model, and restart so the
  //    runner re-resolves setup for the already-admitted pending Turn before placement.
  await core.stop();
  const gatewayPath = join(core.dataRoot, 'config', 'gateway.jsonc');
  const gateway = JSON.parse(await readFile(gatewayPath, 'utf8'));
  const updatedGateway = {
    ...gateway,
    logicalModels: gateway.logicalModels.map((entry: { id: string; routes: unknown[] }) =>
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
  };
  await writeFile(gatewayPath, JSON.stringify(updatedGateway));
  const restarted = await startCore({
    dataRoot: core.dataRoot,
    mode: 'server',
    identified: true,
  });

  // 3. The failed Turn and Thread dashboard expose only the logical-model member refusal.
  await expect
    .poll(async () => (await readTask(restarted, task, owner)).status, { timeout: 30_000 })
    .toBe('failed');
  const failed = await readTask(restarted, task, owner);
  expect(failed.error?.code).toBe('agent_not_ready');
  expect(failed.error?.message).toContain('local-chat');
  expect(failed.error?.message).toContain('text input');
  expect(failed.error?.message).not.toContain('local-custom');
  expect(failed.error?.message).not.toContain('local/image-only');

  const dashboard = ok(
    await restarted.call(
      'thread.dashboard',
      { workspaceId: task.workspaceId, threadId: task.threadId },
      owner.session
    )
  );
  const dashboardText = JSON.stringify(dashboard);
  expect(dashboardText).not.toContain('local-custom');
  expect(dashboardText).not.toContain('local/image-only');

  // 4. Administrator diagnostics still show the full contributing member and input kinds.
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
