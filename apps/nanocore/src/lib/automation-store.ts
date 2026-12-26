import { isDeepStrictEqual } from 'node:util';
import type { AutomationOccurrence } from '@openkit/app-api-schemas';
import { type AuditEvent, allocateEntityId } from '@openkit/protocol';
import {
  type CreateAutomationRequest,
  CreateAutomationRequestSchema,
  type UpdateAutomationRequest,
  UpdateAutomationRequestSchema,
} from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { getTurnMetadata, workspaceHistory } from '../runtime/work-history.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import {
  type ActiveWorkspaceSelection,
  type AutomationDefinitionMutation,
  type AutomationHistoryEntry,
  AutomationMutationError,
  AutomationRecordNotFoundError,
  activeScheduleActor,
  automationStorageOps,
  type UserStorageCaller,
  type VisibleSchedule,
} from '../storage/automation-storage-ops.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { CoreDb } from '../storage/db.js';
import { ControlStoreWorkerError } from '../storage/lifecycle-commit-p03.js';
import {
  canonicalScheduledTurnPublicationIssue,
  decideOccurrenceAdmission,
  type RecurringOccurrence,
  type Schedule,
} from '../storage/recurring-records.js';
import { findSchedulerAdmissionForOccurrenceOffMain } from '../storage/scheduler-storage-ops.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { StoreRecordNotFoundError } from './store-errors.js';

export {
  type AutomationDefinitionMutation,
  type AutomationHistoryEntry,
  AutomationMutationError,
  AutomationRecordNotFoundError,
  activeScheduleActor,
  type UserStorageCaller,
  type VisibleSchedule,
};

/** Checks off-Main whether the canonical History Turn matches its queued scheduler admission. */
export async function scheduledHistoryPublicationIssue(
  dataRoot: string,
  entry: CoreSchedulerQueueEntry
): Promise<AutomationOccurrence['publicationIssue']> {
  let turn: Awaited<ReturnType<typeof getTurnMetadata>> | null;
  try {
    turn = await getTurnMetadata(
      workspaceHistory(dataRoot, entry.workspaceId, CORE_CALLER),
      entry.turnId
    );
  } catch (error) {
    if (!(error instanceof StoreRecordNotFoundError)) throw error;
    turn = null;
  }
  return canonicalScheduledTurnPublicationIssue(entry, turn);
}

/** A fenced schedule read cannot run until capture releases the Workspace. */
export class AutomationScheduleUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Workspace schedules are temporarily unavailable.', options);
    this.name = 'AutomationScheduleUnavailableError';
  }
}

/** Required admitted person context for every human-initiated Automation definition write. */
export interface AutomationPersonAuth {
  readonly caller: UserStorageCaller;
  readonly authentication?: AuditEvent['authentication'] | undefined;
  readonly actor?: Actor | undefined;
  readonly revalidate?: (() => Promise<void>) | undefined;
}

/** The registry selects the owner. Only the selected Workspace reads or writes a schedule. */
export class AutomationStore {
  // A hint selects a database only. Every hit re-reads membership-independent lineage there.
  private readonly homes = new Map<string, string>();
  private readonly cursors = new Map<
    string,
    { generation: number; after: { at: number; id: string } }
  >();
  private readonly wakes = new Map<string, { generation: number; at: number | null }>();

  constructor(
    public readonly coreDb: CoreDb,
    private readonly now: () => string = () => new Date().toISOString()
  ) {}

  private async active(): Promise<ActiveWorkspaceSelection[]> {
    const dataRoot = this.coreDb.dataRoot;
    return getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      automationStorageOps.activeWorkspaces,
      { scope: 'core' }
    );
  }

  private async withWorkspaceGate<T>(
    workspaceId: string,
    mode: 'read' | 'write',
    run: (target: Awaited<ReturnType<typeof workspaceTarget>>) => Promise<T>,
    revalidate?: () => Promise<void>
  ): Promise<T> {
    const { dataRoot } = this.coreDb;
    try {
      const target = await workspaceTarget(dataRoot, workspaceId, { access: mode });
      await revalidate?.();
      return await run(target);
    } catch (error) {
      if (error instanceof OperationError) {
        if (
          error.code === 'automation_conflict' ||
          error.code === 'automation_running_for_other_person'
        ) {
          throw new AutomationMutationError(error.message, { cause: error });
        }
        if (
          error.code === 'automation_limited_thread_forbidden' ||
          error.code === 'automation_member_required_to_start'
        ) {
          throw new OperationError('forbidden', error.message, 403, { cause: error });
        }
        if (error.code === 'automation_not_found') {
          throw new AutomationRecordNotFoundError(error.message, { cause: error });
        }
        if (error.code === 'automation_unavailable' || error.code === 'workspace_frozen') {
          throw new AutomationScheduleUnavailableError({ cause: error });
        }
      }
      throw error;
    } finally {
      if (mode === 'write') this.wakes.delete(workspaceId);
    }
  }

  async getAutomationLineage(
    id: string
  ): Promise<{ readonly workspaceId: string; readonly ownerUserId: string } | null> {
    const hint = this.homes.get(id);
    let skipped = false;
    const lookup = async (workspaceId: string) => {
      try {
        const result = await this.withWorkspaceGate(workspaceId, 'read', (target) =>
          getCoreStorageClient(this.coreDb.dataRoot).read(target, automationStorageOps.lineage, {
            workspaceId,
            caller: CORE_CALLER,
            id,
          })
        );
        return result.ownerUserId ? { workspaceId, ownerUserId: result.ownerUserId } : null;
      } catch {
        skipped = true;
        return null;
      }
    };
    if (hint) {
      const found = await lookup(hint);
      if (found) return found;
      this.homes.delete(id);
    }
    let lineage: { readonly workspaceId: string; readonly ownerUserId: string } | null = null;
    for (const { workspaceId } of await this.active()) {
      if (workspaceId === hint) continue;
      const found = await lookup(workspaceId);
      if (!found) continue;
      if (lineage) return null;
      lineage = found;
    }
    if (lineage) this.homes.set(id, lineage.workspaceId);
    else if (skipped) throw new ControlStoreWorkerError('busy', 'not-committed');
    return lineage;
  }

  async listAuthorizedAutomations(
    workspaceIds: readonly string[],
    caller: StorageCaller
  ): Promise<VisibleSchedule[]> {
    const ids = new Set(workspaceIds);
    const result: VisibleSchedule[] = [];
    for (const { workspaceId } of await this.active()) {
      if (!ids.has(workspaceId)) continue;
      const items = await this.withWorkspaceGate(workspaceId, 'read', (target) =>
        getCoreStorageClient(this.coreDb.dataRoot).read(target, automationStorageOps.list, {
          workspaceId,
          caller,
        })
      );
      for (const item of items) this.homes.set(item.id, workspaceId);
      result.push(...items);
    }
    return result.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async getAutomation(
    id: string,
    workspaceId: string,
    caller: Extract<StorageCaller, { readonly kind: 'core' }>
  ): Promise<Schedule & { readonly runsForUserId: string | null }>;
  async getAutomation(
    id: string,
    workspaceId: string,
    caller: StorageCaller
  ): Promise<VisibleSchedule>;
  async getAutomation(
    id: string,
    workspaceId: string,
    caller: StorageCaller
  ): Promise<VisibleSchedule> {
    const record = await this.withWorkspaceGate(workspaceId, 'read', (target) =>
      getCoreStorageClient(this.coreDb.dataRoot).read(target, automationStorageOps.get, {
        workspaceId,
        caller,
        id,
      })
    );
    if (!record) throw new AutomationRecordNotFoundError(`Automation not found: ${id}`);
    this.homes.set(record.id, workspaceId);
    return record;
  }

  private async publish(
    auth: AutomationPersonAuth,
    workspaceId: string,
    mutation: AutomationDefinitionMutation
  ): Promise<VisibleSchedule | null> {
    if (auth.caller.kind !== 'user') {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    const record = await this.withWorkspaceGate(
      workspaceId,
      'write',
      async (target) => {
        const { value } = await getCoreStorageClient(this.coreDb.dataRoot).write(
          target,
          automationStorageOps.define,
          {
            workspaceId,
            caller: auth.caller,
            timestamp: this.now(),
            mutation,
            ...(auth.authentication ? { authentication: auth.authentication } : {}),
            ...(auth.actor ? { credential: auth.actor } : {}),
          }
        );
        return value;
      },
      auth.revalidate
    );
    if (record) this.homes.set(record.id, workspaceId);
    return record;
  }

  async createAutomation(
    auth: AutomationPersonAuth,
    value: CreateAutomationRequest
  ): Promise<Schedule & { readonly runsForUserId: string | null }> {
    const input = CreateAutomationRequestSchema.strict().parse(value);
    return (await this.publish(auth, input.workspaceId, {
      action: 'create',
      id: allocateEntityId('auto'),
      input,
    })) as Schedule & { readonly runsForUserId: string | null };
  }

  async updateAutomation(
    auth: AutomationPersonAuth,
    workspaceId: string,
    id: string,
    value: UpdateAutomationRequest
  ): Promise<VisibleSchedule> {
    return (await this.publish(auth, workspaceId, {
      action: 'update',
      id,
      input: UpdateAutomationRequestSchema.strict().parse(value),
    }))!;
  }

  async deleteAutomation(
    auth: AutomationPersonAuth,
    workspaceId: string,
    id: string
  ): Promise<void> {
    await this.publish(auth, workspaceId, { action: 'delete', id });
  }

  async listHistory(
    id: string,
    limit: number,
    before: string | undefined,
    workspaceId: string,
    caller: StorageCaller
  ): Promise<{ readonly items: AutomationHistoryEntry[]; readonly nextBefore: string | null }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 128) {
      throw new AutomationMutationError('History limit must be between 1 and 128.');
    }
    return this.withWorkspaceGate(workspaceId, 'read', (target) =>
      getCoreStorageClient(this.coreDb.dataRoot).read(target, automationStorageOps.history, {
        workspaceId,
        caller,
        id,
        limit,
        ...(before !== undefined ? { before: Date.parse(before) } : {}),
      })
    );
  }

  async collectScanCandidates(
    timestamp: string,
    onError?: (error: unknown) => void
  ): Promise<RecurringOccurrence[]> {
    const candidates: RecurringOccurrence[] = [];
    const active = await this.active();
    const ids = new Set(active.map((w) => w.workspaceId));
    for (const [id, home] of this.homes) if (!ids.has(home)) this.homes.delete(id);
    for (const id of this.cursors.keys()) if (!ids.has(id)) this.cursors.delete(id);
    for (const id of this.wakes.keys()) if (!ids.has(id)) this.wakes.delete(id);
    for (const { workspaceId, generation } of active) {
      if (!generation) continue;
      try {
        let wake = this.wakes.get(workspaceId);
        if (wake?.generation !== generation) {
          const current = { generation, at: 0 as number | null };
          this.wakes.set(workspaceId, current);
          const wakeRes = await this.withWorkspaceGate(workspaceId, 'read', (target) =>
            getCoreStorageClient(this.coreDb.dataRoot).read(target, automationStorageOps.wake, {
              workspaceId,
              caller: CORE_CALLER,
            })
          );
          current.at = wakeRes.at;
          wake = current;
        }
        if (wake.at === null || wake.at > Date.parse(timestamp)) continue;
        const cursor = this.cursors.get(workspaceId);
        const { occurrences, next } = await this.withWorkspaceGate(
          workspaceId,
          'write',
          async (target) => {
            const { value } = await getCoreStorageClient(this.coreDb.dataRoot).write(
              target,
              automationStorageOps.scan,
              {
                workspaceId,
                caller: CORE_CALLER,
                generation: target.generation,
                timestamp,
                ...(cursor?.generation === generation ? { after: cursor.after } : {}),
              }
            );
            return value;
          }
        );
        for (const r of occurrences) this.homes.set(r.scheduleId, workspaceId);
        if (next) this.cursors.set(workspaceId, { generation, after: next });
        else this.cursors.delete(workspaceId);
        candidates.push(...occurrences);
      } catch (error) {
        this.wakes.delete(workspaceId);
        if (!onError) throw error;
        onError(error);
      }
    }
    return candidates;
  }

  async occurrence(
    workspaceId: string,
    key: { queueEntryId: string } | { scheduleId: string; eventKey: string }
  ): Promise<RecurringOccurrence | null> {
    return this.withWorkspaceGate(workspaceId, 'read', (target) =>
      getCoreStorageClient(this.coreDb.dataRoot).read(target, automationStorageOps.findOccurrence, {
        workspaceId,
        caller: CORE_CALLER,
        key,
      })
    );
  }

  async event(
    workspaceId: string,
    input: {
      readonly scheduleId: string;
      readonly eventKey: string;
      readonly sourceTurnId: string;
      readonly queueEntryId: string;
      readonly threadId: string;
      readonly prompt: string;
    }
  ): Promise<RecurringOccurrence> {
    return this.withWorkspaceGate(workspaceId, 'write', async (target) => {
      const { value } = await getCoreStorageClient(this.coreDb.dataRoot).write(
        target,
        automationStorageOps.event,
        {
          workspaceId,
          caller: CORE_CALLER,
          generation: target.generation,
          scheduleId: input.scheduleId,
          eventKey: input.eventKey,
          sourceTurnId: input.sourceTurnId,
          queueEntryId: input.queueEntryId,
          threadId: input.threadId,
          prompt: input.prompt,
          timestamp: this.now(),
        }
      );
      return value;
    });
  }

  /**
   * Asks the storage worker to record a proved refusal (cancelled/expired exact reservation or
   * worker-verified pre-enqueue refusal) using the worker's own clock. Refuses without proof.
   */
  async recordRefusal(
    r: RecurringOccurrence,
    options?: {
      readonly check?: 'pre_enqueue' | 'reservation_closed' | 'policy_denied';
    }
  ): Promise<RecurringOccurrence> {
    return this.withWorkspaceGate(r.workspaceId, 'write', async (target) => {
      const { value } = await getCoreStorageClient(this.coreDb.dataRoot).write(
        target,
        automationStorageOps.recordRefusal,
        {
          workspaceId: r.workspaceId,
          caller: CORE_CALLER,
          queueEntryId: r.queueEntryId,
          ...(options?.check !== undefined ? { check: options.check } : {}),
        }
      );
      return value;
    });
  }
}

/** Verifies off-Main that an automation queue entry matches its Core reservation, live canonical User + membership, accepted Workspace occurrence, and canonical Turn before dispatch. */
export async function verifyAutomationQueueEntryForDispatch(
  schedules: AutomationStore,
  entry: CoreSchedulerQueueEntry
): Promise<{ readonly occurrence: RecurringOccurrence } | null> {
  if (entry.triggerActor.kind !== 'automation') return null;
  const dataRoot = schedules.coreDb.dataRoot;
  const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
    queueEntryId: entry.queueEntryId,
    turnId: entry.turnId,
  });
  if (lookup.kind !== 'one') return null;
  const liveEntry = lookup.entry;
  if (
    liveEntry.queueEntryId !== entry.queueEntryId ||
    liveEntry.workspaceId !== entry.workspaceId ||
    liveEntry.threadId !== entry.threadId ||
    liveEntry.turnId !== entry.turnId ||
    liveEntry.requestedAgentId !== entry.requestedAgentId ||
    liveEntry.profileRef !== entry.profileRef ||
    liveEntry.modelId !== entry.modelId ||
    liveEntry.inputRef.digest !== entry.inputRef.digest ||
    !isDeepStrictEqual(liveEntry.triggerActor, entry.triggerActor) ||
    (liveEntry.status !== 'queued' && liveEntry.status !== 'admitted')
  ) {
    return null;
  }
  const wsTarget = await workspaceTarget(dataRoot, entry.workspaceId, { access: 'read' }).catch(
    () => null
  );
  if (!wsTarget) return null;
  const responsibleUserId = entry.triggerActor.responsibleUserId;
  if (!responsibleUserId) return null;
  const activeMember = await getCoreStorageClient(dataRoot).read(
    wsTarget,
    automationStorageOps.isActiveMember,
    {
      workspaceId: entry.workspaceId,
      caller: CORE_CALLER,
      userId: responsibleUserId,
    }
  );
  if (!activeMember) return null;
  const occurrence = await schedules.occurrence(entry.workspaceId, {
    queueEntryId: entry.queueEntryId,
  });
  if (!occurrence || occurrence.outcome?.kind !== 'accepted') {
    return null;
  }
  let turn: Awaited<ReturnType<typeof getTurnMetadata>> | null;
  try {
    turn = await getTurnMetadata(
      workspaceHistory(dataRoot, liveEntry.workspaceId, CORE_CALLER),
      liveEntry.turnId
    );
  } catch (error) {
    if (!(error instanceof StoreRecordNotFoundError)) throw error;
    turn = null;
  }
  const decision = decideOccurrenceAdmission({
    occurrence,
    reservation: liveEntry,
    turn,
  });
  if (decision.kind !== 'accepted' || !decision.dispatchable) {
    return null;
  }
  return { occurrence };
}
