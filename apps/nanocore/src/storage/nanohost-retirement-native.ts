import { isDeepStrictEqual } from 'node:util';
import { isIdleDeleteReceiptFor } from '../runtime/core-journal-records.js';
import type { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  readConsumedIdleDelete,
  readIdleDeleteOccurrence,
} from '../runtime/execution-reconciler.js';
import type {
  NanoHostRetirementProof,
  readOriginalNanoHostRetirementProof,
} from '../runtime/nanohost-create-journal.js';
import {
  type NanoHostCreatorSession,
  nanoHostIncarnationIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import type { WorkerBackendSessionRecord } from '../runtime/worker-backend-session-records.js';
import type { CoreDb } from './db.js';
import { evaluateRetainedExactStopForIdleDelete } from './host-desired-obligations.js';
import {
  readHostNativeHandoffOutboxRow,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';

type OriginalPlacement = NonNullable<WorkerBackendSessionRecord['originalPlacement']>;

/** Authorize Native release from the original committed Host proof. Core consumption follows Native stop. */
export function readIdleReleaseAuthorization(
  core: CoreDb,
  session: WorkerBackendSessionRecord,
  creator: NanoHostCreatorSession
) {
  const occurrence = readIdleDeleteOccurrence(core, session, creator);
  if (!occurrence) return null;
  const { root, original, requestId } = occurrence;
  if (root.phase === 'closed') {
    // Late Delete admission can already have consumed a retained stop.
    const completed = readConsumedIdleDelete(core, session, creator);
    return completed && { result: completed.result, observer: completed.observer, pending: false };
  }
  if (
    original.state !== 'intent' ||
    original.carriage.bindingRef !== session.sandboxBindingRef ||
    creator.sandboxBindingRef !== session.sandboxBindingRef
  )
    return null;
  const targetId = session.runtimeTargetId;
  const sandboxId = nanoHostIncarnationIdFromBackendSessionId(creator.backendSessionId);
  const handoff = readHostNativeHandoffOutboxRow(
    core.sqlite,
    targetId,
    sandboxId,
    'sandbox-runtime'
  );
  if (
    handoff?.state !== 'pending' ||
    handoff.originalKey !== requestId ||
    !handoff.projection.observer ||
    handoff.projection.observer.deploymentId !== session.deploymentId ||
    handoff.projection.observer.identityId !== creator.originalPlacement?.hostId
  )
    return null;
  const desired = readNanoHostDesiredObject(core.sqlite, targetId, sandboxId);
  if (
    desired?.kind !== 'sandbox' ||
    desired.spec.deleteRequestId !== requestId ||
    desired.spec.sandboxBindingRef !== session.sandboxBindingRef
  )
    return null;
  const stop = evaluateRetainedExactStopForIdleDelete(desired, {
    deleteRequestId: requestId,
    sandboxId,
    originPhysicalEpoch: session.originPhysicalEpoch,
    observer: handoff.projection.observer,
  });
  if (
    !stop ||
    !('state' in stop.result) ||
    !isIdleDeleteReceiptFor(original, stop) ||
    !isDeepStrictEqual(stop.result, handoff.projection.receiptResult)
  )
    return null;
  return { result: stop.result, observer: stop.observer, pending: true };
}

interface HeldRetirementReaders {
  readonly requireAttempt: typeof requireSchedulerExecutionAttempt;
  readonly readRetirementProof: typeof readOriginalNanoHostRetirementProof;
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
      ? sessions.map((item) => readIdleReleaseAuthorization(core, item, creator)).find(Boolean)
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
