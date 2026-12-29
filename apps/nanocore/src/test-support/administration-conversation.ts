import { type Core, ok, type Person } from './core-process.js';
import { lastToolResult, type ModelProvider } from './model-provider-stub.js';

type ModelCall = { readonly name: string; readonly arguments: unknown };

/** What the model does next, from the results of its earlier calls in this message. */
export type ModelStep = (
  // biome-ignore lint/suspicious/noExplicitAny: The model reads the documented members of each result.
  results: readonly any[]
) => ModelCall | Promise<ModelCall>;

/**
 * An administrator writes one message, and the model makes these calls, one after the other, before it answers.
 *
 * @returns The Turn of the message, its private Thread, and what each call gave to the model.
 */
export async function administer(
  core: Core,
  provider: ModelProvider,
  administrator: Person,
  steps: readonly ModelStep[],
  threadId?: string
) {
  const before = provider.answer;
  // biome-ignore lint/suspicious/noExplicitAny: Each case reads the documented members of its own results.
  const results: any[] = [];
  provider.answer = async (request) => {
    const result = lastToolResult(request);
    if (result !== undefined) results.push(result);
    const step = steps[results.length];
    return step ? { toolCalls: [await step(results)] } : { text: 'That is what I found.' };
  };
  try {
    const { turn, originatingWorkspaceId } = ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Please look after the server.', ...(threadId ? { threadId } : {}) },
        administrator.session
      )
    );
    return {
      workspaceId: originatingWorkspaceId as string,
      threadId: turn.threadId as string,
      turnId: turn.id as string,
      results,
    };
  } finally {
    provider.answer = before;
  }
}

/** The model prepares another name for the model provider, which changes nothing by itself. */
export const renameProvider = (displayName: string): readonly ModelStep[] => [
  () => ({
    name: 'administration_configuration_read',
    arguments: { targetFamily: 'provider', targetId: 'provider_stand_in' },
  }),
  ([{ expectedRevision, readSet }]) => ({
    name: 'administration_configuration_propose',
    arguments: {
      targetFamily: 'provider',
      targetId: 'provider_stand_in',
      expectedRevision,
      ...(readSet !== undefined ? { readSet } : {}),
      changes: { displayName },
    },
  }),
];
