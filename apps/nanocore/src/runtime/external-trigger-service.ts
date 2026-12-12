import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { type ActorRef, allocateEntityId, SubmitTurnInputRequestSchema } from '@openkit/protocol';
import { z } from 'zod';
import { currentWorkerLineageWorkspaceAuthority } from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadIdVisible } from '../auth/thread-visibility.js';
import type { AutomationStore } from '../lib/automation-store.js';
import {
  findSchedulerAdmissionForStart,
  findSchedulerAdmissionForTurn,
  type SchedulerExecutionLineage,
} from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { matchesOccurrence } from '../storage/recurring-records.js';
import { readPublishedTurnFileRecords } from '../storage/workspace-file-records.js';

import { TurnStartValidationError } from './orchestrator.js';
import {
  checkAgentReadinessForAdmission,
  resolveAgentForProductTurn,
  type startProductTurn,
} from './product-turn-start.js';
import { publishOccurrence } from './recurring-schedule-service.js';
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
    const validateSource = () => {
      const dataRoot = input.store.getDataRoot();
      const turn = dataRoot
        ? (readPublishedTurnFileRecords(
            dataRoot,
            source.workspaceId,
            source.threadId,
            source.turnId
          )?.turn ?? null)
        : null;
      const session = input.store.getAgentSession(source.agentSessionId);
      if (
        schedule.status !== 'active' ||
        schedule.workspaceId !== source.workspaceId ||
        occurrence.scheduleId !== schedule.id ||
        occurrence.snapshot.threadId !== source.threadId ||
        !isDeepStrictEqual(schedule.actor, source.triggerActor) ||
        !isDeepStrictEqual(occurrence.snapshot.actor, source.triggerActor) ||
        recurringCanonicalTurnPublicationIssue(entry, turn) ||
        turn?.status !== 'running' ||
        turn.agentSessionId !== source.agentSessionId ||
        session.workspaceId !== source.workspaceId ||
        session.threadId !== source.threadId ||
        session.agentId !== turn.agentId ||
        session.status !== 'busy' ||
        input.store.getThread(source.workspaceId, source.threadId).visibility !== 'workspace' ||
        !canDiscloseThreadToAudience(
          input.store,
          input.store.getThread(source.workspaceId, source.threadId),
          null
        ) ||
        !isThreadIdVisible(
          input.store,
          source.workspaceId,
          source.threadId,
          schedule.responsibleUserId
        ) ||
        !currentWorkerLineageWorkspaceAuthority(coreDb, source, 'turn.run', true) ||
        !currentWorkerLineageWorkspaceAuthority(coreDb, source, 'runtime.launch', true)
      )
        throw denied();
    };
    validateSource();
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
        async () => {
          validateSource();
          return publishOccurrence(
            {
              ...input,
              externalAdmission: {
                ...key,
                source: {
                  workspaceId: source.workspaceId,
                  threadId: source.threadId,
                  turnId: source.turnId,
                  agentSessionId: source.agentSessionId,
                  packageSnapshotId: source.packageSnapshotId,
                  triggerActor: source.triggerActor,
                },
              },
              validateAdmissionSource: validateSource,
            },
            event
          );
        },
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
