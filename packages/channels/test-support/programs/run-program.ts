import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  type ChannelOutcome,
  ChannelRequestSchema,
  type ChannelSend,
} from '@openkit/protocol/channel';
import { startProgram } from '../../src/program-process.js';

type Request = { readonly id: string; readonly method: string; readonly params: any };
type Answer = { readonly result: unknown } | { readonly error: object };

/** Starts a bundled official program as the worker does, and answers its requests as OpenKit does. */
export function runProgram(file: string, secrets: Readonly<Record<string, string>>) {
  const session = randomUUID();
  const requests: Request[] = [];
  let output = '';
  let changed = Promise.withResolvers<void>();
  /** A poll without an answer yet. */
  let poll: Request | undefined;
  let highest = 0;

  const reply = ({ id }: Request, answer: Answer) =>
    program.write({ jsonrpc: '2.0', id, ...answer });
  const program = startProgram(pathToFileURL(file), session, (frame) => {
    output += frame.toString();
    const request: Request = JSON.parse(frame.toString());
    // The login call exists only on the pipe of an official program.
    if (request.method !== 'login') ChannelRequestSchema.parse(request);
    requests.push(request);
    if (request.method === 'next') poll = request;
    else
      void Promise.resolve(run.answers[request.method]?.(request.params)).then((answer) =>
        reply(request, answer ?? { result: {} })
      );
    changed.resolve();
    changed = Promise.withResolvers();
  });

  const run = {
    session,
    requests,
    exit: program.exit,
    close: program.close,
    /** All that the program wrote. */
    output: () => output,
    /** Answers other than an empty result, by method. A promise lets the program wait for its answer. */
    answers: {
      initialize: ({ protocolVersion, capabilities }) => ({
        result: { protocolVersion, capabilities, settings: {}, secrets },
      }),
    } as Record<string, (params: any) => Answer | undefined | Promise<Answer | undefined>>,
    /** The parameters of the first request that fits, also of one that is still to come. */
    async request(method: string, fits: (params: any) => boolean = () => true): Promise<any> {
      for (;;) {
        const found = requests.find((one) => one.method === method && fits(one.params));
        if (found) return found.params;
        await changed.promise;
      }
    },
    /** Hands out one message and returns the result that the program reports. */
    async send(
      message: Omit<ChannelSend, 'number'>,
      number = highest + 1
    ): Promise<ChannelOutcome> {
      while (!poll) await changed.promise;
      const waiting = poll;
      poll = undefined;
      highest = Math.max(highest, number);
      reply(waiting, { result: { send: { number, ...message } } });
      const isResult = ({ after }: { after?: number }) => after === number;
      // The last result can come with the orderly end.
      const report = await Promise.race([
        run.request('next', isResult),
        run.request('status', isResult),
      ]);
      return report.outcome;
    },
    async [Symbol.asyncDispose]() {
      program.stopNow();
      await program.exit;
    },
  };
  return run;
}
