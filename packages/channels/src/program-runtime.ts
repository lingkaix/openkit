import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@openkit/protocol/digest';
import type { Confirmations } from './confirmation.js';
import { type Manage, runManagement } from './management.js';
import { OfficialPrograms } from './official-programs.js';
import { type ProgramServices, programRequest } from './program-endpoint.js';
import { parseProgramRequest } from './program-request.js';
import type { Connection } from './records.js';

/** The worker shares the same sessions and receipts between management and both transports. */
export class ProgramRuntime {
  readonly official: OfficialPrograms;
  private readonly observations = new Map<
    string,
    { problem: string | null; lastRequestAt: string }
  >();

  private readonly stopping = new Map<string, () => void>();
  private readonly services: ProgramServices;

  constructor(
    services: ProgramServices,
    private readonly confirmations: Confirmations,
    private readonly allowed: (connection: Connection) => Promise<boolean>
  ) {
    this.services = {
      ...services,
      stopping: this.stopping,
      observe: (id, now, problem) => {
        this.observations.set(id, {
          problem: problem === undefined ? (this.observations.get(id)?.problem ?? null) : problem,
          lastRequestAt: new Date(now).toISOString(),
        });
      },
    };
    this.official = new OfficialPrograms(this.services);
  }

  readonly manage: Manage = async (op, input) => {
    const { files, sessions } = this.services;
    let stopped: string | undefined;
    try {
      return await runManagement(
        {
          files,
          sessions,
          confirmations: this.confirmations,
          now: Date.now,
          observe: (id) => this.observations.get(id) ?? { problem: null, lastRequestAt: null },
          stop: async (id) => {
            if (this.stopping.has(id)) throw new Error('Channel connection is already stopping');
            stopped = id;
            await new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 5000);
              const finish = () => {
                clearTimeout(timeout);
                resolve();
              };
              this.stopping.set(id, finish);
              if (!files.history.last.get(id)?.open) finish();
            });
            sessions.end(id, Date.now());
            await this.official.close(id);
          },
        },
        op,
        input
      );
    } finally {
      // Keep the old key blocked until the command publishes the replacement, not just until exit.
      if (stopped !== undefined) {
        this.stopping.delete(stopped);
        this.observations.delete(stopped);
      }
    }
  };

  private connectionFor(key: string) {
    const digest = `sha256:${sha256Hex(key)}`;
    const matches = this.services.files.configuration.connections.filter(
      (c) => c.program === 'own' && c.keyHash === digest
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  async authenticate(key: string) {
    const connection = this.connectionFor(key);
    if (!connection || !(await this.allowed(connection))) return null;
    return isDeepStrictEqual(this.connectionFor(key), connection) ? connection.id : null;
  }

  /** Recheck after reading the HTTP body. A replacement key can overtake that read. */
  async request(key: string, frame: Uint8Array) {
    const connection = await this.authenticate(key);
    if (!connection) return null;
    const now = Date.now();
    const request = parseProgramRequest(frame, now);
    if ('error' in request) return request;
    return programRequest(connection, request, now, this.services);
  }
}
