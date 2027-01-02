import { ActionButton, Button } from '../primitives';
import type { ChangeSnapshot } from './sent-change';

type DraftConflictStatus = 'ready' | 'loading' | 'refresh-failed';
export function BlockedBy({ change }: { change?: ChangeSnapshot }) {
  if (!change) return null;
  if (change.phase === 'confirmed')
    return <p className="text-sm text-fg-muted">Waiting for the latest saved version.</p>;
  return <p className="text-sm text-fg-muted">Waiting to find out if {change.words}.</p>;
}
export function DraftConflictNotice({
  form,
  onUseNewer = form.discard,
  afterCancel,
  label,
  currentText,
  currentDetail,
  draftText,
  draftDetail,
}: {
  readonly form: {
    readonly phase: string;
    readonly status: DraftConflictStatus;
    discard(): void;
    continueFromCurrent(): void;
    readAgain(): Promise<unknown>;
  };
  readonly onUseNewer?: () => void;
  readonly afterCancel?: () => void;
  readonly label: string;
  readonly currentText: string;
  readonly currentDetail?: string;
  readonly draftText: string;
  readonly draftDetail?: string;
}) {
  if (form.phase !== 'check') return null;
  const { status } = form;
  const onCancel = () => {
    form.discard();
    afterCancel?.();
  };
  return (
    <section
      aria-label={label}
      className="space-y-3 rounded-ok border border-notice-fg/40 bg-sunken/40 p-3 text-sm"
    >
      {status === 'loading' ? (
        <p role="status" className="font-medium text-fg-strong">
          This changed while you were editing. Loading the newer version — your draft is kept below.
        </p>
      ) : status === 'refresh-failed' ? (
        <>
          <p role="alert" className="font-medium text-fg-strong">
            This changed while you were editing, but the newer version couldn&apos;t be loaded. Your
            draft is kept below.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onPress={() => void form.readAgain()}>
              Refresh
            </Button>
            <ActionButton size="sm" isQuiet onPress={onCancel}>
              Cancel
            </ActionButton>
          </div>
        </>
      ) : (
        <>
          <p className="font-medium text-fg-strong">
            This changed while you were editing. Nothing was overwritten and your draft is kept
            below.
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1 rounded-ok border border-separator bg-card p-2.5">
              <p className="text-xs font-bold text-fg-muted">Current saved version</p>
              <p className="whitespace-pre-wrap text-fg">{currentText}</p>
              {currentDetail ? <p className="text-xs text-fg-muted">{currentDetail}</p> : null}
            </div>
            <div className="space-y-1 rounded-ok border border-separator bg-card p-2.5">
              <p className="text-xs font-bold text-fg-muted">Your draft</p>
              <p className="whitespace-pre-wrap text-fg">{draftText}</p>
              {draftDetail ? <p className="text-xs text-fg-muted">{draftDetail}</p> : null}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onPress={onUseNewer}>
              Use newer version
            </Button>
            <Button size="sm" variant="secondary" onPress={form.continueFromCurrent}>
              Keep my draft on newer version
            </Button>
            <ActionButton size="sm" isQuiet onPress={onCancel}>
              Cancel
            </ActionButton>
          </div>
        </>
      )}
    </section>
  );
}
