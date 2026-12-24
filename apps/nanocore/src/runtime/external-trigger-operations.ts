import {
  AdmitExternalTriggerResponseSchema,
  type EXTERNAL_TRIGGER_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import type { AutomationStore } from '../lib/automation-store.js';
import type { FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import { findWorkerAdmissionForInferenceOffMain } from '../storage/execution-turn-storage-ops.js';
import type { RecurringOccurrence } from '../storage/recurring-records.js';
import {
  type AutomationSelectionOutcome,
  type ExternalPollSourceContext,
  submitExternalPollEvent,
} from './automation-admission.js';
import type { TurnExecution } from './turn-execution.js';

/** Off-Main implementation of `automation.event-admit` for live scheduled poll Workers. */
export function createExternalTriggerOperationImplementations(deps: {
  readonly dataRoot: string;
  readonly automationStore: AutomationStore;
  readonly resolveSelection: (
    occurrence: RecurringOccurrence
  ) => AutomationSelectionOutcome | Promise<AutomationSelectionOutcome>;
  readonly whileAdmitting: TurnExecution['whileAdmitting'];
  readonly beginAutomationTurn: (input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly queueEntryId: string;
  }) => Promise<void>;
  readonly verifyPollWorker?: (
    entry: CoreSchedulerQueueEntry,
    source: ExternalPollSourceContext
  ) => boolean | Promise<boolean>;
  readonly shutdown?: AbortSignal | undefined;
}) {
  const { dataRoot, automationStore, resolveSelection, beginAutomationTurn, shutdown } = deps;
  const verifyPollWorker =
    deps.verifyPollWorker ??
    (async (_entry, source) => {
      const admission = await findWorkerAdmissionForInferenceOffMain(
        dataRoot,
        {
          workspaceId: source.workspaceId,
          threadId: source.threadId,
          turnId: source.turnId,
          launchId: source.launchId,
          packageSnapshotId: source.packageSnapshotId,
        },
        shutdown
      );
      return admission !== null;
    });

  return {
    'automation.event-admit': async (input, context) => {
      if (
        context.kind !== 'worker' ||
        context.lineage.workspaceId !== input.workspaceId ||
        context.lineage.threadId !== input.threadId ||
        context.lineage.turnId !== input.turnId
      ) {
        throw new OperationError(
          'external_event_denied',
          'External event admission requires a live scheduled poll Worker.',
          403
        );
      }
      const result = await submitExternalPollEvent(
        {
          schedules: automationStore,
          resolveSelection,
          whileAdmitting: deps.whileAdmitting,
          verifyPollWorker,
        },
        {
          source: {
            workspaceId: context.lineage.workspaceId,
            threadId: context.lineage.threadId,
            turnId: context.lineage.turnId,
            launchId: context.lineage.launchId,
            packageSnapshotId: context.lineage.packageSnapshotId,
            triggerActor: context.actor,
          },
          eventKey: input.eventKey,
          prompt: input.input,
        }
      );
      if (result.status !== 'accepted') {
        throw new OperationError(
          'external_event_denied',
          'Scheduled external event could not be admitted.',
          409
        );
      }
      if (result.occurrence.source.kind !== 'event') {
        throw new OperationError(
          'recovery_required',
          'Admitted external event occurrence has unexpected source kind.',
          409
        );
      }
      await beginAutomationTurn({
        workspaceId: result.occurrence.workspaceId,
        threadId: result.occurrence.snapshot.threadId,
        turnId: result.turn.id,
        queueEntryId: result.occurrence.queueEntryId,
      });
      return AdmitExternalTriggerResponseSchema.parse({
        scheduleId: result.occurrence.scheduleId,
        eventKey: input.eventKey,
        sourceTurnId: result.occurrence.source.sourceTurnId,
        queueEntryId: result.occurrence.queueEntryId,
        threadId: result.occurrence.snapshot.threadId,
        turnId: result.turn.id,
        duplicate: result.duplicate,
      });
    },
  } satisfies FamilyImplementations<typeof EXTERNAL_TRIGGER_OPERATION_DEFINITIONS>;
}
