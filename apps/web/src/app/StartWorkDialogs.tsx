import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import type { ReasoningEffort } from '@openkit/protocol';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  ActionButton,
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  Picker,
  TextAreaField,
  ToggleButton,
} from '../primitives';
import {
  effortLabel,
  FileHandoffDialog,
  retainedEffort,
  type SelectedEnvironment,
} from '../primitives/Composer';
import { setUnsentDraft } from '../pwa/unsent-draft';
import {
  firstMessageSources,
  useComposerWorkerEnvironments,
  useConversationTargets,
  useFirstMessage,
} from '../screens/chat/data';
import { SendFailure } from '../screens/chat/timeline/SendState';
import { newGoalHome, useCreateGoal, useGoalWorkspaceAgents } from '../screens/goal/data';
import { GoalCreatePermissionPicker } from '../screens/goal/GoalPermissionPanel';
import { ChangeStatus, DraftNotice, EarlierChanges } from './ChangeStatus';
import { useCoreClient } from './core-client';
import { storageChoice, useHandoff } from './drafts';
import { useSentChanges } from './sent-change';

type ConversationTarget = ConversationTargetCatalog['targets'][number];

/** The opener remains reachable when the dialog closes, even with the Thread list collapsed. */
export function StartWorkNotices({
  workspaceId,
  kind,
}: {
  workspaceId: string;
  kind?: 'task' | 'goal';
}) {
  const changes = useSentChanges(useCoreClient());
  const task = firstMessageSources(workspaceId, true);
  const goal = newGoalHome(workspaceId);
  return (
    <EarlierChanges
      changes={changes}
      home={(state) =>
        (kind !== 'task' && state.home === goal) || (kind !== 'goal' && task.includes(state.key))
      }
      allowCheck={false}
    />
  );
}

/**
 * Phone sheet and desktop dialog shared by New Task and New Goal.
 *
 * Necessity: the list buttons have to open one focused form.
 * Ablation: a route for each form leaves the Goals list only after navigation.
 */
function StartDialog({
  triggerLabel,
  title,
  open,
  onOpenChange,
  children,
}: {
  /** The list button that opens the form; omit when the caller opens it (a menu item). */
  triggerLabel?: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Modal
      isOpen={open}
      onOpenChange={onOpenChange}
      isDismissable={false}
      trigger={
        triggerLabel ? (
          <Button variant="secondary" className="mx-3 my-1">
            {triggerLabel}
          </Button>
        ) : undefined
      }
    >
      <Dialog title={title} closeLabel={`Close ${title}`}>
        {children}
      </Dialog>
    </Modal>
  );
}

function sandboxLabel(item: SelectedEnvironment, items: readonly SelectedEnvironment[]): string {
  if (!('sourceLabel' in item)) return item.storageRef;
  const duplicated = items.filter(
    (candidate) => 'sourceLabel' in candidate && candidate.sourceLabel === item.sourceLabel
  ).length;
  return duplicated > 1 ? `${item.sourceLabel} · ${item.storageRef.slice(-8)}` : item.sourceLabel;
}

/**
 * Open state owned by the caller, for a dialog opened from a menu item. The caller keys the
 * dialog by Workspace, so a Workspace change remounts it instead of rebinding it.
 */
export interface StartDialogOpener {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** New Task from the Tasks list. The receiving thread, not the draft id, is opened. */
export function NewTaskDialog({
  workspaceId,
  workspaceLabel,
  opener,
}: {
  workspaceId: string;
  workspaceLabel: string;
  opener?: StartDialogOpener;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = opener ? opener.open : ownOpen;
  const setOpen = opener ? opener.onOpenChange : setOwnOpen;
  const {
    state,
    changes,
    draft,
    start: submit,
    sources,
  } = useFirstMessage(workspaceId, { task: true, open, close: () => setOpen(false) });
  const draftLocked = draft.locked || !!state?.opening;
  const targets = useConversationTargets(workspaceId);
  const environments = useComposerWorkerEnvironments(workspaceId, null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fields = useStore(draft.store);
  const { input: brief, files = [], targetLabel: pickedLabel } = fields;
  const catalog = targets.isSuccess ? targets.data.targets : [];
  const newTaskTarget = catalog.find((target) => target.kind === 'new-task-worker');
  const fallback = newTaskTarget?.availability === 'available' ? newTaskTarget : undefined;
  const {
    target: matchedTarget,
    picked,
    selection,
    recipients,
    sandboxes,
    models,
    effortLevels,
    missing,
    problem,
  } = draft.choices(catalog, fallback, environments.items);
  const { logicalModelId, reasoningEffort: effort, workerStorageChoice } = selection;
  const sandboxKey = workerStorageChoice?.storageRef ?? 'fresh';
  const selected = matchedTarget?.availability === 'available' ? matchedTarget : undefined;
  const unavailableNotice =
    !selected && !draft.pending && targets.isSuccess
      ? picked
        ? matchedTarget
          ? matchedTarget.unavailableReason
            ? `${matchedTarget.label} is unavailable: ${matchedTarget.unavailableReason} Choose another Worker to continue.`
            : `${matchedTarget.label} is unavailable right now. Choose another Worker to continue.`
          : `${pickedLabel || 'The chosen Worker'} is no longer available. Choose another Worker to continue.`
        : newTaskTarget?.availability === 'unavailable' && newTaskTarget.unavailableReason
          ? newTaskTarget.unavailableReason
          : null
      : null;
  const handoff = useHandoff(draft, workspaceId, selection);
  const blocked =
    draftLocked || !!problem || (!draft.takenBack && !selected) || (!brief.trim() && !files.length);
  function start() {
    if (!blocked) handoff.press(!!selected?.requiresFileHandoffConfirmation, submit);
  }
  function chooseTarget(target: ConversationTarget) {
    draft.edit({
      targetRef: target.targetRef,
      logicalModelId: target.defaultLogicalModelId ?? undefined,
      targetLabel: target.kind === 'new-task-worker' ? 'New Task worker' : target.label,
      reasoningEffort: undefined,
    });
  }
  const workers = recipients.filter(
    (target) => target.kind === 'warm-worker' || target.kind === 'running-worker'
  );

  // Read shared Sandboxes each time the dialog opens, also when a menu opens it already open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per open
  useEffect(() => {
    if (open) environments.onBrowse();
  }, [open]);

  const sandboxItems = [
    { id: 'fresh', label: 'Fresh' },
    ...sandboxes.map((item) => ({
      id: item.storageRef,
      label: sandboxLabel(item, sandboxes),
    })),
  ];

  return (
    <>
      <StartDialog
        triggerLabel={opener ? undefined : 'New Task'}
        title="New Task"
        open={open}
        onOpenChange={setOpen}
      >
        <TextAreaField
          label="Brief"
          value={brief}
          onChange={(input) => draft.edit({ input })}
          isReadOnly={draftLocked}
        />
        <Picker
          label="Model"
          items={models}
          selectedKey={logicalModelId || null}
          onSelectionChange={(key) =>
            draft.edit({
              logicalModelId: key == null ? '' : String(key),
              reasoningEffort: undefined,
            })
          }
          isDisabled={!selected || draftLocked}
        />
        {effortLevels.length ? (
          <Picker
            label="Thinking"
            items={effortLevels.map((level) => ({ id: level, label: effortLabel(level) }))}
            selectedKey={effort || null}
            onSelectionChange={(key) =>
              draft.edit({
                reasoningEffort: key == null ? undefined : (String(key) as ReasoningEffort),
              })
            }
            isDisabled={draftLocked}
          />
        ) : null}
        {effort && !effortLevels.includes(effort) ? (
          <div>
            <p>{retainedEffort(effort)}</p>
            <ActionButton
              isQuiet
              isDisabled={draftLocked}
              onPress={() => draft.edit({ reasoningEffort: undefined })}
            >
              Remove thinking level
            </ActionButton>
          </div>
        ) : null}
        <Picker
          label="Sandbox"
          items={sandboxItems}
          selectedKey={sandboxKey}
          onSelectionChange={(key) => {
            const environment = environments.items.find((item) => item.storageRef === key);
            if (key === 'fresh' || environment)
              draft.edit({ environment, workerStorageChoice: storageChoice(environment) });
          }}
          isDisabled={draftLocked}
        />
        {workerStorageChoice ? (
          <p>
            A shared Sandbox keeps its files for later work in this Workspace. That includes working
            files, native session data, and secrets placed in the Sandbox.
          </p>
        ) : null}
        <input
          ref={fileInput}
          type="file"
          multiple
          className="sr-only"
          aria-label="Task files"
          disabled={draftLocked}
          onChange={(event) => {
            draft.edit({ files: Array.from(event.target.files ?? []) });
            event.target.value = '';
          }}
        />
        <ActionButton isQuiet isDisabled={draftLocked} onPress={() => fileInput.current?.click()}>
          Attach files
        </ActionButton>
        {files.length ? (
          <p className="break-words">{files.map((file) => file.name).join(', ')}</p>
        ) : null}
        {draft.pending && workers.some((worker) => worker.targetRef === selection.targetRef) && (
          <p>Recipient: {selection.targetLabel}</p>
        )}
        <details>
          <summary className="cursor-pointer text-sm font-bold">Someone already available</summary>
          <div className="mt-2 flex flex-col gap-1">
            {fallback ? (
              <ToggleButton
                isQuiet
                isSelected={selection.targetRef === fallback.targetRef}
                isDisabled={draftLocked}
                onPress={() => chooseTarget(fallback)}
              >
                New Task worker
              </ToggleButton>
            ) : null}
            {workers.map((worker) => (
              <ToggleButton
                key={worker.targetRef}
                isQuiet
                isSelected={selection.targetRef === worker.targetRef}
                isDisabled={draftLocked || worker.availability !== 'available'}
                onPress={() => chooseTarget(worker)}
              >
                {worker.label}
              </ToggleButton>
            ))}
          </div>
        </details>
        {unavailableNotice ? <InlineAlert variant="notice" message={unavailableNotice} /> : null}
        {!unavailableNotice && problem && (
          <InlineAlert
            message={problem}
            onRetry={missing === 'Sandbox' ? environments.onBrowse : () => void targets.refetch()}
          />
        )}
        <DraftNotice draft={draft} />
        <SendFailure
          sources={sources}
          changes={changes}
          state={state}
          openingError="The task started, but OpenKit couldn't open it. Try again."
        />
        <DialogFooter>
          <Button onPress={start} isDisabled={blocked || handoff.open}>
            {draft.takenBack ? 'Send the same again' : 'Start Task'}
          </Button>
        </DialogFooter>
      </StartDialog>
      <FileHandoffDialog
        open={open && handoff.open}
        dismiss={handoff.dismiss}
        confirm={start}
        workspaceLabel={workspaceLabel}
        input={brief}
        files={files}
      />
    </>
  );
}

/** New Goal from the Goals list. Creation does not require an existing Goal route. */
export function NewGoalDialog({
  workspaceId,
  opener,
}: {
  workspaceId: string;
  opener?: StartDialogOpener;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = opener ? opener.open : ownOpen;
  const setOpen = opener ? opener.onOpenChange : setOwnOpen;
  const create = useCreateGoal(workspaceId, { open, close: () => setOpen(false) });
  const {
    draft: { intent },
    setIntent,
  } = create;
  const pending = create.isPending;
  const [boundWorkspace, setBoundWorkspace] = useState(workspaceId);
  if (boundWorkspace !== workspaceId) {
    setBoundWorkspace(workspaceId);
    setOwnOpen(false);
  }

  const workspaceAgents = useGoalWorkspaceAgents(workspaceId, open);
  useEffect(() => {
    setUnsentDraft(intent.trim().length > 0);
    return () => setUnsentDraft(false);
  }, [intent]);

  return (
    <StartDialog
      triggerLabel={opener ? undefined : 'New Goal'}
      title="New Goal"
      open={open}
      onOpenChange={setOpen}
    >
      <TextAreaField label="Goal intent" isDisabled={pending} value={intent} onChange={setIntent} />
      <GoalCreatePermissionPicker
        value={create.draft.permission}
        agents={workspaceAgents.agents}
        agentsLoading={workspaceAgents.isLoading}
        agentsError={workspaceAgents.isError}
        onRetryAgents={workspaceAgents.refetch}
        disabled={pending}
        onChange={create.setPermission}
      />
      <ChangeStatus changes={create.changes} state={create.state} />
      <DialogFooter>
        <Button onPress={create.mutate} isDisabled={pending || !create.canCreate}>
          Create Goal
        </Button>
      </DialogFooter>
    </StartDialog>
  );
}
