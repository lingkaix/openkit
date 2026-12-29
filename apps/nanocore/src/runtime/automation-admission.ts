import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  allocateEntityId,
  deriveEntityId,
  type ReasoningEffort,
} from '@openkit/protocol';
import type { MaterializedWorkspaceRoot } from '@openkit/protocol/retained';
import type { CommittedConfigRevisionRef } from '../config/config-spine-contract.js';
import type { TurnMetadata } from '../history/history-records.js';
import type { StoredCaptureCoverageV1Schema } from '../history/retained-work-metadata-v1.js';
import { evaluateTurnStartAuthority, type ThreadAccessOwner } from '../history/thread-access.js';
import {
  getThread,
  getThreadAudience,
  getTurnMetadata,
  workspaceHistory,
} from '../history/work-history.js';
import {
  createAutomationTurn,
  createThread,
  type NewAutomationTurn,
} from '../history/work-history-writes.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  AutomationMutationError,
  AutomationRecordNotFoundError,
  type AutomationStore,
  activeScheduleActor,
} from './automation-store.js';
import {
  decideOccurrenceAdmission,
  type OccurrenceAdmissionDecision,
  type RecurringOccurrence,
} from './recurring-records.js';
import type { CoreSchedulerQueueEntry, SchedulerExecutionLineage } from './scheduler-records.js';
import {
  cancelSchedulerAdmissionOffMain,
  enqueueSchedulerAdmissionOffMain,
  findSchedulerAdmissionForOccurrenceOffMain,
  findSchedulerAdmissionForStartOffMain,
  findSchedulerAdmissionForTurnOffMain,
} from './scheduler-storage-ops.js';
import type { TurnExecution } from './turn-execution.js';

/** Resolved Agent/Model selection and capture coverage for one Automation admission. */
export type AutomationSelectionOutcome =
  | {
      readonly kind: 'ready';
      readonly agentId: string;
      readonly profileRef: string | null;
      readonly modelId: string | null;
      readonly reasoningEffort?: ReasoningEffort | undefined;
      readonly captureCoverage: NewAutomationTurn['captureCoverage'];
      readonly configRefs?: readonly CommittedConfigRevisionRef[] | undefined;
      readonly backendId?: string | undefined;
      /** Reads the source of the work at the moment when the occurrence is reserved. */
      readonly readSource?: (() => Promise<MaterializedWorkspaceRoot[]>) | undefined;
    }
  | {
      readonly kind: 'refused';
      readonly reason: 'selection_unavailable' | 'authority_denied';
      /** The person was proved to have no right to the run. Absent when that could not be read. */
      readonly policyDenied?: boolean | undefined;
    };

/** Dependencies for off-Main Automation admission, scanning, and external-poll deduplication. */
export interface AutomationAdmissionDependencies {
  readonly schedules: AutomationStore;
  readonly resolveSelection: (
    occurrence: RecurringOccurrence
  ) => AutomationSelectionOutcome | Promise<AutomationSelectionOutcome>;
  /** Counts the occurrence among the Turns that wait while it gets its reservation. */
  readonly whileAdmitting: TurnExecution['whileAdmitting'];
  readonly now?: (() => string) | undefined;
  /** Optional seam for tests to simulate a lost reply around `createAutomationTurn`. */
  readonly createTurn?: (
    scope: ReturnType<typeof workspaceHistory>,
    input: NewAutomationTurn
  ) => Promise<TurnMetadata>;
  /** Optional verifier confirming the live poll Worker occupies the source launch/package. */
  readonly verifyPollWorker?: (
    entry: CoreSchedulerQueueEntry,
    source: ExternalPollSourceContext
  ) => boolean | Promise<boolean>;
}

/** Dependencies for `submitExternalPollEvent`, requiring the Worker owner's live occupancy check. */
export interface ExternalPollAdmissionDependencies extends AutomationAdmissionDependencies {
  readonly verifyPollWorker: NonNullable<AutomationAdmissionDependencies['verifyPollWorker']>;
}

/** Authenticated lineage of a live scheduled poll submitting an external event. */
export interface ExternalPollSourceContext extends SchedulerExecutionLineage {
  readonly triggerActor: ActorRef;
}

/** Result of publishing or inspecting one Automation occurrence. */
export type AutomationPublicationResult =
  | {
      readonly status: 'accepted';
      readonly occurrence: RecurringOccurrence;
      readonly turn: TurnMetadata;
    }
  | {
      readonly status: 'refused';
      readonly occurrence: RecurringOccurrence;
    }
  | {
      readonly status: 'held';
      readonly occurrence: RecurringOccurrence;
      readonly decision: OccurrenceAdmissionDecision;
    };

/** Result of submitting one external-poll event occurrence. */
export type ExternalPollEventResult = AutomationPublicationResult & {
  readonly duplicate: boolean;
};

// One in-flight producer per occurrence per store so concurrent scan and poll share one admission.
const inflightByStore = new WeakMap<
  AutomationStore,
  Map<string, Promise<AutomationPublicationResult>>
>();

function deniedPollError(): OperationError {
  return new OperationError('external_event_denied', 'Scheduled poll admission was denied.', 403);
}

async function readTurnOrNull(
  dataRoot: string,
  workspaceId: string,
  turnId: string
): Promise<TurnMetadata | null> {
  try {
    return await getTurnMetadata(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), turnId);
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  }
}

async function inspectStoredOccurrence(
  schedules: AutomationStore,
  workspaceId: string,
  queueEntryId: string
): Promise<{
  readonly occurrence: RecurringOccurrence | null;
  readonly reservation: CoreSchedulerQueueEntry | null;
  readonly reservationAmbiguous: boolean;
  readonly turn: TurnMetadata | null;
  readonly decision: OccurrenceAdmissionDecision | null;
}> {
  const dataRoot = schedules.coreDb.dataRoot;
  const occurrence = await schedules.occurrence(workspaceId, { queueEntryId });
  if (!occurrence) {
    return {
      occurrence: null,
      reservation: null,
      reservationAmbiguous: false,
      turn: null,
      decision: null,
    };
  }
  const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
    queueEntryId: occurrence.queueEntryId,
    turnId: occurrence.turnId,
  });
  const reservation = lookup.kind === 'one' ? lookup.entry : null;
  const reservationAmbiguous = lookup.kind === 'ambiguous';
  const turn = await readTurnOrNull(dataRoot, workspaceId, occurrence.turnId);
  const decision = decideOccurrenceAdmission({
    occurrence,
    reservation,
    reservationAmbiguous,
    turn,
  });
  return { occurrence, reservation, reservationAmbiguous, turn, decision };
}

function captureCoverageFromSelection(
  selection: Extract<AutomationSelectionOutcome, { readonly kind: 'ready' }>
): ReturnType<typeof StoredCaptureCoverageV1Schema.parse> {
  return selection.captureCoverage;
}

async function ensureEventChildThread(
  dataRoot: string,
  workspaceId: string,
  occurrence: RecurringOccurrence,
  parentThreadId: string,
  now: () => string
): Promise<boolean> {
  const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  try {
    const existing = await getThread(historyScope, occurrence.snapshot.threadId);
    return (
      existing.threadSource === 'worker' &&
      existing.visibility === 'workspace' &&
      existing.parentThreadId === parentThreadId
    );
  } catch (error) {
    if (!(error instanceof StoreRecordNotFoundError)) throw error;
    const timestamp = now();
    const created = await createThread(historyScope, {
      id: occurrence.snapshot.threadId,
      owner: { kind: 'workspace', workspaceId },
      parentThreadId,
      name: null,
      preview: occurrence.snapshot.prompt.trim().split(/\r?\n/, 1)[0] || 'External event',
      status: 'active',
      entryPath: 'conversation',
      threadSource: 'worker',
      visibility: 'workspace',
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    return (
      created.threadSource === 'worker' &&
      created.visibility === 'workspace' &&
      created.parentThreadId === parentThreadId
    );
  }
}

/**
 * Whether the person of a schedule may start its run now: in the Workspace, and in the Thread.
 *
 * A run of an event can come before its own Thread. The Thread of the poll that found the event then
 * decides. It throws when the facts cannot be read, because that says nothing about the right.
 */
export async function mayPersonRunOccurrence(
  owner: ThreadAccessOwner,
  { workspaceId, snapshot, source }: RecurringOccurrence
): Promise<boolean> {
  const { dataRoot } = owner;
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  let audience = await getThreadAudience(history, snapshot.threadId);
  if (!audience && source.kind === 'event') {
    const poll = await readTurnOrNull(dataRoot, workspaceId, source.sourceTurnId);
    audience = poll && (await getThreadAudience(history, poll.threadId));
  }
  // A schedule inherits no administrator credential (A-POL-80); storage says itself why a run without its Thread ends.
  const decision = await evaluateTurnStartAuthority(
    owner,
    {
      workspaceId,
      triggerActor: snapshot.actor,
      credentialRef: null,
      serverAdminTokenId: null,
    },
    audience ? { kind: 'audience', audience } : { kind: 'before-thread' }
  );
  return decision !== null;
}

async function publishOccurrenceSerialized(
  deps: AutomationAdmissionDependencies,
  initial: RecurringOccurrence
): Promise<AutomationPublicationResult> {
  const { schedules } = deps;
  const dataRoot = schedules.coreDb.dataRoot;
  const now = deps.now ?? (() => new Date().toISOString());
  const runCreateTurn = deps.createTurn ?? createAutomationTurn;
  const historyScope = workspaceHistory(dataRoot, initial.workspaceId, CORE_CALLER);

  const inspected = await inspectStoredOccurrence(
    schedules,
    initial.workspaceId,
    initial.queueEntryId
  );
  if (!inspected.occurrence || !inspected.decision) {
    return {
      status: 'held',
      occurrence: initial,
      decision: {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'occurrence_missing',
        publicationIssue: 'turn_missing',
      },
    };
  }
  const occurrence = inspected.occurrence;
  let reservation = inspected.reservation;
  const decision = inspected.decision;

  if (decision.kind === 'accepted') {
    if (occurrence.outcome === null && reservation && inspected.turn) {
      const selection = await deps.resolveSelection(occurrence);
      const coverage: NewAutomationTurn['captureCoverage'] =
        selection.kind === 'ready'
          ? captureCoverageFromSelection(selection)
          : { scope: 'server', value: 'off' };
      const turn = await runCreateTurn(historyScope, {
        captureCoverage: coverage,
        queueEntryId: occurrence.queueEntryId,
        generation: occurrence.generation,
        turnId: occurrence.turnId,
        threadId: occurrence.snapshot.threadId,
        triggerActor: occurrence.snapshot.actor,
        agentId: reservation.requestedAgentId,
        agentProfileId: reservation.profileRef,
        requestId: occurrence.requestId,
        ...(reservation.reasoningEffort !== null
          ? { reasoningEffort: reservation.reasoningEffort }
          : {}),
        ...(selection.kind === 'ready' && selection.configRefs !== undefined
          ? { configRefs: selection.configRefs }
          : {}),
      });
      const updated = (await schedules.occurrence(occurrence.workspaceId, {
        queueEntryId: occurrence.queueEntryId,
      }))!;
      return { status: 'accepted', occurrence: updated, turn };
    }
    return { status: 'accepted', occurrence, turn: inspected.turn! };
  }

  if (decision.kind === 'refused') {
    if (occurrence.outcome === null) {
      const settled = await schedules.recordRefusal(occurrence, { check: 'reservation_closed' });
      return { status: 'refused', occurrence: settled };
    }
    return { status: 'refused', occurrence };
  }

  if (decision.state !== 'eligible' && decision.state !== 'publish_turn') {
    return { status: 'held', occurrence, decision };
  }

  // For unqueued event occurrences, derive the parent strictly from the stored original poll and
  // verify that original poll is still admitted and running before first submission.
  if (decision.state === 'eligible' && occurrence.source.kind === 'event') {
    const sourceStatus = await inspectOriginalLivePollSource(schedules, occurrence);
    if (sourceStatus.kind === 'ended') {
      try {
        const settled = await schedules.recordRefusal(occurrence, { check: 'pre_enqueue' });
        return { status: 'refused', occurrence: settled };
      } catch (error) {
        if (!(error instanceof AutomationMutationError)) throw error;
        const rechecked = await inspectStoredOccurrence(
          schedules,
          occurrence.workspaceId,
          occurrence.queueEntryId
        );
        if (rechecked.occurrence && rechecked.decision) {
          if (rechecked.decision.kind === 'accepted' && rechecked.turn) {
            return { status: 'accepted', occurrence: rechecked.occurrence, turn: rechecked.turn };
          }
          if (rechecked.decision.kind === 'refused' && rechecked.occurrence.outcome !== null) {
            return { status: 'refused', occurrence: rechecked.occurrence };
          }
          return { status: 'held', occurrence: rechecked.occurrence, decision: rechecked.decision };
        }
        return { status: 'held', occurrence, decision };
      }
    }
    if (sourceStatus.kind === 'hold') {
      return {
        status: 'held',
        occurrence,
        decision: {
          kind: 'undecided',
          state: 'recovery_required',
          reason: sourceStatus.reason,
          publicationIssue: 'turn_contradictory',
        },
      };
    }
  }

  // Resolve selection and capture coverage before reserving or publishing.
  // When a scheduler reservation already exists (e.g. Core stopped between reservation and Turn
  // publication), pin selection resolution to the exact reserved Agent/profile/model so a default
  // Agent edit during the window cannot substitute a different Agent, capture setting, or configRefs.
  const selectionOccurrence: RecurringOccurrence = reservation
    ? {
        ...occurrence,
        snapshot: {
          ...occurrence.snapshot,
          agentId: reservation.requestedAgentId,
          profileId: reservation.profileRef ?? undefined,
          modelId: reservation.modelId ?? undefined,
        },
      }
    : occurrence;
  const selection = await deps.resolveSelection(selectionOccurrence);
  if (selection.kind === 'refused') {
    if (decision.state === 'eligible') {
      try {
        const settled = await schedules.recordRefusal(
          occurrence,
          selection.reason === 'authority_denied' && selection.policyDenied
            ? { check: 'policy_denied' }
            : { check: 'pre_enqueue' }
        );
        return { status: 'refused', occurrence: settled };
      } catch (error) {
        if (error instanceof AutomationMutationError) {
          // Worker did not prove a stored refusal (e.g. unproved selection_unavailable): hold!
          return { status: 'held', occurrence, decision };
        }
        throw error;
      }
    }
    // Reservation already exists; cancel it only when the person has provably lost the right.
    if (
      selection.reason === 'authority_denied' &&
      selection.policyDenied &&
      reservation?.status === 'queued'
    ) {
      await cancelSchedulerAdmissionOffMain(dataRoot, {
        workspaceId: occurrence.workspaceId,
        queueEntryId: occurrence.queueEntryId,
      });
      const rechecked = await inspectStoredOccurrence(
        schedules,
        occurrence.workspaceId,
        occurrence.queueEntryId
      );
      if (rechecked.occurrence && rechecked.decision?.kind === 'refused') {
        const settled = await schedules.recordRefusal(rechecked.occurrence, {
          check: 'reservation_closed',
        });
        return { status: 'refused', occurrence: settled };
      }
      return {
        status: 'held',
        occurrence: rechecked.occurrence ?? occurrence,
        decision: rechecked.decision ?? decision,
      };
    }
    return { status: 'held', occurrence, decision };
  }

  let selectedWorkspaceRoots: MaterializedWorkspaceRoot[] | undefined;
  if (decision.state === 'eligible') {
    if (occurrence.source.kind === 'event') {
      // Recheck original poll source after awaiting selection before creating child Thread/reservation.
      const recheckedSource = await inspectOriginalLivePollSource(schedules, occurrence);
      if (recheckedSource.kind === 'ended') {
        try {
          const settled = await schedules.recordRefusal(occurrence, { check: 'pre_enqueue' });
          return { status: 'refused', occurrence: settled };
        } catch (error) {
          if (!(error instanceof AutomationMutationError)) throw error;
          return { status: 'held', occurrence, decision };
        }
      }
      if (recheckedSource.kind === 'hold') {
        return {
          status: 'held',
          occurrence,
          decision: {
            kind: 'undecided',
            state: 'recovery_required',
            reason: recheckedSource.reason,
            publicationIssue: 'turn_contradictory',
          },
        };
      }
      const parentThreadId = recheckedSource.parentThreadId;
      const validChild = await ensureEventChildThread(
        dataRoot,
        occurrence.workspaceId,
        occurrence,
        parentThreadId,
        now
      );
      if (!validChild) {
        return {
          status: 'held',
          occurrence,
          decision: {
            kind: 'undecided',
            state: 'recovery_required',
            reason: 'event_child_thread_contradictory',
            publicationIssue: 'turn_contradictory',
          },
        };
      }
    }

    // Reserve in Core scheduler. A failure here never guesses refused unless the worker proves it.
    try {
      const workspaceRoots = selection.readSource ? await selection.readSource() : undefined;
      selectedWorkspaceRoots = workspaceRoots;
      reservation = await deps.whileAdmitting((othersWaiting) =>
        enqueueSchedulerAdmissionOffMain(
          dataRoot,
          {
            queueEntryId: occurrence.queueEntryId,
            backendId: selection.backendId ?? 'nanohost',
            requestId: occurrence.requestId,
            workspaceId: occurrence.workspaceId,
            threadId: occurrence.snapshot.threadId,
            turnId: occurrence.turnId,
            inputRef: {
              owner: { kind: 'workspace', workspaceId: occurrence.workspaceId },
              inputId: deriveEntityId('it', ['task-user', occurrence.turnId]),
              digest: occurrence.inputDigest,
            },
            workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
            requestedAgentId: selection.agentId,
            profileRef: selection.profileRef,
            modelId: selection.modelId,
            ...(selection.reasoningEffort !== undefined
              ? { reasoningEffort: selection.reasoningEffort }
              : {}),
            triggerActor: occurrence.snapshot.actor,
            ...(workspaceRoots ? { workspaceRoots } : {}),
            now,
          },
          CORE_CALLER,
          othersWaiting
        )
      );
    } catch (error) {
      if (error instanceof OperationError && error.code === WORKSPACE_ACCESS_DENIED.code) {
        const rechecked = await inspectStoredOccurrence(
          schedules,
          occurrence.workspaceId,
          occurrence.queueEntryId
        );
        if (
          rechecked.occurrence &&
          rechecked.decision?.kind === 'undecided' &&
          rechecked.decision.state === 'eligible'
        ) {
          try {
            const settled = await schedules.recordRefusal(rechecked.occurrence, {
              check: 'pre_enqueue',
            });
            return { status: 'refused', occurrence: settled };
          } catch (refusalError) {
            if (!(refusalError instanceof AutomationMutationError)) throw refusalError;
          }
        }
      }
      const rechecked = await inspectStoredOccurrence(
        schedules,
        occurrence.workspaceId,
        occurrence.queueEntryId
      );
      if (rechecked.occurrence && rechecked.decision) {
        if (rechecked.decision.kind === 'accepted' && rechecked.turn) {
          return { status: 'accepted', occurrence: rechecked.occurrence, turn: rechecked.turn };
        }
        return { status: 'held', occurrence: rechecked.occurrence, decision: rechecked.decision };
      }
      throw error;
    }
  }

  if (!reservation) {
    return { status: 'held', occurrence, decision };
  }

  if (selectedWorkspaceRoots === undefined && selection.readSource) {
    selectedWorkspaceRoots = await selection.readSource();
  }

  // Never mix a reserved Agent/profile/model/effort/source with a different selection's capture
  // coverage or pinned configRefs (S2 §4.7 / Wave 2 finding 3 / A-SUP-21). Stop closed on any
  // contradiction.
  const selectionMatchesReservation =
    selection.agentId === reservation.requestedAgentId &&
    selection.profileRef === reservation.profileRef &&
    selection.modelId === reservation.modelId &&
    (selection.reasoningEffort ?? null) === (reservation.reasoningEffort ?? null) &&
    (selectedWorkspaceRoots === undefined ||
      isDeepStrictEqual(reservation.workspaceRoots, selectedWorkspaceRoots)) &&
    (selection.configRefs === undefined ||
      selection.configRefs
        .filter((ref) => ref.key.kind === 'agent')
        .every((ref) => ref.key.instanceId === reservation.requestedAgentId));
  if (!selectionMatchesReservation) {
    return {
      status: 'held',
      occurrence,
      decision: {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'reserved_selection_mismatch',
        publicationIssue: 'turn_contradictory',
      },
    };
  }

  // Publish the canonical Turn and record Execution's guarded acceptance in the same Workspace tx.
  try {
    const turn = await runCreateTurn(historyScope, {
      captureCoverage: captureCoverageFromSelection(selection),
      queueEntryId: occurrence.queueEntryId,
      generation: occurrence.generation,
      turnId: occurrence.turnId,
      threadId: occurrence.snapshot.threadId,
      triggerActor: occurrence.snapshot.actor,
      agentId: selection.agentId,
      agentProfileId: selection.profileRef,
      requestId: occurrence.requestId,
      ...(selection.reasoningEffort !== undefined
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
      ...(selection.configRefs !== undefined ? { configRefs: selection.configRefs } : {}),
    });
    const updated = (await schedules.occurrence(occurrence.workspaceId, {
      queueEntryId: occurrence.queueEntryId,
    }))!;
    return { status: 'accepted', occurrence: updated, turn };
  } catch (error) {
    // Proved publication refusal: cancel this exact reservation first, then let worker close refused.
    if (
      error instanceof OperationError &&
      (error.code === 'thread_busy' ||
        error.code === WORKSPACE_ACCESS_DENIED.code ||
        error.code === 'not_found')
    ) {
      await cancelSchedulerAdmissionOffMain(dataRoot, {
        workspaceId: occurrence.workspaceId,
        queueEntryId: occurrence.queueEntryId,
      }).catch(() => undefined);
      const rechecked = await inspectStoredOccurrence(
        schedules,
        occurrence.workspaceId,
        occurrence.queueEntryId
      );
      if (rechecked.occurrence && rechecked.decision?.kind === 'refused') {
        const settled = await schedules.recordRefusal(rechecked.occurrence, {
          check: 'reservation_closed',
        });
        return { status: 'refused', occurrence: settled };
      }
      return {
        status: 'held',
        occurrence: rechecked.occurrence ?? occurrence,
        decision: rechecked.decision ?? decision,
      };
    }

    // Lost reply or storage error: answer strictly by reading stored rows through the one function.
    const rechecked = await inspectStoredOccurrence(
      schedules,
      occurrence.workspaceId,
      occurrence.queueEntryId
    );
    if (rechecked.occurrence && rechecked.decision) {
      if (rechecked.decision.kind === 'accepted' && rechecked.turn) {
        return { status: 'accepted', occurrence: rechecked.occurrence, turn: rechecked.turn };
      }
      if (rechecked.decision.kind === 'refused' && rechecked.occurrence.outcome !== null) {
        return { status: 'refused', occurrence: rechecked.occurrence };
      }
      return { status: 'held', occurrence: rechecked.occurrence, decision: rechecked.decision };
    }
    throw error;
  }
}

type OriginalPollSourceStatus =
  | { readonly kind: 'live'; readonly parentThreadId: string }
  | { readonly kind: 'ended'; readonly parentThreadId: string }
  | { readonly kind: 'hold'; readonly reason: string };

async function inspectOriginalLivePollSource(
  schedules: AutomationStore,
  event: RecurringOccurrence
): Promise<OriginalPollSourceStatus> {
  if (event.source.kind !== 'event') {
    return { kind: 'hold', reason: 'event_source_poll_missing' };
  }
  const dataRoot = schedules.coreDb.dataRoot;
  const pollEntry = await findSchedulerAdmissionForStartOffMain(dataRoot, {
    turnId: event.source.sourceTurnId,
  }).catch(() => null);
  if (!pollEntry || pollEntry.workspaceId !== event.workspaceId) {
    return { kind: 'hold', reason: 'event_source_poll_missing' };
  }
  const poll = await inspectStoredOccurrence(schedules, event.workspaceId, pollEntry.queueEntryId);
  if (
    !poll.occurrence ||
    poll.occurrence.source.kind !== 'slot' ||
    poll.occurrence.scheduleId !== event.scheduleId ||
    poll.occurrence.turnId !== event.source.sourceTurnId
  ) {
    return { kind: 'hold', reason: 'event_source_poll_mismatch' };
  }
  if (
    poll.reservationAmbiguous ||
    (poll.decision?.kind === 'undecided' && poll.decision.state === 'recovery_required')
  ) {
    return { kind: 'hold', reason: 'event_source_poll_recovery_required' };
  }
  const pollTurnEnded =
    poll.turn !== null && poll.turn.status !== 'pending' && poll.turn.status !== 'running';
  const pollReservationClosed =
    poll.reservation !== null &&
    (poll.reservation.status === 'cancelled' ||
      poll.reservation.status === 'expired' ||
      poll.reservation.status === 'denied');
  if (
    poll.occurrence.outcome?.kind === 'refused' ||
    poll.decision?.kind === 'refused' ||
    pollReservationClosed ||
    pollTurnEnded
  ) {
    return { kind: 'ended', parentThreadId: pollEntry.threadId };
  }
  if (
    poll.decision?.kind === 'accepted' &&
    poll.reservation?.status === 'admitted' &&
    poll.turn?.status === 'running'
  ) {
    return { kind: 'live', parentThreadId: pollEntry.threadId };
  }
  return { kind: 'hold', reason: 'event_source_poll_not_running' };
}

/** Publishes one Automation occurrence with per-occurrence in-flight producer exclusion. */
export async function publishAutomationOccurrence(
  deps: AutomationAdmissionDependencies,
  occurrence: RecurringOccurrence
): Promise<AutomationPublicationResult> {
  let map = inflightByStore.get(deps.schedules);
  if (!map) {
    map = new Map();
    inflightByStore.set(deps.schedules, map);
  }
  const existing = map.get(occurrence.queueEntryId);
  if (existing) return existing;
  const work = publishOccurrenceSerialized(deps, occurrence);
  map.set(occurrence.queueEntryId, work);
  try {
    return await work;
  } finally {
    map.delete(occurrence.queueEntryId);
  }
}

/** Runs one serialized Automation scan pass over due and outstanding occurrences. */
export async function runAutomationScanOnce(
  deps: AutomationAdmissionDependencies & {
    readonly onError?: ((error: unknown) => void) | undefined;
  }
): Promise<AutomationPublicationResult[]> {
  const now = deps.now ?? (() => new Date().toISOString());
  const candidates = await deps.schedules.collectScanCandidates(now(), deps.onError);
  const results: AutomationPublicationResult[] = [];
  for (const occurrence of candidates) {
    try {
      results.push(await publishAutomationOccurrence(deps, occurrence));
    } catch (error) {
      if (!deps.onError) throw error;
      deps.onError(error);
    }
  }
  return results;
}

async function verifyLivePollCaller(
  schedules: AutomationStore,
  verifyPollWorker: AutomationAdmissionDependencies['verifyPollWorker'],
  source: ExternalPollSourceContext
): Promise<{
  readonly pollEntry: CoreSchedulerQueueEntry;
  readonly schedule: Awaited<ReturnType<AutomationStore['getAutomation']>>;
}> {
  if (!verifyPollWorker) {
    throw deniedPollError();
  }
  const dataRoot = schedules.coreDb.dataRoot;
  const pollEntry = await findSchedulerAdmissionForTurnOffMain(dataRoot, source);
  if (
    !pollEntry ||
    pollEntry.status !== 'admitted' ||
    !isDeepStrictEqual(pollEntry.triggerActor, source.triggerActor)
  ) {
    throw deniedPollError();
  }
  const pollInspected = await inspectStoredOccurrence(
    schedules,
    source.workspaceId,
    pollEntry.queueEntryId
  );
  if (
    !pollInspected.occurrence ||
    pollInspected.occurrence.source.kind !== 'slot' ||
    pollInspected.occurrence.outcome?.kind !== 'accepted' ||
    pollInspected.decision?.kind !== 'accepted' ||
    !pollInspected.turn ||
    pollInspected.turn.status !== 'running'
  ) {
    throw deniedPollError();
  }
  const schedule = await schedules
    .getAutomation(pollInspected.occurrence.scheduleId, source.workspaceId, CORE_CALLER)
    .catch((error) => {
      if (error instanceof AutomationRecordNotFoundError) throw deniedPollError();
      throw error;
    });
  if (
    schedule.status !== 'active' ||
    schedule.workspaceId !== source.workspaceId ||
    schedule.revision !== pollInspected.occurrence.definitionRevision ||
    schedule.authorization?.userId !== pollInspected.occurrence.initiatedBy ||
    !isDeepStrictEqual(activeScheduleActor(schedule), source.triggerActor)
  ) {
    throw deniedPollError();
  }
  if (!(await verifyPollWorker(pollEntry, source))) {
    throw deniedPollError();
  }
  return { pollEntry, schedule };
}

/**
 * Admits or observes one deduplicated external-poll event occurrence from a verified running
 * scheduled poll Turn, using `decideOccurrenceAdmission` on both the source poll and the child,
 * and rechecking live poll caller occupancy after awaited reads and publication on both paths.
 */
export async function submitExternalPollEvent(
  deps: ExternalPollAdmissionDependencies,
  input: {
    readonly source: ExternalPollSourceContext;
    readonly eventKey: string;
    readonly prompt: string;
  }
): Promise<ExternalPollEventResult> {
  const { schedules } = deps;
  const { source, eventKey, prompt } = input;
  if (
    eventKey.length === 0 ||
    eventKey.length > 1024 ||
    prompt.trim().length === 0 ||
    source.triggerActor.kind !== 'automation'
  ) {
    throw new OperationError('invalid_request', 'Invalid external event input.', 400);
  }

  // 1. Validate live source poll slot and Worker occupancy via the single admission decision function.
  const { pollEntry, schedule } = await verifyLivePollCaller(
    schedules,
    deps.verifyPollWorker,
    source
  );

  // 2. Permanent Workspace deduplication on (scheduleId, eventKey).
  const eventLookupKey = { scheduleId: schedule.id, eventKey };
  let record = await schedules.occurrence(source.workspaceId, eventLookupKey);
  let duplicate = record !== null;
  if (record) {
    if (record.snapshot.prompt !== prompt) {
      throw new OperationError(
        'automation_conflict',
        'External event key already exists with a different prompt.',
        409
      );
    }
    const existingInspected = await inspectStoredOccurrence(
      schedules,
      source.workspaceId,
      record.queueEntryId
    );
    if (
      existingInspected.decision?.kind === 'undecided' &&
      existingInspected.decision.state === 'recovery_required'
    ) {
      throw new OperationError(
        'recovery_required',
        'Accepted external event work requires inspection.',
        409
      );
    }
    if (existingInspected.decision?.kind === 'accepted' && existingInspected.turn) {
      await verifyLivePollCaller(schedules, deps.verifyPollWorker, source);
      return {
        duplicate: true,
        status: 'accepted',
        occurrence: existingInspected.occurrence!,
        turn: existingInspected.turn,
      };
    }
    if (
      existingInspected.decision?.kind === 'refused' &&
      existingInspected.occurrence?.outcome !== null
    ) {
      await verifyLivePollCaller(schedules, deps.verifyPollWorker, source);
      return {
        duplicate: true,
        status: 'refused',
        occurrence: existingInspected.occurrence!,
      };
    }
  } else {
    const childThreadId = allocateEntityId('th');
    record = await schedules.event(source.workspaceId, {
      scheduleId: schedule.id,
      eventKey,
      sourceTurnId: source.turnId,
      queueEntryId: pollEntry.queueEntryId,
      threadId: childThreadId,
      prompt,
    });
    duplicate = record.snapshot.threadId !== childThreadId;
    if (record.snapshot.prompt !== prompt) {
      throw new OperationError(
        'automation_conflict',
        'External event key already exists with a different prompt.',
        409
      );
    }
  }

  const published = await publishAutomationOccurrence(deps, record);
  if (
    published.status === 'held' &&
    published.decision.kind === 'undecided' &&
    published.decision.state === 'recovery_required'
  ) {
    throw new OperationError(
      'recovery_required',
      'Accepted external event work requires inspection.',
      409
    );
  }
  await verifyLivePollCaller(schedules, deps.verifyPollWorker, source);
  return { ...published, duplicate };
}
