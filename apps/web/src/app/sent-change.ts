import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient, createRequestId } from '@openkit/core-client';
import { workspaceIdForOwner } from '@openkit/protocol';
import { OPERATION_METADATA } from '@openkit/protocol/operations';
import { useEffectEvent, useLayoutEffect, useSyncExternalStore } from 'react';
import { setChangeWarning } from '../pwa/unsent-draft';
import { notSentMessage } from '../screens/account/account-visit';
import { defineAccountState } from '../screens/account/generation';
import { DraftFileError, fileInventory } from '../screens/chat/file-drafts';
import { ChangeForms, type DirectReply, type FormEvents, freeze } from './change-form';
import { operationFailure } from './operation-failure';

type Upload<F extends 'import' | 'commitVersion'> = (
  input: Parameters<CoreClient['artifactFiles'][F]>[0] & { body: Blob }
) => ReturnType<CoreClient['artifactFiles'][F]>;
type Calls = CoreClient['operations'] & {
  'artifact.import': Upload<'import'>;
  'artifact.version-file-commit': Upload<'commitVersion'>;
};
export type Operation = {
  [K in keyof Calls]: (typeof OPERATION_METADATA)[K] extends { mutating: true } ? K : never;
}[keyof Calls];
export const currentList = 'The list is up to date now. Check whether your change is there.';
export const missingItem = 'This item is no longer in the list.';

type SecretFields = NonNullable<Parameters<Calls['vault.user-secret-rotate']>[0]['fields']>;
type MaterialOperation = `vault.${'server-mcp-' | 'user-' | ''}secret-${'create' | 'rotate'}`;
export type Input<K extends Operation> = K extends Operation
  ? Omit<
      Parameters<Calls[K]>[0],
      | 'requestId'
      | 'redeemRequestId'
      | 'initialProviderApiKey'
      | 'apiKey'
      | (K extends 'workspace.invitation-create' ? 'inviteeEmail' : never)
      | (K extends 'workspace.invitation-redeem' ? 'code' | 'link' : never)
      | (K extends 'user.registration-invite' ? 'email' : never)
      | (K extends 'mcp.oauth-approve' ? 'consentToken' : never)
      | (K extends 'channel.confirm' ? 'answer' : never)
      | (K extends 'vault.reference-rebind' ? 'materialBase64' : never)
      | (K extends MaterialOperation ? 'material' | 'fields' : never)
    > &
      (K extends 'conversation.submit'
        ? { files?: File[] }
        : K extends 'channel.confirm'
          ? { answer?: Exclude<Parameters<Calls['channel.confirm']>[0]['answer'], string> }
          : unknown)
  : never;
export type Output<K extends keyof Calls> = Awaited<ReturnType<Calls[K]>>;
type Phase = 'sending' | 'checking' | 'unknown' | 'confirmed' | 'refused';

export interface ChangeSnapshot {
  readonly key: string;
  readonly home?: string;
  readonly notSent?: boolean;
  readonly turnId?: string;
  readonly operation: Operation;
  readonly requestId: string;
  readonly words: string;
  readonly phase: Phase;
  readonly repeatable: boolean;
  readonly requiresKey?: boolean;
  readonly opening?: 'pending' | 'failed';
  readonly checkFailed?: boolean;
  readonly looked?: boolean;
  readonly reason?: string;
  readonly status?: number;
  readonly code?: string;
  readonly stopped?: boolean;
  readonly context?: unknown;
  readonly reference?: string;
  readonly verb?: string;
  readonly revisions?: readonly { key: Output<'config.apply'>['key']; revisionId: string | null }[];
  readonly selection?: { targetRef: string; logicalModelId?: string };
  readonly destination?: Destination;
  readonly link?: Pick<
    Output<'workspace.invitation-create'>['invitation'],
    'invitationId' | 'revision' | 'effectiveStatus' | 'workspaceId'
  >;
  readonly judgement?: Output<'material.range-correct'>['judgement'];
}

interface Destination {
  receivingWorkspaceId: string;
  receivingThreadId: string;
  activity?: Output<'conversation.navigation'>['items'][number]['activity'];
}

type Open = () => Promise<void | Destination>;
export type Preview = (
  input: Input<'config.bundle-apply'>
) => Promise<Output<'config.bundle-apply'>>;
export type ConfigValidate = (
  input: Parameters<Calls['config.validate']>[0]
) => Promise<Output<'config.validate'>>;
type Prepare<K extends Operation> = (
  requestId: string,
  preview: Preview,
  validate: ConfigValidate
) => Promise<Input<K>>;
export type Press<K extends Operation> = {
  fixedId?: K extends 'administration.configuration-apply' | 'app-update.start'
    ? () => Promise<string>
    : never;
  key: string;
  targets?: readonly string[];
  home?: string;
  words: string;
  /** Shown only for a definite refusal with no public reason. */
  refusal?: string;
  operation: K;
  /** View data needed when the person returns to an unfinished action. */
  context?: unknown;
  reference?: string;
  verb?: string;
  /** Structured details only reach the live first attempt. */
  refused?: (error: unknown) => void;
  /** A contradictory receipt cannot settle this request. */
  validate?: (value: Output<K>, requestId: string) => void;
  confirmed?: (value: Output<K>, requestId: string) => void;
  settled?: (state: ChangeSnapshot) => void;
  followUp?: (value: Output<K>) => Open;
} & (
  | { input: Input<K>; prepare?: (id: string) => Promise<void> }
  | { input?: never; prepare: Prepare<K> }
);

export type Secret<K extends Operation> = K extends 'vault.user-secret-rotate'
  ? SecretFields
  : K extends
        | 'workspace.invitation-create'
        | 'workspace.invitation-redeem'
        | 'user.registration-invite'
        | 'mcp.oauth-approve'
        | 'channel.confirm'
        | 'config.apply'
        | 'vault.provider-api-key-set'
        | 'vault.reference-rebind'
        | MaterialOperation
    ? string
    : never;
interface Entry {
  form?: FormEvents;
  left?: boolean;
  candidate?: Input<'administration.configuration-apply'>['candidate'];
  state: ChangeSnapshot;
  refusal?: string;
  keys: readonly string[];
  run?: (
    stillCurrent: () => boolean,
    dispatch: () => void,
    secret?: string | SecretFields
  ) => Promise<unknown>;
  confirmed?: (value: never, requestId: string) => void;
  settled?: (state: ChangeSnapshot) => void;
  followUp?: (value: never) => Open;
  open?: Open;
  assistant: boolean;
  finish?: () => void;
}

export function changeKey(...parts: (string | null | undefined)[]) {
  return JSON.stringify(parts);
}

export function threadActionKey(
  action: 'archive' | 'restore' | 'rename',
  workspaceId: string,
  threadId: string
) {
  return changeKey(action === 'rename' ? action : 'thread.status', workspaceId, threadId);
}

export function threadHome(workspaceId: string, threadId: string) {
  return changeKey('thread', workspaceId, threadId);
}

export function held(state?: ChangeSnapshot) {
  return state?.phase === 'sending' || state?.phase === 'checking' || state?.phase === 'unknown';
}

function repeatable(operation: Operation) {
  const definition = OPERATION_METADATA[operation];
  return 'exactRepeat' in definition && definition.exactRepeat;
}

const deadline = 30_000;

const visits = defineAccountState((signal) => {
  const clients = new WeakMap<CoreClient, SentChanges>();
  return (client: CoreClient) => {
    let owner = clients.get(client);
    if (!owner) {
      owner = new SentChanges(client, signal);
      clients.set(client, owner);
    }
    return owner;
  };
});

export function sentChanges(client: CoreClient) {
  return visits()(client);
}

/** Read the same public snapshots the screens observe, including during dispatch. */
export function readSentChanges(client: CoreClient) {
  return sentChanges(client).read();
}

export function useSentChanges(client: CoreClient) {
  const owner = sentChanges(client);
  useSyncExternalStore(owner.subscribe, owner.read);
  return owner;
}

/** Only a mounted source can open a result. A target may share its hold, never its navigation. */
export function useChangeResult<K extends Operation>(
  changes: SentChanges,
  source: string | undefined,
  operation: K,
  consume: (state: ChangeSnapshot, outcome?: Output<K>) => void
) {
  const receive = useEffectEvent(consume);
  useLayoutEffect(() => {
    if (!source) return;
    return changes.onResult(source, operation, (state, outcome) => receive(state, outcome));
  }, [changes, source, operation]);
}

class SentChanges {
  readonly forms = new ChangeForms({
    readTurn: (input) => this.client.operations['turn.read'](input),
    state: (key) => this.entries.get(key)?.state,
    ended: () => this.ended,
    changed: (key) => {
      if (key && this.entries.get(key)?.state.phase === 'refused') this.entries.delete(key);
      this.publish();
    },
    dispatch: (press, secret, events, direct) => this.dispatch(press, secret, events, direct),
  });
  private results = new Map<string, (state: ChangeSnapshot, outcome?: unknown) => void>();
  private visible = new Map<string, number>();
  private entries = new Map<string, Entry>();
  private commits = new Map<string, number>();
  private listeners = new Set<() => void>();
  private snapshots: readonly ChangeSnapshot[] = [];
  private warning = false;
  private readonly client: CoreClient;
  private readonly signal: AbortSignal;
  constructor(client: CoreClient, signal: AbortSignal) {
    this.client = client;
    this.signal = signal;
    signal.addEventListener(
      'abort',
      () => {
        for (const entry of this.entries.values()) entry.finish?.();
        this.forms.clear();
        this.entries.clear();
        this.results.clear();
        this.visible.clear();
        this.commits.clear();
        this.listeners.clear();
        this.publish();
      },
      { once: true }
    );
  }
  get ended() {
    return this.signal.aborted;
  }
  read = () => this.snapshots;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish() {
    const snapshots = [];
    for (const state of this.forms.awaitingReads()) {
      if (this.entries.get(state.key)?.state.requestId !== state.requestId)
        snapshots.push(Object.freeze(state));
    }
    for (const entry of this.entries.values()) snapshots.push(Object.freeze(entry.state));
    this.snapshots = Object.freeze(snapshots);
    const warning = this.snapshots.some(held);
    if (warning !== this.warning) {
      this.warning = warning;
      setChangeWarning(this, warning);
    }
    for (const listener of this.listeners) listener();
  }
  private current(entry: Entry) {
    return !this.signal.aborted && this.entries.get(entry.state.key) === entry;
  }
  private find(key: string) {
    return (
      Array.from(this.entries.values()).find(
        (entry) => held(entry.state) && entry.keys.includes(key)
      ) ?? Array.from(this.entries.values()).findLast((entry) => entry.keys.includes(key))
    );
  }
  dismiss(key: string) {
    const entry = this.find(key);
    if (!entry || held(entry.state) || entry.state.opening) return;
    this.entries.delete(entry.state.key);
    this.publish();
  }
  get(key: string) {
    return this.find(key)?.state;
  }
  onResult<K extends Operation>(
    source: string,
    operation: K,
    consume: (state: ChangeSnapshot, outcome?: Output<K>) => void
  ) {
    const key = changeKey(source, operation);
    const receive = (state: ChangeSnapshot, outcome?: unknown) =>
      outcome === undefined ? consume(state) : consume(state, outcome as Output<K>);
    this.results.set(key, receive);
    return () => {
      if (this.results.get(key) === receive) this.results.delete(key);
    };
  }

  private deliver(entry: Entry, outcome?: unknown) {
    const { key, operation, phase, opening } = entry.state;
    if (!this.current(entry) || phase !== 'confirmed' || opening) return;
    const receive = this.results.get(changeKey(key, operation));
    // Only these operations may deliver a repeat result to the currently mounted view.
    if (
      operation === 'workspace.create' ||
      operation === 'knowledge.notebook.restore' ||
      operation === 'material.create' ||
      operation === 'administration.configuration-apply' ||
      operation === 'nanohost.fence' ||
      operation === 'provider-subscription.account-use-reset' ||
      operation === 'administration.connector-stage' ||
      operation === 'administration.connector-select' ||
      operation === 'vault.secret-revoke' ||
      operation === 'vault.secret-emergency-revoke' ||
      operation === 'vault.grant-revoke'
    )
      receive?.(entry.state, outcome);
    else receive?.(entry.state);
  }

  represent(state: ChangeSnapshot) {
    const id = state.requestId;
    this.visible.set(id, (this.visible.get(id) ?? 0) + 1);
    this.publish();
    return () => {
      const remaining = (this.visible.get(id) ?? 0) - 1;
      if (remaining > 0) this.visible.set(id, remaining);
      else this.visible.delete(id);
      this.publish();
    };
  }
  unshown(home: string) {
    return this.snapshots.filter(
      (state) =>
        state.home === home &&
        (held(state) || !!this.forms.retryRead(state)) &&
        !this.visible.has(state.requestId)
    );
  }
  commitCount(key: string) {
    return this.commits.get(key) ?? 0;
  }

  newNotebookPath() {
    return `notes/${createRequestId()}.md`;
  }

  // These questions can record usage, but cannot change a notebook.
  retrieveKnowledge(input: Parameters<Calls['knowledge.retrieval']>[0]) {
    return this.client.operations['knowledge.retrieval'](input);
  }

  prepareKnowledge(input: Parameters<Calls['knowledge.context.prepare']>[0]) {
    return this.client.operations['knowledge.context.prepare'](input);
  }

  // A read-only Action reports its identity to Usage before the result is available.
  readAction(
    input: Omit<Parameters<Calls['action.read']>[0], 'requestId'>,
    onStart: (id: string) => void
  ) {
    const requestId = createRequestId();
    onStart(requestId);
    return this.client.operations['action.read']({ ...input, requestId });
  }

  send<K extends Operation>(press: Press<K>, secret?: Secret<K>) {
    return this.dispatch(press, secret);
  }

  private async dispatch<K extends Operation>(
    press: Press<K>,
    secret?: Secret<K>,
    form?: FormEvents,
    direct?: DirectReply<K>
  ): Promise<ChangeSnapshot | undefined> {
    const { key, operation, words, targets = [], confirmed, settled, followUp } = press;
    const keys = [key, ...targets];
    if (
      this.signal.aborted ||
      keys.some((k) => {
        const s = this.get(k);
        return held(s) || s?.opening;
      })
    )
      return;
    const requestId = press.fixedId ? '' : createRequestId();
    const requiresKey = operation === 'config.apply' && secret !== undefined;
    const sensitive =
      operation === 'composer.transcribe' ||
      secret !== undefined ||
      operation === 'vault.provider-api-key-set';
    const entry: Entry = {
      form,
      keys,
      refusal: press.refusal,
      confirmed: sensitive ? undefined : confirmed,
      settled: sensitive ? undefined : settled,
      followUp: sensitive ? undefined : followUp,
      assistant:
        operation === 'conversation.submit' &&
        !!press.input &&
        'targetRef' in press.input &&
        press.input.targetRef === 'internal-role:assistant',
      state: {
        key,
        operation,
        home: press.home,
        turnId:
          operation === 'task.steer' && press.input && 'turnId' in press.input
            ? press.input.turnId
            : undefined,
        words,
        requestId,
        phase: 'sending',
        repeatable: (!sensitive || requiresKey) && repeatable(operation),
        requiresKey,
        reference: press.reference,
        verb: press.verb,
        selection:
          operation === 'conversation.submit' && press.input && 'targetRef' in press.input
            ? Object.freeze({
                targetRef: press.input.targetRef,
                logicalModelId: press.input.logicalModelId,
              })
            : undefined,
        context: operation === 'composer.transcribe' ? undefined : freeze(press.context),
      },
    };
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.publish();
    // A private value belongs only to the live call. Never put it or the
    // caller's handlers in an entry that survives the call.
    const run = this.command(
      entry,
      operation,
      press.input,
      press.prepare,
      press.fixedId,
      sensitive && operation !== 'workspace.invitation-redeem' ? undefined : press.validate
    );
    if (entry.state.repeatable) entry.run = run;
    return this.attempt(
      entry,
      run,
      false,
      secret,
      direct
        ? (result, id) => {
            if (!direct.signal.aborted) direct.confirmed?.(result, id);
          }
        : sensitive
          ? confirmed
          : undefined,
      direct
        ? (error) => {
            if (!direct.signal.aborted) direct.refused?.(error);
          }
        : press.refused
    );
  }

  private command<K extends Operation>(
    entry: Entry,
    operation: K,
    value: Input<K> | undefined,
    prepare: Press<K>['prepare'],
    fixedId: Press<K>['fixedId'],
    validate: Press<K>['validate']
  ): NonNullable<Entry['run']> {
    let input = operation === 'composer.transcribe' ? value : freeze(value);
    const schema = OPERATION_DEFINITIONS[operation].inputSchema;
    const bodyId = 'shape' in schema && 'requestId' in schema.shape;
    const execute: NonNullable<Entry['run']> = async (current, dispatch, secret) => {
      if (fixedId) {
        const id = await fixedId();
        if (!current()) return;
        entry.state = { ...entry.state, requestId: id };
        fixedId = undefined;
        this.publish();
      }
      const { requestId } = entry.state;
      if (prepare) {
        const prepared = await prepare(
          requestId,
          (bundle) => {
            if (!current()) throw new Error('Preparation ended.');
            return this.client.operations['config.bundle-apply']({
              ...bundle,
              requestId,
              dryRun: true,
            });
          },
          (input) => {
            if (!current()) throw new Error('Preparation ended.');
            return this.client.operations['config.validate'](input);
          }
        );
        if (prepared) input = freeze(prepared);
        prepare = undefined;
      }
      if (!current() || !input) return;
      if (operation === 'administration.configuration-apply')
        entry.candidate = (input as Input<'administration.configuration-apply'>).candidate;
      if (operation === 'conversation.submit' && 'files' in input) {
        const { files = [], ...rest } = input as unknown as Input<'conversation.submit'>;
        const fileInputs = await fileInventory(files);
        if (!current()) return;
        const body = {
          ...rest,
          artifactRefs: rest.artifactRefs ?? [],
          requestId,
          ...(fileInputs.length ? { fileInputs } : {}),
        };
        dispatch();
        try {
          return await this.client.operations['conversation.submit'](body);
        } catch (error) {
          if (
            !current() ||
            !files.length ||
            !(error instanceof ApiCallError) ||
            error.code !== 'file_input_bytes_required'
          )
            throw error;
          return this.client.conversationFiles.submit(body, files);
        }
      }
      dispatch();
      if (operation === 'artifact.import') {
        const { body, ...metadata } = input as Input<'artifact.import'>;
        return this.client.artifactFiles.import({ ...metadata, requestId }, body);
      }
      if (operation === 'artifact.version-file-commit') {
        const { body, ...metadata } = input as Input<'artifact.version-file-commit'>;
        return this.client.artifactFiles.commitVersion({ ...metadata, requestId }, body);
      }
      const invoke = this.client.operations[operation as keyof CoreClient['operations']] as (
        body: unknown,
        options?: { requestId: string }
      ) => Promise<unknown>;
      if (operation === 'provider-subscription.account-use-reset')
        return invoke({ ...input, redeemRequestId: requestId }, { requestId });
      if (operation === 'workspace.invitation-create' && secret !== undefined)
        return invoke({ ...input, inviteeEmail: secret, requestId });
      if (operation === 'workspace.invitation-redeem')
        return bodyId
          ? invoke({ ...input, code: secret, requestId })
          : invoke({ ...input, code: secret }, { requestId });
      if (operation === 'user.registration-invite')
        return bodyId
          ? invoke({ ...input, email: secret, requestId })
          : invoke({ ...input, email: secret }, { requestId });
      if (operation === 'mcp.oauth-approve')
        return invoke({ ...input, consentToken: secret }, { requestId });
      if (operation === 'channel.confirm' && secret !== undefined)
        return invoke({ ...input, answer: secret }, { requestId });
      if (operation === 'vault.reference-rebind')
        return invoke({ ...input, materialBase64: secret }, { requestId });
      if (operation === 'vault.provider-api-key-set')
        return invoke({ ...input, apiKey: secret }, { requestId });
      if (operation === 'config.apply' && secret !== undefined)
        return invoke({ ...input, requestId, initialProviderApiKey: secret });
      const body =
        secret === undefined
          ? input
          : typeof secret === 'string'
            ? { ...input, material: secret }
            : { ...input, fields: secret };
      return bodyId ? invoke({ ...body, requestId }) : invoke(body, { requestId });
    };
    if (!validate) return execute;
    return async (...args) => {
      const result = await execute(...args);
      if (!this.ended && (this.current(entry) || entry.left))
        validate(result as Output<K>, entry.state.requestId);
      return result;
    };
  }

  /** Automatic marks are always limited to the specific displayed items. */
  markDisplayed(workspaceId: string, threadId: string, itemIds: string[]) {
    if (this.signal.aborted || !itemIds.length) return Promise.resolve();
    return this.client.operations['thread.mark-read']({ workspaceId, threadId, itemIds });
  }

  repeat(key: string, freshKey?: string) {
    const entry = this.find(key);
    if (!entry?.run || entry.state.phase !== 'unknown') return;
    if (entry.state.requiresKey ? !freshKey : freshKey !== undefined) return;
    return this.attempt(entry, entry.run, false, freshKey);
  }
  look(key: string, refresh: () => unknown) {
    const entry = this.find(key);
    if (!entry || entry.state.phase !== 'unknown') return;
    return this.attempt(
      entry,
      async () => {
        const result = await refresh();
        if (result && typeof result === 'object' && 'isError' in result && result.isError)
          throw 'error' in result ? result.error : new Error();
      },
      true
    );
  }
  leave(state: ChangeSnapshot) {
    if (state.phase !== 'unknown' || this.entries.get(state.key)?.state !== state) return false;
    const entry = this.entries.get(state.key)!;
    entry.form?.leave();
    entry.left = true;
    entry.run = entry.confirmed = entry.followUp = entry.settled = undefined;
    this.entries.delete(state.key);
    this.publish();
    return true;
  }

  configurationReceipt(key: string, receipt: Output<'administration.configuration-apply'>) {
    const entry = this.find(key);
    const candidate = entry?.candidate;
    if (
      entry?.state.operation === 'administration.configuration-apply' &&
      candidate &&
      candidate.artifactId === receipt.candidate.artifactId &&
      candidate.artifactVersion === receipt.candidate.artifactVersion &&
      candidate.contentDigest === receipt.candidate.contentDigest
    )
      this.terminal(entry, receipt.persisted ? 'confirmed' : 'refused', receipt);
  }

  /** Preparation alone leaves a lost start unresolved. */
  updateReceipt(key: string, receipt: Output<'app-update.status'>) {
    const entry = this.find(key);
    if (
      entry?.state.operation === 'app-update.start' &&
      entry.state.requestId === receipt.requestId &&
      (receipt.outcome === 'running' || receipt.outcome === 'succeeded')
    )
      this.terminal(entry, 'confirmed', receipt);
  }

  /** Only the receipt for this exact command can pre-empt its current attempt. */
  receipt(
    key: string,
    requestId: string,
    delivery: 'unknown' | 'sending' | 'accepted' | 'not-delivered',
    turnId: string,
    reason?: string
  ) {
    const entry = this.entries.get(key);
    if (
      entry?.state.operation !== 'task.steer' ||
      entry.state.turnId !== turnId ||
      !held(entry.state) ||
      entry.state.requestId !== requestId
    )
      return;
    if (delivery === 'sending' || delivery === 'unknown') {
      if (!entry.state.repeatable) return;
      entry.run = undefined;
      entry.state = { ...entry.state, repeatable: false };
      this.publish();
    } else if (delivery === 'not-delivered') this.terminal(entry, 'refused', undefined, reason);
    else this.terminal(entry, 'confirmed');
  }

  private terminal(entry: Entry, phase: 'confirmed' | 'refused', value?: unknown, reason?: string) {
    if (!this.current(entry) || !held(entry.state)) return;
    const { confirmed, settled, followUp } = entry;
    entry.candidate = undefined;
    entry.run = entry.confirmed = entry.settled = entry.followUp = undefined;
    entry.state = {
      ...entry.state,
      phase,
      reason: phase === 'refused' ? (reason ?? entry.refusal) : undefined,
      checkFailed: false,
      repeatable: false,
      context: phase === 'confirmed' ? undefined : entry.state.context,
    };
    if (
      phase === 'confirmed' &&
      (entry.state.operation === 'artifact.version-commit' ||
        entry.state.operation === 'artifact.version-file-commit')
    )
      entry.state = {
        ...entry.state,
        reference: String((value as Output<'artifact.version-commit'>).artifact.version),
      };
    if (
      phase === 'confirmed' &&
      entry.state.operation === 'workspace.invitation-create' &&
      entry.state.home === 'invitation-links'
    ) {
      const { invitationId, revision, effectiveStatus, workspaceId } = (
        value as Output<'workspace.invitation-create'>
      ).invitation;
      entry.state = {
        ...entry.state,
        link: Object.freeze({ invitationId, revision, effectiveStatus, workspaceId }),
      };
    }
    if (phase === 'confirmed' && entry.state.operation === 'evaluation.candidate-set-create')
      entry.state = {
        ...entry.state,
        reference: (value as Output<'evaluation.candidate-set-create'>).candidateSetId,
      };
    if (phase === 'confirmed' && entry.state.operation === 'artifact.folder-extract')
      entry.state = {
        ...entry.state,
        reference: (value as Output<'artifact.folder-extract'>).status,
      };
    if (phase === 'confirmed' && entry.state.operation === 'evaluation.judgement-add')
      entry.state = {
        ...entry.state,
        judgement: (value as Output<'evaluation.judgement-add'>).judgement,
      };
    if (phase === 'confirmed' && entry.state.operation === 'material.range-correct')
      entry.state = {
        ...entry.state,
        judgement: (value as Output<'material.range-correct'>).judgement,
      };
    if (phase === 'confirmed') entry.form?.confirmed(value, false);
    else entry.form?.refused(entry.state);
    entry.form = undefined;
    if (phase === 'confirmed' && entry.state.operation === 'thread.create' && value) {
      const thread = value as Output<'thread.create'>;
      entry.state = {
        ...entry.state,
        destination: {
          receivingWorkspaceId: workspaceIdForOwner(thread.owner),
          receivingThreadId: thread.id,
        },
      };
    }
    if (phase === 'confirmed' && entry.state.operation === 'conversation.submit' && value) {
      const { receivingWorkspaceId, receivingThreadId } = value as Output<'conversation.submit'>;
      entry.state = { ...entry.state, destination: { receivingWorkspaceId, receivingThreadId } };
    }
    if (
      phase === 'confirmed' &&
      (entry.state.operation === 'config.apply' ||
        entry.state.operation === 'config.bundle-apply' ||
        entry.state.operation === 'vault.provider-api-key-set')
    ) {
      const applied =
        entry.state.operation === 'config.apply'
          ? [value as Output<'config.apply'>]
          : entry.state.operation === 'config.bundle-apply'
            ? (value as Output<'config.bundle-apply'>).results
            : [];
      entry.state = {
        ...entry.state,
        revisions: freeze(applied.map(({ key, revisionId }) => ({ key, revisionId }))),
      };
      for (const key of new Set(entry.keys)) this.commits.set(key, this.commitCount(key) + 1);
    }
    if (phase === 'confirmed') entry.open = followUp?.(value as never);
    if (entry.open) void this.open(entry.state.key);
    else this.publish();
    if (this.current(entry)) settled?.(entry.state);
    if (this.current(entry) && phase === 'confirmed')
      confirmed?.(value as never, entry.state.requestId);
    if (!entry.open) {
      entry.finish?.();
      this.deliver(entry, value);
    }
  }

  async open(key: string) {
    const entry = this.entries.get(key);
    if (!entry?.open || entry.state.opening === 'pending') return;
    entry.state = { ...entry.state, opening: 'pending' };
    this.publish();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const token = entry.state;
    const current = () => this.current(entry) && entry.state === token;
    try {
      const destination = await Promise.race([
        entry.open(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(reject, deadline);
        }),
      ]);
      if (!current()) return;
      entry.open = undefined;
      entry.state = {
        ...entry.state,
        opening: undefined,
        destination: destination ?? entry.state.destination,
      };
    } catch {
      if (!current()) return;
      entry.state = { ...entry.state, opening: 'failed' };
    } finally {
      clearTimeout(timer);
      if (this.current(entry)) this.publish();
      entry.finish?.();
      if (!entry.open) this.deliver(entry);
    }
  }

  private attempt(
    entry: Entry,
    run: NonNullable<Entry['run']>,
    reading = false,
    secret?: string | SecretFields,
    liveConfirmed?: Entry['confirmed'],
    liveRefused?: (error: unknown) => void
  ) {
    const checking = entry.state.phase === 'unknown';
    if (checking) {
      entry.state = {
        ...entry.state,
        phase: 'checking',
        checkFailed: false,
        reason: undefined,
        ...(!reading && entry.state.requiresKey ? { code: undefined } : {}),
      };
      this.publish();
    }
    let sent = false;
    return new Promise<ChangeSnapshot>((resolve) => {
      const current = () => this.current(entry) && entry.finish === finish;
      const finish = () => {
        clearTimeout(timer);
        if (entry.finish === finish) entry.finish = undefined;
        resolve(entry.state);
      };
      const uncertain = (reason?: string, failed = checking) => {
        entry.form?.lost();
        entry.state = {
          ...entry.state,
          phase: 'unknown',
          checkFailed: failed,
          looked: reading && !failed,
          reason,
        };
        if (!reading) entry.settled?.(entry.state);
        this.publish();
        finish();
      };
      const timer = setTimeout(() => {
        if (!current() || !held(entry.state)) return;
        if (checking || sent) uncertain();
        else this.terminal(entry, 'refused', undefined, 'Preparation took too long. Try again.');
      }, deadline);
      entry.finish = finish;
      void run(
        current,
        () => {
          sent = true;
        },
        secret
      ).then(
        (value) => {
          if (reading) {
            if (current()) uncertain(undefined, false);
          } else if (sent) {
            if (entry.state.operation === 'administration.configuration-apply') {
              if (!this.current(entry) || !held(entry.state)) return;
              this.configurationReceipt(
                entry.state.key,
                value as Output<'administration.configuration-apply'>
              );
              if (current() && held(entry.state)) uncertain();
              return;
            }
            if (
              (entry.state.operation === 'provider-subscription.account-use-reset' ||
                entry.state.operation === 'worker-environment.purge') &&
              (
                value as Output<
                  'provider-subscription.account-use-reset' | 'worker-environment.purge'
                >
              ).outcome === 'unknown'
            ) {
              if (current()) uncertain();
              return;
            }
            if (entry.left && !this.ended) {
              entry.form?.confirmed(value, true);
              entry.form = undefined;
              return;
            }
            const notify = current() && held(entry.state);
            this.terminal(entry, 'confirmed', value);
            if (notify && this.current(entry))
              liveConfirmed?.(value as never, entry.state.requestId);
          }
        },
        (error) => {
          if (!this.current(entry) || !held(entry.state)) return;
          const outcome = operationFailure(error, entry.assistant);
          if (outcome.kind === 'stopped') {
            entry.state = { ...entry.state, stopped: true };
            this.terminal(entry, 'refused');
            return;
          }
          if (!current()) return;
          if (!reading && error instanceof ApiCallError)
            entry.state = {
              ...entry.state,
              status: error.status,
              code: error.coreMessage === undefined ? undefined : (error.code ?? undefined),
              notSent: !checking && !!notSentMessage(error),
            };
          const reason = outcome.kind === 'refused' ? (outcome.reason ?? undefined) : undefined;
          if (
            checking &&
            !reading &&
            entry.state.requiresKey &&
            entry.state.code === 'idempotency_key_conflict' &&
            outcome.kind === 'refused'
          ) {
            entry.run = undefined;
            entry.state = { ...entry.state, repeatable: false };
          }
          if (checking) uncertain(reason);
          else if (!sent || outcome.kind === 'refused') {
            this.terminal(
              entry,
              'refused',
              undefined,
              error instanceof DraftFileError ? error.message : reason
            );
            if (this.current(entry)) liveRefused?.(error);
          } else uncertain();
        }
      );
    });
  }
}
