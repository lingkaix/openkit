import { resolve } from 'node:path';
import { deriveEntityId } from '@openkit/protocol';
import { currentWorkspaceAuthority } from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import type { AutomationStore } from '../lib/automation-store.js';
import { StoreRecordNotFoundError } from '../lib/store.js';
import { TurnStartValidationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { findSchedulerAdmissionForStart } from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  readWorkspaceLifecycleAtRoot,
} from '../storage/control-store-worker-client.js';
import { matchesOccurrence, type RecurringOccurrence } from '../storage/recurring-records.js';
import { startProductTurn } from './product-turn-start.js';
import { recurringCanonicalTurnPublicationIssue } from './recurring-turn-publication.js';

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
      const release = getControlStoreWorkerClient().enterWorkspaceMutation(
        db.dataRoot,
        occurrence.workspaceId
      );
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

/** An accepted Core key can only publish its original Turn. Never submit it again. */
export async function publishOccurrence(
  input: Dependencies & Pick<Start, 'snapshot' | 'externalAdmission' | 'validateAdmissionSource'>,
  r: RecurringOccurrence,
  now = () => new Date().toISOString()
) {
  const { schedules, store } = input;
  const db = schedules.coreDb;
  const { workspaceId, turnId, requestId, snapshot } = r;
  const { threadId, actor, prompt, agentId, profileId, modelId } = snapshot;
  const triggerSource = {
    kind: 'automation' as const,
    summary:
      r.source.kind === 'slot' ? 'Recurring schedule admission.' : 'Scheduled event admission.',
  };
  const original = () => findSchedulerAdmissionForStart(db, r);
  const hold = () =>
    new TurnStartValidationError(
      'recovery_required',
      'The original scheduled admission requires inspection.',
      409
    );
  const current = readWorkspaceLifecycleAtRoot(db.dataRoot, workspaceId);
  if (current?.state !== 'active' || current.generation !== r.generation) throw hold();
  const entry = original();
  if (entry) {
    if (!matchesOccurrence(r, entry)) throw hold();
    let turn: ReturnType<typeof store.getTurn>;
    try {
      turn = store.getTurn(workspaceId, threadId, turnId);
    } catch (error) {
      if (!(error instanceof StoreRecordNotFoundError) || entry.status !== 'queued') throw hold();
      turn = await store.createTurn(workspaceId, threadId, prompt, actor, null, {
        turnId,
        status: 'pending',
        agentId: entry.requestedAgentId,
        admitThreadInNativeWriter: true,
        executorKind: 'worker',
        triggerSource,
        ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      });
    }
    if (recurringCanonicalTurnPublicationIssue(entry, turn)) throw hold();
    return schedules.settle(r, { kind: 'accepted', at: now() });
  }
  if (r.outcome) return r;
  if (r.source.kind === 'event' && !input.externalAdmission) throw hold();
  const schedule = await schedules.getAutomation(r.scheduleId, workspaceId);
  if (
    schedule.authorization?.userId !== r.initiatedBy ||
    schedule.revision !== r.definitionRevision ||
    schedule.status !== 'active'
  )
    throw hold();
  if (r.source.kind === 'event' && input.externalAdmission) {
    const { source } = input.externalAdmission;
    input.validateAdmissionSource?.();

    let existing: ReturnType<typeof store.getThread> | undefined;
    try {
      existing = store.getThread(workspaceId, threadId);
    } catch (error) {
      if (!(error instanceof StoreRecordNotFoundError)) throw error;
    }
    if (!existing) {
      await store.createThread(
        workspaceId,
        prompt.trim().split(/\r?\n/, 1)[0] || 'External event',
        threadId,
        'conversation',
        { visibility: 'workspace', threadSource: 'worker', parentThreadId: source.threadId }
      );
    } else if (
      existing.threadSource !== 'worker' ||
      existing.visibility !== 'workspace' ||
      existing.parentThreadId !== source.threadId
    )
      throw hold();
  }
  const validateAdmissionSource = () => {
    if (
      !currentWorkspaceAuthority(
        db,
        workspaceId,
        { kind: 'user', id: r.initiatedBy },
        'workspace.configure',
        true
      ) ||
      !currentWorkspaceAuthority(db, workspaceId, actor, 'turn.run', true) ||
      !isThreadIdVisible(store, workspaceId, threadId, actor.responsibleUserId)
    )
      throw new TurnStartValidationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Schedule authority denied.',
        403
      );
    input.validateAdmissionSource?.();
  };
  try {
    validateAdmissionSource();
    return await new Promise<RecurringOccurrence>((resolve, reject) => {
      void startProductTurn({
        ...input,
        coreDb: db,
        triggerActor: actor,
        triggerSource,
        reservedTurnId: turnId,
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
          const accepted = original();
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
      original() ||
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
