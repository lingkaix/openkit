// openkit-test-platform: posix
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { parse } from 'jsonc-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyRoot,
  disposeCores,
  endsWhenItsCaseEnds,
  neverInReplies,
  ok,
  openSession,
  type Person,
  setUpAdministrator,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  activateImage,
  configureHost,
  endOfTask,
  enrollHost,
  eventually,
  OutsideHost,
  prepareImage,
  readTask,
  startTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';

const PI_LIVE_REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [{ kind: 'pi', nativeVersion: '1.11.0', features: ['turn.steer'] }],
};

interface ImitationUpstreamRequest {
  readonly url: string;
  readonly authorization: string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: External provider wire payload.
  readonly body: any;
}

/**
 * Starts a local loopback imitation of official OpenAI-Responses and Chat-Completions providers
 * (plus xAI user/billing probes) so a real Core process completes shipped-tier inference without
 * touching any external network or editing gateway.jsonc.
 */
async function startImitationOfficialUpstream() {
  const requests: ImitationUpstreamRequest[] = [];
  let replyText = 'Fresh server answer.';
  let subscriptionToken = 'xai-sub-default';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const url = req.url ?? '/';
      const authorization = req.headers.authorization;
      const contentType = req.headers['content-type'] ?? '';
      const body = raw && contentType.includes('application/json') ? JSON.parse(raw) : raw || null;
      requests.push({ url, authorization, body });

      if (url.endsWith('/oauth2/device/code')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            device_code: 'imitation-device-code',
            user_code: 'OPEN-1226',
            verification_uri: 'https://auth.x.ai/activate',
            interval: 0.05,
            expires_in: 600,
          })
        );
        return;
      }
      if (url.endsWith('/oauth2/token')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: subscriptionToken,
            refresh_token: `refresh-${subscriptionToken}`,
            expires_in: 3600,
          })
        );
        return;
      }
      if (url.includes('/v1/user')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            user: { userId: 'usr_imitation_xai' },
            subscription: { tier: 'SUBSCRIPTION_TIER_PRO' },
          })
        );
        return;
      }
      if (url.includes('/v1/billing')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (url.endsWith('/responses')) {
        const events = [
          {
            type: 'response.created',
            response: { id: `resp_${randomUUID()}`, status: 'in_progress', output: [] },
          },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'msg_imitation',
              type: 'message',
              role: 'assistant',
              status: 'in_progress',
              content: [],
            },
          },
          {
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            delta: replyText,
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'msg_imitation',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: replyText }],
            },
          },
          {
            type: 'response.completed',
            response: {
              id: `resp_${randomUUID()}`,
              status: 'completed',
              output: [
                {
                  id: 'msg_imitation',
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: replyText }],
                },
              ],
              usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
            },
          },
        ];
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
        return;
      }

      const id = `chatcmpl_${randomUUID()}`;
      const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created: 1,
          model: body?.model ?? 'grok-4.7',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      res.write(chunk({ role: 'assistant', content: replyText }, null));
      res.write(chunk({}, 'stop', { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Imitation upstream has no port.');
  const origin = `http://127.0.0.1:${address.port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  endsWhenItsCaseEnds('imitation official upstream', () => server.listening, close);
  return {
    origin,
    requests,
    setReply(text: string) {
      replyText = text;
    },
    setSubscriptionToken(token: string) {
      subscriptionToken = token;
    },
    close,
  };
}

/** Preload module that routes official HTTPS provider origins in the Core child to our loopback imitation. */
function officialProviderRedirectImport(origin: string): string {
  const source = `const realFetch = globalThis.fetch;
const target = ${JSON.stringify(origin)};
const OFFICIAL = new Set(['https://api.x.ai', 'https://auth.x.ai', 'https://api.openai.com', 'https://openrouter.ai', 'https://cli-chat-proxy.grok.com']);
globalThis.fetch = (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const parsed = new URL(raw);
    if (OFFICIAL.has(parsed.origin)) {
      const redirected = target + parsed.pathname + parsed.search;
      return realFetch(typeof input === 'string' || input instanceof URL ? redirected : new Request(redirected, input), init);
    }
  } catch {}
  return realFetch(input, init);
};`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

const sha256 = (bytes: string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

let upstream: Awaited<ReturnType<typeof startImitationOfficialUpstream>>;
let seedRoot: string;
let seedParent: string;
let administrator: Person;
let workspaceId: string;

beforeAll(async () => {
  upstream = await startImitationOfficialUpstream();
  seedParent = await mkdtemp(join(tmpdir(), 'openkit-fresh-server-'));
  seedRoot = join(seedParent, 'data');

  // 1. Boot Core on a genuinely empty Data Root so Core itself seeds server.jsonc, gateway.jsonc,
  // internal-role-profiles.jsonc, agents/*, and providers/*.
  const firstBoot = await startCore({
    dataRoot: seedRoot,
    mode: 'server',
    env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
  });
  const emission = await readFile(
    join(seedRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const setupToken = /^Token: (\S+)$/m.exec(emission)?.[1];
  if (!setupToken) throw new Error('Core wrote no setup Token.');
  await firstBoot.stop();

  // 2. Attach only Vault key + Web origin for browser sign-in, leaving defaults, gateway, agents,
  // internal-role-profiles, and providers untouched.
  await placeVaultKey(seedRoot);
  const serverPath = join(seedRoot, 'config', 'server.jsonc');
  const serverConfig = JSON.parse(await readFile(serverPath, 'utf8'));
  expect(serverConfig.defaults?.defaultAgentId).toBe('agent_pi');
  await writeFile(
    serverPath,
    JSON.stringify({ ...serverConfig, server: { cors: { origins: [WEB_ORIGIN] } } })
  );

  // 3. Complete initial administrator setup through the public bootstrap operation.
  const setupCore = await startCore({
    dataRoot: seedRoot,
    mode: 'server',
    env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
  });
  ok(await setUpAdministrator(setupCore, setupToken));
  administrator = await openSession(setupCore, 'administrator');
  const listed = ok(await setupCore.call('workspace.list', {}, administrator.session))
    .items as Array<{
    readonly workspace: { readonly id: string; readonly kind: string };
  }>;
  workspaceId = listed[0]!.workspace.id;
  await setupCore.stop();
}, 180_000);

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
  if (seedParent) await rm(seedParent, { recursive: true, force: true });
});

async function openFreshServer(options?: { readonly withHost?: boolean }) {
  const dataRoot = await copyRoot(seedRoot);
  const place = options?.withHost ? await configureHost(dataRoot) : null;
  const core = await startCore({
    dataRoot,
    mode: 'server',
    identified: true,
    env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
  });
  const admin = await openSession(core, 'administrator');
  const operator = await openOperator(core, admin);
  return { core, dataRoot, admin, operator, place };
}

const NO_CORE_SUPPLY =
  'Model "core" has no usable provider now. An administrator can connect or check one in Models and providers.';
const CONNECT_PROVIDER =
  'No model has a usable provider now. Connect a provider. To use one of your own, choose it in the route of a model.';

async function xaiSecretRef(dataRoot: string): Promise<string> {
  return parse(
    await readFile(join(dataRoot, 'config/providers/xai-grok-default.provider.jsonc'), 'utf8')
  ).secretRef;
}

describe('fresh server defaults (Standard 9)', () => {
  it('keeps a deleted supplied provider absent across restart and accepts a new connection', async () => {
    const { core, dataRoot, admin, operator } = await openFreshServer();
    const id = 'providers/openrouter-default.provider.jsonc';
    const path = join(dataRoot, 'config', id);
    const connect = async (server: typeof core) => {
      const apiKey = randomUUID();
      neverInReplies(apiKey, 'OpenRouter test key');
      ok(
        await server.call(
          'vault.provider-api-key-set',
          {
            providerId: 'openrouter',
            expectedSecretRef: parse(await readFile(path, 'utf8')).secretRef,
            apiKey,
          },
          operator
        )
      );
    };
    const models = async (server: typeof core) =>
      ok(await server.call('diagnostics.app', {}, admin.session)).gateway.models;
    await connect(core);
    const connected = await models(core);
    expect(connected).toHaveLength(4);
    for (const model of connected)
      expect(model.routes).toContainEqual(
        expect.objectContaining({ providerProfileId: 'openrouter', available: true })
      );
    const { file, content } = ok(await core.call('runtime.file-read', { id }, operator));
    ok(
      await core.call(
        'runtime.file-delete',
        { id, kind: 'provider', expectedRevision: file.revision },
        operator
      )
    );
    expect(existsSync(path)).toBe(false);
    await core.stop();

    const restarted = await startCore({
      dataRoot,
      mode: 'server',
      identified: true,
      env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
    });
    expect(existsSync(path)).toBe(false);
    const disconnected = await models(restarted);
    expect(disconnected).toHaveLength(4);
    for (const model of disconnected) expect(model.routes).toEqual([]);

    const profile = parse(content);
    profile.secretRef = `vault://${allocateEntityId('vault')}`;
    ok(
      await restarted.call(
        'runtime.file-create',
        { id, kind: 'provider', content: JSON.stringify(profile) },
        operator
      )
    );
    await connect(restarted);
    expect(ok(await restarted.call('runtime.reload', { mode: 'safe' }, admin.session)).status).toBe(
      'applied'
    );
    const reconnected = await models(restarted);
    expect(reconnected).toHaveLength(4);
    for (const model of reconnected)
      expect(model.routes).toContainEqual(
        expect.objectContaining({ providerProfileId: 'openrouter', available: true })
      );
    await restarted.stop();
  }, 120_000);

  it('starts clean from an empty Data Root and runs Assistant and Administration after connecting one API-key provider with zero hand edits', async () => {
    const { core, dataRoot, admin, operator } = await openFreshServer();
    const secretKey = `fixture-fresh-xai-key-${randomBytes(8).toString('hex')}`;
    neverInReplies(secretKey, 'connected official provider API key');

    // Before connecting any provider: zero warnings about unconnected providers, default Worker is agent_pi.
    const beforeDiag = ok(await core.call('diagnostics.app', {}, admin.session));
    expect(beforeDiag.providers.diagnostics).toEqual([]);
    expect(beforeDiag.gateway.defaultModelId).toBe('core');
    expect(beforeDiag.gateway.titleModelId).toBe('lite');
    expect(beforeDiag.gateway.models.map((m: { id: string }) => m.id)).toEqual([
      'pro',
      'core',
      'flash',
      'lite',
    ]);
    expect(
      beforeDiag.gateway.models.every((m: { routes?: unknown[] }) => (m.routes ?? []).length === 0)
    ).toBe(true);
    expect(beforeDiag.boot.subsystems.config.state).toBe('ready');
    expect(beforeDiag.boot.subsystems.llmGateway.state).toBe('degraded');

    const beforeSetup = ok(await core.call('diagnostics.setup', {}, admin.session));
    expect(beforeSetup.server.config.defaultAgentId).toBe('agent_pi');

    const beforeTargets = ok(
      await core.call('conversation.targets', { workspaceId }, admin.session)
    );
    const beforeAssistant = beforeTargets.targets.find(
      (target: { kind: string }) => target.kind === 'assistant'
    );
    expect(beforeAssistant.availability).toBe('unavailable');
    expect(beforeAssistant.defaultLogicalModelId).toBe('core');
    expect(beforeAssistant.unavailableReason).toBe(NO_CORE_SUPPLY);
    expect(beforeDiag.gateway.modelNotice).toBe(CONNECT_PROVIDER);

    // Knowledge maintenance stays OFF by default on a fresh server.
    const serverConfigText = await readFile(join(dataRoot, 'config', 'server.jsonc'), 'utf8');
    expect(JSON.parse(serverConfigText)).not.toHaveProperty('knowledgeMaintenance');

    // Connect ONE official provider through the public API-key operation; zero config files edited.
    ok(
      await core.call(
        'vault.provider-api-key-set',
        { providerId: 'xai', expectedSecretRef: await xaiSecretRef(dataRoot), apiKey: secretKey },
        operator
      )
    );

    const afterDiag = ok(await core.call('diagnostics.app', {}, admin.session));
    expect(afterDiag.providers.diagnostics).toEqual([]);
    expect(afterDiag.boot.subsystems.llmGateway.state).toBe('ready');
    for (const model of afterDiag.gateway.models as Array<{
      id: string;
      routes?: Array<{ providerProfileId: string; providerModel: string; available: boolean }>;
    }>) {
      expect(model.routes).toEqual([
        expect.objectContaining({
          providerProfileId: 'xai',
          providerModel: 'grok-4.7',
          available: true,
        }),
      ]);
    }

    // Personal Assistant conversation works immediately (with no provider/secret exposure).
    upstream.setReply('Hello from fresh Assistant.');
    const privateThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Personal', visibility: 'private' },
        admin.session
      )
    );
    const assistantReply = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId: privateThread.id,
          targetRef: 'internal-role:assistant',
          input: 'Say hello.',
        },
        admin.session,
        randomUUID()
      )
    );
    expect(assistantReply.turn.status).toBe('completed');
    const items = ok(
      await core.call(
        'thread.items',
        { workspaceId, threadId: assistantReply.receivingThreadId, limit: 20 },
        admin.session
      )
    ).items;
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'assistant-message',
          text: 'Hello from fresh Assistant.',
        }),
      ])
    );
    expect(JSON.stringify(assistantReply)).not.toContain('grok-4.7');
    expect(upstream.requests.some((req) => req.authorization === `Bearer ${secretKey}`)).toBe(true);

    // Administration conversation works immediately with shipped Policy defaults (zero manual Policy writes).
    upstream.setReply('Administration is ready.');
    const adminReply = ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Check server status.' },
        admin.session,
        randomUUID()
      )
    );
    expect(adminReply).toMatchObject({
      outcome: 'answered',
      item: { type: 'assistant-message', text: 'Administration is ready.' },
      turn: { status: 'completed' },
    });

    // Without a connected Host, Assistant stays available while default Worker targets report core.
    const afterTargets = ok(
      await core.call('conversation.targets', { workspaceId }, admin.session)
    );
    expect(
      afterTargets.targets.find((target: { kind: string }) => target.kind === 'assistant')
        .availability
    ).toBe('available');
    const workerTarget = afterTargets.targets.find(
      (target: { kind: string }) => target.kind === 'new-task-worker'
    );
    expect(workerTarget).toMatchObject({
      defaultLogicalModelId: 'core',
    });
  }, 180_000);

  it('works from an empty Data Root after connecting one provider by subscription login', async () => {
    const { core, admin, operator } = await openFreshServer();
    const subToken = `xai-sub-${randomBytes(8).toString('hex')}`;
    neverInReplies(subToken, 'xAI subscription token');
    upstream.setSubscriptionToken(subToken);

    // Public GuidedSubscriptionSetup sequence (slot -> device-code login -> oauth profile -> reload);
    // gateway.jsonc, internal-role-profiles.jsonc, server.jsonc, and agents/ stay untouched.
    ok(
      await core.call(
        'provider-subscription.account-create',
        {
          subscriptionProviderId: 'xai',
          accountSlotId: 'team-xai',
          displayName: 'Team xAI',
        },
        admin.session
      )
    );
    ok(
      await core.call(
        'provider-subscription.login-start',
        {
          subscriptionProviderId: 'xai',
          accountSlotId: 'team-xai',
          mode: 'device_code',
        },
        admin.session
      )
    );
    await eventually('subscription login completion', async () => {
      const status = ok(
        await core.call(
          'provider-subscription.account-status',
          { subscriptionProviderId: 'xai', accountSlotId: 'team-xai' },
          admin.session
        )
      );
      return status.status === 'logged_in' ? status : undefined;
    });
    ok(
      await core.call(
        'runtime.file-create',
        {
          id: 'providers/xai-sub.provider.jsonc',
          kind: 'provider',
          content: `${JSON.stringify(
            {
              schemaVersion: 1,
              id: 'xai-sub',
              displayName: 'xAI Subscription',
              kind: 'oauth',
              vendor: 'xai',
              models: ['grok-4.7'],
              extensions: { openkit: { subscriptionAccount: { accountSlotId: 'team-xai' } } },
            },
            null,
            2
          )}\n`,
        },
        operator
      )
    );
    expect(ok(await core.call('runtime.reload', { mode: 'safe' }, admin.session)).status).toBe(
      'applied'
    );

    const diag = ok(await core.call('diagnostics.app', {}, admin.session));
    expect(diag.providers.diagnostics).toEqual([]);
    expect(diag.boot.subsystems.llmGateway.state).toBe('ready');
    const coreModel = diag.gateway.models.find((m: { id: string }) => m.id === 'core');
    expect(coreModel.routes).toEqual([
      expect.objectContaining({
        providerProfileId: 'xai-sub',
        providerModel: 'grok-4.7',
        available: true,
      }),
    ]);

    upstream.setReply('Subscription Assistant ready.');
    const thread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Sub Chat', visibility: 'private' },
        admin.session
      )
    );
    const assistantReply = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId: thread.id,
          targetRef: 'internal-role:assistant',
          input: 'Hello via subscription.',
        },
        admin.session,
        randomUUID()
      )
    );
    expect(assistantReply.turn.status).toBe('completed');

    upstream.setReply('Subscription Administration ready.');
    const adminReply = ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Hello admin via subscription.' },
        admin.session,
        randomUUID()
      )
    );
    expect(adminReply).toMatchObject({
      outcome: 'answered',
      item: { type: 'assistant-message', text: 'Subscription Administration ready.' },
    });
  }, 180_000);

  it('runs the default Worker (agent_pi) on core with a ready Host without manual Agent edits', async () => {
    const { core, dataRoot, admin, operator, place } = await openFreshServer({ withHost: true });
    ok(
      await core.call(
        'vault.provider-api-key-set',
        {
          providerId: 'xai',
          expectedSecretRef: await xaiSecretRef(dataRoot),
          apiKey: `fixture-fresh-worker-key-${randomBytes(8).toString('hex')}`,
        },
        operator
      )
    );

    const host = new OutsideHost(place!);
    host.report = PI_LIVE_REPORT;
    await enrollHost(core, admin);
    await host.connect();
    try {
      // Prepare and activate the shipped default agent_pi image without editing pi.agent.jsonc or server.jsonc.
      const { receivingThreadId: administrationThreadId } = ok(
        await core.call(
          'administration.conversation-submit',
          { input: 'Prepare Pi.' },
          admin.session
        )
      );
      const piContent = await readFile(
        join(dataRoot, 'config', 'agents', 'pi.agent.jsonc'),
        'utf8'
      );
      const piAgent = JSON.parse(piContent);
      expect(piAgent.id).toBe('agent_pi');
      expect(piAgent.models.preferredLogicalModelId).toBe('core');
      const preparedTurn = ok(
        await core.call(
          'worker-environment.prepare',
          {
            administrationThreadId,
            configuration: { expectedRevision: sha256(piContent), fileId: 'agents/pi.agent.jsonc' },
            declaration: piAgent.runtime.image,
            replaceNow: null,
            target: { agentId: 'agent_pi', kind: 'agent' },
          },
          admin.session
        )
      );
      const preparation = await eventually(
        'prepared Pi Worker image',
        async () => {
          const { preparation: state } = ok(
            await core.call(
              'turn.read',
              {
                workspaceId: preparedTurn.workspaceId,
                threadId: administrationThreadId,
                turnId: preparedTurn.turnId,
              },
              admin.session
            )
          );
          return state?.state && state.state !== 'pending' ? state : undefined;
        },
        host
      );
      expect(preparation.state).toBe('resolved');
      ok(await activateImage(core, admin, preparation.result));

      // Submit a Task with NO explicit agentId: Core selects defaultAgentId = agent_pi on core.
      upstream.setReply('Worker model answer.');
      host.worker = async (turn) => {
        await turn.start();
        const inferReply = await turn.infer('Say ok.', 'core');
        expect(inferReply.status).toBe(200);
        turn.say('Default Pi worker finished.');
        await turn.finish();
      };
      const thread = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Work', visibility: 'workspace' },
          admin.session
        )
      );
      const submitted = ok(
        await core.call(
          'conversation.submit',
          {
            workspaceId,
            threadId: thread.id,
            targetRef: 'new-task-worker',
            input: 'Run with the default Worker.',
          },
          admin.session,
          randomUUID()
        )
      );
      const task = {
        workspaceId,
        threadId: submitted.receivingThreadId as string,
        turnId: submitted.turn.id as string,
      };
      const turn = await workerTurn(host, task);
      expect(turn.package.agent.agentId).toBe('agent_pi');
      expect(turn.package.llm.preferredLogicalModelId).toBe('core');
      const final = await endOfTask(core, host, task, admin);
      expect(final.status).toBe('completed');
    } finally {
      await host.disconnect();
    }
  }, 180_000);

  it('never guesses a model for a custom or local provider (A-MED-21, A-MED-41)', async () => {
    const { core, admin, operator } = await openFreshServer();

    // Connect a local/custom provider only; zero official shipped providers connected.
    ok(
      await core.call(
        'runtime.file-create',
        {
          id: 'providers/my-local.provider.jsonc',
          kind: 'provider',
          content: `${JSON.stringify(
            {
              schemaVersion: 1,
              id: 'my-local',
              displayName: 'My Local Endpoint',
              kind: 'local',
              baseUrl: `${upstream.origin}/v1`,
              models: ['local-chat'],
              defaultModel: 'local-chat',
              modelMetadata: { 'local-chat': { limit: { context: 128_000 }, tool_call: true } },
              readiness: { status: 'ready' },
            },
            null,
            2
          )}\n`,
        },
        operator
      )
    );
    expect(ok(await core.call('runtime.reload', { mode: 'safe' }, admin.session)).status).toBe(
      'applied'
    );

    // Shipped tiers stay empty: Core never routes prompts to a custom or local provider without an authored route.
    const diag = ok(await core.call('diagnostics.app', {}, admin.session));
    expect(diag.boot.subsystems.llmGateway.state).toBe('degraded');
    expect(
      diag.gateway.models.every((m: { routes?: unknown[] }) => (m.routes ?? []).length === 0)
    ).toBe(true);

    const targets = ok(await core.call('conversation.targets', { workspaceId }, admin.session));
    const assistant = targets.targets.find(
      (target: { kind: string }) => target.kind === 'assistant'
    );
    expect(assistant.availability).toBe('unavailable');
    expect(assistant.unavailableReason).toBe(NO_CORE_SUPPLY);

    const beforeCalls = upstream.requests.length;
    const response = await core.send(
      '/v1/responses',
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'core', input: 'Do not guess.' }),
      },
      admin.session
    );
    expect(response.status).toBe(503);
    expect(upstream.requests.length).toBe(beforeCalls);
  }, 180_000);

  it('refuses a real Worker Turn on a tagged release when the development image has no pinned release image or still needs updating', async () => {
    const pinnedImageRef = `ghcr.io/lingkaix/openkit-worker-runtimes@sha256:${'a'.repeat(64)}`;

    // Case 1: tagged release whose release-identity.json omits workerImage.reference.
    {
      const dataRoot = await copyRoot(seedRoot);
      const place = await configureHost(dataRoot);
      const core = await startCore({
        dataRoot,
        mode: 'server',
        identified: true,
        releaseTag: 'v0.2.0-rc.8',
        env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
      });
      const admin = await openSession(core, 'administrator');
      const operator = await openOperator(core, admin);
      const secretKey = `fixture-release-missing-xai-${randomBytes(8).toString('hex')}`;
      neverInReplies(secretKey, 'connected official provider API key');
      ok(
        await core.call(
          'vault.provider-api-key-set',
          { providerId: 'xai', expectedSecretRef: await xaiSecretRef(dataRoot), apiKey: secretKey },
          operator
        )
      );
      const host = new OutsideHost(place);
      host.report = PI_LIVE_REPORT;
      await enrollHost(core, admin);
      await host.connect();
      try {
        const thread = ok(
          await core.call(
            'thread.create',
            { workspaceId, name: 'Tagged release missing image', visibility: 'workspace' },
            admin.session
          )
        );
        const refused = await core.call(
          'turn.start',
          {
            workspaceId,
            threadId: thread.id,
            agentId: 'agent_pi',
            input: 'Run on a tagged release without a pinned Worker image.',
          },
          admin.session,
          randomUUID()
        );
        expect(refused.status).toBe(409);
        expect(refused.body?.code).toBe('agent_not_ready');
        expect(refused.body?.message).toContain(
          'Release v0.2.0-rc.8 does not include a pinned Worker image reference. Set runtime.image.ref on this Agent or install a release that carries workerImage.reference.'
        );
      } finally {
        await host.disconnect();
      }
      await core.stop();
    }

    // Case 2: tagged release with a pinned workerImage.reference running on an Agent still carrying :dev.
    {
      const dataRoot = await copyRoot(seedRoot);
      const place = await configureHost(dataRoot);
      const core = await startCore({
        dataRoot,
        mode: 'server',
        identified: true,
        releaseTag: 'v0.2.0-rc.8',
        workerImageRef: pinnedImageRef,
        env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
      });
      const admin = await openSession(core, 'administrator');
      const operator = await openOperator(core, admin);
      const secretKey = `fixture-release-pinned-xai-${randomBytes(8).toString('hex')}`;
      neverInReplies(secretKey, 'connected official provider API key');
      ok(
        await core.call(
          'vault.provider-api-key-set',
          { providerId: 'xai', expectedSecretRef: await xaiSecretRef(dataRoot), apiKey: secretKey },
          operator
        )
      );
      const host = new OutsideHost(place);
      host.report = PI_LIVE_REPORT;
      await enrollHost(core, admin);
      await host.connect();
      try {
        const thread = ok(
          await core.call(
            'thread.create',
            { workspaceId, name: 'Tagged release dev image', visibility: 'workspace' },
            admin.session
          )
        );
        const refused = await core.call(
          'turn.start',
          {
            workspaceId,
            threadId: thread.id,
            agentId: 'agent_pi',
            input: 'Run on a tagged release with an unpinned dev Agent.',
          },
          admin.session,
          randomUUID()
        );
        expect(refused.status).toBe(409);
        expect(refused.body?.code).toBe('agent_not_ready');
        expect(refused.body?.message).toContain('openkit/worker-runtimes:dev');
        expect(refused.body?.message).toContain(pinnedImageRef);
      } finally {
        await host.disconnect();
      }
      await core.stop();
    }
  }, 180_000);

  it('keeps the same reason when a member reads a Worker failure after admission (A-MED-21)', async () => {
    const dataRoot = await copyRoot(seedRoot);
    const place = await configureHost(dataRoot);
    // Enable sign-up so we can exercise an ordinary non-admin member beside the server administrator.
    const serverPath = join(dataRoot, 'config', 'server.jsonc');
    const serverJson = JSON.parse(await readFile(serverPath, 'utf8'));
    await writeFile(
      serverPath,
      JSON.stringify({
        ...serverJson,
        auth: { ...(serverJson.auth ?? {}), signup: { enabled: true } },
      })
    );

    const core = await startCore({
      dataRoot,
      mode: 'server',
      identified: true,
      env: { NODE_OPTIONS: officialProviderRedirectImport(upstream.origin) },
    });
    const admin = await openSession(core, 'administrator');
    const operator = await openOperator(core, admin);
    const member = await openSession(core, 'member', 'sign-up');
    const memberWorkspaces = ok(await core.call('workspace.list', {}, member.session))
      .items as Array<{ readonly workspace: { readonly id: string } }>;
    const memberWorkspaceId = memberWorkspaces[0]!.workspace.id;

    const host = new OutsideHost(place);
    host.report = PI_LIVE_REPORT;
    await enrollHost(core, admin);
    try {
      const targets = async (person: Person, ws: string) =>
        ok(await core.call('conversation.targets', { workspaceId: ws }, person.session)).targets;
      const checkSupply = async (person: Person, ws: string) => {
        const rows = await targets(person, ws);
        for (const kind of ['assistant', 'new-task-worker']) {
          expect(rows.find((row: { kind: string }) => row.kind === kind)).toMatchObject({
            availability: 'unavailable',
            defaultLogicalModelId: 'core',
            unavailableReason: NO_CORE_SUPPLY,
          });
        }
      };
      await checkSupply(admin, workspaceId);
      await checkSupply(member, memberWorkspaceId);
      ok(
        await core.call(
          'vault.provider-api-key-set',
          {
            providerId: 'xai',
            expectedSecretRef: await xaiSecretRef(dataRoot),
            apiKey: `fixture-${randomBytes(8).toString('hex')}`,
          },
          operator
        )
      );
      expect(
        ok(await core.call('diagnostics.app', {}, admin.session)).gateway.modelNotice
      ).toBeNull();
      await host.connect();
      const preparation = await prepareImage(core, host, admin, 'agents/pi.agent.jsonc');
      expect(preparation.state).toBe('resolved');
      ok(await activateImage(core, admin, preparation.result));
      await host.disconnect();

      // Core checks setup before it waits for a Host. Keep the member's Turn behind that wait.
      const first = await startTask(core, workspaceId, admin);
      await expect
        .poll(async () => (await readTask(core, first, admin)).startWait?.reason, {
          timeout: 20_000,
        })
        .toBe('no_host_connected');
      const task = await startTask(core, memberWorkspaceId, member);
      const gatewayPath = join(dataRoot, 'config', 'gateway.jsonc');
      const gateway = JSON.parse(await readFile(gatewayPath, 'utf8'));
      const chosen = gateway.logicalModels.find((model: { id: string }) => model.id === 'core');
      const checkUnavailable = async () => {
        await writeFile(gatewayPath, JSON.stringify(gateway));
        expect(ok(await core.call('runtime.reload', { mode: 'safe' }, admin.session)).status).toBe(
          'applied'
        );
        await checkSupply(member, memberWorkspaceId);
        expect(ok(await core.call('diagnostics.app', {}, admin.session)).gateway.modelNotice).toBe(
          'Model "core" has no usable provider now.'
        );
      };
      chosen.contextManagement[0].compactThreshold = 1_000_000;
      await checkUnavailable();
      chosen.contextManagement[0].compactThreshold = 128_000;
      const nested = { ...chosen, id: 'nested', displayName: 'Nested', routes: [] };
      gateway.logicalModels.push(nested);
      chosen.routes = [{ id: 'pool', logicalModelId: nested.id }];
      await checkUnavailable();
      ok(await core.call('turn.interrupt', { ...first }, admin.session));
      const ended = await endOfTask(core, host, task, member);
      expect(ended).toMatchObject({
        status: 'failed',
        error: { code: 'agent_not_ready', message: NO_CORE_SUPPLY },
      });
      expect(host.turns).toHaveLength(0);
    } finally {
      await host.disconnect();
    }
    await core.stop();
  }, 180_000);

  it('checks a requested name before the Agent allowance and keeps the Gateway default when disabled (A-MED-21)', async () => {
    const { core, admin, dataRoot } = await openFreshServer({ withHost: true });
    const piPath = join(dataRoot, 'config', 'agents', 'pi.agent.jsonc');
    const pi = JSON.parse(await readFile(piPath, 'utf8'));
    pi.models = {
      ...pi.models,
      preferredLogicalModelId: 'alpha',
      allowedLogicalModelIds: ['alpha'],
    };
    await writeFile(piPath, JSON.stringify(pi));
    const gatewayPath = join(dataRoot, 'config', 'gateway.jsonc');
    const gateway = JSON.parse(await readFile(gatewayPath, 'utf8'));
    gateway.logicalModels.push({
      id: 'alpha',
      displayName: 'Alpha',
      routes: [],
      contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
    });
    await writeFile(gatewayPath, JSON.stringify(gateway));
    expect(ok(await core.call('runtime.reload', { mode: 'safe' }, admin.session)).status).toBe(
      'applied'
    );
    const thread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Model', visibility: 'workspace' },
        admin.session
      )
    );
    const result = await core.call(
      'turn.start',
      {
        workspaceId,
        threadId: thread.id,
        agentId: 'agent_pi',
        modelId: 'beta',
        input: 'Use beta.',
      },
      admin.session,
      randomUUID()
    );
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      code: 'agent_not_ready',
      message: 'This server has no model named "beta".',
    });

    gateway.enabled = false;
    await writeFile(gatewayPath, JSON.stringify(gateway));
    expect(ok(await core.call('runtime.reload', { mode: 'safe' }, admin.session)).status).toBe(
      'applied'
    );
    const diag = ok(await core.call('diagnostics.app', {}, admin.session));
    expect(diag.gateway).toMatchObject({
      defaultModelId: 'core',
      status: 'disabled',
      models: [],
      modelNotice: CONNECT_PROVIDER,
    });
    const targets = ok(
      await core.call('conversation.targets', { workspaceId }, admin.session)
    ).targets;
    expect(targets.find((row: { kind: string }) => row.kind === 'assistant')).toMatchObject({
      defaultLogicalModelId: 'core',
      unavailableReason: NO_CORE_SUPPLY,
    });
    await core.stop();
  }, 180_000);
});
