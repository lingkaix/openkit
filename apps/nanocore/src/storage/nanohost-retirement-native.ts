import type { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import type { readConsumedIdleDelete } from '../runtime/execution-reconciler.js';
import type {
  NanoHostRetirementProof,
  readOriginalNanoHostRetirementProof,
} from '../runtime/nanohost-create-journal.js';
import type { WorkerBackendSessionRecord } from '../runtime/worker-backend-session-records.js';

type OriginalPlacement = NonNullable<WorkerBackendSessionRecord['originalPlacement']>;

interface HeldRetirementReaders {
  readonly requireAttempt: typeof requireSchedulerExecutionAttempt;
  readonly readRetirementProof: typeof readOriginalNanoHostRetirementProof;
  readonly readConsumedDelete: typeof readConsumedIdleDelete;
  readonly hashPlacement: (placement: OriginalPlacement) => string;
}

export function idleRetirementMemberIds(
  rows: readonly {
    readonly state: 'claimed' | 'closing' | 'disposed';
    readonly participant_id: string;
  }[]
): { readonly claimed: string[]; readonly retained: string[] } {
  return {
    claimed: rows
      .filter((member) => member.state === 'claimed')
      .map((member) => member.participant_id),
    retained: rows
      .filter((member) => member.state !== 'disposed')
      .map((member) => member.participant_id),
  };
}

export function indexRetirementSessions(
  sessions: readonly WorkerBackendSessionRecord[]
): ReadonlyMap<string, WorkerBackendSessionRecord> {
  return new Map(sessions.map((item) => [item.attemptId, item]));
}

/** Reads the exact original Stop or its qualified replacement evidence in session order. */
export function readHeldRetirementStop(
  input: {
    readonly core: Parameters<typeof requireSchedulerExecutionAttempt>[0];
    readonly workspace: Parameters<typeof readOriginalNanoHostRetirementProof>[0];
    readonly sessions: readonly WorkerBackendSessionRecord[];
    readonly creator: Parameters<typeof readConsumedIdleDelete>[2];
    readonly placement: OriginalPlacement;
    readonly proofKind: NanoHostRetirementProof['stop']['proofKind'];
    readonly qualifiedFenceRef?: string | undefined;
  },
  readers: HeldRetirementReaders
) {
  const { core, workspace, sessions, creator, placement, proofKind, qualifiedFenceRef } = input;
  const covered =
    proofKind === 'epoch-fenced' && qualifiedFenceRef
      ? sessions
          .map((item) =>
            readers.readRetirementProof(workspace, readers.requireAttempt(core, item.attemptId))
          )
          .find(
            (item) =>
              item?.state === 'completed' &&
              item.proof.fenceRef === qualifiedFenceRef &&
              item.proof.placementDigest === readers.hashPlacement(placement)
          )
      : null;
  const original =
    proofKind === 'exact'
      ? sessions.map((item) => readers.readConsumedDelete(core, item, creator)).find(Boolean)
      : covered && {
          result: covered.proof.stop,
          observer: covered.proof.observer,
        };
  return { covered, original };
}

export function matchesDetachedRetirementTargets(
  configured: readonly {
    readonly active: boolean;
    readonly target: string;
    readonly volumeRef: string;
  }[],
  observed: readonly {
    readonly initialized: boolean;
    readonly target: string;
    readonly volumeRef: string;
  }[]
): boolean {
  const targets = configured.filter(({ active }) => active);
  return (
    targets.length > 0 &&
    observed.length === targets.length &&
    targets.every((wanted) =>
      observed.some(
        (item) =>
          item.initialized && item.target === wanted.target && item.volumeRef === wanted.volumeRef
      )
    )
  );
}
