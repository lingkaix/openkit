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

/**
 * Reads the admission drain state of one Sandbox incarnation without exposing SQLite in tests.
 *
 * @param coreDb Core fixture owner whose admitted NanoHost store is inspected.
 * @param incarnationId Sandbox runtime incarnation to inspect.
 * @returns The retained drain state, or undefined when the incarnation has no runtime record.
 */
export function readSandboxRuntimeDrainState(
  coreDb: CoreDb,
  incarnationId: string
): string | undefined {
  const row = readAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT drain_state AS drainState FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
        )
        .get(incarnationId) as { drainState: string } | undefined
  );
  return row?.drainState;
}
