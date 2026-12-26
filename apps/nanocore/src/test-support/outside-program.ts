import { randomUUID } from 'node:crypto';
import type { ChannelRequest, ChannelResponse, ChannelSend } from '@openkit/protocol/channel';
import { type Core, neverInReplies, requireNothingInternal } from './core-process.js';

type WithoutSession<T> = T extends unknown ? Omit<T, 'session'> : never;
type Params<M extends ChannelRequest['method']> = WithoutSession<
  Extract<ChannelRequest, { method: M }>['params']
>;

export type OutsideProgram = Awaited<ReturnType<typeof startProgram>>;

/**
 * Starts the program of a person on the public program address, with the key that the App showed.
 *
 * @param replaces The session of an earlier copy that this one takes over.
 */
export async function startProgram(
  core: Core,
  key: string,
  { input = true, replaces = null }: { input?: boolean; replaces?: string | null } = {}
) {
  neverInReplies(key, 'the key of a program');
  const session = randomUUID();
  let report = 0;

  /** Sends one request. `status` is the HTTP status and `answer` is the JSON-RPC response, if any. */
  async function ask<M extends ChannelRequest['method']>(method: M, params: Params<M>) {
    const response = await core.send('/api/channels/program', {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        ...{ jsonrpc: '2.0', id: randomUUID(), method },
        params: { session, ...params },
      }),
    });
    const text = await response.text();
    requireNothingInternal(text, `the program address, ${method}`, core.dataRoot);
    const answer = response.status === 200 ? (JSON.parse(text) as ChannelResponse) : null;
    return { status: response.status, answer };
  }
  async function done<M extends ChannelRequest['method']>(method: M, params: Params<M>) {
    const { status, answer } = await ask(method, params);
    if (!answer || 'error' in answer)
      throw new Error(`${method} was refused: ${status} ${JSON.stringify(answer?.error)}`);
    return answer.result;
  }

  const program = {
    session,
    ask,
    /** The program has logged in to the outside account. */
    ready: (account = 'account-one') => {
      report += 1;
      return done('status', { report, state: 'ready', account: { id: account, name: 'Bridge' } });
    },
    /** A message of `sender` arrives from the outside place. */
    message: (place: string, sender: string, text: string) =>
      done('message', {
        ...{ id: randomUUID(), place, sender, text },
        time: new Date().toISOString(),
      }),
    /** Asks once for the next text to send. */
    next: async (): Promise<ChannelSend | null> => {
      const result = await done('next', { after: 0, outcome: null });
      return 'send' in result ? result.send : null;
    },
  };
  await done('initialize', {
    protocolVersion: 1,
    replaces,
    program: { name: 'bridge', version: '1.0' },
    capabilities: { input, textLimit: 1000 },
  });
  await program.ready();
  return program;
}
