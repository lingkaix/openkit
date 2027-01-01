import type { SteerNote } from '../../../primitives/steer-context';
import type { SteerReceiptView } from './steer';
import { steerCopy, steerOutcomeCopy } from './steer';

export function SteerOutcome({
  receipt,
  onRetry,
  onLook,
}: {
  receipt: SteerReceiptView;
  onRetry?: (note: SteerNote) => void;
  onLook?: () => void;
}) {
  const { text, turnId } = receipt;
  const retry =
    receipt.state === 'not-delivered' && text && onRetry
      ? () => onRetry({ text, turnId })
      : undefined;
  const copy = steerOutcomeCopy(receipt.state, receipt.reason, !!retry, receipt.lateReport);
  return (
    <div
      className="ok-outcome max-w-full break-words"
      data-request-id={receipt.requestId}
      data-steer-state={receipt.state}
      data-steer-text={receipt.text ?? ''}
      style={{ overflowWrap: 'anywhere' }}
    >
      <p role="status">{copy.title}</p>
      {copy.detail ? <p>{copy.detail}</p> : null}
      {receipt.state === 'unknown' && onLook ? (
        <button type="button" className="underline" onClick={onLook}>
          {steerCopy.check}
        </button>
      ) : null}
      {retry ? (
        <button type="button" className="underline" onClick={retry}>
          {steerCopy.retry}
        </button>
      ) : null}
    </div>
  );
}
