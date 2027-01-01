import { useEffect, useId, useState } from 'react';
import { Button } from './Button';

/** Material kinds supported by the Plane 1 editor. */
export type MaterialEditorKind = 'markdown' | 'text';

/** Inputs for one local-draft Markdown or plain-text editor. */
export interface MaterialEditorProps {
  /** Visible and accessible editor label. */
  label: string;
  /** Material mode shown alongside the draft state. */
  kind: MaterialEditorKind;
  /** Exact stable content used to initialize the local draft. */
  initialValue: string;
  /** Commits one exact full-content snapshot when Save is pressed. */
  onSave: (value: string) => void | Promise<void>;
  /** Reports unsaved text or an active save so sibling revision effects cannot discard the draft. */
  onDirtyChange?: (dirty: boolean) => void;
}

/** Native text editor that keeps keystrokes local and emits only explicit atomic saves. */
export function MaterialEditor({
  label,
  kind,
  initialValue,
  onSave,
  onDirtyChange,
}: MaterialEditorProps) {
  const [draft, setDraft] = useState(initialValue);
  const [savedValue, setSavedValue] = useState(initialValue);
  const [isSaving, setIsSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const isUnsaved = draft !== savedValue;
  useEffect(() => {
    onDirtyChange?.(isUnsaved || isSaving);
  }, [isUnsaved, isSaving, onDirtyChange]);

  return (
    <MaterialEditorField
      label={label}
      kind={kind}
      draft={draft}
      setDraft={setDraft}
      isUnsaved={isUnsaved}
      isSaving={isSaving}
      saveFailed={saveFailed}
      canSave={isUnsaved && !isSaving}
      onCommit={async () => {
        const value = draft;
        setIsSaving(true);
        setSaveFailed(false);
        try {
          await onSave(value);
          setSavedValue(value);
        } catch {
          setSaveFailed(true);
        } finally {
          setIsSaving(false);
        }
      }}
    />
  );
}

/** The Workspace editor supplies its visit-scoped draft directly. */
export function MaterialEditorField({
  label,
  kind,
  draft,
  setDraft,
  isUnsaved,
  isSaving,
  saveFailed,
  canSave,
  onCommit,
  readOnly,
}: {
  label: string;
  kind: MaterialEditorKind;
  draft: string;
  setDraft: (text: string) => void;
  isUnsaved: boolean;
  isSaving: boolean;
  saveFailed?: boolean;
  canSave: boolean;
  onCommit: () => void;
  readOnly?: boolean;
}) {
  const editorId = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="flex items-center justify-between gap-3">
        <label htmlFor={editorId} className="ok-field-label text-fg-muted">
          {label}
        </label>
        <span className="flex items-center gap-2 text-xs text-fg-muted">
          <span>{kind === 'markdown' ? 'Markdown' : 'Plain text'}</span>
          <span
            aria-live="polite"
            className={isUnsaved && !isSaving ? 'font-bold text-notice-fg' : ''}
          >
            {isSaving ? 'Saving' : isUnsaved ? 'Unsaved' : 'Saved'}
          </span>
        </span>
      </span>
      <textarea
        id={editorId}
        value={draft}
        readOnly={readOnly}
        onChange={(event) => setDraft(event.currentTarget.value)}
        className="min-h-48 resize-y rounded-ok border border-border bg-card p-3 font-mono text-sm text-fg outline-none transition-colors hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
      />
      <span className="flex justify-end">
        <Button size="sm" isDisabled={!canSave} onPress={onCommit}>
          Save
        </Button>
      </span>
      {saveFailed ? (
        <p role="alert" className="text-xs font-medium text-negative-fg">
          Couldn't save this material. Try again.
        </p>
      ) : null}
    </div>
  );
}
