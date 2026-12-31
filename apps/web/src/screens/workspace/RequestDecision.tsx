import { useNavigate } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { availableApprovalEffect } from '../chat/approval-effect';
import {
  type DecisionResult,
  useDecisionItem,
  usePendingRequestDecision,
  useThreadDashboard,
} from '../chat/data';
import { DecisionSheet } from '../chat/timeline/decision-sheet';
import type { AttentionRow } from './data';

/** Resolve the exact Item and current rights only for the selected Needs you row. */
export function RequestDecision({
  row,
  threadId,
  label,
  phone,
  blocked,
  onClose,
  onRefresh,
  onResult,
  href,
}: {
  row: AttentionRow;
  threadId: string;
  label: string;
  phone: boolean;
  blocked: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onResult: (result: DecisionResult) => void;
  href: string | null;
}) {
  const navigate = useNavigate();
  const dashboard = useThreadDashboard(row.workspaceId, threadId, true, true);
  const selected = useDecisionItem(row.workspaceId, threadId, row, null, true);
  const { controls } = usePendingRequestDecision(row.workspaceId, threadId, {
    dashboard: dashboard.data,
    statusFailed: dashboard.isError,
    onResult,
    holdReason: blocked
      ? 'Reconnect and refresh the request before continuing.'
      : !dashboard.isFetchedAfterMount && dashboard.isFetching
        ? 'Checking request status…'
        : undefined,
  });
  const control = selected.item ? controls(selected.item, row) : undefined;
  const preview = availableApprovalEffect(control?.effect);
  function refresh() {
    void dashboard.refetch();
    void selected.retry?.();
    onRefresh();
  }
  return (
    <DecisionSheet
      inline={!phone}
      item={selected.item}
      actor={label}
      blocking={row.blocking === true}
      more={0}
      onClose={onClose}
      onRefresh={refresh}
      onOpen={
        href && phone
          ? () => {
              onClose();
              navigate(href);
            }
          : undefined
      }
      placeholder={{
        title: row.title,
        createdAt: row.createdAt,
        loading: selected.loading,
        failed: selected.failed,
      }}
      effect={!dashboard.isError && !blocked ? preview.effect : null}
      inspectEffect={dashboard.isSuccess && !blocked}
      effectReason={
        preview.oversized
          ? 'The complete effect exceeds the display limit.'
          : control?.effect?.status === 'unavailable'
            ? control.effect.reason
            : undefined
      }
      effectSummary={control?.effect?.status === 'available' ? control.effect.summary : undefined}
      pending={control?.pending}
      pendingDecision={control?.action}
      failed={control?.failed}
      unavailable={control?.unavailable}
      holdReason={control?.hold}
      outcome={control?.outcome && <ChangeStatus {...control.outcome} />}
      onSubmitAnswers={control?.onAnswer}
      onApprove={control?.approve}
      onDeny={control?.deny}
      onWithdraw={control?.onWithdraw}
    />
  );
}
