import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  endsWhenItsCaseEnds,
  ok,
  type Person,
  readStandingConfig,
} from './core-process.js';

/** What the stand-in model answers to one inference request. */
export type ModelReply =
  | { readonly text: string }
  | {
      readonly toolCalls: readonly { readonly name: string; readonly arguments: unknown }[];
    }
  /** Sends the text and then keeps the answer open until the case settles it. */
  | { readonly text: string; readonly hold: true }
  /** Sends the text and then loses the connection before the answer is complete. */
  | { readonly text: string; readonly drop: true }
  /** Refuses the request with one HTTP status. */
  | { readonly status: number; readonly message: string };

/** One inference request exactly as the provider received it. */
export interface ModelRequest {
  readonly authorization: string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: The provider wire is an external format.
  readonly body: any;
  readonly raw: string;
}

/** Reads the function names exactly as the Provider received them. */
export const toolNames = ({ body }: ModelRequest): string[] =>
  (body?.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);

/**
 * Runs an OpenAI-compatible model provider on loopback, so that a real Core completes real inference without a network.
 *
 * `answer` decides each reply and can be replaced between the steps of a case. It may take its time,
 * so that something else happens while the model works.
 */
export async function startModelProvider(
  answer: (request: ModelRequest) => ModelReply | Promise<ModelReply> = () => ({
    text: 'Understood.',
  })
) {
  const requests: ModelRequest[] = [];
  const held = new Map<ServerResponse, () => void>();
  let closing: Promise<void> | undefined;
  const provider = {
    baseUrl: '',
    requests,
    answer,
    /** The number of answers that Core still waits for. */
    waiting: () => held.size,
    /** Completes every held answer, or loses its connection. */
    settle: (how: 'complete' | 'lose') => {
      for (const [response, complete] of [...held])
        if (how === 'complete') complete();
        else response.destroy();
    },
    close: (): Promise<void> => Promise.resolve(),
  };
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += String(chunk);
    });
    request.on('end', async () => {
      const received = {
        authorization: request.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
        raw,
      };
      requests.push(received);
      const reply = await provider.answer(received);
      const id = `chatcmpl-${randomUUID()}`;
      const send = (delta: unknown, finish: string | null, usage?: unknown) =>
        response.write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: 1,
            model: received.body?.model,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(usage ? { usage } : {}),
          })}\n\n`
        );
      const usage = { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 };
      if ('status' in reply) {
        response.writeHead(reply.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: reply.message } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if ('toolCalls' in reply) {
        send(
          {
            role: 'assistant',
            tool_calls: reply.toolCalls.map((call, index) => ({
              index,
              id: `call_${randomUUID()}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          },
          null
        );
        send({}, 'tool_calls', usage);
      } else {
        send({ role: 'assistant', content: reply.text }, null);
        if ('hold' in reply) {
          held.set(response, () => {
            send({}, 'stop', usage);
            response.end('data: [DONE]\n\n');
          });
          response.once('close', () => held.delete(response));
          return;
        }
        if ('drop' in reply) {
          setTimeout(() => response.destroy(), 50);
          return;
        }
        send({}, 'stop', usage);
      }
      response.end('data: [DONE]\n\n');
    });
  });
  provider.close = () => {
    if (closing) return closing;
    if (!server.listening) return Promise.resolve();
    provider.settle('lose');
    server.closeAllConnections();
    closing = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    return closing;
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The model provider has no port.');
  provider.baseUrl = `http://127.0.0.1:${address.port}/v1`;
  endsWhenItsCaseEnds(
    'model provider',
    () => server.listening,
    () => provider.close()
  );
  return provider;
}

export type ModelProvider = Awaited<ReturnType<typeof startModelProvider>>;

export function standInProviderFields(provider: ModelProvider) {
  return {
    id: 'provider_stand_in',
    displayName: 'Stand-in model provider',
    kind: 'local',
    baseUrl: provider.baseUrl,
    models: ['stand-in-model'],
    defaultModel: 'stand-in-model',
    modelMetadata: { 'stand-in-model': { limit: { context: 200_000 }, tool_call: true } },
  };
}

export function withStandInRoutes(gateway: {
  defaultLogicalModelId?: string;
  logicalModels: { id: string }[];
}) {
  const targetModelId = gateway.defaultLogicalModelId ?? 'core';
  const logicalModels = gateway.logicalModels.map((model) =>
    model.id === targetModelId || model.id === 'smart'
      ? {
          ...model,
          contextManagement: [{ type: 'compaction', compactThreshold: 150_000 }],
          routes: [
            {
              id: `${model.id}-stand-in`,
              providerProfileId: 'provider_stand_in',
              providerModel: 'stand-in-model',
            },
          ],
        }
      : model
  );
  return { ...gateway, logicalModels };
}

/**
 * Publishes the stand-in model provider and routes the shipped default logical models to it
 * through public `config.read` and `config.apply` on a running current-shape Core.
 *
 * @param credential Provider fields that name a typed credential source, when the case needs one.
 */
export async function configureModelProvider(
  core: Core,
  caller: Caller,
  provider: ModelProvider,
  credential: Readonly<Record<string, unknown>> = {}
): Promise<void> {
  const providerKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'provider_stand_in',
  };
  const providerPrior = await readStandingConfig(core, caller, providerKey);
  await applyStandingConfig(
    core,
    caller,
    providerKey,
    {
      schemaVersion: 2,
      ...standInProviderFields(provider),
      credentialSource: { kind: 'none' },
      ...credential,
    },
    providerPrior,
    'Publish stand-in model provider for test fixture.'
  );
  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gatewayPrior = await readStandingConfig(core, caller, gatewayKey);
  if (!gatewayPrior.currentRevisionId || !gatewayPrior.document) {
    throw new Error('Expected selected Server gateway configuration before stand-in routing.');
  }
  await applyStandingConfig(
    core,
    caller,
    gatewayKey,
    withStandInRoutes(gatewayPrior.document),
    gatewayPrior,
    'Route default logical models to stand-in provider for test fixture.'
  );
}

/**
 * Retired stopped-root file writer removed under Decision 9030.
 * Call `configureModelProvider(core, caller, provider, credential)` against a running Core instead.
 */
export async function useModelProvider(
  _dataRoot: string,
  _provider: ModelProvider,
  _credential: Readonly<Record<string, unknown>> = {}
): Promise<void> {
  throw new Error(
    'Retired legacy model-provider file setup is removed (9030): call configureModelProvider(core, caller, provider, credential) against a running current-shape Core instead.'
  );
}

/** Reads the result that Core returned to the model for its last tool call. */
export function lastToolResult(request: ModelRequest): unknown {
  const last = request.body?.messages?.at(-1);
  if (last?.role !== 'tool') return undefined;
  const text =
    typeof last.content === 'string'
      ? last.content
      : last.content.map((part: { text?: string }) => part.text ?? '').join('');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Has the model prepare the shipped conversation defaults as a Policy candidate, and changes nothing. */
export const proposeConversationDefaults = (
  core: Core,
  provider: ModelProvider,
  administrator: Person
) =>
  proposePolicy(core, provider, administrator, (document, shipped) => ({
    ...document,
    statements: [...document.statements, ...shipped],
  }));

/** Has the model prepare a change of the server Policy as a candidate, and changes nothing. */
export async function proposePolicy(
  core: Core,
  provider: ModelProvider,
  administrator: Person,
  // biome-ignore lint/suspicious/noExplicitAny: The Policy schema checks the proposed document.
  revise: (document: any, shipped: readonly any[]) => object
) {
  const before = provider.answer;
  // biome-ignore lint/suspicious/noExplicitAny: The candidate is passed back unread.
  let proposal: any;
  let refusal: unknown;
  provider.answer = (request) => {
    // biome-ignore lint/suspicious/noExplicitAny: The tool result is read by its documented members.
    const result = lastToolResult(request) as any;
    if (!result)
      return {
        toolCalls: [
          {
            name: 'administration_configuration_read',
            arguments: { targetFamily: 'policy', targetId: 'server' },
          },
        ],
      };
    if (result.candidate) {
      proposal = result;
      return { text: 'The candidate is ready for review.' };
    }
    if (!result.configuration) {
      refusal = result;
      return { text: 'There is no candidate.' };
    }
    return {
      toolCalls: [
        {
          name: 'administration_configuration_propose',
          arguments: {
            targetFamily: 'policy',
            targetId: 'server',
            expectedRevision: result.expectedRevision,
            changes: {
              proposed: revise(result.configuration, result.shippedDefaults?.statements ?? []),
              rationale: 'A case needs it.',
            },
          },
        },
      ],
    };
  };
  try {
    ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Prepare the change of the Policy.' },
        administrator.session
      )
    );
  } finally {
    provider.answer = before;
  }
  if (!proposal)
    throw new Error(
      `The administration conversation prepared no candidate: ${JSON.stringify(refusal)}`
    );
  return {
    candidate: proposal.candidate,
    confirmation: proposal.confirmation,
  } as Readonly<Record<string, unknown>>;
}

/** Lets the Assistant answer in conversations: the administrator reviews and applies the shipped defaults. */
export async function admitConversations(
  core: Core,
  provider: ModelProvider,
  administrator: Person
): Promise<void> {
  const proposal = await proposeConversationDefaults(core, provider, administrator);
  ok(await core.call('administration.configuration-apply', proposal, administrator.session));
}
