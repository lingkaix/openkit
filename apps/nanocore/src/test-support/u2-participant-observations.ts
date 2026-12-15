import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getWorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import type { CoreDb } from '../storage/db.js';
import { mutateAdmittedTestNanoHost, readAdmittedTestNanoHost } from './admitted-nanohost.js';

/** Forces one disposed claim to stay charged during a Native admission probe in a disposable root. */
export async function withTestChargedParticipant(
  coreDb: CoreDb,
  participantId: string,
  probe: () => Promise<void>
): Promise<void> {
  const change = async (from: 'disposed' | 'claimed', to: 'disposed' | 'claimed') => {
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      const result = sqlite
        .prepare('UPDATE sandbox_participants SET state=? WHERE participant_id=? AND state=?')
        .run(to, participantId, from);
      if (result.changes !== 1) throw new Error('Fixture did not isolate the original claim.');
    });
  };
  await change('disposed', 'claimed');
  try {
    await probe();
  } finally {
    await change('claimed', 'disposed');
  }
}

/** Reads all three S13 retirement projections in one admitted Native snapshot. */
export function readIdleRetirementObservation(
  coreDb: CoreDb,
  launchId: string,
  incarnationId: string,
  storageRef: string
) {
  return readAdmittedTestNanoHost(coreDb, (sqlite) => ({
    member: drizzle(sqlite).get(
      sql`SELECT * FROM participant_launches WHERE sandbox_incarnation = ${incarnationId} AND launch_id = ${launchId}`
    ),
    storage: getWorkerStorageBinding({ sqlite }, { storageRef }),
    runtime: sqlite
      .prepare(
        "SELECT sandbox_binding_ref FROM sandbox_runtime_records WHERE sandbox_runtime_id = ? AND lifecycle_state <> 'stopped'"
      )
      .get(incarnationId),
  }));
}

/** Refuses the selected Sandbox's row removal in the real Native writer transaction. */
export async function withTestSandboxRemovalRefusal(
  coreDb: CoreDb,
  incarnationId: string,
  probe: () => Promise<void>
) {
  const id = incarnationId.replaceAll("'", "''");
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite.exec(`
    CREATE TRIGGER refuse_original_retirement_delete BEFORE UPDATE OF lifecycle_state ON sandbox_runtime_records
    WHEN NEW.sandbox_runtime_id = '${id}' AND NEW.lifecycle_state = 'stopped'
    BEGIN SELECT RAISE(ABORT, 'R0-P12 injected final retirement refusal'); END;
  `)
  );
  try {
    await probe();
  } finally {
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite.exec('DROP TRIGGER refuse_original_retirement_delete')
    );
  }
}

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
        .prepare('SELECT * FROM participant_launches ORDER BY participant_id')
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
export function countHarnessHandles(coreDb: CoreDb): number {
  return readAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      drizzle(sqlite).get(sql`SELECT COUNT(*) AS count FROM harness_handles`) as {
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
          "SELECT drain_state AS drainState FROM sandbox_runtime_records WHERE sandbox_runtime_id = ? AND lifecycle_state <> 'stopped'"
        )
        .get(incarnationId) as { drainState: string } | undefined
  );
  return row?.drainState;
}
