import { createServer } from 'node:http';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  readStandingConfig,
} from '../../../nanocore/src/test-support/core-process.js';
import { STAND_IN_LOGICAL_MODEL } from './stand-in-workers.js';

/**
 * Publishes the secret-free simulator provider, Gateway routes (`reasoning` default + `core`
 * for shipped Worker templates), and internal-role profiles through public `config.read` and
 * `config.apply` on a running S2 SQLite Core.
 *
 * @param core Running Core public operation caller.
 * @param caller Authorized local (`{}`) or server administrator headers.
 * @param providerBaseUrl Optional loopback endpoint for Assistant inference.
 */
export async function configureSimulatorInference(
  core: Core,
  caller: Caller,
  providerBaseUrl?: string
): Promise<void> {
  const providerKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'agent-openrouter',
  };
  const providerPrior = await readStandingConfig(core, caller, providerKey);
  await applyStandingConfig(
    core,
    caller,
    providerKey,
    {
      schemaVersion: 2,
      id: 'agent-openrouter',
      displayName: 'Agent OpenRouter test local',
      kind: 'local',
      ...(providerBaseUrl ? { baseUrl: providerBaseUrl } : {}),
      defaultModel: 'openai/gpt-5.2',
      models: ['openai/gpt-5.2'],
      credentialSource: { kind: 'none' },
    },
    providerPrior,
    'Publish simulator provider for Web E2E fixture.'
  );

  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gatewayPrior = await readStandingConfig(core, caller, gatewayKey);
  await applyStandingConfig(
    core,
    caller,
    gatewayKey,
    {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'reasoning',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'reasoning',
          displayName: 'Reasoning',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'simulator',
              providerProfileId: 'agent-openrouter',
              providerModel: 'openai/gpt-5.2',
            },
          ],
        },
        {
          id: STAND_IN_LOGICAL_MODEL.id,
          displayName: STAND_IN_LOGICAL_MODEL.displayName,
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: `simulator-${STAND_IN_LOGICAL_MODEL.id}`,
              providerProfileId: 'agent-openrouter',
              providerModel: 'openai/gpt-5.2',
            },
          ],
        },
      ],
    },
    gatewayPrior,
    'Publish simulator Gateway routes for Web E2E fixture.'
  );

  const rolesKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'internal-roles',
    instanceId: 'default',
  };
  const rolesPrior = await readStandingConfig(core, caller, rolesKey);
  await applyStandingConfig(
    core,
    caller,
    rolesKey,
    {
      schemaVersion: 1,
      defaultLogicalModelId: 'reasoning',
      profiles: [
        {
          id: 'assistant-default',
          roleId: 'assistant',
          preferredLogicalModelId: 'reasoning',
          compatibleLogicalModelIds: ['reasoning'],
          requiredLogicalModelCapabilities: ['chat-completions'],
        },
        {
          id: 'knowledge-manager-default',
          roleId: 'knowledge-manager',
          preferredLogicalModelId: 'reasoning',
          compatibleLogicalModelIds: ['reasoning'],
          requiredLogicalModelCapabilities: ['chat-completions'],
        },
      ],
    },
    rolesPrior,
    'Publish simulator internal-role profiles for Web E2E fixture.'
  );
}

/** Fixed answer sent by the configured Assistant test provider. */
export const FIXTURE_ASSISTANT_ANSWER = 'Hello from the test provider.';

/** Serves a complete answer over the real Gateway Chat Completions transport on loopback. */
export async function startFixtureAssistantProvider(): Promise<{
  baseUrl: string;
  stop(): Promise<void>;
}> {
  const server = createServer((request, response) => {
    request.resume();
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const chunk = {
      id: 'chatcmpl-web-e2e',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'openai/gpt-5.2',
    };
    const events = [
      {
        ...chunk,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: FIXTURE_ASSISTANT_ANSWER },
            finish_reason: null,
          },
        ],
      },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      {
        ...chunk,
        choices: [],
        usage: { prompt_tokens: 7, completion_tokens: 6, total_tokens: 13 },
      },
    ];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const frames = events.map((event) => JSON.stringify(event));
    frames.push('[DONE]');
    response.end(frames.map((frame) => `data: ${frame}\n\n`).join(''));
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('The fixture Assistant provider did not bind to loopback.');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    stop: () =>
      new Promise<void>((done, reject) => {
        server.close((error) => (error ? reject(error) : done()));
      }),
  };
}
