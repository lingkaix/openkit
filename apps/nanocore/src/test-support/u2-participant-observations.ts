import type { CoreDb } from '../storage/db.js';
import { readAdmittedTestNanoHost } from './admitted-nanohost.js';

export interface SandboxParticipantObservation {
  readonly rows: Record<string, unknown>[];
  readonly tablePresent: boolean;
}

/**
 * Reads the durable SandboxParticipant projection for U2 witnesses without exposing SQLite in tests.
 *
 * @param coreDb Core fixture owner to inspect.
 * @returns Participant rows and whether the contract table exists.
 */
export function readSandboxParticipantObservation(coreDb: CoreDb): SandboxParticipantObservation {
  return readAdmittedTestNanoHost(coreDb, (sqlite) => {
    const table = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sandbox_participants'")
      .get();
    if (!table) return { rows: [], tablePresent: false };
    return {
      rows: sqlite
        .prepare('SELECT * FROM sandbox_participants ORDER BY participant_id')
        .all() as Record<string, unknown>[],
      tablePresent: true,
    };
  });
}

/**
 * Counts admitted runtime bindings through the admitted NanoHost storage owner.
 *
 * @param coreDb Core fixture owner whose admitted NanoHost store is inspected.
 * @returns Number of durable AgentSession runtime bindings.
 */
export function countAgentSessionRuntimeBindings(coreDb: CoreDb): number {
  return readAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      sqlite.prepare('SELECT COUNT(*) AS count FROM agent_session_runtime_bindings').get() as {
        count: number;
      }
  ).count;
}
