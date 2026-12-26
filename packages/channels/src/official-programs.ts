import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type ProgramServices, programRequest } from './program-endpoint.js';
import { startProgram } from './program-process.js';
import { failure, parseProgramRequest } from './program-request.js';

/** The only request private to an official program. */
const login = z.strictObject({
  jsonrpc: z.literal('2.0'),
  id: z.uuid(),
  method: z.literal('login'),
  params: z.strictObject({ session: z.uuid(), account: z.string().min(1).max(256) }),
});

interface OfficialProgram {
  /** A bundled release file, never a location supplied through the connection. */
  file: URL;
  credentials(): Readonly<Record<string, string>>;
  allowLogin(account: string): Promise<boolean>;
}

/** The extension worker owns one live child per connection, including while it is stopping. */
export class OfficialPrograms {
  private readonly running = new Map<
    string,
    { check(): void; close(): void; exit: Promise<unknown> }
  >();
  constructor(private readonly services: ProgramServices) {
    services.files.onConfigured = () => {
      for (const child of this.running.values()) child.check();
    };
  }

  async close(connection: string) {
    const child = this.running.get(connection);
    if (!child) return;
    child.close();
    await child.exit;
  }

  start(connection: string, program: OfficialProgram) {
    const { files, sessions } = this.services;
    const source = () => files.configuration.connections.find((c) => c.id === connection);
    const owner = source();
    if (
      !owner?.enabled ||
      owner.held !== null ||
      owner.program === 'own' ||
      this.running.has(connection) ||
      this.services.stopping?.has(connection)
    )
      return null;
    const session = randomUUID();
    const permitted = () => {
      const live = source();
      const current = files.history.last.get(connection);
      return (
        !this.services.stopping?.has(connection) &&
        live?.enabled &&
        live.program === owner.program &&
        live.held === null &&
        current?.start.session === session &&
        !current.end &&
        current.report?.state !== 'stopped'
      );
    };
    let drain: NodeJS.Timeout | undefined;
    const child = startProgram(program.file, session, (frame) => {
      void answer(frame).catch(() => child.stopNow());
    });
    const boundFinalReport = () => {
      const live = source();
      if (!drain && (!live?.enabled || live.held !== null)) {
        // Only a last result may still arrive. No later request extends this deadline.
        drain = setTimeout(() => child.stopNow(), 10_000);
      }
    };
    const answer = async (frame: Buffer) => {
      const now = Date.now();
      const parsed = parseProgramRequest(frame, now);
      if ('error' in parsed) {
        if (parsed.error.code !== -32601) {
          if (!child.write(parsed)) child.stopNow();
          return;
        }
        const request = login.safeParse(JSON.parse(frame.toString('utf8')));
        if (!request.success || request.data.params.session !== session) {
          if (!child.write(parsed)) child.stopNow();
          return;
        }
        const allowed = permitted() && (await program.allowLogin(request.data.params.account));
        if (this.running.get(connection)?.check !== boundFinalReport) return;
        const reply =
          !permitted() && !this.services.stopping?.has(connection)
            ? failure(parsed.id, { code: -32006, message: 'connection_off' })
            : allowed && permitted()
              ? { jsonrpc: '2.0', id: parsed.id, result: {} }
              : failure(parsed.id, {
                  code: -32004,
                  message: 'later',
                  data: { retryAfterSeconds: 1 },
                });
        if (!child.write(reply)) child.stopNow();
        return;
      }
      if (parsed.params.session !== session) return child.stopNow();
      const reply = await programRequest(connection, parsed, now, this.services, session);
      if (this.running.get(connection)?.check !== boundFinalReport) return;
      if (parsed.method === 'initialize' && 'result' in reply) {
        // Saving a different connection also reconstructs this object. Compare only this launch's data.
        if (!isDeepStrictEqual(source(), owner) || !permitted()) return child.stopNow();
        if (
          !child.write({
            ...reply,
            result: { ...reply.result, settings: owner.settings, secrets: program.credentials() },
          })
        )
          child.stopNow();
      } else if (!child.write(reply)) child.stopNow();
    };
    const exit = child.exit.then((result) => {
      clearTimeout(drain);
      this.running.delete(connection);
      if (files.history.last.get(connection)?.start.session === session)
        sessions.end(connection, Date.now());
      return result;
    });
    this.running.set(connection, { check: boundFinalReport, close: child.close, exit });
    return { session, exit, close: child.close, stopNow: child.stopNow };
  }
}
