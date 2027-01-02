import type { WorkspaceFreezeRefusal, WorkspaceQuickAction } from '@openkit/app-api-schemas';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useCoreClient } from '../../app/core-client';
import { held, threadHome, useSentChanges } from '../../app/sent-change';
import { Button, Card, Eyebrow, InlineAlert } from '../../primitives';
import { conversationViews, dashboardResult, decisionKey, useInterruptTurn } from '../chat/data';
import { useGoalBlocker } from '../goal/data';
import {
  cancelledWithoutListAccess,
  cancelScheduledWork,
  useSchedulerAdmissions,
} from '../operations/data';
import { recoveryDecision } from '../workspace-sync/data';
import {
  workspaceBlockerKindLabel,
  workspaceBlockerReasonLabel,
  workspaceBlockerReferenceLabel,
  workspaceFreezeOperationLabel,
} from './labels';
import { inspectQuickActionHref, workspaceQuickActionLabel } from './quick-actions';

/** Renders one structured workspace lifecycle refusal with quick actions and retry guidance. */
export function WorkspaceFreezeRefusalPanel({
  refusal,
  onRetry,
}: {
  refusal: WorkspaceFreezeRefusal;
  onRetry?: () => void;
}) {
  const frozen = refusal.retryable;
  return (
    <section
      className="flex flex-col gap-4"
      aria-label={frozen ? 'Workspace temporarily frozen' : 'Workspace blocked'}
    >
      <Card className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <Eyebrow>{frozen ? 'Backup in progress' : 'Action blocked'}</Eyebrow>
          <p className="text-sm font-bold text-fg-strong">
            {workspaceFreezeOperationLabel(refusal.operation)} could not start for{' '}
            {refusal.workspaceId}
          </p>
          {frozen ? (
            <p className="text-sm text-fg">
              A backup is in progress. Retry this action shortly after the freeze clears.
            </p>
          ) : (
            <p className="text-sm text-fg">
              Resolve the blockers below, then retry the original action.
            </p>
          )}
        </div>
        <ul className="flex flex-col gap-3" aria-label="Blockers">
          {refusal.blockers.map((blocker) => (
            <li
              key={
                blocker.kind === 'unavailable'
                  ? blocker.kind
                  : `${blocker.kind}:${JSON.stringify(blocker.reference)}`
              }
              className="flex flex-col gap-2 rounded-lg border border-border p-3"
            >
              <p className="text-sm font-bold text-fg-strong">
                {workspaceBlockerKindLabel(blocker.kind)}
              </p>
              <p className="text-sm text-fg">{workspaceBlockerReasonLabel(blocker.reason)}</p>
              {workspaceBlockerReferenceLabel(blocker) ? (
                <p className="text-xs text-fg-muted">{workspaceBlockerReferenceLabel(blocker)}</p>
              ) : null}
              {blocker.actions.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {blocker.actions.map((action) => (
                    <QuickActionButton
                      key={`${action.operationId}:${JSON.stringify(action.input)}`}
                      action={action}
                    />
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        {onRetry ? (
          <div>
            <Button variant="secondary" onPress={onRetry}>
              {frozen ? 'Retry shortly' : 'Retry original action'}
            </Button>
          </div>
        ) : null}
      </Card>
    </section>
  );
}

function QuickActionButton({ action }: { action: WorkspaceQuickAction }) {
  if (action.operationId === 'scheduler.cancel') return <CancelAdmission action={action} />;
  if (action.operationId !== 'goal.cancel' && action.operationId !== 'goal.card.cancel')
    return <OtherAction action={action} />;
  return <CancelGoal action={action} />;
}
function CancelAdmission({
  action,
}: {
  action: Extract<WorkspaceQuickAction, { operationId: 'scheduler.cancel' }>;
}) {
  const cache = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  // This panel may be the first visit to the queue. Register Recovery's read
  // without fetching the list before a result needs verification.
  useSchedulerAdmissions(action.input.workspaceId, { enabled: false });
  const form = changes.forms.bind(
    cancelScheduledWork,
    action.input,
    { revision: null, values: {} },
    cache
  );
  return (
    <div className="flex flex-col gap-1">
      <Button
        size="sm"
        variant="secondary"
        isDisabled={!form.send}
        onPress={() => void form.send?.()}
      >
        {workspaceQuickActionLabel(action)}
      </Button>
      <ChangeStatus
        allowCheck={false}
        changes={changes}
        state={form.state}
        deniedReadError={cancelledWithoutListAccess}
      />
    </div>
  );
}

function CancelGoal({
  action,
}: {
  action: Extract<WorkspaceQuickAction, { operationId: 'goal.cancel' | 'goal.card.cancel' }>;
}) {
  const changes = useSentChanges(useCoreClient());
  const { state, run, blocked } = useGoalBlocker()(action);
  return (
    <div className="flex flex-col gap-1">
      <Button size="sm" variant="secondary" isDisabled={blocked} onPress={run}>
        {workspaceQuickActionLabel(action)}
      </Button>
      <ChangeStatus
        allowCheck={false}
        changes={changes}
        state={state}
        current={
          state?.operation === 'goal.cancel'
            ? state.reference
            : state?.operation === 'goal.card.cancel'
              ? state.verb
              : null
        }
        allowRepeat={state?.operation === action.operationId}
      />
    </div>
  );
}
function OtherAction({
  action,
}: {
  action: Exclude<
    WorkspaceQuickAction,
    { operationId: 'goal.cancel' | 'goal.card.cancel' | 'scheduler.cancel' }
  >;
}) {
  const cache = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  const stop = useInterruptTurn();
  const label = workspaceQuickActionLabel(action);
  const href = inspectQuickActionHref(action);
  if (href)
    return (
      <Link
        to={href}
        className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:border-border-hover hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        {label}
      </Link>
    );
  const submit = () => {
    switch (action.operationId) {
      case 'turn.interrupt': {
        const { workspaceId, threadId, turnId } = action.input;
        return {
          state: stop.state(workspaceId, threadId, turnId),
          run: () => stop.mutate({ workspaceId, threadId, turnId }),
        };
      }
      case 'pending-request.withdraw': {
        const { workspaceId, threadId, pendingRequestId } = action.input;
        const key = decisionKey(workspaceId, threadId, pendingRequestId);
        return {
          state: changes.get(key),
          run: () =>
            void changes.send({
              key,
              home: threadHome(workspaceId, threadId),
              operation: 'pending-request.withdraw',
              result: dashboardResult(workspaceId, threadId),
              related: conversationViews(workspaceId, threadId),
              words: 'the request was withdrawn',
              input: { workspaceId, threadId, pendingRequestId },
            }),
        };
      }
      case 'sync.recovery-decide': {
        const form = changes.forms.bind(
          recoveryDecision,
          action.input,
          { revision: null, values: {} },
          cache
        );
        return { state: form.state, run: () => void form.send?.() };
      }
    }
  };
  const command = submit();
  if (!command) return null;
  const { state, run } = command;
  return (
    <div className="flex flex-col gap-1">
      <Button size="sm" variant="secondary" isDisabled={held(state)} onPress={run}>
        {label}
      </Button>
      <ChangeStatus
        allowCheck={false}
        changes={changes}
        state={state}
        allowRepeat={state?.operation === action.operationId}
        refused={
          <InlineAlert
            message={
              state?.reason ??
              (state?.code === 'workspace_access_denied'
                ? 'Access denied.'
                : "Couldn't complete that action.")
            }
          />
        }
      />
    </div>
  );
}
