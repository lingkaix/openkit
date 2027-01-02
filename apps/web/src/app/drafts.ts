import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import { REASONING_EFFORT_LEVELS } from '@openkit/protocol';
import { useState } from 'react';
import { createStore } from 'zustand';
import type {
  ComposerDraft,
  ComposerWorkerEnvironmentOption,
  SelectedEnvironment,
} from '../primitives/Composer';
import { setChangeWarning } from '../pwa/unsent-draft';
import {
  composerDraftKey,
  discardedDraftUndo,
  restoreDiscardedDraft,
} from '../screens/chat/timeline/draft-undo';
import type { ChangeSnapshot } from './sent-change';

type Fields = ComposerDraft & {
  targetLabel?: string;
  modelLabel?: string;
  environment?: ComposerWorkerEnvironmentOption;
};
const empty = (): Fields => ({ input: '', targetRef: '', artifactRefs: [] });
let version = 0;

export function firstDraftKey(workspaceId: string, task: boolean) {
  return composerDraftKey(workspaceId, task ? 'new-task' : 'starter');
}

export function storageChoice(
  item?: Pick<ComposerWorkerEnvironmentOption, 'storageRef' | 'expectedRevision'> | null
): ComposerDraft['workerStorageChoice'] {
  if (item)
    return {
      kind: 'selected',
      purpose: 'work',
      storageRef: item.storageRef,
      expectedRevision: item.expectedRevision,
    };
}

/** An edit, including typing the same text again, starts another version. A press only pins defaults. */
export class Draft {
  readonly store;
  readonly requests = new Set<string>();
  pending?: { state: ChangeSnapshot; hidden?: number };
  get locked() {
    return !!this.pending && !this.pending.hidden;
  }
  get takenBack() {
    return this.pending?.hidden ? this.pending.state : undefined;
  }
  version = ++version;
  threadId?: string;
  private pickedTarget = false;
  private pickedModel = false;
  private pickedEffort = false;
  undo?: ReturnType<typeof discardedDraftUndo<Fields>>;
  consent?: string;
  constructor(initial?: Partial<ComposerDraft>) {
    this.store = createStore<Fields>(() => ({ ...empty(), ...initial }));
  }
  get value() {
    return this.store.getState();
  }
  get occupied() {
    const { input, files, artifactRefs, workerStorageChoice } = this.value;
    return !!(
      this.pickedTarget ||
      this.pickedModel ||
      this.pickedEffort ||
      this.undo ||
      input ||
      files?.length ||
      artifactRefs.length ||
      workerStorageChoice
    );
  }
  edit(fields: Partial<Fields>) {
    if (this.locked) return;
    // A fast acceptance can precede opening the Thread. Its model moves there, not into a new send here.
    if (!this.occupied) this.threadId = undefined;
    const defaults = this.requests.size ? this.defaults() : {};
    if ('targetRef' in fields) {
      this.pickedTarget = true;
      this.pickedModel &&= fields.logicalModelId === this.value.logicalModelId;
    } else if ('logicalModelId' in fields) this.pickedModel = !!fields.logicalModelId;
    if ('reasoningEffort' in fields) this.pickedEffort = !!fields.reasoningEffort;
    this.advance();
    this.store.setState({ ...defaults, ...fields, fileHandoffConfirmed: undefined });
  }
  /** Drop values supplied by the previous press, not selections made by the person. */
  private defaults() {
    return {
      ...(!this.pickedTarget && { targetRef: '', targetLabel: undefined }),
      ...(!this.pickedModel && { logicalModelId: undefined, modelLabel: undefined }),
      ...(!this.pickedEffort && { reasoningEffort: undefined }),
    };
  }
  private advance() {
    this.version = ++version;
    this.requests.clear();
    this.pending = undefined;
    this.consent = this.undo = undefined;
  }
  discard() {
    if (this.locked) return;
    const { targetRef, logicalModelId } = this.value;
    this.undo = discardedDraftUndo(this.value, Date.now());
    const { expiresAt } = this.undo;
    this.store.setState({ ...empty(), targetRef, logicalModelId }, true);
    setTimeout(() => {
      if (this.undo?.expiresAt === expiresAt) this.arrived(this.version);
    }, expiresAt - Date.now());
  }
  restore() {
    if (this.locked || !this.undo) return;
    const fields = restoreDiscardedDraft(this.undo, Date.now());
    this.undo = undefined;
    this.store.setState(fields ?? empty(), true);
  }
  arrived(sent: number) {
    if (sent !== this.version) return false;
    const { targetRef, logicalModelId } = this.value;
    const next = { ...empty(), targetRef, logicalModelId, ...this.defaults() };
    this.advance();
    this.pickedTarget = this.pickedModel = this.pickedEffort = false;
    this.store.setState(next, true);
    return true;
  }
  /** An open request fixes even omitted choices. Lists can supply options, not replacements. */
  choices(
    targets: ConversationTargetCatalog['targets'],
    fallback: ConversationTargetCatalog['targets'][number] | undefined,
    items: ComposerWorkerEnvironmentOption[] = [],
    lastEffort?: Fields['reasoningEffort']
  ) {
    const fixed = !!this.pending;
    const fields =
      !fixed && this.requests.size ? { ...this.value, ...this.defaults() } : this.value;
    const { workerStorageChoice } = fields;
    const target =
      targets.find((t) => t.targetRef === fields.targetRef) ??
      (fixed || this.pickedTarget ? undefined : fallback);
    const targetRef = target?.targetRef ?? fields.targetRef;
    const targetLabel =
      (fixed && fields.targetLabel) || target?.label || fields.targetLabel || targetRef;
    const offered = target?.logicalModels ?? [];
    const logicalModelId =
      fixed || this.pickedModel || offered.some((m) => m.id === fields.logicalModelId)
        ? fields.logicalModelId
        : (target?.defaultLogicalModelId ?? undefined);
    const model = offered.find((m) => m.id === logicalModelId);
    const modelLabel = (fixed && fields.modelLabel) || model?.label || logicalModelId;
    const models = offered.map(({ id, label }) => ({
      id,
      label: id === logicalModelId ? (modelLabel ?? label) : label,
    }));
    if (logicalModelId && !model)
      models.push({ id: logicalModelId, label: modelLabel ?? logicalModelId });
    const effortLevels = model?.capabilities.includes('reasoning')
      ? REASONING_EFFORT_LEVELS.filter((level) => model.reasoningEffortLevels?.includes(level))
      : [];
    const reasoningEffort =
      fields.reasoningEffort ??
      (!fixed && lastEffort && effortLevels.includes(lastEffort) ? lastEffort : undefined);
    const sandbox = items.find((item) => item.storageRef === workerStorageChoice?.storageRef);
    const environment = fixed ? fields.environment : (sandbox ?? fields.environment);
    const sandboxes: SelectedEnvironment[] = items.map((item) =>
      item === sandbox && environment ? environment : item
    );
    if (!sandbox && workerStorageChoice) sandboxes.push(environment ?? workerStorageChoice);
    const missing = fixed
      ? null
      : this.pickedTarget && !target
        ? 'recipient'
        : this.pickedModel && !model
          ? 'model'
          : workerStorageChoice && !sandbox
            ? 'Sandbox'
            : null;
    return {
      target,
      picked: this.pickedTarget,
      recipients: targets.map((item) =>
        item === target && fixed ? { ...item, label: targetLabel } : item
      ),
      sandboxes,
      selection: {
        environment,
        targetRef,
        targetLabel,
        logicalModelId,
        modelLabel,
        reasoningEffort,
        workerStorageChoice: fixed
          ? workerStorageChoice
          : (storageChoice(sandbox) ?? workerStorageChoice),
      },
      models,
      model,
      effortLevels,
      missing,
      problem: missing
        ? `Your chosen ${missing} could not be checked. Try again, or choose another one.`
        : undefined,
    };
  }
  message(): ComposerDraft {
    const {
      input,
      targetRef,
      artifactRefs,
      files,
      logicalModelId,
      reasoningEffort,
      workerStorageChoice,
      fileHandoffConfirmed,
    } = this.value;
    return {
      input,
      targetRef,
      artifactRefs,
      ...(files?.length && { files }),
      ...(logicalModelId && { logicalModelId }),
      ...(reasoningEffort && { reasoningEffort }),
      ...(workerStorageChoice && { workerStorageChoice }),
      ...(fileHandoffConfirmed && { fileHandoffConfirmed }),
    };
  }
}

/** All openers of the same editor use the same record, even when none is mounted. */
export class Drafts {
  private homes = new Map<string, Draft>();
  at(key: string) {
    const existing = this.homes.get(key);
    if (existing) return existing;
    const draft = new Draft();
    draft.store.subscribe(() => setChangeWarning(draft, draft.occupied));
    this.homes.set(key, draft);
    return draft;
  }
  open(workspaceId: string, threadId: string) {
    const key = composerDraftKey(workspaceId, threadId);
    if (this.homes.get(key)?.occupied) return;
    for (const task of [false, true]) {
      const source = firstDraftKey(workspaceId, task);
      const draft = this.homes.get(source);
      if (draft?.threadId !== threadId) continue;
      this.homes.delete(source);
      draft.threadId = undefined;
      this.homes.set(key, draft);
      return { key, draft };
    }
  }
  clear() {
    for (const draft of this.homes.values()) draft.arrived(draft.version);
    this.homes.clear();
  }
}

/** Both editors ask about the live version, never a saved copy of the proposed message. */
export function useHandoff(
  draft: Draft,
  workspaceId: string,
  choices: ReturnType<Draft['choices']>['selection']
) {
  const [asking, ask] = useState<string>();
  const sent = draft.version;
  const scope = JSON.stringify([
    sent,
    workspaceId,
    choices.targetRef,
    choices.logicalModelId,
    choices.reasoningEffort,
    choices.workerStorageChoice,
  ]);
  const open = asking === scope;
  function press(required: boolean, send: (message: ComposerDraft) => void) {
    if (draft.locked || draft.version !== sent || draft.undo) return;
    if (draft.takenBack) return send(draft.message());
    if (required && draft.consent !== scope) {
      if (!open) return ask(scope);
      draft.consent = scope;
    }
    ask(undefined);
    draft.store.setState({ ...choices, fileHandoffConfirmed: required || undefined });
    send(draft.message());
  }
  return { open, press, dismiss: () => ask(undefined) };
}
