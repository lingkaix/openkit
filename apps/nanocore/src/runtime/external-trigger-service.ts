import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { type ActorRef, allocateEntityId, SubmitTurnInputRequestSchema } from '@openkit/protocol';
import { z } from 'zod';

import type { AutomationStore } from '../lib/automation-store.js';
import {
  findSchedulerAdmissionForStart,
  findSchedulerAdmissionForTurn,
  type SchedulerExecutionLineage,
} from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { matchesOccurrence } from '../storage/recurring-records.js';

import { TurnStartValidationError } from './orchestrator.js';
import {
  checkAgentReadinessForAdmission,
  resolveAgentForProductTurn,
  type startProductTurn,
} from './product-turn-start.js';
import { publishOccurrence, validatePollSource } from './recurring-schedule-service.js';
import { recurringCanonicalTurnPublicationIssue } from './recurring-turn-publication.js';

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
  const client = getControlStoreWorkerClient();
  const owner = { dataRoot: realpathSync(coreDb.dataRoot), workspaceId: input.source.workspaceId };
  const release = getControlStoreWorkerClient().enterWorkspaceMutation(
    input.schedules.coreDb.dataRoot,
    input.source.workspaceId
  );
  if (!release) throw denied();
  try {
    const eventKey = z.string().min(1).max(1024).safeParse(input.eventKey);
    const brief = SubmitTurnInputRequestSchema.shape.input.safeParse(input.input);
    if (!eventKey.success || !brief.success)
      throw new TurnStartValidationError('invalid_request', 'Invalid external event input.', 400);
    const source = input.source;
    if (source.triggerActor.kind !== 'automation') throw denied();
    const schedule = await input.schedules.getAutomation(
      source.triggerActor.id,
      source.workspaceId
    );
    const entry = findSchedulerAdmissionForTurn(coreDb, source);
    if (!entry) throw denied();
    const occurrence = await input.schedules.occurrence(source.workspaceId, {
      queueEntryId: entry.queueEntryId,
    });
    if (
      occurrence?.outcome?.kind !== 'accepted' ||
      occurrence.source.kind !== 'slot' ||
      !matchesOccurrence(occurrence, entry) ||
      schedule.revision !== occurrence.definitionRevision ||
      schedule.authorization?.userId !== occurrence.initiatedBy
    )
      throw denied();
    if (
      schedule.status !== 'active' ||
      schedule.workspaceId !== source.workspaceId ||
      occurrence.scheduleId !== schedule.id ||
      !isDeepStrictEqual(schedule.actor, source.triggerActor)
    )
      throw denied();
    validatePollSource(input, source, entry, occurrence);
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
      await client.waitForPublication({ ...owner, turnId: record.turnId });
      record = await input.schedules.occurrence(source.workspaceId, key);
      if (!record || record.source.kind !== 'event') throw externalTriggerRecoveryRequired();
    }
    const event = record;
    if (
      !event.outcome &&
      event.source.kind === 'event' &&
      event.source.sourceTurnId === source.turnId
    ) {
      record = await client.runOperation(
        () => publishOccurrence({ ...input, pollSource: source }, event),
        { ...owner, turnId: event.turnId }
      );
    }
    if (record.outcome?.kind === 'refused') throw denied();
    const accepted = findSchedulerAdmissionForStart(coreDb, record);
    if (
      !accepted ||
      !matchesOccurrence(record, accepted) ||
      record.outcome?.kind !== 'accepted' ||
      record.source.kind !== 'event'
    )
      throw externalTriggerRecoveryRequired();
    const turn = input.store.getTurn(accepted.workspaceId, accepted.threadId, accepted.turnId);
    if (recurringCanonicalTurnPublicationIssue(accepted, turn))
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
function externalTriggerRecoveryRequired() {
  return new TurnStartValidationError(
    'recovery_required',
    'Accepted external event work requires inspection.',
    409
  );
}
/** Fixed authority refusal before any accepted event effect. */
function denied(): TurnStartValidationError {
  return new TurnStartValidationError(
    'external_event_denied',
    'Scheduled poll admission was denied.',
    403
  );
}
