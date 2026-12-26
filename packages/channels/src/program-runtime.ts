import { sha256Hex } from '@openkit/protocol/digest';
import type { Confirmations } from './confirmation.js';
import { type Manage, runManagement } from './management.js';
import { OfficialPrograms } from './official-programs.js';
import { type ProgramServices, programRequest } from './program-endpoint.js';
import { parseProgramRequest } from './program-request.js';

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
    private readonly confirmations: Confirmations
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
    const go = (id: string) => {
      this.stopping.delete(id);
      this.observations.delete(id);
    };
    return runManagement(
      {
        files,
        sessions,
        confirmations: this.confirmations,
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

  /** Null is a transport refusal. Even a malformed frame needs a current key first. */
  async request(key: string, frame: Uint8Array) {
    const digest = `sha256:${sha256Hex(key)}`;
    const matches = this.services.files.configuration.connections.filter(
      (c) => c.program === 'own' && c.keyHash === digest
    );
    const connection = matches[0];
    if (!connection || matches.length !== 1) return null;
    const now = Date.now();
    const request = parseProgramRequest(frame, now);
    if ('error' in request) return request;
    return programRequest(connection.id, request, now, this.services);
  }
}
