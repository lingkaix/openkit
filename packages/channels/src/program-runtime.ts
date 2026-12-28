import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@openkit/protocol/digest';
import { PairOffers } from './desktop.js';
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
  private readonly offers = new PairOffers();
  private readonly services: ProgramServices;

  constructor(
    services: ProgramServices,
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

  readonly manage: Manage = (op, input) => {
    const { files, sessions } = this.services;
    // The old key stays blocked from the start of the wait until Core has stored or refused the change.
    const go = (id: string) => void this.stopping.delete(id);
    return runManagement(
      {
        files,
        sessions,
        confirmations: sessions.confirmations,
        offers: this.offers,
        now: Date.now,
        observe: (id) => this.observations.get(id) ?? { problem: null, lastRequestAt: null },
        isStopped: (id) => this.stopping.has(id),
        go,
        stop: async (id) => {
          if (this.stopping.has(id)) throw new Error('Channel connection is already stopping');
          try {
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
            // What this program did says nothing about a key or an account that comes after it.
            this.observations.delete(id);
          } catch (error) {
            go(id);
            throw error;
          }
        },
      },
      op,
      input
    );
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
    // Only the key and the holder facts that Core checked decide authentication. The protocol
    // answers for the latest account, session and availability, including connection_off.
    const live = this.connectionFor(key);
    if (
      !live ||
      live.id !== connection.id ||
      !isDeepStrictEqual(live.owner, connection.owner) ||
      live.by !== connection.by ||
      live.membership !== connection.membership
    )
      return null;
    return live.id;
  }

  /** Recheck after reading the HTTP body. A replacement key can overtake that read. */
  async request(key: string, frame: Uint8Array, signal?: AbortSignal) {
    const connection = await this.authenticate(key);
    if (!connection || signal?.aborted) return null;
    const now = Date.now();
    const request = parseProgramRequest(frame, now);
    if ('error' in request) return request;
    return programRequest(connection, request, now, this.services, undefined, signal);
  }
}
