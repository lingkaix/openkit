import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import {
  MAX_ARTIFACT_FILE_BYTES,
  REASONING_EFFORT_LEVELS,
  type ReasoningEffort,
} from '@openkit/protocol';
import {
  type FormEvent,
  type KeyboardEvent,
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
import { setUnsentDraft } from '../pwa/unsent-draft';
import {
  discardComposerSeed,
  discardedDraftUndo,
  restoreComposerSeed,
  restoreDiscardedDraft,
} from '../screens/chat/timeline/draft-undo';
import { SteerOutcome } from '../screens/chat/timeline/SteerOutcome';
import { steerCopy } from '../screens/chat/timeline/steer';
import { Button } from './Button';
import { Dialog as ConfirmationDialog, DialogFooter, Modal } from './Dialog';
import { Icon } from './Icon';
import { Picker as FieldSelect } from './Picker';
import { InlineAlert } from './states';
import { useSteerController } from './steer-context';
import { appendTranscript, VoiceInputControl, type VoiceTranscribe } from './voice-input';

/** New-Turn submit owned by the mounted Composer. It never follows the form into steer. */
let submitNewTurnDraft: (() => void) | null = null;

/** Submits the live Composer draft as a new Turn. A running Task cannot turn this into steer. */
export function submitCurrentComposerDraft(): void {
  submitNewTurnDraft?.();
}

type ConversationTarget = ConversationTargetCatalog['targets'][number];

/** Captures the exact destination, original selections and submission callback displayed for disclosure. */
interface FileHandoffProposal {
  readonly draft: ComposerDraft;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly artifacts: readonly ComposerArtifactOption[];
  readonly submit: (draft: ComposerDraft) => unknown;
}

/** Consent is reusable only for the same Workspace, canonical draft and immutable File objects. */
function sameFileHandoff(
  left: Pick<FileHandoffProposal, 'draft' | 'workspaceId'> | null,
  right: Pick<FileHandoffProposal, 'draft' | 'workspaceId'>
): boolean {
  if (!left || left.workspaceId !== right.workspaceId) return false;
  const { files: leftFiles = [], fileHandoffConfirmed: _leftConsent, ...leftInput } = left.draft;
  const {
    files: rightFiles = [],
    fileHandoffConfirmed: _rightConsent,
    ...rightInput
  } = right.draft;
  return (
    JSON.stringify(leftInput) === JSON.stringify(rightInput) &&
    leftFiles.length === rightFiles.length &&
    leftFiles.every((file, index) => file === rightFiles[index])
  );
}

/** A restored request keeps its exact choice even when inventory details are unavailable. */
type SelectedEnvironment =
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
  /** Existing handoff consent bound to this exact draft and its request identity. */
  fileHandoffConfirmed?: true;
  input: string;
  targetRef: string;
  logicalModelId?: string;
  /** Explicit user or admitted-Turn preference; absence sends no effort override. */
  reasoningEffort?: ReasoningEffort;
  artifactRefs: Array<{ artifactId: string; artifactVersion: number }>;
  requestId: string;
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

/** Fields undo puts back. The request id is restored, not minted again. */
interface DraftUndoSnapshot {
  draftKey: string;
  value: string;
  targetRef: string;
  logicalModelId: string;
  effortChoice: { logicalModelId: string; value?: ReasoningEffort } | null;
  effortSubmitted: boolean;
  selectedArtifacts: ComposerArtifactOption[];
  selectedEnvironment: SelectedEnvironment | null;
  files: File[];
  requestId: string;
}

export interface ComposerProps {
  /** Workspace-and-surface key. It keeps undo and a refused-draft discard inside that draft. */
  draftKey?: string;
  /** Restores a pending request or seeds only agent/model preferences after acceptance. */
  initialDraft?: Partial<ComposerDraft>;
  /** Pending state from the existing submission mutation, including another screen's observer. */
  isSubmitting?: boolean;
  /** Clears only a matching accepted request, preserving the current agent and model. */
  completedRequestId?: string;
  /** The next explicit Send starts a new attempt only for this definitively cancelled request. */
  cancelledRequestId?: string;
  /** Exact request whose draft must not mutate while Web recovers its outcome or route. */
  frozenRequestId?: string;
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
  onSubmit?: (draft: ComposerDraft) => unknown;
  /** Dictation. The mic is mounted only when transcribe is set and capture exists. */
  voice?: {
    transcribe?: VoiceTranscribe;
    unavailableReason?: string | null;
  };
  /**
   * Task run controls. Steer sends into the running run. Keep draft does not send.
   * Absent means ordinary Send.
   */
  liveInput?: {
    mode: 'steer' | 'keep-draft';
    turnId: string;
    consequence: string;
    actionLabel: string;
  };
  /**
   * Phone run controls. The stop column keeps its box for the whole visit.
   * `engaged: false` leaves that box in place without offering the control.
   * Absent `engaged` means the control is offered. Task steer uses liveInput.
   */
  phoneRun?: {
    steerReason?: string;
    stop?: {
      label: string;
      pending: boolean;
      consequence: string;
      waitReason: string;
      onStop: () => void;
      engaged?: boolean;
    };
  };
}

/** Shared target-aware Composer used by starter and active Thread surfaces. */
export function Composer({
  draftKey = '',
  initialDraft,
  isSubmitting = false,
  completedRequestId,
  cancelledRequestId,
  frozenRequestId,
  placeholder = 'Describe what you need — from a quick question to a whole project',
  disabledReason,
  targetCatalog,
  lastAdmittedEffort,
  artifacts = [],
  fileWorkspaceLabel,
  workerEnvironments,
  variant,
  holdSubmit,
  onSubmit,
  voice,
  phoneRun,
  liveInput,
}: ComposerProps) {
  const undoDescriptionId = useId();
  const [value, setValue] = useState(initialDraft?.input ?? '');
  const [targetRef, setTargetRef] = useState(initialDraft?.targetRef ?? '');
  const [logicalModelId, setLogicalModelId] = useState(initialDraft?.logicalModelId ?? '');
  const [effortChoice, setEffortChoice] = useState<{
    logicalModelId: string;
    value?: ReasoningEffort;
  } | null>(() =>
    initialDraft?.requestId || initialDraft?.reasoningEffort
      ? { logicalModelId: initialDraft.logicalModelId ?? '', value: initialDraft.reasoningEffort }
      : null
  );
  // Freeze both explicit effort and omission after dispatch, including restored uncertain requests.
  const [effortSubmitted, setEffortSubmitted] = useState(Boolean(initialDraft?.requestId));
  const [selectedArtifacts, setSelectedArtifacts] = useState<ComposerArtifactOption[]>(() =>
    (initialDraft?.artifactRefs ?? []).map(
      (ref) =>
        artifacts.find(
          (artifact) => artifact.id === ref.artifactId && artifact.version === ref.artifactVersion
        ) ?? { id: ref.artifactId, version: ref.artifactVersion, label: ref.artifactId }
    )
  );
  const [selectedEnvironment, setSelectedEnvironment] = useState<SelectedEnvironment | null>(() => {
    const choice = initialDraft?.workerStorageChoice;
    return choice
      ? (workerEnvironments?.items.find(
          (item) =>
            item.storageRef === choice.storageRef &&
            item.expectedRevision === choice.expectedRevision
        ) ?? choice)
      : null;
  });
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [files, setFiles] = useState<File[]>(initialDraft?.files ?? []);
  const [pending, setPending] = useState(false);
  const [fileHandoff, setFileHandoff] = useState<FileHandoffProposal | null>(null);
  const confirmedFileHandoff = useRef<Pick<FileHandoffProposal, 'draft' | 'workspaceId'> | null>(
    initialDraft?.fileHandoffConfirmed &&
      initialDraft.requestId &&
      initialDraft.targetRef &&
      initialDraft.input !== undefined &&
      initialDraft.artifactRefs &&
      targetCatalog
      ? { draft: initialDraft as ComposerDraft, workspaceId: targetCatalog.workspaceId }
      : null
  );
  const [importFailed, setImportFailed] = useState(false);
  const [requestId, setRequestId] = useState(() => initialDraft?.requestId ?? crypto.randomUUID());
  const valueRef = useRef(value);
  const requestIdRef = useRef(requestId);
  const sentDraftRef = useRef<{ requestId: string; input: string } | null>(null);
  const sentDraftSettledRef = useRef(false);
  valueRef.current = value;
  requestIdRef.current = requestId;
  const [draftUndo, setDraftUndo] = useState<ReturnType<
    typeof discardedDraftUndo<DraftUndoSnapshot>
  > | null>(null);
  useEffect(() => {
    setDraftUndo((current) => (current && current.draft.draftKey !== draftKey ? null : current));
  }, [draftKey]);
  useEffect(() => {
    if (!draftUndo) return;
    const delay = draftUndo.expiresAt - Date.now();
    if (delay <= 0) {
      setDraftUndo(null);
      return;
    }
    const timer = setTimeout(() => setDraftUndo(null), delay);
    return () => clearTimeout(timer);
  }, [draftUndo]);
  useEffect(() => {
    const draft = value.trim().length > 0 || files.length > 0 || selectedArtifacts.length > 0;
    setUnsentDraft(draft);
    return () => setUnsentDraft(false);
  }, [files.length, selectedArtifacts.length, value]);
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
  const frozenRequest = frozenRequestId !== undefined && frozenRequestId === requestId;
  const disabled = Boolean(disabledReason) || isSubmitting || pending || fileHandoff !== null;

  function dismissFileHandoff() {
    if (confirmingFileHandoff.current) {
      confirmingFileHandoff.current = false;
      return;
    }
    restoreMessageFocus.current = true;
    setFileHandoff(null);
  }

  useEffect(() => {
    if (fileHandoff !== null || !restoreMessageFocus.current) return;
    restoreMessageFocus.current = false;
    textareaRef.current?.focus();
  }, [fileHandoff]);
  const selectedTarget = targetCatalog?.targets.find((target) => target.targetRef === targetRef);
  const selectedModel = selectedTarget?.logicalModels.find((model) => model.id === logicalModelId);
  const effortLevels = selectedModel?.capabilities.includes('reasoning')
    ? REASONING_EFFORT_LEVELS.filter((level) =>
        selectedModel.reasoningEffortLevels?.includes(level)
      )
    : [];
  const advertisedChoice =
    effortChoice?.logicalModelId === logicalModelId &&
    effortChoice.value &&
    effortLevels.includes(effortChoice.value)
      ? effortChoice.value
      : undefined;
  const reasoningEffort = effortSubmitted
    ? effortChoice?.value
    : (advertisedChoice ??
      (lastAdmittedEffort && effortLevels.includes(lastAdmittedEffort)
        ? lastAdmittedEffort
        : undefined));
  const environmentApplicable = isWorkerEnvironmentTarget(selectedTarget?.kind);
  const environmentReady = selectedEnvironment === null || environmentApplicable;
  const assistantMissing =
    variant === 'assistant' &&
    targetCatalog != null &&
    !targetCatalog.targets.some(
      (target) => target.kind === 'assistant' && target.availability === 'available'
    );
  const submitHold = disabledReason
    ? undefined
    : (holdSubmit ?? (assistantMissing ? 'The Assistant is not available.' : undefined));
  const assistantAdmitted = variant !== 'assistant' || selectedTarget?.kind === 'assistant';
  const canSubmit =
    !disabled &&
    !voiceBusy &&
    !submitHold &&
    !pending &&
    environmentReady &&
    assistantAdmitted &&
    Boolean(value.trim() || selectedArtifacts.length || files.length) &&
    selectedTarget?.availability === 'available' &&
    (!logicalModelId || selectedTarget.logicalModels.some((model) => model.id === logicalModelId));
  const steerApi = useSteerController();
  const live = liveInput ?? steerApi?.live ?? null;
  const steerExtras =
    files.length > 0 ||
    selectedArtifacts.length > 0 ||
    selectedEnvironment !== null ||
    Boolean(effortChoice?.value);
  const steerPending = Boolean(steerApi?.pending) && live?.mode === 'steer';
  const canSteer =
    live?.mode === 'steer' &&
    !disabledReason &&
    !voiceBusy &&
    !fileHandoff &&
    !pending &&
    !isSubmitting &&
    !steerPending &&
    !steerExtras &&
    Boolean(value.trim());

  /** A keystroke, selection, or model change after discard is a newer draft. Undo must leave it. */
  function noteReplacementDraft() {
    setDraftUndo(null);
  }

  function discardCurrentDraft() {
    const discardedRequestId = requestId;
    discardComposerSeed(draftKey, discardedRequestId);
    setDraftUndo(
      discardedDraftUndo(
        {
          draftKey,
          value,
          targetRef,
          logicalModelId,
          effortChoice,
          effortSubmitted,
          selectedArtifacts,
          selectedEnvironment,
          files,
          requestId: discardedRequestId,
        },
        Date.now()
      )
    );
    setValue('');
    setFiles([]);
    setSelectedArtifacts([]);
    setSelectedEnvironment(null);
    setEffortChoice(null);
    setEffortSubmitted(false);
    setImportFailed(false);
    setRequestId(crypto.randomUUID());
  }

  function undoDiscard() {
    if (!draftUndo) return;
    const draft = restoreDiscardedDraft(draftUndo, Date.now());
    setDraftUndo(null);
    if (!draft || draft.draftKey !== draftKey) return;
    restoreComposerSeed(draftKey, draft.requestId);
    setValue(draft.value);
    setTargetRef(draft.targetRef);
    setLogicalModelId(draft.logicalModelId);
    setEffortChoice(draft.effortChoice);
    setEffortSubmitted(draft.effortSubmitted);
    setSelectedArtifacts(draft.selectedArtifacts);
    setSelectedEnvironment(draft.selectedEnvironment);
    setFiles(draft.files);
    setRequestId(draft.requestId);
  }

  function clearSteerExtras() {
    setFiles([]);
    setSelectedArtifacts([]);
    setSelectedEnvironment(null);
    setEffortChoice(null);
    setEffortSubmitted(false);
  }

  /**
   * Drops only the text that belonged to the resolved request.
   * A transcript or edit that arrived after that request was captured stays.
   */
  const clearSentDraft = useCallback((expected?: { requestId: string; input: string }) => {
    if (sentDraftSettledRef.current) return;
    const submitted = expected ?? sentDraftRef.current;
    if (submitted && !expected && submitted.requestId !== requestIdRef.current) {
      return;
    }
    const liveValue = valueRef.current;
    const retained =
      submitted && liveValue !== submitted.input
        ? liveValue.startsWith(submitted.input)
          ? liveValue.slice(submitted.input.length).trimStart()
          : liveValue
        : '';
    sentDraftSettledRef.current = true;
    sentDraftRef.current = null;
    confirmedFileHandoff.current = null;
    setFileHandoff(null);
    setSelectedArtifacts([]);
    setFiles([]);
    setImportFailed(false);
    setSelectedEnvironment(null);
    setEffortChoice(null);
    setEffortSubmitted(false);
    setDraftUndo(null);
    const nextId = crypto.randomUUID();
    requestIdRef.current = nextId;
    valueRef.current = retained;
    setValue(retained);
    setRequestId(nextId);
  }, []);

  useEffect(() => {
    if (completedRequestId === requestId) clearSentDraft();
  }, [clearSentDraft, completedRequestId, requestId]);

  useEffect(() => {
    if (!targetCatalog) return;
    if (variant === 'assistant') {
      const assistant = targetCatalog.targets.find(
        (target) => target.kind === 'assistant' && target.availability === 'available'
      );
      const current = targetCatalog.targets.find((target) => target.targetRef === targetRef);
      if (!assistant) {
        if (current && current.kind !== 'assistant') setTargetRef('');
        return;
      }
      if (targetRef === assistant.targetRef) return;
      if (current?.kind === 'assistant' && current.availability === 'available') return;
      setTargetRef(assistant.targetRef);
      setLogicalModelId(assistant.defaultLogicalModelId ?? '');
      return;
    }
    if (targetRef) return;
    const initial = targetCatalog.targets.find(
      (target) => target.targetRef === targetCatalog.defaultTargetRef
    );
    if (!initial) return;
    setTargetRef(initial.targetRef);
    setLogicalModelId(initial.defaultLogicalModelId ?? '');
  }, [targetCatalog, targetRef, variant]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: textarea scroll height changes after value renders.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.min(textarea.scrollHeight, Math.min(240, window.innerHeight * 0.4))}px`;
  }, [value]);

  function selectTarget(nextTargetRef: string) {
    if (frozenRequest) return;
    noteReplacementDraft();
    const nextTarget = targetCatalog?.targets.find((target) => target.targetRef === nextTargetRef);
    setTargetRef(nextTargetRef);
    setLogicalModelId((current) =>
      nextTarget?.logicalModels.some((model) => model.id === current)
        ? current
        : (nextTarget?.defaultLogicalModelId ?? '')
    );
    setEffortChoice(null);
    setEffortSubmitted(false);
  }

  /** Reprojects the Thread preference for an explicitly selected logical model. */
  function selectModel(nextModelId: string) {
    if (frozenRequest) return;
    noteReplacementDraft();
    setLogicalModelId(nextModelId);
    setEffortChoice(null);
    setEffortSubmitted(false);
  }

  function rememberSentDraft(sent: { requestId: string; input: string }) {
    sentDraftSettledRef.current = false;
    sentDraftRef.current = sent;
    requestIdRef.current = sent.requestId;
  }

  /** Dispatches only the captured draft; a later catalog render cannot redirect confirmed bytes. */
  async function dispatchDraft(
    draft: ComposerDraft,
    submitDraft: (draft: ComposerDraft) => unknown
  ) {
    const sent = { requestId: draft.requestId, input: draft.input };
    rememberSentDraft(sent);
    if (draft.requestId !== requestId) setRequestId(draft.requestId);
    setEffortChoice({ logicalModelId: draft.logicalModelId ?? '', value: draft.reasoningEffort });
    setEffortSubmitted(true);
    setPending(true);
    try {
      await submitDraft(draft);
      clearSentDraft(sent);
    } catch {
      // The caller owns error presentation; retaining state here preserves exact retry identity.
    } finally {
      setPending(false);
    }
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (live?.mode === 'keep-draft') return;
    if (live?.mode === 'steer') {
      if (!canSteer) return;
      const sent = { requestId, input: value };
      rememberSentDraft(sent);
      setPending(true);
      try {
        if (steerApi) {
          await steerApi.submit({ turnId: live.turnId, requestId, text: value });
        } else if (onSubmit) {
          await onSubmit({
            input: value,
            targetRef,
            requestId,
            artifactRefs: [],
          });
        } else {
          return;
        }
        clearSentDraft(sent);
      } catch {
        // The receipt or the failure line owns the result. The draft and request id stay.
      } finally {
        setPending(false);
      }
      return;
    }
    await submitNewTurn();
  }

  /** New-Turn admission only. Steer stays on the explicit Steer control above. */
  async function submitNewTurn() {
    if (live?.mode === 'keep-draft' || live?.mode === 'steer') return;
    if (!canSubmit || !onSubmit) return;
    const draft: ComposerDraft = {
      ...(files.length ? { files: [...files] } : {}),
      input: value,
      targetRef,
      ...(logicalModelId ? { logicalModelId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      artifactRefs: selectedArtifacts.map((artifact) => ({
        artifactId: artifact.id,
        artifactVersion: artifact.version,
      })),
      requestId: cancelledRequestId === requestId ? crypto.randomUUID() : requestId,
      ...(selectedEnvironment
        ? {
            workerStorageChoice: {
              expectedRevision: selectedEnvironment.expectedRevision,
              kind: 'selected' as const,
              purpose: selectedEnvironment.purpose,
              storageRef: selectedEnvironment.storageRef,
            },
          }
        : {}),
    };
    const workspaceId = targetCatalog?.workspaceId ?? '';
    const previouslyConfirmed = sameFileHandoff(confirmedFileHandoff.current, {
      draft,
      workspaceId,
    });
    if (selectedTarget?.requiresFileHandoffConfirmation && !previouslyConfirmed) {
      setFileHandoff({
        draft,
        workspaceId,
        workspaceLabel: fileWorkspaceLabel ?? workspaceId,
        artifacts: [...selectedArtifacts],
        submit: onSubmit,
      });
      return;
    }
    await dispatchDraft(
      previouslyConfirmed ? { ...draft, fileHandoffConfirmed: true } : draft,
      onSubmit
    );
  }
  submitNewTurnRef.current = () => {
    void submitNewTurn();
  };

  /** One existing work handoff confirmation admits only the exact displayed brief and selected files. */
  function confirmFileHandoff() {
    if (!fileHandoff) return;
    confirmingFileHandoff.current = true;
    const accepted = fileHandoff;
    const draft: ComposerDraft = { ...accepted.draft, fileHandoffConfirmed: true };
    confirmedFileHandoff.current = { draft, workspaceId: accepted.workspaceId };
    setFileHandoff(null);
    void dispatchDraft(draft, accepted.submit);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  }

  /** Retains ordered unsent selections locally, with no read or server publication. */
  function selectFiles(selected: File[]) {
    noteReplacementDraft();
    const next = [...files, ...selected];
    if (
      next.length > 10_000 ||
      next.reduce((total, file) => total + file.size, 0) > MAX_ARTIFACT_FILE_BYTES
    ) {
      setImportFailed(true);
    } else {
      setFiles(next);
      setImportFailed(false);
      setAttachmentsOpen(false);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      aria-disabled={disabled}
      className="relative flex flex-col rounded-ok-xl border border-border bg-card p-3 shadow-ok-card has-[textarea:focus-visible]:border-accent has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-solid has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-focus"
    >
      <textarea
        ref={textareaRef}
        value={value}
        // A submission in flight only locks the text. Disabling the focused field would drop focus
        // to the page (and on a phone close the keyboard) on every Send.
        disabled={Boolean(disabledReason) || fileHandoff !== null || frozenRequest}
        readOnly={isSubmitting || pending || steerPending}
        onChange={(event) => {
          noteReplacementDraft();
          setValue(event.target.value);
        }}
        onKeyDown={handleKeyDown}
        placeholder={disabledReason ?? placeholder}
        aria-label="Message"
        rows={3}
        style={{ minHeight: 60, maxHeight: 'min(240px, 40vh)' }}
        className="w-full resize-none overflow-y-auto bg-transparent text-sm text-fg outline-none placeholder:text-fg-muted disabled:cursor-not-allowed"
      />
      {!isSubmitting &&
      !pending &&
      !steerPending &&
      !frozenRequest &&
      fileHandoff === null &&
      (value.trim().length > 0 || files.length > 0 || selectedArtifacts.length > 0) ? (
        <button
          type="button"
          className="min-h-11 self-start underline"
          onClick={discardCurrentDraft}
        >
          Discard draft
        </button>
      ) : null}
      {draftUndo ? (
        <p className="flex flex-wrap items-center gap-2 text-base leading-normal">
          <span id={undoDescriptionId}>Draft discarded. Undo within 10 s.</span>
          <button
            type="button"
            aria-describedby={undoDescriptionId}
            onClick={undoDiscard}
            className="min-h-11 font-bold underline"
          >
            Undo
          </button>
        </p>
      ) : null}
      {selectedArtifacts.length ? (
        <fieldset
          className="mt-2 flex flex-wrap gap-1.5 border-0 p-0"
          aria-label="Selected artifacts"
        >
          {selectedArtifacts.map((artifact) => (
            <button
              key={`${artifact.id}:${artifact.version}`}
              type="button"
              disabled={disabled || frozenRequest}
              onClick={() => {
                noteReplacementDraft();
                setSelectedArtifacts((current) =>
                  current.filter((candidate) => candidate.id !== artifact.id)
                );
              }}
              className="rounded-full bg-overlay px-2 py-1 text-xs text-fg outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
              aria-label={`Remove ${artifact.label}`}
            >
              {artifact.label} ×
            </button>
          ))}
        </fieldset>
      ) : null}
      {files.length ? (
        <fieldset className="mt-2 flex flex-wrap gap-1.5 border-0 p-0" aria-label="Selected files">
          {files.map((file, ordinal) => (
            <AriaButton
              // biome-ignore lint/suspicious/noArrayIndexKey: duplicate files retain distinct positions in the ordered draft.
              key={ordinal}
              type="button"
              isDisabled={disabled || frozenRequest}
              onPress={() => {
                noteReplacementDraft();
                setFiles((current) => current.filter((_, index) => index !== ordinal));
              }}
              className="rounded-full bg-overlay px-2 py-1 text-xs text-fg outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
              aria-label={`Remove file ${file.name}`}
            >
              {file.name} ×
            </AriaButton>
          ))}
        </fieldset>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2" data-composer-chips>
        <DialogTrigger isOpen={attachmentsOpen} onOpenChange={setAttachmentsOpen}>
          <AriaButton
            type="button"
            aria-label="Add artifact or upload attachment"
            isDisabled={disabled || frozenRequest}
            className="flex size-11 min-h-11 min-w-11 items-center justify-center rounded-full text-fg outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:text-disabled-fg"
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
                    onClick={() => {
                      noteReplacementDraft();
                      setSelectedArtifacts((current) =>
                        current.some((candidate) => candidate.id === artifact.id)
                          ? current.filter((candidate) => candidate.id !== artifact.id)
                          : [...current, artifact]
                      );
                    }}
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
                  selected={selectedEnvironment}
                  onSelect={(environment) => {
                    noteReplacementDraft();
                    setSelectedEnvironment(environment);
                  }}
                />
              ) : null}
            </Dialog>
          </Popover>
        </DialogTrigger>
        {variant === 'assistant' ? null : (
          <InlineSelect
            isDisabled={disabled}
            ariaLabel="Conversation agent"
            selectedKey={targetRef}
            placeholder="Agent"
            items={targetCatalog?.targets ?? []}
            onChange={selectTarget}
          />
        )}
        <InlineSelect
          isDisabled={disabled}
          ariaLabel="Model"
          selectedKey={logicalModelId}
          placeholder="Model"
          items={(selectedTarget?.logicalModels ?? []).map((model) => ({
            targetRef: model.id,
            label: model.label,
            availability: 'available' as const,
            unavailableReason: null,
          }))}
          onChange={selectModel}
        />
        <div
          className={`inline-flex shrink-0${effortLevels.length ? '' : ' invisible'}`}
          {...(effortLevels.length ? {} : { 'aria-hidden': true as const, inert: true as const })}
        >
          <InlineSelect
            isDisabled={disabled || effortLevels.length === 0}
            ariaLabel="Thinking"
            selectedKey={reasoningEffort ?? ''}
            placeholder="Thinking"
            items={
              effortLevels.length
                ? effortLevels.map((level) => ({
                    targetRef: level,
                    label: effortLabel(level),
                    availability: 'available' as const,
                    unavailableReason: null,
                  }))
                : [
                    {
                      targetRef: 'reserved',
                      label: 'Thinking',
                      availability: 'available' as const,
                      unavailableReason: null,
                    },
                  ]
            }
            onChange={(level) => {
              if (!effortLevels.length || frozenRequest) return;
              noteReplacementDraft();
              setEffortChoice({ logicalModelId, value: level as ReasoningEffort });
              setEffortSubmitted(false);
            }}
          />
        </div>
        {voice && !frozenRequest && !isSubmitting && !pending && !steerPending ? (
          <VoiceInputControl
            transcribe={voice.transcribe}
            unavailableReason={voice.unavailableReason}
            onBusyChange={onVoiceBusy}
            onText={(text) => {
              noteReplacementDraft();
              setValue((current) => appendTranscript(current, text));
            }}
          />
        ) : (
          <span
            aria-hidden="true"
            inert
            className="invisible inline-flex size-11 min-h-11 min-w-11 shrink-0"
          />
        )}
        {live ? null : (
          <AriaButton
            type="submit"
            isDisabled={!canSubmit}
            aria-label="Send message"
            // Keep Message focused through the press. On a phone, blurring it
            // brings the sections bar back and moves this control before pointerup.
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            className="flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent outline-none transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
          >
            <Icon name={pending || isSubmitting ? 'spinner' : 'send'} />
          </AriaButton>
        )}
      </div>
      {/* Task threads keep this row's box so a later steer offer does not shift the timeline. */}
      {live || variant !== 'assistant' ? (
        <div
          className={`mt-2 flex max-w-full flex-col gap-2${live ? '' : ' invisible'}`}
          {...(live
            ? { 'data-composer-action': live.mode }
            : { 'aria-hidden': true as const, inert: true as const })}
        >
          <p
            id={live ? 'steer-consequence' : undefined}
            className="break-words text-base leading-normal"
            style={{ overflowWrap: 'anywhere' }}
          >
            {live?.consequence ?? '\u00a0'}
          </p>
          {live?.mode === 'steer' && steerExtras ? (
            <div className="flex flex-col items-start gap-2">
              <p id="steer-inapplicable" className="break-words text-base leading-normal">
                {steerCopy.inapplicable}
              </p>
              <button type="button" className="min-h-11 underline" onClick={clearSteerExtras}>
                {steerCopy.clearExtras}
              </button>
            </div>
          ) : null}
          {steerPending ? (
            <p role="status" data-steer-state="sending">
              {steerCopy.sending}
            </p>
          ) : null}
          {steerApi?.failure && live?.mode === 'steer' ? (
            <SteerOutcome
              onReplay={steerApi.replay}
              receipt={{
                requestId: steerApi.failure.replay.requestId,
                turnId: steerApi.failure.replay.turnId,
                text: steerApi.failure.replay.text,
                state: steerApi.failure.kind,
                reason: steerApi.failure.reason,
              }}
            />
          ) : null}
          {live && phoneRun?.stop ? (
            <p id="composer-stop-why">{phoneRun.stop.consequence}</p>
          ) : null}
          {live && phoneRun?.stop?.pending ? (
            <p id="composer-stop-wait" role="status">
              {phoneRun.stop.waitReason}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {live && phoneRun?.stop ? (
              <button
                type="button"
                className="min-h-11 rounded-full border border-negative-fg px-3 text-sm font-bold text-negative-fg"
                disabled={phoneRun.stop.pending}
                aria-describedby={
                  phoneRun.stop.pending ? 'composer-stop-wait' : 'composer-stop-why'
                }
                onClick={phoneRun.stop.onStop}
              >
                {phoneRun.stop.label}
              </button>
            ) : null}
            {live?.mode === 'steer' ? (
              <button
                type="submit"
                className="min-h-11 rounded-full bg-accent px-3 text-sm font-bold text-on-accent disabled:bg-disabled-bg disabled:text-disabled-fg"
                disabled={!canSteer}
                aria-describedby={steerExtras ? 'steer-inapplicable' : 'steer-consequence'}
                // Keep Message focused through the press. On a phone, blurring it
                // brings the sections bar back and moves this control before pointerup.
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
              >
                {live.actionLabel}
              </button>
            ) : (
              <button
                type="button"
                className="min-h-11 rounded-full border border-border px-3 text-sm font-bold text-fg"
                aria-describedby={live ? 'steer-consequence' : undefined}
                tabIndex={live ? undefined : -1}
                onClick={() => textareaRef.current?.focus()}
              >
                {live?.actionLabel ?? '\u00a0'}
              </button>
            )}
          </div>
        </div>
      ) : null}
      {phoneRun?.stop && !live ? (
        <div
          className={`mt-2 flex flex-col gap-2${phoneRun.stop.engaged === false ? ' invisible' : ''}`}
          {...(phoneRun.stop.engaged === false
            ? { 'aria-hidden': true as const, inert: true as const }
            : {})}
        >
          <p id="composer-stop-why">{phoneRun.stop.consequence}</p>
          {phoneRun.stop.pending && phoneRun.stop.engaged !== false ? (
            <p id="composer-stop-wait" role="status">
              {phoneRun.stop.waitReason}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              className="min-h-11 flex-1 rounded-full border border-negative-fg px-3 text-sm font-bold text-negative-fg"
              disabled={phoneRun.stop.pending || phoneRun.stop.engaged === false}
              aria-describedby={
                phoneRun.stop.pending && phoneRun.stop.engaged !== false
                  ? 'composer-stop-wait'
                  : 'composer-stop-why'
              }
              onClick={() => {
                if (phoneRun.stop?.engaged === false) return;
                phoneRun.stop?.onStop();
              }}
            >
              {phoneRun.stop.label}
            </button>
          </div>
        </div>
      ) : null}
      <Modal
        isOpen={fileHandoff !== null}
        onOpenChange={(open) => {
          if (!open) dismissFileHandoff();
        }}
      >
        <ConfirmationDialog
          title={
            (fileHandoff?.draft.files?.length ?? 0) > 0 || (fileHandoff?.artifacts.length ?? 0) > 0
              ? 'Share selected files with Worker'
              : 'Confirm this message for Worker'
          }
        >
          <p>
            {(fileHandoff?.draft.files?.length ?? 0) > 0 || (fileHandoff?.artifacts.length ?? 0) > 0
              ? 'This work brief and the selected inputs will enter shared Worker work in:'
              : 'The whole Workspace can see a Task. This message will enter shared Worker work in:'}
          </p>
          <p className="font-bold">{fileHandoff?.workspaceLabel}</p>
          <section aria-label="Work brief">
            <pre className="whitespace-pre-wrap break-words rounded-ok bg-overlay p-3">
              {fileHandoff?.draft.input}
            </pre>
          </section>
          {(fileHandoff?.draft.files?.length ?? 0) > 0 ||
          (fileHandoff?.artifacts.length ?? 0) > 0 ? (
            <ul aria-label="Files to share">
              {fileHandoff?.draft.files?.map((file, ordinal) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: this read-only list displays the immutable draft order.
                <li key={ordinal}>{file.name}</li>
              ))}
              {fileHandoff?.artifacts.map((artifact) => (
                <li key={`${artifact.id}:${artifact.version}`}>
                  {artifact.label} · Version {artifact.version}
                </li>
              ))}
            </ul>
          ) : null}
          <DialogFooter>
            <Button variant="secondary" onPress={dismissFileHandoff}>
              Cancel
            </Button>
            <Button onPress={confirmFileHandoff}>
              {(fileHandoff?.draft.files?.length ?? 0) > 0 ||
              (fileHandoff?.artifacts.length ?? 0) > 0
                ? 'Share files and send'
                : 'Confirm and send'}
            </Button>
          </DialogFooter>
        </ConfirmationDialog>
      </Modal>
      {reasoningEffort && !effortLevels.includes(reasoningEffort) ? (
        <p className="mt-2 text-xs text-fg-muted">
          Retained thinking level: {effortLabel(reasoningEffort)}. This model no longer offers it.
        </p>
      ) : null}
      {selectedEnvironment && !environmentApplicable ? (
        <div className="mt-2 flex flex-col items-start gap-1">
          <p className="text-xs text-fg-muted">
            Reset this Sandbox to new, or choose a Task target.
          </p>
          <button
            type="button"
            onClick={() => {
              noteReplacementDraft();
              setSelectedEnvironment(null);
            }}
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
function effortLabel(effort: ReasoningEffort): string {
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** Identifies targets that start new Task work and accept a storage choice. */
function isWorkerEnvironmentTarget(kind: ConversationTarget['kind'] | undefined): boolean {
  return kind === 'warm-worker' || kind === 'new-task-worker';
}

/** Advanced settings for an explicit retained Sandbox choice. */
function WorkerEnvironmentPicker({
  environments,
  onSelect,
  selected,
}: {
  environments?: ComposerWorkerEnvironments;
  onSelect: (environment: SelectedEnvironment | null) => void;
  selected: SelectedEnvironment | null;
}) {
  const options = retainedEnvironmentOptions(environments?.items ?? [], selected);
  const selectedItem = options.find((item) => item.storageRef === selected?.storageRef) ?? selected;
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
                  : 'Selected Sandbox',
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
        ) : selectedItem && 'createdAt' in selectedItem ? (
          <>
            <p className="text-xs text-fg-muted">{selectedItem.lineage}</p>
            <p className="text-xs text-fg-muted">{selectedItem.occupancy}</p>
            <p className="text-xs text-fg-muted">
              Created{' '}
              <time dateTime={selectedItem.createdAt}>
                {formatRecordedTime(selectedItem.createdAt)}
              </time>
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

/** Keeps the exact selected environment available when a later inventory omits it. */
function retainedEnvironmentOptions(
  items: ComposerWorkerEnvironmentOption[],
  selected: SelectedEnvironment | null
): SelectedEnvironment[] {
  if (!selected || items.some((item) => item.storageRef === selected.storageRef)) {
    return items;
  }
  return [...items, selected];
}

/** Formats recorded environment time with the shared locale date-time projection. */
function formatRecordedTime(value: string): string {
  return new Date(value).toLocaleString(undefined, { timeZoneName: 'short' });
}

function InlineSelect({
  isDisabled,
  ariaLabel,
  items,
  onChange,
  placeholder,
  selectedKey,
}: {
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
      className="max-w-full shrink-0"
      data-composer-chip={ariaLabel}
    >
      <AriaButton className="flex h-11 min-h-11 w-max max-w-full items-center gap-1 rounded-full border border-border px-3 text-sm text-fg outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
        <SelectValue className="whitespace-nowrap data-[placeholder]:text-fg-muted">
          {({ selectedText }) => selectedText || placeholder}
        </SelectValue>
        <Icon name="chevron-down" size="sm" />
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
