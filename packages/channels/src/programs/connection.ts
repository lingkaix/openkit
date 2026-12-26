import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import type {
  ChannelError,
  ChannelOutcome,
  ChannelRequest,
  ChannelSend,
} from '@openkit/protocol/channel';

/** Without an answer for this long, the server that started this program is gone. */
const SILENCE_MS = 90_000;
/** A program that cannot reach its platform still shows that it is alive. */
const REPORT_MS = 60_000;

type Params<Method extends ChannelRequest['method']> = Omit<
  Extract<ChannelRequest, { method: Method }>['params'],
  'session'
>;
type Reply = { readonly result: unknown } | { readonly error: ChannelError };

/** An answer that a repeated request would not change. */
class Refused extends Error {}

/**
 * The connection of an official program to the server that started it. One JSON-RPC message stands on
 * each line of the pipe. When the input closes or stays silent, or the session is over, the process ends.
 */
export function openConnection() {
  const session = process.argv[2]!;
  const waiting = new Map<string, (reply: Reply) => void>();
  let silence: NodeJS.Timeout | undefined;
  const listen = () => {
    clearTimeout(silence);
    if (waiting.size > 0) silence = setTimeout(() => process.exit(), SILENCE_MS);
  };
  createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id, ...reply } = JSON.parse(line);
      waiting.get(id)?.(reply);
      waiting.delete(id);
      listen();
    })
    .on('close', () => process.exit());

  /** Stands from the moment at which the program decides to end. */
  let ending: Promise<never> | undefined;
  const stop = new AbortController();
  const ended: AbortSignal = stop.signal;

  /**
   * One request, repeated until it has an answer. When the program ends, only its last reports go on.
   * Every other request then starts nothing more, and its answer cannot end the process before them.
   */
  async function call(method: string, params: object, isLast = false): Promise<unknown> {
    // The last reports stand behind the earlier ones, so an earlier one may not hold them back.
    const giveWay = () => (method === 'status' ? undefined : ending);
    for (let pause = 1; ; pause = Math.min(pause * 2, 30)) {
      if (ending && !isLast) return giveWay();
      const id = randomUUID();
      const reply = await new Promise<Reply>((resolve) => {
        waiting.set(id, resolve);
        if (waiting.size === 1) listen();
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, params: { session, ...params } })}\n`
        );
      });
      if ('result' in reply) return reply.result;
      const { error } = reply;
      if (error.code === -32004 || error.code === -32603) {
        const seconds = error.code === -32004 ? error.data.retryAfterSeconds : pause;
        await wait(seconds * 1000, undefined, isLast ? {} : { signal: ended }).catch(() => {});
      } else if (ending) return giveWay();
      // OpenKit starts a new process for a new session.
      else if (error.code === -32001 || error.code === -32006) process.exit();
      else throw new Refused(error.message);
    }
  }

  let report = 0;
  let reported: Promise<unknown> = Promise.resolve();
  const status = (
    state:
      | { state: 'ready'; account: object }
      | { state: 'problem'; text: string }
      | ({ state: 'stopped' } & Params<'next'>),
    isLast = false
  ) => {
    report += 1;
    const params = { report, ...state };
    // A lower report is refused after a higher one, so they go out one after the other.
    reported = reported.then(() => call('status', params, isLast));
    return reported;
  };
  let isWorking = false;
  let continueSending = () => {};
  let reminder: NodeJS.Timeout | undefined;
  const places = new Map<string, Promise<void>>();
  /** The last message that this program sent, and the one that it is sending now. */
  let last: Params<'next'> = { after: 0, outcome: null };
  let sending: Promise<void> | undefined;

  /** The platform does not work now. The text is fixed, and holds nothing that the platform sent. */
  async function problem(text: string) {
    if (ending) return ending;
    clearInterval(reminder);
    reminder = setInterval(() => void status({ state: 'problem', text }), REPORT_MS);
    isWorking = false;
    await status({ state: 'problem', text });
  }

  return {
    session,
    call,
    /** Starts the session and returns the secrets of the connection. */
    async start(name: string, version: string, input: boolean, textLimit: number) {
      const params: Params<'initialize'> = {
        protocolVersion: 1,
        replaces: null,
        program: { name, version },
        capabilities: { input, textLimit },
      };
      return (await call('initialize', params)) as {
        readonly settings: Readonly<Record<string, unknown>>;
        readonly secrets: Readonly<Record<string, string>>;
      };
    },
    /** The platform works, under this account. */
    async ready(account: { readonly id: string; readonly name: string }) {
      if (ending) return;
      clearInterval(reminder);
      const acknowledged = status({ state: 'ready', account });
      const own = report;
      await acknowledged;
      // A problem can come up before the answer to this report.
      if (report !== own) return;
      isWorking = true;
      continueSending();
    },
    problem,
    /** Aborted when the program decides to end. From then on it opens nothing at its platform. */
    ended,
    /** Hands in a message of a person. Those of one place keep their order. */
    receive(message: Params<'message'>) {
      const { place } = message;
      const done = (places.get(place) ?? Promise.resolve())
        .then(() => call('message', message))
        // OpenKit has decided about this message; the next one of the person still counts.
        .then(
          () => {},
          (error) => {
            if (!(error instanceof Refused)) throw error;
          }
        )
        .then(() => {
          if (places.get(place) === done) places.delete(place);
        });
      places.set(place, done);
    },
    /** Sends what OpenKit hands out, one message at a time, and reports each result at once. */
    async sendMessages(send: (message: ChannelSend) => Promise<ChannelOutcome>) {
      let isReported = true;
      for (;;) {
        if (isReported && !isWorking)
          await new Promise<void>((resolve) => {
            continueSending = resolve;
          });
        const { send: message } = (await call('next', last)) as { send: ChannelSend | null };
        if (ending) return;
        isReported = message === null;
        if (!message) continue;
        if (message.number <= last.after) {
          // A number is sent at most once. The next question says again how it went.
          await wait(1000);
          continue;
        }
        sending = send(message).then((outcome) => {
          last = { after: message.number, outcome };
        });
        await sending;
        if (ending) return;
      }
    },
    /**
     * Ends the program for a reason that only a person can change. The open message is finished first,
     * and its result goes out with the last report, so that no other message is handed out for it. The
     * reason is reported once, however long OpenKit takes to answer.
     */
    end(text: string): Promise<never> {
      if (ending) return ending;
      clearInterval(reminder);
      ending = (async () => {
        await sending;
        // OpenKit can refuse the reason, because the connection is off already. The result still counts.
        await status({ state: 'problem', text }, true);
        await status({ state: 'stopped', ...last }, true);
        process.exit();
      })();
      stop.abort();
      return ending;
    },
  };
}
