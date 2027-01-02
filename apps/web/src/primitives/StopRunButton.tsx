import type { ReactNode } from 'react';
import { Button } from './Button';
import { Dialog, DialogFooter, Modal } from './Dialog';

export interface StopRunProps {
  turnId?: string;
  label: string;
  pending: boolean;
  notice?: ReactNode;
  offline?: boolean;
  consequence: string;
  waitReason: string;
  onStop: () => void;
}

/** A change of active run dismisses the confirmation for the previous one. */
export function StopRunButton({
  turnId,
  label,
  pending,
  notice,
  offline,
  consequence,
  waitReason,
  onStop,
}: StopRunProps) {
  const disabled = pending || offline;
  return (
    <>
      {pending ? (
        <p role="status" className="text-xs text-fg-muted">
          {waitReason}
        </p>
      ) : null}
      <Modal
        key={turnId}
        size="S"
        trigger={
          <Button size="sm" variant="negative" fillStyle="outline" isDisabled={disabled}>
            {label}
          </Button>
        }
      >
        <Dialog title="Stop this run?">
          <p>{consequence}</p>
          {notice}
          {offline ? <p role="status">OpenKit needs a connection.</p> : null}
          <DialogFooter>
            <Button slot="close" variant="secondary">
              Keep running
            </Button>
            <Button slot="close" variant="negative" isDisabled={disabled} onPress={onStop}>
              {label}
            </Button>
          </DialogFooter>
        </Dialog>
      </Modal>
    </>
  );
}
