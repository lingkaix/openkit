import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { deriveEntityId } from '@openkit/protocol';
import { currentWorkspaceAuthority } from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import {
  type AutomationStore,
  scheduledHistoryPublicationIssue,
  verifyAutomationQueueEntryForDispatch,
} from '../lib/automation-store.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  OperationError,
  TurnStartValidationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { canPublishScheduledEvent } from '../policy/worker-lineage-authorizer.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import { matchesOccurrence, type RecurringOccurrence } from '../storage/recurring-records.js';
import {
  cancelSchedulerAdmissionOffMain,
  findSchedulerAdmissionForStartOffMain,
} from '../storage/scheduler-storage-ops.js';
import { enterWorkspaceMutationGate } from '../storage/server-owner-bindings.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';

import { readOccupiedWorker } from './nanohost-attempt-records.js';
import { startProductTurn } from './product-turn-start.js';
import { recurringCanonicalTurnPublicationIssue } from './recurring-turn-publication.js';
import { getThread, getTurnMetadata, workspaceHistory } from './work-history.js';
import { createAutomationTurn, createThread } from './work-history-writes.js';

type Start = Parameters<typeof startProductTurn>[0];
type Dependencies = Pick<
  Start,
  | 'turnExecutor'
  | 'store'
  | 'workerPlacement'
  | 'subscriptionAccounts'
  | 'providerCredentialConfigured'
  | 'providerCredentialResolver'
  | 'agentWorkPaused'
> & { schedules: AutomationStore };
/** The scanner and event bridge use the ordinary product Turn dependencies. */
export interface RecurringScheduleServiceInput extends Dependencies {
  readonly snapshot: () => Start['snapshot'];
  readonly withWorkspaceMembership?: <T>(
    workspaceId: string,
    userIds: string[],
    run: () => T | Promise<T>
  ) => Promise<T>;
  /** Finite local KM admission after Worker candidates; detach Provider execution and retain visible outcomes through its Turn owner. */
  readonly prepareKnowledgeMaintenance?: (instant: string) => void | Promise<void>;
  readonly now?: () => string;
  readonly onError?: (error: unknown) => void;
  readonly setInterval?: (callback: () => void, intervalMs: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}
/** One serialized service; callback loss never changes the nominal cadence. */
export interface RecurringScheduleService {
  readonly runOnce: () => Promise<void>;
  readonly stop: () => void;
}
const owners = new Set<string>();
/** Starts the one five-second scan only after the caller has completed storage and scheduler recovery. */
export function startRecurringScheduleService(
  input: RecurringScheduleServiceInput
): RecurringScheduleService {
  const db = input.schedules.coreDb;
  const ownerKey = resolve(db.dataRoot);
  if (owners.has(ownerKey)) throw new Error('Recurring scanner already owns this Core connection.');
  owners.add(ownerKey);
  const now = input.now ?? (() => new Date().toISOString());
  let stopped = false;
  let running: Promise<void> | undefined;
  const withMembership: NonNullable<RecurringScheduleServiceInput['withWorkspaceMembership']> =
    input.withWorkspaceMembership ?? (async (_workspaceId, _userId, run) => await run());
  const scan = async () => {
    if (stopped || input.agentWorkPaused?.()) return;
    const candidates = await input.schedules.collectScanCandidates(now(), input.onError);
    for (const occurrence of candidates) {
      if (stopped || input.agentWorkPaused?.()) return;
      const release = enterWorkspaceMutationGate(null, db.dataRoot, occurrence.workspaceId);
      if (!release) continue;
      try {
        await withMembership(
          occurrence.workspaceId,
          [occurrence.initiatedBy, occurrence.snapshot.actor.responsibleUserId],
          () =>
            publishOccurrence(
              {
                ...input,
                snapshot: input.snapshot(),
                agentWorkPaused: () => stopped || !!input.agentWorkPaused?.(),
              },
              occurrence,
              now
            )
        );
      } catch (error) {
        input.onError?.(error);
      } finally {
        release();
      }
    }
    if (!stopped && !input.agentWorkPaused?.()) await input.prepareKnowledgeMaintenance?.(now());
  };
  const runOnce = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) return running;
    running = scan()
      .catch((error) => {
        input.onError?.(error);
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const timer = (input.setInterval ?? setInterval)(() => {
    void runOnce();
  }, 5000);
  void runOnce();
  return {
    runOnce,
    stop: () => {
      if (stopped) return;
      stopped = true;
      (
        input.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
      )(timer);
      // Retain ownership while an old scan is awaiting preparation; it cannot commit after stop.
      if (running) void running.finally(() => owners.delete(ownerKey));
      else owners.delete(ownerKey);
    },
  };
}

type PollSource = NonNullable<Start['externalAdmission']>['source'];
type Publication = Dependencies & Pick<Start, 'snapshot'> & { pollSource?: PollSource };

export function deniedPoll() {
  return new TurnStartValidationError(
    'external_event_denied',
    'Scheduled poll admission was denied.',
    403
  );
}

/** History needs only the canonical Turn header, never a page of Item histories. */
export { scheduledHistoryPublicationIssue };

/** The original poll backend determines whether a NanoHost launch can authorize delivery. */
function readPollWorker(coreDb: AutomationStore['coreDb'], entry: CoreSchedulerQueueEntry) {
  return entry.backendId === 'nanohost' ? readOccupiedWorker(coreDb, entry) : null;
}

/** Check the original poll, including its exact live launch and package, on both delivery and recovery. */
export async function validatePollSource(
  input: Pick<Dependencies, 'store' | 'schedules'>,
  source: PollSource,
  entry: CoreSchedulerQueueEntry,
  occurrence: RecurringOccurrence
) {
  const coreDb = input.schedules.coreDb;
  const session = await readPollWorker(coreDb, entry);
  const turn = await getTurnMetadata(
    workspaceHistory(coreDb.dataRoot, entry.workspaceId, CORE_CALLER),
    entry.turnId
  ).catch((error) => {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  });
  if (
    occurrence.snapshot.threadId !== source.threadId ||
    occurrence.turnId !== source.turnId ||
    occurrence.workspaceId !== source.workspaceId ||
    !isDeepStrictEqual(occurrence.snapshot.actor, source.triggerActor) ||
    recurringCanonicalTurnPublicationIssue(entry, turn) ||
    turn?.status !== 'running' ||
    !session ||
    session.id !== source.launchId ||
    session.environmentPackageSnapshotId !== source.packageSnapshotId ||
    session.agentId !== turn.agentId ||
    !canPublishScheduledEvent(coreDb, input.store, entry, source.triggerActor)
  )
    throw deniedPoll();
}

export function externalTriggerRecoveryRequired() {
  return new TurnStartValidationError(
    'recovery_required',
    'Accepted external event work requires inspection.',
    409
  );
}

/** The event belongs to the slot that first published it, not necessarily today's live poll. */
export async function readOriginalEventPoll(
  schedules: AutomationStore,
  event: RecurringOccurrence
) {
  if (event.source.kind !== 'event') throw externalTriggerRecoveryRequired();
  const pollEntry = await findSchedulerAdmissionForStartOffMain(schedules.coreDb.dataRoot, {
    turnId: event.source.sourceTurnId,
  });
  if (pollEntry?.workspaceId !== event.workspaceId) return null;
  const poll = await schedules.occurrence(event.workspaceId, {
    queueEntryId: pollEntry.queueEntryId,
  });
  if (
    !poll ||
    poll.source.kind !== 'slot' ||
    poll.outcome?.kind !== 'accepted' ||
    !matchesOccurrence(poll, pollEntry) ||
    poll.generation !== event.generation ||
    poll.scheduleId !== event.scheduleId ||
    poll.definitionRevision !== event.definitionRevision ||
    poll.initiatedBy !== event.initiatedBy ||
    !isDeepStrictEqual(poll.snapshot.actor, event.snapshot.actor)
  )
    throw externalTriggerRecoveryRequired();
  return { pollEntry, poll };
}

// A scan and the live poll can reach the same committed event concurrently.
const publishing = new WeakMap<AutomationStore, Map<string, Promise<RecurringOccurrence>>>();
export async function publishOccurrence(
  input: Publication,
  r: RecurringOccurrence,
  now = () => new Date().toISOString()
) {
  if (r.source.kind === 'slot') return publishOriginal(input, r, now);
  let active = publishing.get(input.schedules);
  if (!active) {
    active = new Map();
    publishing.set(input.schedules, active);
  }
  const prior = active.get(r.queueEntryId);
  if (prior) return prior;
  const work = publishOriginal(input, r, now);
  active.set(r.queueEntryId, work);
  try {
    return await work;
  } finally {
    active.delete(r.queueEntryId);
  }
}

/** Re-export off-Main automation dispatch verifier so dispatch callers use one owner. */
export { verifyAutomationQueueEntryForDispatch };

/** An accepted Core key can only publish its original Turn. Never submit it again. */
async function publishOriginal(input: Publication, r: RecurringOccurrence, now: () => string) {
  const { schedules, store } = input;
  const db = schedules.coreDb;
  const { workspaceId, turnId, requestId, snapshot } = r;
  const { threadId, actor, prompt, agentId, profileId, modelId } = snapshot;
  const triggerSource = {
    kind: 'automation' as const,
    summary:
      r.source.kind === 'slot' ? 'Recurring schedule admission.' : 'Scheduled event admission.',
  };
  const original = () => findSchedulerAdmissionForStartOffMain(db.dataRoot, r);
  const hold = () =>
    new TurnStartValidationError(
      'recovery_required',
      'The original scheduled admission requires inspection.',
      409
    );
  const target = await workspaceTarget(db.dataRoot, workspaceId, { access: 'write' }).catch(
    () => null
  );
  if (!target || target.generation !== r.generation) throw hold();
  const entry = await original();
  if (entry) {
    if (!matchesOccurrence(r, entry)) throw hold();
    const historyScope = workspaceHistory(db.dataRoot, workspaceId, CORE_CALLER);
    let turn: Awaited<ReturnType<typeof getTurnMetadata>>;
    try {
      turn = await getTurnMetadata(historyScope, turnId);
    } catch (error) {
      if (!(error instanceof StoreRecordNotFoundError) || entry.status !== 'queued') throw hold();
      try {
        turn = await createAutomationTurn(historyScope, {
          queueEntryId: r.queueEntryId,
          generation: r.generation,
          turnId,
          threadId,
          triggerActor: actor,
          agentId: entry.requestedAgentId,
          agentProfileId: entry.profileRef,
          captureCoverage: captureCoverageOf(input.snapshot, workspaceId),
          requestId,
          ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
        });
      } catch (turnError) {
        if (
          turnError instanceof OperationError &&
          (turnError.code === WORKSPACE_ACCESS_DENIED.code || turnError.code === 'forbidden')
        ) {
          // Proved authority refusal before Turn creation: release the Core queue reservation and settle refused.
          await cancelSchedulerAdmissionOffMain(db.dataRoot, {
            workspaceId,
            queueEntryId: r.queueEntryId,
          }).catch(() => undefined);
          return schedules.settle(r, {
            kind: 'refused',
            at: now(),
            reason: 'authority_denied',
          });
        }
        throw turnError;
      }
    }
    if (recurringCanonicalTurnPublicationIssue(entry, turn)) throw hold();
    return schedules.settle(r, { kind: 'accepted', at: now() });
  }
  if (r.outcome) return r;
  let externalAdmission: Start['externalAdmission'];
  let recheckPoll: (() => Promise<void>) | undefined;
  if (r.source.kind === 'event') {
    const latest = await schedules.occurrence(workspaceId, { queueEntryId: r.queueEntryId });
    if (!latest || !isDeepStrictEqual({ ...latest, outcome: null }, r)) throw hold();
    if (latest.outcome) return latest;
    const originalPoll = await readOriginalEventPoll(schedules, r);
    if (originalPoll) {
      const { pollEntry, poll } = originalPoll;
      const resident = input.pollSource ? null : await readPollWorker(db, pollEntry);
      const source =
        input.pollSource ??
        (resident?.environmentPackageSnapshotId
          ? {
              workspaceId,
              threadId: pollEntry.threadId,
              turnId: pollEntry.turnId,
              launchId: resident.id,
              packageSnapshotId: resident.environmentPackageSnapshotId,
              triggerActor: actor,
            }
          : undefined);
      if (source?.packageSnapshotId) {
        recheckPoll = () => validatePollSource(input, source, pollEntry, poll);
        externalAdmission = { scheduleId: r.scheduleId, eventKey: r.source.eventKey, source };
      }
    }
  }
  let checkVisibility = !externalAdmission;
  const prepareEventThread = async () => {
    const parentThreadId = externalAdmission!.source.threadId;
    const historyScope = workspaceHistory(db.dataRoot, workspaceId, CORE_CALLER);
    let child: Awaited<ReturnType<typeof getThread>>;
    try {
      child = await getThread(historyScope, threadId);
    } catch (error) {
      if (!(error instanceof StoreRecordNotFoundError)) throw error;
      const timestamp = now();
      child = await createThread(historyScope, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId },
        parentThreadId,
        name: null,
        preview: prompt.trim().split(/\r?\n/, 1)[0] || 'External event',
        status: 'active',
        entryPath: 'conversation',
        threadSource: 'worker',
        visibility: 'workspace',
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    if (
      child.threadSource !== 'worker' ||
      child.visibility !== 'workspace' ||
      child.parentThreadId !== parentThreadId
    )
      throw hold();
    checkVisibility = true;
  };
  const validateAdmissionSource = async () => {
    if (r.source.kind === 'event') {
      if (!recheckPoll) throw deniedPoll();
      await recheckPoll();
    }
    if (
      r.initiatedBy !== actor.responsibleUserId ||
      !currentWorkspaceAuthority(
        db,
        workspaceId,
        { kind: 'user', id: r.initiatedBy },
        'workspace.configure',
        true
      ) ||
      !currentWorkspaceAuthority(db, workspaceId, actor, 'turn.run', true) ||
      (checkVisibility && !isThreadIdVisible(store, workspaceId, threadId, actor.responsibleUserId))
    )
      throw new TurnStartValidationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Schedule authority denied.',
        403
      );
  };
  try {
    return await new Promise<RecurringOccurrence>((resolve, reject) => {
      void startProductTurn({
        ...input,
        coreDb: db,
        triggerActor: actor,
        triggerSource,
        reservedTurnId: turnId,
        ...(externalAdmission ? { externalAdmission, prepareEventThread } : {}),
        validateAdmissionSource,
        stagedInput: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', turnId]),
          digest: r.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        input: {
          workspaceId,
          threadId,
          requestId,
          input: prompt,
          ...(agentId ? { agentId } : {}),
          ...(profileId ? { profileId } : {}),
          ...(modelId ? { modelId } : {}),
        },
        onTurnCreated: async (turn) => {
          const accepted = await original();
          if (
            !accepted ||
            !matchesOccurrence(r, accepted) ||
            recurringCanonicalTurnPublicationIssue(accepted, turn)
          )
            throw hold();
          resolve(await schedules.settle(r, { kind: 'accepted', at: now() }));
        },
      }).catch(reject);
    });
  } catch (error) {
    if (
      (await original()) ||
      !(error instanceof TurnStartValidationError) ||
      error.code === 'recovery_required' ||
      error.status >= 500
    )
      throw error;
    return schedules.settle(r, {
      kind: 'refused',
      at: now(),
      reason:
        error.code === 'thread_busy'
          ? 'thread_busy'
          : error.status === 403
            ? 'authority_denied'
            : error.code === 'agent_not_ready'
              ? 'selection_unavailable'
              : 'admission_failed',
    });
  }
}
