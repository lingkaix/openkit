import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import { MAX_ARTIFACT_FILE_BYTES, type ReasoningEffort } from '@openkit/protocol';
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  Button as AriaButton,
  Dialog,
  DialogTrigger,
  ListBox,
  ListBoxItem,
  Popover,
  Select,
  SelectValue,
  Text,
} from 'react-aria-components';
import { useStore } from 'zustand';
import { Draft, storageChoice, useHandoff } from '../app/drafts';
import { steerCopy } from '../screens/chat/timeline/steer';
import { ActionButton } from './ActionButton';
import { Button } from './Button';
import { Dialog as ConfirmationDialog, DialogFooter, Modal } from './Dialog';
import { Icon } from './Icon';
import { Picker as FieldSelect } from './Picker';
import { StopRunButton, type StopRunProps } from './StopRunButton';
import { InlineAlert } from './states';
import { type SteerLiveMode, useSteerController } from './steer-context';
import { appendTranscript, VoiceInputControl, type VoiceTranscribe } from './voice-input';

/** New-Turn submit owned by the mounted Composer. It never follows the form into steer. */
let submitNewTurnDraft: (() => void) | null = null;

/** Submits the live Composer draft as a new Turn. A running Task cannot turn this into steer. */
export function submitCurrentComposerDraft(): void {
  submitNewTurnDraft?.();
}

type ConversationTarget = ConversationTargetCatalog['targets'][number];

/** A restored request keeps its exact choice even when inventory details are unavailable. */
export type SelectedEnvironment =
  | ComposerWorkerEnvironmentOption
  | NonNullable<ComposerDraft['workerStorageChoice']>;

export interface ComposerArtifactOption {
  id: string;
  version: number;
  label: string;
}

export interface ComposerDraft {
  /** Unsent original selections stay in this client draft until the exact command succeeds. */
  files?: File[];
  /** Existing handoff consent bound to this exact draft. */
  fileHandoffConfirmed?: true;
  input: string;
  targetRef: string;
  logicalModelId?: string;
  /** Explicit user or admitted-Turn preference; absence sends no effort override. */
  reasoningEffort?: ReasoningEffort;
  artifactRefs: Array<{ artifactId: string; artifactVersion: number }>;

  workerStorageChoice?: {
    expectedRevision: number;
    kind: 'selected';
    purpose: 'work';
    storageRef: string;
  };
}

/** Product-safe retained-environment option for Composer Advanced settings. */
export interface ComposerWorkerEnvironmentOption {
  createdAt: string;
  expectedRevision: number;
  layoutDigest: string;
  lineage: string;
  occupancy: string;
  purpose: 'work';
  sourceLabel: string;
  storageRef: string;
}

/** Result of the existing worker-environment.select admission check. */
export interface ComposerWorkerEnvironmentCheck {
  message: string;
  status: 'pending' | 'admitted' | 'denied' | 'waiting-for-thread';
  storageRef: string;
}

/** Bounded retained-environment inventory for Composer Advanced settings. */
export interface ComposerWorkerEnvironments {
  items: ComposerWorkerEnvironmentOption[];
  onBrowse: () => void;
  onCheck?: (environment: ComposerWorkerEnvironmentOption) => void;
  selectionCheck?: ComposerWorkerEnvironmentCheck | null;
  status: 'idle' | 'loading' | 'ready' | 'denied' | 'error';
  /** Existing Thread identity, or null on a starter that has not created one. */
  threadId?: string | null;
}

export interface ComposerProps {
  draft?: Draft;
  /** Pending state from the existing submission mutation, including another screen's observer. */
  isSubmitting?: boolean;
  frozen?: boolean;
  onDiscard?: () => void;
  placeholder?: string;
  disabledReason?: string;
  targetCatalog?: ConversationTargetCatalog | null;
  /** Most recent recorded effort from this Thread's admitted Turns, never runtime state. */
  lastAdmittedEffort?: ReasoningEffort;
  artifacts?: ComposerArtifactOption[];
  /** Current authorized destination label used by file handoff confirmation. */
  fileWorkspaceLabel?: string;
  workerEnvironments?: ComposerWorkerEnvironments;
  /**
   * Assistant timeline. The person does not pick a target or a Sandbox here.
   * Those choices belong to New Task.
   */
  variant?: 'assistant';
  /**
   * Blocks Send without disabling the draft. Used while a prerequisite read is
   * unresolved. The Assistant variant also blocks when no Assistant target is available.
   */
  holdSubmit?: string;
  /** Private conversations reserve the Assistant state above the draft across catalog refreshes. */
  assistantNotice?: ReactNode;
  onSubmit?: (draft: ComposerDraft) => unknown;
  /** Dictation. The mic is mounted only when transcribe is set and capture exists. */
  voice?: {
    transcribe?: VoiceTranscribe;
    unavailableReason?: string | null;
  };
  liveInput?: SteerLiveMode;
  /** Phone-only controls for the current run. Task steering uses liveInput. */
  phoneRun?: { stop?: StopRunProps };
}

const selectionRow = 'mt-2 flex min-w-0 gap-1.5 overflow-x-auto overflow-y-hidden border-0 p-0';
const heldSelection = 'truncate rounded-full bg-overlay px-2 py-1 text-xs text-fg-muted';
const removeSelection =
  'flex max-w-full shrink-0 items-center gap-1 rounded-full bg-overlay px-2 py-1 text-xs text-fg outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-11';

/** Shared target-aware Composer used by starter and active Thread surfaces. */
export function Composer({
  draft: provided,
  isSubmitting = false,
  frozen: frozenRequest = false,
  onDiscard,
  placeholder = 'Describe what you need — from a quick question to a whole project',
  disabledReason,
  targetCatalog,
  lastAdmittedEffort,
  artifacts = [],
  fileWorkspaceLabel,
  workerEnvironments,
  variant,
  holdSubmit,
  assistantNotice,
  onSubmit,
  voice,
  phoneRun,
  liveInput,
}: ComposerProps) {
  const [local] = useState(() => provided ?? new Draft());
  const draft = provided ?? local;
  const fields = useStore(draft.store);
  const { input: value, files = [], artifactRefs } = fields;
  const sent = draft.version;
  const selectedArtifacts = artifactRefs.map(
    ({ artifactId: id, artifactVersion: version }) =>
      artifacts.find((item) => item.id === id && item.version === version) ?? {
        id,
        version,
        label: id,
      }
  );
  const initial = targetCatalog?.targets.find((target) =>
    variant === 'assistant'
      ? target.kind === 'assistant' && target.availability === 'available'
      : target.targetRef === targetCatalog.defaultTargetRef
  );
  const {
    target: selectedTarget,
    selection,
    recipients,
    sandboxes,
    models,
    model: selectedModel,
    effortLevels,
    problem,
  } = draft.choices(
    targetCatalog?.targets ?? [],
    initial,
    workerEnvironments?.items,
    lastAdmittedEffort
  );
  const { targetRef, logicalModelId = '', reasoningEffort } = selection;
  const selectedEnvironment = selection.environment ?? selection.workerStorageChoice ?? null;
  const workspaceId = targetCatalog?.workspaceId ?? '';
  const handoff = useHandoff(draft, workspaceId, selection);
  const undoDescriptionId = useId();
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [importFailed, setImportFailed] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const onVoiceBusy = useCallback((busy: boolean) => setVoiceBusy(busy), []);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const submitNewTurnRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const invoke = () => {
      submitNewTurnRef.current();
    };
    submitNewTurnDraft = invoke;
    return () => {
      if (submitNewTurnDraft === invoke) submitNewTurnDraft = null;
    };
  }, []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const restoreMessageFocus = useRef(false);
  const confirmingFileHandoff = useRef(false);

  const disabled =
    frozenRequest || Boolean(disabledReason) || isSubmitting || pending || handoff.open;

  function dismissFileHandoff() {
    if (confirmingFileHandoff.current) {
      confirmingFileHandoff.current = false;
      return;
    }
    restoreMessageFocus.current = true;
    handoff.dismiss();
  }

  useEffect(() => {
    if (handoff.open || !restoreMessageFocus.current) return;
    restoreMessageFocus.current = false;
    textareaRef.current?.focus();
  }, [handoff.open]);
  const environmentApplicable = isWorkerEnvironmentTarget(selectedTarget?.kind);
  const environmentReady = selectedEnvironment === null || environmentApplicable;
  const assistantMissing =
    variant === 'assistant' &&
    targetCatalog != null &&
    !targetCatalog.targets.some(
      (target) => target.kind === 'assistant' && target.availability === 'available'
    );
  const repeat = draft.undo ? undefined : draft.takenBack;
  const submitHold =
    problem ??
    (disabledReason || draft.pending
      ? undefined
      : (holdSubmit ??
        (assistantMissing && !assistantNotice ? 'The Assistant is not available.' : undefined)));
  const assistantAdmitted = variant !== 'assistant' || selectedTarget?.kind === 'assistant';
  const hasDraft = Boolean(value.trim() || selectedArtifacts.length || files.length);
  const ready = !disabled && !(voice && voiceBusy) && !problem && hasDraft;
  const canSubmit =
    ready &&
    (repeat
      ? repeat.repeatable
      : !submitHold &&
        environmentReady &&
        assistantAdmitted &&
        selectedTarget?.availability === 'available' &&
        (!logicalModelId || !!selectedModel));
  const steerApi = useSteerController();
  const live = repeat?.repeatable ? null : (liveInput ?? steerApi?.live);
  const steerExtras =
    files.length > 0 ||
    selectedArtifacts.length > 0 ||
    selectedEnvironment !== null ||
    Boolean(fields.reasoningEffort);
  const steerPending = Boolean(steerApi?.pending) && live?.mode === 'steer';
  const canSteer = ready && live?.mode === 'steer' && !repeat && !steerPending && !steerExtras;

  function selectTarget(next: string) {
    const target = targetCatalog?.targets.find((item) => item.targetRef === next);
    draft.edit({
      targetRef: next,
      logicalModelId: target?.logicalModels.some((model) => model.id === logicalModelId)
        ? logicalModelId
        : (target?.defaultLogicalModelId ?? undefined),
      reasoningEffort: undefined,
    });
  }
  function toggleArtifact(artifact: ComposerArtifactOption) {
    draft.edit({
      artifactRefs: artifactRefs.some((item) => item.artifactId === artifact.id)
        ? artifactRefs.filter((item) => item.artifactId !== artifact.id)
        : [...artifactRefs, { artifactId: artifact.id, artifactVersion: artifact.version }],
    });
  }
  async function dispatchDraft(
    message: ComposerDraft,
    dispatch: (draft: ComposerDraft) => unknown
  ) {
    if (sent !== draft.version) return;
    setPending(true);
    try {
      if ((await dispatch(message)) !== false) draft.arrived(sent);
    } catch {
      // The originating surface reports the result. An unanswered draft stays here.
    } finally {
      setPending(false);
    }
  }
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (live?.mode !== 'steer') return submitNewTurn();
    if (!canSteer) return;
    const steer = steerApi?.submit;
    const submit = steer ? () => steer({ turnId: live.turnId, text: value }) : onSubmit;
    if (submit) await dispatchDraft({ input: value, targetRef, artifactRefs: [] }, submit);
  }
  /** New-Turn admission only. Steer stays on the explicit Steer control above. */
  async function submitNewTurn() {
    if (live?.mode === 'keep-draft' || live?.mode === 'steer') return;
    if (!canSubmit || !onSubmit) return;
    share();
  }
  function share() {
    if (onSubmit && !problem)
      handoff.press(
        !!selectedTarget?.requiresFileHandoffConfirmation,
        (message) => void dispatchDraft(message, onSubmit)
      );
  }
  submitNewTurnRef.current = () => {
    void submitNewTurn();
  };

  /** One existing work handoff confirmation admits only the exact displayed brief and selected files. */
  function confirmFileHandoff() {
    if (!handoff.open) return;
    confirmingFileHandoff.current = true;
    share();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  }

  /** Retains ordered unsent selections locally, with no read or server publication. */
  function selectFiles(selected: File[]) {
    const next = [...files, ...selected];
    if (
      next.length > 10_000 ||
      next.reduce((total, file) => total + file.size, 0) > MAX_ARTIFACT_FILE_BYTES
    ) {
      setImportFailed(true);
    } else {
      draft.edit({ files: next });
      setImportFailed(false);
      setAttachmentsOpen(false);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      // Restoring the phone section bar before pointerup moves the pressed button away.
      onMouseDownCapture={(event) => {
        if (document.activeElement !== textareaRef.current || !(event.target instanceof Element))
          return;
        const button = event.target.closest('button');
        if (button && event.currentTarget.contains(button)) event.preventDefault();
      }}
      aria-disabled={disabled}
      data-held={frozenRequest}
      className="@container/composer relative flex min-w-0 flex-col rounded-ok-xl border border-border bg-card p-2 data-[held=true]:bg-sunken data-[held=true]:border-transparent has-[textarea:focus-visible]:border-accent has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-solid has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-focus"
    >
      {!frozenRequest && assistantNotice}
      <textarea
        ref={textareaRef}
        value={value}
        // A submission in flight only locks the text. Disabling the focused field would drop focus
        // to the page (and on a phone close the keyboard) on every Send.
        disabled={Boolean(disabledReason) || handoff.open || frozenRequest}
        readOnly={isSubmitting || pending || steerPending}
        onChange={(event) => draft.edit({ input: event.target.value })}
        onKeyDown={handleKeyDown}
        placeholder={disabledReason ?? placeholder}
        aria-label="Message"
        rows={1}
        className="field-sizing-content max-h-[min(15rem,35dvh)] min-h-control-md w-full resize-none overflow-y-auto bg-transparent px-1 text-base text-fg outline-none placeholder:text-fg-muted disabled:cursor-not-allowed disabled:text-fg-muted"
      />
      {draft.undo ? (
        <p className="flex flex-wrap items-center gap-2 text-base leading-normal">
          <span id={undoDescriptionId}>Draft discarded. Undo within 10 s.</span>
          <button
            type="button"
            aria-describedby={undoDescriptionId}
            disabled={disabled}
            onClick={() => draft.restore()}
            className="min-h-11 font-bold underline"
          >
            Undo
          </button>
        </p>
      ) : null}
      {selectedArtifacts.length ? (
        <fieldset className={selectionRow} aria-label="Selected artifacts">
          {selectedArtifacts.map((artifact) =>
            frozenRequest ? (
              <span key={`${artifact.id}:${artifact.version}`} className={heldSelection}>
                {artifact.label}
              </span>
            ) : (
              <button
                key={`${artifact.id}:${artifact.version}`}
                type="button"
                disabled={disabled}
                onClick={() => toggleArtifact(artifact)}
                className={removeSelection}
                aria-label={`Remove ${artifact.label}`}
              >
                <span className="truncate">{artifact.label}</span>
                {' ×'}
              </button>
            )
          )}
        </fieldset>
      ) : null}
      {files.length ? (
        <fieldset className={selectionRow} aria-label="Selected files">
          {files.map((file, ordinal) =>
            frozenRequest ? (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: files keep their immutable order while held.
                key={ordinal}
                className={heldSelection}
              >
                {file.name}
              </span>
            ) : (
              <AriaButton
                // biome-ignore lint/suspicious/noArrayIndexKey: duplicate files retain distinct positions in the ordered draft.
                key={ordinal}
                type="button"
                isDisabled={disabled || frozenRequest}
                onPress={() => draft.edit({ files: files.filter((_, index) => index !== ordinal) })}
                className={removeSelection}
                aria-label={`Remove file ${file.name}`}
              >
                <span className="truncate">{file.name}</span> ×
              </AriaButton>
            )
          )}
        </fieldset>
      ) : null}
      <div className="mt-1 flex items-center gap-1" data-composer-chips>
        <div className={frozenRequest ? 'hidden' : 'contents'}>
          <DialogTrigger isOpen={attachmentsOpen && !disabled} onOpenChange={setAttachmentsOpen}>
            <AriaButton
              type="button"
              aria-label="Add artifact or upload attachment"
              className="flex size-control-md shrink-0 items-center justify-center rounded-full text-fg outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:text-disabled-fg"
              isDisabled={disabled || frozenRequest}
            >
              <Icon name="add" />
            </AriaButton>
            <Popover placement="top start" className="ok-popover z-20 w-72 text-fg">
              <Dialog aria-label="Attachments" className="outline-none">
                <p className="px-2 py-1 text-xs font-bold text-fg-muted">Artifacts</p>
                <div className="max-h-40 overflow-y-auto">
                  {artifacts.map((artifact) => (
                    <button
                      key={`${artifact.id}:${artifact.version}`}
                      type="button"
                      aria-pressed={selectedArtifacts.some(
                        (candidate) => candidate.id === artifact.id
                      )}
                      onClick={() => toggleArtifact(artifact)}
                      className="block w-full rounded-ok px-2 py-1.5 text-left text-sm text-fg outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                      {artifact.label}
                    </button>
                  ))}
                  {!artifacts.length ? (
                    <p className="px-2 py-1.5 text-sm text-fg-muted">No existing Artifacts.</p>
                  ) : null}
                </div>
                {
                  <>
                    {importFailed ? (
                      <InlineAlert message="Selected files exceed the combined 1,000,000,000-byte limit." />
                    ) : null}
                    <input
                      ref={fileInputRef}
                      type="file"
                      aria-label="Attach files"
                      tabIndex={-1}
                      disabled={disabled || frozenRequest}
                      multiple
                      className="sr-only"
                      onChange={(event) => {
                        selectFiles(Array.from(event.target.files ?? []));
                      }}
                    />
                    <button
                      type="button"
                      disabled={disabled || frozenRequest}
                      onClick={() => fileInputRef.current?.click()}
                      className="mt-1 w-full rounded-ok border-t border-separator px-2 py-2 text-left text-sm font-medium text-accent-content outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                      Attach files
                    </button>
                  </>
                }
                {variant !== 'assistant' && (environmentApplicable || selectedEnvironment) ? (
                  <WorkerEnvironmentPicker
                    environments={workerEnvironments}
                    options={sandboxes}
                    selected={selectedEnvironment}
                    onSelect={(environment) =>
                      draft.edit({
                        environment:
                          environment && 'layoutDigest' in environment ? environment : undefined,
                        workerStorageChoice: storageChoice(environment),
                      })
                    }
                  />
                ) : null}
                {!isSubmitting &&
                !pending &&
                !steerPending &&
                !frozenRequest &&
                !handoff.open &&
                (value.trim() || files.length || selectedArtifacts.length) ? (
                  <ActionButton
                    isQuiet
                    onPress={() => {
                      setAttachmentsOpen(false);
                      onDiscard?.();
                      setImportFailed(false);
                      draft.discard();
                    }}
                  >
                    Discard draft
                  </ActionButton>
                ) : null}
              </Dialog>
            </Popover>
          </DialogTrigger>
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overflow-y-hidden pointer-coarse:min-h-11 @xs/composer:gap-2">
            {variant === 'assistant' ? null : (
              <InlineSelect
                icon="agents"
                isDisabled={disabled}
                ariaLabel="Conversation agent"
                selectedKey={targetRef}
                placeholder={selection.targetLabel || 'Agent'}
                items={recipients}
                onChange={selectTarget}
              />
            )}
            <InlineSelect
              icon="settings"
              isDisabled={disabled}
              ariaLabel="Model"
              selectedKey={logicalModelId}
              placeholder="Model"
              items={models.map((model) => ({
                targetRef: model.id,
                label: model.label,
                availability: 'available' as const,
                unavailableReason: null,
              }))}
              onChange={(logicalModelId) =>
                draft.edit({ logicalModelId, reasoningEffort: undefined })
              }
            />
            {effortLevels.length ? (
              <InlineSelect
                icon="generative"
                isDisabled={disabled}
                ariaLabel="Thinking"
                selectedKey={reasoningEffort ?? ''}
                placeholder="Thinking"
                items={effortLevels.map((level) => ({
                  targetRef: level,
                  label: effortLabel(level),
                  availability: 'available' as const,
                  unavailableReason: null,
                }))}
                onChange={(level) => {
                  if (!effortLevels.length || frozenRequest) return;
                  draft.edit({ reasoningEffort: level as ReasoningEffort });
                }}
              />
            ) : null}
          </div>
          {voice && !frozenRequest && !isSubmitting && !pending && !steerPending ? (
            <VoiceInputControl
              transcribe={voice.transcribe}
              unavailableReason={voice.unavailableReason}
              onBusyChange={onVoiceBusy}
              onText={(text) => {
                draft.edit({ input: appendTranscript(draft.value.input, text) });
              }}
            />
          ) : null}
        </div>
        {phoneRun?.stop ? <StopRunButton {...phoneRun.stop} /> : null}
        {live ? null : repeat ? (
          <Button type="submit" isDisabled={!canSubmit}>
            Send the same again
          </Button>
        ) : (
          <AriaButton
            type="submit"
            isDisabled={!canSubmit}
            aria-label="Send message"
            className="flex size-control-md shrink-0 items-center justify-center rounded-full bg-accent text-on-accent outline-none transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
          >
            <Icon size="sm" name={pending || isSubmitting ? 'spinner' : 'send'} />
          </AriaButton>
        )}
      </div>
      {frozenRequest ? null : live?.mode === 'keep-draft' ? (
        <p className="mt-2 text-sm text-fg-muted">
          {hasDraft ? live.consequence : 'You can send when this run ends.'}
        </p>
      ) : live ? (
        <div
          className="mt-2 flex max-w-full flex-wrap items-center justify-between gap-2 [&>p:first-child]:min-w-32 [&>p:first-child]:flex-1"
          data-composer-action={live.mode}
        >
          <p id="steer-consequence" className="text-sm text-fg-muted wrap-anywhere">
            {live.consequence}
          </p>
          {steerExtras && !frozenRequest ? (
            <div className="flex flex-col items-start gap-2">
              <p id="steer-inapplicable" className="break-words text-base leading-normal">
                {steerCopy.inapplicable}
              </p>
              <button
                type="button"
                className="min-h-11 underline"
                disabled={disabled}
                onClick={() =>
                  draft.edit({
                    files: [],
                    artifactRefs: [],
                    environment: undefined,
                    workerStorageChoice: undefined,
                    reasoningEffort: undefined,
                  })
                }
              >
                {steerCopy.clearExtras}
              </button>
            </div>
          ) : null}
          {steerPending ? (
            <p role="status" data-steer-state="sending">
              {steerCopy.sending}
            </p>
          ) : null}
          <button
            type="submit"
            className="min-h-11 rounded-full bg-accent px-3 text-sm font-bold text-on-accent disabled:bg-disabled-bg disabled:text-disabled-fg"
            disabled={!canSteer}
            aria-describedby={
              steerExtras && !frozenRequest ? 'steer-inapplicable' : 'steer-consequence'
            }
          >
            {live.actionLabel}
          </button>
        </div>
      ) : null}
      <FileHandoffDialog
        open={handoff.open}
        dismiss={dismissFileHandoff}
        confirm={confirmFileHandoff}
        workspaceLabel={fileWorkspaceLabel ?? workspaceId}
        input={value}
        files={files}
        artifacts={selectedArtifacts}
      />
      {reasoningEffort && !effortLevels.includes(reasoningEffort) ? (
        <p className="mt-2 text-xs text-fg-muted">{retainedEffort(reasoningEffort)}</p>
      ) : null}
      {selectedEnvironment && !environmentApplicable && !draft.takenBack ? (
        <div className="mt-2 flex flex-col items-start gap-1">
          <p className="text-xs text-fg-muted">
            Reset this Sandbox to new, or choose a Task target.
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => draft.edit({ environment: undefined, workerStorageChoice: undefined })}
            className="text-xs font-bold text-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            Use a fresh Sandbox
          </button>
        </div>
      ) : null}
      {submitHold ? (
        <p role="status" className="mt-2 text-xs text-fg-muted">
          {submitHold}
        </p>
      ) : null}
    </form>
  );
}

/** Sentence-case label for the canonical effort vocabulary. */
export function effortLabel(effort: ReasoningEffort): string {
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function retainedEffort(effort: ReasoningEffort) {
  return `Retained thinking level: ${effortLabel(effort)}. This model no longer offers it.`;
}

/** Identifies targets that start new Task work and accept a storage choice. */
function isWorkerEnvironmentTarget(kind: ConversationTarget['kind'] | undefined): boolean {
  return kind === 'warm-worker' || kind === 'new-task-worker';
}

export function FileHandoffDialog({
  open,
  dismiss,
  confirm,
  workspaceLabel,
  input,
  files,
  artifacts = [],
}: {
  open: boolean;
  dismiss(): void;
  confirm(): void;
  workspaceLabel: string;
  input: string;
  files: File[];
  artifacts?: ComposerArtifactOption[];
}) {
  const attachments = files.length + artifacts.length > 0;
  return (
    <Modal
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
    >
      <ConfirmationDialog
        title={attachments ? 'Share selected files with Worker' : 'Confirm this message for Worker'}
      >
        <p>
          {attachments
            ? 'This work brief and the selected inputs will enter shared Worker work in:'
            : 'The whole Workspace can see a Task. This message will enter shared Worker work in:'}
        </p>
        <p className="font-bold">{workspaceLabel}</p>
        <section aria-label="Work brief">
          <pre className="whitespace-pre-wrap break-words rounded-ok bg-overlay p-3">{input}</pre>
        </section>
        {attachments ? (
          <ul aria-label="Files to share">
            {files.map((file, ordinal) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: read-only list in draft order.
              <li key={ordinal}>{file.name}</li>
            ))}
            {artifacts.map((artifact) => (
              <li key={`${artifact.id}:${artifact.version}`}>
                {artifact.label} · Version {artifact.version}
              </li>
            ))}
          </ul>
        ) : null}
        <DialogFooter>
          <Button variant="secondary" onPress={dismiss}>
            Cancel
          </Button>
          <Button onPress={confirm}>
            {attachments ? 'Share files and send' : 'Confirm and send'}
          </Button>
        </DialogFooter>
      </ConfirmationDialog>
    </Modal>
  );
}

/** Advanced settings for an explicit retained Sandbox choice. */
function WorkerEnvironmentPicker({
  environments,
  onSelect,
  selected,
  options,
}: {
  options: SelectedEnvironment[];
  environments?: ComposerWorkerEnvironments;
  onSelect: (environment: SelectedEnvironment | null) => void;
  selected: SelectedEnvironment | null;
}) {
  const check =
    selected && environments?.selectionCheck?.storageRef === selected.storageRef
      ? environments.selectionCheck
      : selected && environments?.threadId === null
        ? {
            message: 'Permission is checked when you send.',
            status: 'waiting-for-thread' as const,
            storageRef: selected.storageRef,
          }
        : null;
  return (
    <details
      className="mt-2"
      onToggle={(event) => {
        if (event.currentTarget.open) environments?.onBrowse();
      }}
    >
      <summary className="cursor-pointer px-2 py-1 text-xs font-bold text-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
        Advanced settings
      </summary>
      <div className="mt-2 flex flex-col gap-1 px-2">
        <FieldSelect
          label="Sandbox"
          items={[
            { id: 'new', label: 'Fresh' },
            ...options.map((item) => ({
              id: item.storageRef,
              label:
                'sourceLabel' in item
                  ? `${item.sourceLabel} · ${item.occupancy} · Created ${formatRecordedTime(item.createdAt)}`
                  : item.storageRef,
            })),
          ]}
          selectedKey={selected?.storageRef ?? 'new'}
          onSelectionChange={(key) => {
            const value = key == null ? 'new' : String(key);
            if (value === 'new') {
              onSelect(null);
              return;
            }
            const listed = options.find((item) => item.storageRef === value);
            if (!listed) return;
            onSelect(listed);
            if ('layoutDigest' in listed) environments?.onCheck?.(listed);
          }}
        />
        {environments?.status === 'denied' ? (
          <p role="status" className="text-xs text-fg-muted">
            Access denied
          </p>
        ) : environments?.status === 'error' ? (
          <p role="status" className="text-xs text-fg-muted">
            Couldn't load Sandboxes.
          </p>
        ) : selected && 'createdAt' in selected ? (
          <>
            <p className="text-xs text-fg-muted">{selected.lineage}</p>
            <p className="text-xs text-fg-muted">{selected.occupancy}</p>
            <p className="text-xs text-fg-muted">
              Created{' '}
              <time dateTime={selected.createdAt}>{formatRecordedTime(selected.createdAt)}</time>
            </p>
            {check ? (
              <p role="status" className="text-xs text-fg-muted">
                {check.message}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </details>
  );
}

/** Formats recorded environment time with the shared locale date-time projection. */
function formatRecordedTime(value: string): string {
  return new Date(value).toLocaleString(undefined, { timeZoneName: 'short' });
}

function InlineSelect({
  icon,
  isDisabled,
  ariaLabel,
  items,
  onChange,
  placeholder,
  selectedKey,
}: {
  icon: 'agents' | 'settings' | 'generative';
  isDisabled?: boolean;
  ariaLabel: string;
  items: Array<
    Pick<ConversationTarget, 'targetRef' | 'label' | 'availability' | 'unavailableReason'> &
      Partial<Pick<ConversationTarget, 'description'>>
  >;
  onChange: (key: string) => void;
  placeholder: string;
  selectedKey: string;
}) {
  return (
    <Select
      isDisabled={isDisabled}
      aria-label={ariaLabel}
      selectedKey={selectedKey || null}
      onSelectionChange={(key) => key != null && onChange(String(key))}
      placeholder={placeholder}
      className="min-w-11 max-w-full"
      data-composer-chip={ariaLabel}
    >
      <AriaButton className="flex h-control-md min-w-11 max-w-full items-center justify-center gap-1 rounded-ok text-sm text-fg outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-focus @md/composer:px-2">
        <span
          className="flex size-control-md shrink-0 items-center justify-center @md/composer:hidden"
          title={`${ariaLabel}: ${items.find((item) => item.targetRef === selectedKey)?.label ?? placeholder}`}
        >
          <Icon name={icon} />
        </span>
        <SelectValue className="sr-only @md/composer:not-sr-only @md/composer:truncate data-[placeholder]:text-fg-muted">
          {({ selectedText }) => selectedText || placeholder}
        </SelectValue>
        <Icon name="chevron-down" size="sm" className="hidden shrink-0 @md/composer:block" />
      </AriaButton>
      <Popover className="ok-popover max-h-72 min-w-(--trigger-width) overflow-auto">
        <ListBox items={items} className="outline-none">
          {(item) => (
            <ListBoxItem
              id={item.targetRef}
              textValue={item.label}
              isDisabled={item.availability !== 'available'}
              className="cursor-pointer rounded-ok px-3 py-1.5 text-sm text-fg outline-none data-[disabled]:cursor-not-allowed data-[disabled]:text-disabled-fg data-[focused]:bg-overlay data-[selected]:bg-selected"
            >
              <Text slot="label">{item.label}</Text>
              {item.description || item.unavailableReason ? (
                <Text slot="description" className="block text-xs text-fg-muted">
                  {[item.description, item.unavailableReason].filter(Boolean).join(' ')}
                </Text>
              ) : null}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  );
}
