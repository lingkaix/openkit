import { isDeepStrictEqual } from 'node:util';
import { type ActorRef, allocateEntityId, SubmitTurnInputRequestSchema } from '@openkit/protocol';
import { z } from 'zod';

import { AutomationRecordNotFoundError, type AutomationStore } from '../lib/automation-store.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { SchedulerExecutionLineage } from '../scheduler-records.js';
import { matchesOccurrence } from '../storage/recurring-records.js';
import {
  findSchedulerAdmissionForStartOffMain,
  findSchedulerAdmissionForTurnOffMain,
} from '../storage/scheduler-storage-ops.js';
import { enterWorkspaceMutationGate } from '../storage/server-owner-bindings.js';
import { CORE_CALLER } from '../storage/storage-caller.js';

import { TurnStartValidationError } from './orchestrator.js';
import {
  checkAgentReadinessForAdmission,
  resolveAgentForProductTurn,
  type startProductTurn,
} from './product-turn-start.js';
import {
  deniedPoll,
  externalTriggerRecoveryRequired,
  publishOccurrence,
  readOriginalEventPoll,
  validatePollSource,
} from './recurring-schedule-service.js';
import { recurringCanonicalTurnPublicationIssue } from './recurring-turn-publication.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';

/** Authenticated package lineage; none of these fields may come from model arguments. */
export interface ExternalTriggerPollContext extends SchedulerExecutionLineage {
  readonly triggerActor: ActorRef;
}

/** Existing product admission dependencies plus the immutable authenticated poll context. */
export interface ExternalTriggerServiceInput
  extends Pick<
    Parameters<typeof startProductTurn>[0],
    | 'store'
    | 'snapshot'
    | 'agentWorkPaused'
    | 'turnExecutor'
    | 'providerCredentialResolver'
    | 'providerCredentialConfigured'
    | 'subscriptionAccounts'
    | 'workerPlacement'
  > {
  readonly schedules: AutomationStore;
  readonly source: ExternalTriggerPollContext;
  readonly eventKey: string;
  readonly input: string;
}

/** Admits one isolated Worker case from a live scheduled poll, without an event retry or repair lifecycle. */
export async function admitExternalTriggerEvent(input: ExternalTriggerServiceInput) {
  const coreDb = input.schedules.coreDb;
  const release = enterWorkspaceMutationGate(null, coreDb.dataRoot, input.source.workspaceId);
  if (!release) throw deniedPoll();
  try {
    const eventKey = z.string().min(1).max(1024).safeParse(input.eventKey);
    const brief = SubmitTurnInputRequestSchema.shape.input.safeParse(input.input);
    if (!eventKey.success || !brief.success)
      throw new TurnStartValidationError('invalid_request', 'Invalid external event input.', 400);
    const source = input.source;
    const entry = await findSchedulerAdmissionForTurnOffMain(coreDb.dataRoot, source);
    if (
      source.triggerActor.kind !== 'automation' ||
      !entry ||
      !isDeepStrictEqual(entry.triggerActor, source.triggerActor)
    )
      throw deniedPoll();
    const occurrence = await input.schedules.occurrence(source.workspaceId, {
      queueEntryId: entry.queueEntryId,
    });
    if (
      occurrence?.outcome?.kind !== 'accepted' ||
      occurrence.source.kind !== 'slot' ||
      !matchesOccurrence(occurrence, entry)
    )
      throw deniedPoll();
    const currentSchedule = async () => {
      const schedule = await input.schedules
        .getAutomation(occurrence.scheduleId, source.workspaceId)
        .catch((error) => {
          if (error instanceof AutomationRecordNotFoundError) throw deniedPoll();
          throw error;
        });
      if (
        schedule.status !== 'active' ||
        schedule.workspaceId !== source.workspaceId ||
        schedule.id !== occurrence.scheduleId ||
        schedule.revision !== occurrence.definitionRevision ||
        schedule.authorization?.userId !== occurrence.initiatedBy ||
        !isDeepStrictEqual(schedule.actor, source.triggerActor)
      )
        throw deniedPoll();
      return schedule;
    };
    const schedule = await currentSchedule();
    await validatePollSource(input, source, entry, occurrence);
    const key = { scheduleId: schedule.id, eventKey: eventKey.data };
    let record = await input.schedules.occurrence(source.workspaceId, key);
    let duplicate = !!record;
    if (!record) {
      checkAgentReadinessForAdmission(
        resolveAgentForProductTurn({
          snapshot: input.snapshot,
          workspaceId: schedule.workspaceId,
          responsibleUserId: schedule.responsibleUserId,
          requestedAgentId: schedule.agentId ?? null,
        })
      );
      const threadId = allocateEntityId('th');

      record = await input.schedules.event(source.workspaceId, {
        ...key,
        sourceTurnId: source.turnId,
        queueEntryId: entry.queueEntryId,
        threadId,
        prompt: brief.data,
      });
      duplicate = record.snapshot.threadId !== threadId;
    }
    if (record.source.kind !== 'event') throw externalTriggerRecoveryRequired();
    if (duplicate && !record.outcome) {
      record = await input.schedules.occurrence(source.workspaceId, key);
      if (!record || record.source.kind !== 'event') throw externalTriggerRecoveryRequired();
    }
    const event = record;
    if (
      !event.outcome &&
      event.source.kind === 'event' &&
      event.source.sourceTurnId === source.turnId
    ) {
      record = await publishOccurrence({ ...input, pollSource: source }, event);
    }
    if (record.outcome?.kind === 'refused') throw deniedPoll();
    if (duplicate) {
      // Admission already authorized the original commit. Replay is a new disclosure:
      // prove the historical slot, then recheck the caller after all publication waits.
      const original = await readOriginalEventPoll(input.schedules, record);
      await currentSchedule();
      await validatePollSource(input, source, entry, occurrence);
      if (
        !original ||
        (original.pollEntry.turnId !== source.turnId &&
          recurringCanonicalTurnPublicationIssue(
            original.pollEntry,
            await getTurnMetadata(
              workspaceHistory(coreDb.dataRoot, original.pollEntry.workspaceId, CORE_CALLER),
              original.pollEntry.turnId
            ).catch((error) => {
              if (error instanceof StoreRecordNotFoundError) return null;
              throw error;
            })
          ))
      )
        throw externalTriggerRecoveryRequired();
    }
    const accepted = await findSchedulerAdmissionForStartOffMain(coreDb.dataRoot, record);
    if (
      !accepted ||
      !matchesOccurrence(record, accepted) ||
      record.outcome?.kind !== 'accepted' ||
      record.source.kind !== 'event'
    )
      throw externalTriggerRecoveryRequired();
    const turn = await getTurnMetadata(
      workspaceHistory(coreDb.dataRoot, accepted.workspaceId, CORE_CALLER),
      accepted.turnId
    ).catch((error) => {
      if (error instanceof StoreRecordNotFoundError) return null;
      throw error;
    });
    if (!turn || recurringCanonicalTurnPublicationIssue(accepted, turn))
      throw externalTriggerRecoveryRequired();
    return {
      admission: {
        ...key,
        sourceTurnId: record.source.sourceTurnId,
        queueEntryId: accepted.queueEntryId,
      },
      entry: accepted,
      turn,
      duplicate,
    };
  } finally {
    release();
  }
}
