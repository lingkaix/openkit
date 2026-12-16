import { getNanoHostRuntimeTarget } from '../../runtime/nanohost-runtime-target.js';
import { getWorkerStorageBindingForSandbox } from '../../runtime/worker-storage-bindings.js';
import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads claimed participant rows for one Turn as plain data without passing a SQLite handle. */
export function readTurnParticipantEvidence(coreDb: Pick<CoreDb, 'dataRoot'>, turnId: string) {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          `SELECT participant_id AS id, state, run_occurrence_id AS run,
        sandbox_incarnation AS incarnation, original_launch_ref AS launch
        FROM sandbox_participants WHERE turn_id=? ORDER BY participant_id`
        )
        .all(turnId) as {
        id: string;
        state: string;
        run: string;
        incarnation: string;
        launch: string;
      }[]
  );
}

/** Reads one sandbox's poll binding context (sandbox, target, storage) as plain data. */
export function readSandboxPollContextEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  incarnationId: string
) {
  return readTestEvidence(coreDb, (sqlite) => {
    const sandbox = sqlite
      .prepare(`SELECT runtime_target_id AS targetId, sandbox_binding_ref AS binding,
            sandbox_integration_binding_ref AS integration FROM sandbox_runtime_records WHERE sandbox_runtime_id=?`)
      .get(incarnationId) as {
      targetId: string;
      binding: string;
      integration: string;
    };
    return {
      sandbox,
      target: getNanoHostRuntimeTarget({ sqlite }, sandbox.targetId),
      storage: getWorkerStorageBindingForSandbox(
        { sqlite },
        { sandboxBindingRef: sandbox.binding }
      ),
    };
  });
}
