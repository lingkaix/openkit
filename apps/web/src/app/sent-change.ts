import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient, createRequestId } from '@openkit/core-client';
import { workspaceIdForOwner } from '@openkit/protocol';
import { OPERATION_METADATA } from '@openkit/protocol/operations';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffectEvent, useLayoutEffect, useSyncExternalStore } from 'react';
import { setChangeWarning } from '../pwa/unsent-draft';
import { notSentMessage } from '../screens/account/account-visit';
import { defineAccountState } from '../screens/account/generation';
import {
  beginWorkspaceLeave,
  completeWorkspaceLeave,
  forgetWorkspace,
  resumeWorkspaceReads,
} from '../screens/account/leave-scope';
import { DraftFileError, fileInventory } from '../screens/chat/file-drafts';
import {
  ChangeForms,
  type DirectReply,
  type FormPress,
  freeze,
  type ReadSet,
  type Result,
  revisionRefusal,
  type Warning,
} from './change-form';
import { type Draft, Drafts, firstDraftKey } from './drafts';
import { overlap, type Path } from './form-transition';
import { ambiguous, operationFailure, savedError } from './operation-failure';
import { ResultReads } from './result-reads';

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

type NoticePlace = { depth: number; fallback: boolean };

export interface ChangeSnapshot {
  readonly id: number;
  readonly awaitingRead?: boolean;
  readonly canCheck?: boolean;
  readonly denied?: boolean;
  readonly risk?: Warning;
  readonly consequence?: string;
  readonly resurfaced?: boolean;
  /** Present only on a timely result for the waiting source. Never derive this from phase. */
  readonly completionId?: string;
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
  readonly draftVersion?: number;
  readonly address?: { workspaceId: string; threadId: string };
  readonly brief?: boolean;
  readonly reference?: string;
  readonly verb?: string;
  readonly revisions?: readonly { key: Output<'config.apply'>['key']; revisionId: string | null }[];
  readonly destination?: Destination;
  readonly link?: Pick<
    Output<'workspace.invitation-create'>['invitation'],
    'invitationId' | 'revision' | 'effectiveStatus' | 'workspaceId'
  >;
  readonly judgement?: Output<'material.range-correct'>['judgement'];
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
export function needsNotice(state: ChangeSnapshot) {
  return !!(
    held(state) ||
    state.awaitingRead ||
    state.resurfaced ||
    state.consequence ||
    state.opening
  );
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
  result: Result;
  risk?: Warning;
  targets?: readonly string[];
  related?: readonly (readonly unknown[])[];
  home?: string;
  words: string;
  /** Shown only for a definite refusal with no public reason. */
  refusal?: string;
  operation: K;
  draft?: Draft;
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
  followUp?: (value: Output<K>, id: string) => Open;
  /** A second write needs the original live recipient. It cannot be retried as an opening. */
  continuation?: { skipped: string; afterRead?(out: Output<K>): Promise<boolean> };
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

export function sentChanges(client: CoreClient, cache?: QueryClient) {
  const changes = visits()(client);
  if (cache) changes.attach(cache);
  return changes;
}

/** Read the same public snapshots the screens observe, including during dispatch. */
export function readSentChanges(client: CoreClient) {
  return sentChanges(client).read();
}

export function useSentChanges(client: CoreClient, cache?: QueryClient) {
  const owner = sentChanges(client, useQueryClient(cache));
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

type Detail = Omit<ChangeSnapshot, 'phase' | 'repeatable'>;
type Dispatch = {
  recipient?: symbol;
  recipientSignal?: AbortSignal;
  expires: number;
  sent?: number;
  expired?: number;
  refusal?: number;
  unanswered?: number;
  finish?: () => void;
};

interface Entry {
  draft?: Draft;
  detail: Detail;
  keys: readonly string[];
  state: ChangeSnapshot;
  sends: Dispatch[];
  saved?: number;
  hidden?: number;
  dismissed?: number;
  receipt?: boolean;
  checked?: number;
  checking?: number;
  result: ReadSet;
  projection?: Result;
  form?: FormPress;
  related?: Press<Operation>['related'];
  candidate?: Input<'administration.configuration-apply'>['candidate'];
  refusal?: string;
  assistant: boolean;
  run?: (
    current: () => boolean,
    dispatch: () => void,
    secret?: string | SecretFields
  ) => Promise<unknown>;
  confirmed?: (value: never, id: string) => void;
  settled?: (state: ChangeSnapshot) => void;
  followUp?: (value: never, id: string) => Open;
  continuation?: { skipped: string; afterRead?: (out: never) => Promise<boolean> };
  open?: Open;
}

function refused(e: Entry) {
  return e.sends.length > 0 && e.sends.every((s) => s.refusal);
}

function visible(e: Entry) {
  return !e.dismissed && (!e.hidden || !!e.saved);
}

export class SentChanges {
  readonly forms = new ChangeForms(this);
  readonly drafts = new Drafts();
  private entries = new Map<number, Entry>();
  private clock = 0;
  private tick = () => ++this.clock;
  private reads = new ResultReads(
    this.tick,
    () => this.publish(true),
    () => this.client
  );
  private results = new Map<
    string,
    { id: symbol; receive(state: ChangeSnapshot, outcome?: unknown): void }
  >();
  private listeners = new Set<() => void>();
  private snapshots: readonly ChangeSnapshot[] = [];
  private visible = new Map<number, Map<symbol, NoticePlace>>();
  private commits = new Map<string, number>();
  private warning = false;
  readonly client: CoreClient;
  private signal: AbortSignal;
  private cache?: QueryClient;
  constructor(client: CoreClient, signal: AbortSignal) {
    this.client = client;
    this.signal = signal;
    signal.addEventListener(
      'abort',
      () => {
        for (const e of this.entries.values()) for (const s of e.sends) s.finish?.();
        this.reads.clear();
        this.entries.clear();
        this.results.clear();
        this.forms.clear();
        this.drafts.clear();
        this.commits.clear();
        this.visible.clear();
        this.listeners.clear();
        this.publish();
      },
      { once: true }
    );
  }
  get ended() {
    return this.signal.aborted;
  }
  attach(cache: QueryClient) {
    if (this.ended) return;
    this.cache = cache;
    this.reads.attach(cache);
  }
  read = () => this.snapshots;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private derive(e: Entry) {
    const unread = !!e.saved && !this.reads.covers(e.result, e.saved);
    const last = e.sends.at(-1);
    const phase: Phase = e.saved
      ? 'confirmed'
      : refused(e)
        ? 'refused'
        : last?.finish
          ? e.sends.length > 1
            ? 'checking'
            : 'sending'
          : e.checking
            ? 'checking'
            : 'unknown';
    // After the read nothing can display the frozen form again. Drop its
    // submission, including any files, and any peer editor's copy of its text.
    if (e.form && !unread && (e.saved || refused(e))) {
      e.form = undefined;
      if (e.detail.operation.startsWith('knowledge.notebook.'))
        e.detail = { ...e.detail, context: undefined };
    }
    const refusal = refused(e) && revisionRefusal(e.detail.code) ? last?.refusal : undefined;
    const since = unread ? e.saved : refusal;
    const failure = since ? this.reads.failure(e.result, since) : undefined;
    const next: ChangeSnapshot = {
      ...e.detail,
      phase,
      repeatable: !!e.run && !e.saved && !refused(e),
      awaitingRead: unread,
      canCheck: e.result !== 'none',
      resurfaced: !!e.saved && (!!e.hidden || !!e.detail.resurfaced),
      denied: failure?.denied,
      checkFailed: e.saved || refusal ? !!failure : e.detail.checkFailed,
      looked: !!e.checked,
    };
    if (
      !e.state ||
      Object.keys(next).some(
        (k) => next[k as keyof ChangeSnapshot] !== e.state[k as keyof ChangeSnapshot]
      )
    )
      e.state = Object.freeze(next);
    if (e.draft && e.detail.draftVersion === e.draft.version) {
      if (held(e.state)) e.draft.pending = e;
      else if (e.draft.pending === e) e.draft.pending = undefined;
    }
    return e.state;
  }
  publish(readOnly = false) {
    const list = [];
    for (const entry of this.entries.values()) {
      const state = this.derive(entry);
      if (entry.dismissed || (entry.hidden && refused(entry))) this.entries.delete(entry.detail.id);
      else if (visible(entry)) list.push(state);
    }
    if (
      readOnly &&
      list.length === this.snapshots.length &&
      list.every((s, i) => this.snapshots[i] === s)
    )
      return;
    this.snapshots = Object.freeze(list);
    const warning = list.some(held);
    if (warning !== this.warning) {
      this.warning = warning;
      setChangeWarning(this, warning);
    }
    for (const listener of this.listeners) listener();
  }
  private exact(state: ChangeSnapshot) {
    const e = this.entries.get(state.id);
    return e && e.state === state && visible(e) ? e : undefined;
  }
  reservation(key: string) {
    return Array.from(this.entries.values())
      .reverse()
      .find((e) => visible(e) && e.keys.includes(key) && (held(e.state) || e.state.awaitingRead));
  }
  blocking(things: readonly Path[], key: string) {
    for (const e of this.entries.values()) {
      if (
        e.form &&
        visible(e) &&
        e.detail.key !== key &&
        (held(e.state) || e.state.awaitingRead) &&
        overlap(things, e.form.things)
      )
        return e.state;
    }
  }
  get(key: string) {
    const candidates = Array.from(this.entries.values()).filter(
      (e) => visible(e) && e.keys.includes(key)
    );
    return (
      candidates.findLast((e) => held(e.state)) ??
      candidates.findLast((e) => !e.hidden) ??
      candidates.at(-1)
    )?.state;
  }
  openDraft(workspaceId: string, threadId: string) {
    const moved = this.drafts.open(workspaceId, threadId);
    if (!moved) return;
    const { key, draft } = moved;
    for (const entry of this.entries.values()) {
      const address = entry.detail.address;
      if (
        entry.draft !== draft ||
        address?.workspaceId !== workspaceId ||
        address.threadId !== threadId
      )
        continue;
      entry.keys = [key];
      entry.detail = { ...entry.detail, key };
      entry.followUp = undefined;
    }
    this.publish();
  }
  edited(key: string) {
    for (const e of this.entries.values())
      if (e.detail.key === key && e.state.phase === 'refused') e.dismissed = this.tick();
    this.publish();
  }
  dismiss(state: ChangeSnapshot) {
    const e = this.exact(state);
    if (e && !held(e.state) && !e.state.awaitingRead && !e.open) {
      e.dismissed = this.tick();
      this.publish();
    }
  }
  onResult<K extends Operation>(
    source: string,
    operation: K,
    consume: (state: ChangeSnapshot, outcome?: Output<K>) => void
  ) {
    const key = changeKey(source, operation);
    const receive = (state: ChangeSnapshot, outcome?: unknown) =>
      outcome === undefined ? consume(state) : consume(state, outcome as Output<K>);
    const listener = { id: Symbol(), receive };
    this.results.set(key, listener);
    return () => {
      if (this.results.get(key) === listener) this.results.delete(key);
    };
  }

  private deliver(entry: Entry, outcome?: unknown) {
    const { key, operation, phase, opening } = entry.state;
    if (
      this.ended ||
      entry.hidden ||
      phase !== 'confirmed' ||
      opening ||
      !entry.detail.completionId
    )
      return;
    const listener = this.results.get(changeKey(key, operation));
    // A separate open read may finish on the current instance of the same source.
    if (!listener) return;
    const { receive } = listener;
    // Only these operations may deliver a repeat result to the currently mounted view.
    if (
      operation === 'generative-ui.action' ||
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

  // Multiple controls can borrow the same change. An open dialog takes
  // precedence over the controls behind it. A missing row uses the page fallback.
  represent(
    state: ChangeSnapshot,
    place = Symbol(),
    location: NoticePlace = { depth: 0, fallback: false }
  ) {
    const id = state.id;
    const places = this.visible.get(id) ?? new Map<symbol, NoticePlace>();
    places.set(place, location);
    this.visible.set(id, places);
    this.publish();
    return () => {
      places.delete(place);
      if (!places.size) this.visible.delete(id);
      this.publish();
    };
  }
  private foremost(id: number) {
    const places = this.visible.get(id);
    if (!places) return;
    let first: { place: symbol; location: NoticePlace } | undefined;
    for (const [place, location] of places) {
      if (
        !first ||
        location.depth > first.location.depth ||
        (location.depth === first.location.depth && first.location.fallback && !location.fallback)
      )
        first = { place, location };
    }
    return first;
  }
  shownHere(state: ChangeSnapshot, place: symbol) {
    const first = this.foremost(state.id);
    return !first || first.place === place;
  }
  private represented(id: number, depth: number) {
    const location = this.foremost(id)?.location;
    return location && !location.fallback && location.depth >= depth;
  }
  unshown(home: string | ((state: ChangeSnapshot) => boolean), depth = 0) {
    return this.snapshots.filter(
      (s) =>
        needsNotice(s) &&
        !this.represented(s.id, depth) &&
        (typeof home === 'string' ? s.home === home : home(s))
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
        entry.detail = { ...entry.detail, requestId: id };
        fixedId = undefined;
        this.publish();
      }
      const { requestId } = entry.detail;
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
      if (!this.ended && result !== undefined)
        validate(result as Output<K>, entry.detail.requestId);
      return result;
    };
  }

  /** Automatic marks are always limited to the specific displayed items. */
  markDisplayed(workspaceId: string, threadId: string, itemIds: string[]) {
    if (this.signal.aborted || !itemIds.length) return Promise.resolve();
    return this.client.operations['thread.mark-read']({ workspaceId, threadId, itemIds });
  }

  async dispatch<K extends Operation>(
    press: Press<K>,
    secret?: Secret<K>,
    form?: FormPress,
    direct?: DirectReply<K>
  ) {
    const { key, operation, words, targets = [], input, draft } = press;
    const keys = [key, ...targets];
    if (
      this.ended ||
      draft?.locked ||
      keys.some((k) => this.reservation(k) || this.get(k)?.opening)
    )
      return;
    const repeat = draft?.takenBack;
    if (repeat) {
      const entry = this.entries.get(repeat.id);
      if (!entry?.run) return;
      entry.hidden = undefined;
      return this.attempt(entry, entry.run);
    }
    const message =
      operation === 'conversation.submit' ? (input as Input<'conversation.submit'>) : undefined;
    const requiresKey = operation === 'config.apply' && secret !== undefined;
    const sensitive =
      operation === 'composer.transcribe' ||
      secret !== undefined ||
      operation === 'vault.provider-api-key-set';
    const detail: Detail = {
      id: this.tick(),
      key,
      operation,
      words,
      requiresKey,
      requestId: press.fixedId ? '' : createRequestId(),
      risk: press.risk,
      home: press.home,
      reference: press.reference,
      verb: press.verb,
      context: operation === 'composer.transcribe' ? undefined : freeze(press.context),
      draftVersion: draft?.version,
      brief:
        draft &&
        ((!!message && key === firstDraftKey(message.workspaceId, true)) ||
          (operation === 'thread.create' &&
            !!input &&
            'visibility' in input &&
            input.visibility === 'workspace')),
      address: message && { workspaceId: message.workspaceId, threadId: message.threadId },
      turnId: operation === 'task.steer' && input && 'turnId' in input ? input.turnId : undefined,
    };
    const entry: Entry = {
      keys,
      detail,
      form,
      result: this.resolve(press.result),
      projection: press.result,
      related: press.related,
      sends: [],
      draft,
      refusal: press.refusal,
      assistant: message?.targetRef === 'internal-role:assistant',
      state: undefined as unknown as ChangeSnapshot,
      confirmed: sensitive ? undefined : press.confirmed,
      settled: sensitive ? undefined : press.settled,
      followUp: sensitive ? undefined : press.followUp,
      continuation: press.continuation,
    };
    const run = this.command(
      entry,
      operation,
      input,
      press.prepare,
      press.fixedId,
      sensitive && operation !== 'workspace.invitation-redeem' ? undefined : press.validate
    );
    if ((!sensitive || requiresKey) && repeatable(operation)) entry.run = run;
    for (const previous of this.entries.values()) {
      if (
        previous.detail.key === key &&
        !previous.hidden &&
        !previous.state.resurfaced &&
        !previous.state.consequence &&
        !previous.state.awaitingRead
      )
        previous.dismissed = this.tick();
    }
    this.entries.set(detail.id, entry);
    draft?.requests.add(detail.requestId);
    return this.attempt(
      entry,
      run,
      secret,
      direct
        ? (out, id) => {
            if (!direct.signal.aborted) direct.confirmed?.(out, id);
          }
        : sensitive
          ? press.confirmed
          : undefined,
      direct
        ? (error) => {
            if (!direct.signal.aborted) direct.refused?.(error);
          }
        : press.refused,
      direct?.signal
    );
  }

  repeat(state: ChangeSnapshot, freshKey?: string) {
    const e = this.exact(state);
    if (
      !e?.run ||
      state.phase !== 'unknown' ||
      (state.requiresKey ? !freshKey : freshKey !== undefined)
    )
      return;
    return this.attempt(e, e.run, freshKey);
  }
  leave(state: ChangeSnapshot) {
    const e = this.exact(state);
    if (!e || state.phase !== 'unknown') return false;
    e.hidden = this.tick();
    if (!e.draft) e.run = e.confirmed = e.followUp = e.settled = undefined;
    this.publish();
    return true;
  }
  private resolve(result: Result): ReadSet {
    if (typeof result === 'object' && 'current' in result) {
      if (!this.cache) throw new Error('A moving projection needs a query client.');
      return result.current(this.cache);
    }
    return result;
  }

  async readAgain(state: ChangeSnapshot) {
    const e = this.exact(state);
    if (
      !e ||
      e.checking ||
      state.phase === 'sending' ||
      (state.phase === 'confirmed' && !state.awaitingRead) ||
      state.phase === 'checking' ||
      e.result === 'none'
    )
      return;
    if (e.projection) e.result = this.resolve(e.projection);
    if (!e.saved) this.invalidateRelated(e);
    await this.check(e, true);
  }
  private async check(e: Entry, explicit = false) {
    if (this.ended || e.result === 'none') return;
    const ticket = this.tick();
    if (explicit) e.checking = ticket;
    if (explicit) this.publish();
    // A command denial already starts verification in the client, before rejecting its promise.
    // Join that verification only for the refusal. A save always needs a later start.
    const denied = e.detail.status === 401 || e.detail.status === 403;
    const verification = !explicit && denied && !e.saved ? e.sends.at(-1)?.sent : undefined;
    if (verification && this.reads.failure(e.result, verification)) return;
    // A refusal starts a read too. A press while it runs joins it, a later press reads anew.
    const refusal = explicit && refused(e) ? e.sends.at(-1)?.refusal : undefined;
    const pending = refusal && !this.reads.covers(e.result, refusal) ? refusal : undefined;
    const err = await this.reads.run(e.result, e.saved ?? verification ?? pending ?? ticket);
    if (this.ended || e.checking !== ticket) return;
    e.checking = undefined;
    e.checked = ticket;
    if (!e.saved && !refused(e)) {
      const reason = err ? operationFailure(err) : undefined;
      e.detail = {
        ...e.detail,
        checkFailed: !!err,
        reason: reason?.kind === 'refused' ? (reason.reason ?? undefined) : undefined,
      };
    }
    this.publish();
  }
  private afterAnswer(e: Entry, related = e.form?.related) {
    if (e.projection) e.result = this.resolve(e.projection);
    const read = this.check(e);
    this.invalidateRelated(e, related);
    return read;
  }
  private invalidateRelated(e: Entry, related = e.form?.related) {
    if (e.related) this.reads.invalidateRelated(e.result, e.related);
    void Promise.resolve()
      .then(() => !this.ended && related?.())
      .catch(() => {});
  }
  private attempt(
    e: Entry,
    run: NonNullable<Entry['run']>,
    secret?: string | SecretFields,
    direct?: Entry['confirmed'],
    directRefused?: (error: unknown) => void,
    recipientSignal?: AbortSignal
  ) {
    const recipient = this.results.get(changeKey(e.detail.key, e.detail.operation))?.id;
    const s: Dispatch = { recipient, recipientSignal, expires: Date.now() + deadline };
    e.sends.push(s);
    const leaving = e.detail.operation === 'workspace.leave' ? e.detail.reference : undefined;
    if (leaving) beginWorkspaceLeave(leaving);
    return new Promise<ChangeSnapshot>((resolve) => {
      const live = () => !this.ended && !!s.finish && !e.saved && !e.hidden && !refused(e);
      const timeout = setTimeout(() => {
        if (!live()) return;
        s.expired = this.tick();
        if (!s.sent) {
          s.refusal = s.expired;
          e.detail = {
            ...e.detail,
            notSent: true,
            reason: 'Preparation took too long. Try again.',
          };
        }
        this.finish(e, s);
      }, deadline);
      s.finish = () => {
        clearTimeout(timeout);
        s.finish = undefined;
        s.recipientSignal = undefined;
        if (leaving && !this.ended) {
          if (e.detail.code === 'revision_conflict') completeWorkspaceLeave(leaving);
          resumeWorkspaceReads(leaving);
        }
        resolve(e.state);
      };
      this.publish();
      void run(
        live,
        () => {
          s.sent = this.tick();
        },
        secret
      ).then(
        (value) => {
          if (this.ended || !s.sent) return;
          const op = e.detail.operation;
          if (
            (op === 'provider-subscription.account-use-reset' ||
              op === 'worker-environment.purge') &&
            (value as Output<'worker-environment.purge'>).outcome === 'unknown'
          ) {
            s.unanswered = this.tick();
            if (!e.saved) this.finish(e, s);
            return;
          }
          if (op === 'administration.configuration-apply') {
            const response = value as Output<'administration.configuration-apply'>;
            if (!this.matchesCandidate(e, response)) s.unanswered = this.tick();
            else if (!response.persisted) s.refusal = this.tick();
            if (s.unanswered || s.refusal) {
              this.finish(e, s);
              return;
            }
          }
          const notify = live();
          this.save(e, value);
          if (notify && !this.ended) direct?.(value as never, e.detail.requestId);
        },
        (error) => {
          if (this.ended || e.saved || (!s.sent && s.expired)) return;
          const notify = live();
          const { operation } = e.detail;
          const parsed = error instanceof ApiCallError && error.coreMessage !== undefined;
          const code = parsed ? (error.code ?? undefined) : undefined;
          const status = error instanceof ApiCallError ? error.status : undefined;
          const consequence = s.sent && savedError(operation, status, code);
          if (consequence) {
            this.save(e, undefined, consequence);
            return;
          }
          const outcome = operationFailure(error, e.assistant);
          const refusedHere =
            !s.sent || (outcome.kind !== 'unknown' && !ambiguous(operation, status, code));
          if (refusedHere) s.refusal = this.tick();
          else s.unanswered = this.tick();
          if (e.detail.requiresKey && code === 'idempotency_key_conflict' && e.sends.length > 1)
            e.run = undefined;
          if (s === e.sends.at(-1) || refused(e)) {
            e.detail = {
              ...e.detail,
              status,
              code,
              stopped: outcome.kind === 'stopped',
              notSent: !s.sent || !!notSentMessage(error),
              reason:
                error instanceof DraftFileError
                  ? error.message
                  : outcome.kind === 'refused' && refusedHere
                    ? (outcome.reason ?? e.refusal)
                    : undefined,
              checkFailed: e.sends.length > 1,
            };
          }
          this.finish(e, s);
          if (notify && refused(e) && !this.ended) directRefused?.(error);
        }
      );
    });
  }

  private finish(e: Entry, s: Dispatch) {
    const done = s.finish;
    const terminal = refused(e);
    const related = e.form?.related;
    if (terminal) {
      e.run = e.confirmed = e.followUp = e.continuation = undefined;
      if (revisionRefusal(e.detail.code)) e.form?.refused(e.detail.id);
      e.detail = { ...e.detail, reason: e.detail.reason ?? e.refusal };
    }
    s.finish = undefined;
    this.publish();
    if (!e.hidden && s === e.sends.at(-1)) e.settled?.(e.state);
    done?.();
    if (terminal) e.settled = undefined;
    if (s.sent && !e.saved) this.afterAnswer(e, related);
  }

  /** A dispatch can affect its page only while the same recipient still waits for it. */
  private waiting(e: Entry) {
    const attempt = e.sends.at(-1);
    if (!attempt?.finish || this.ended || e.hidden || e.dismissed || Date.now() >= attempt.expires)
      return false;
    // A closed one-time dialog can no longer receive even an on-time answer.
    if (attempt.recipientSignal?.aborted) return false;
    const listener = this.results.get(changeKey(e.detail.key, e.detail.operation));
    // Some result panels mount only after dispatch, keyed by the new entry.
    // A continuation, however, always needs the recipient present at the press.
    if (!attempt.recipient) return !e.continuation;
    return attempt.recipient === listener?.id;
  }

  private async continueAfterRead(
    e: Entry,
    start: (out: never) => Promise<boolean>,
    value: unknown,
    skipped: string
  ) {
    await this.afterAnswer(e);
    if (this.ended) return;
    const started =
      !e.state.awaitingRead && this.waiting(e) && (await start(value as never).catch(() => false));
    if (this.ended) return;
    const live = started && this.waiting(e);
    e.continuation = undefined;
    e.detail = {
      ...e.detail,
      opening: undefined,
      consequence: started ? undefined : skipped,
      completionId: live ? e.detail.requestId : undefined,
      resurfaced: started && !live,
    };
    this.publish();
    if (live) this.deliver(e);
    for (const s of e.sends) s.finish?.();
  }

  private save(e: Entry, value?: unknown, consequence?: string) {
    if (e.saved) {
      // A replay can report further progress, but the original proof still
      // settles this write. Refresh without moving the required read boundary.
      void this.reads.run(e.projection ? this.resolve(e.projection) : e.result, this.tick());
      return;
    }
    const { draftVersion } = e.detail;
    const deliver =
      this.waiting(e) && !consequence && (!e.draft || e.draft.version === draftVersion);
    const step = e.continuation;
    if (e.draft && draftVersion !== undefined) {
      if (e.detail.operation === 'thread.create') {
        if (e.draft.version === draftVersion)
          e.draft.threadId = (value as Output<'thread.create'>).id;
      } else {
        const cleared = e.draft.arrived(draftVersion);
        const what = e.detail.brief
          ? 'task brief'
          : e.detail.operation === 'task.steer'
            ? 'note'
            : 'message';
        if (!deliver)
          consequence = cleared
            ? `Your ${what} arrived. This draft was cleared.`
            : 'Your earlier version arrived. What you changed since is still here.';
      }
    }
    if (!deliver && step) consequence = step.skipped;
    e.saved = this.tick();
    e.checking = undefined;
    e.run = undefined;
    e.detail = {
      ...e.detail,
      reason: undefined,
      code: undefined,
      context: e.form ? e.detail.context : undefined,
      consequence: consequence ?? e.detail.consequence,
      resurfaced: !deliver && !consequence,
      completionId: deliver ? e.detail.requestId : undefined,
    };
    if (e.form) e.projection = e.form.saved(value, e.detail.requestId);
    if (e.projection) e.result = this.resolve(e.projection);
    const { operation, reference } = e.detail;
    if (reference && operation === 'workspace.leave') {
      completeWorkspaceLeave(reference);
      if (this.cache) forgetWorkspace(this.cache, reference);
    }
    if (
      reference &&
      operation === 'workspace.delete' &&
      this.cache &&
      (value as Output<'workspace.delete'>).deletion.status !== 'active'
    )
      forgetWorkspace(this.cache, reference);
    if (value) this.project(e, value);
    if (deliver) e.open = e.followUp?.(value as never, e.detail.requestId);
    if (deliver && step?.afterRead) {
      e.detail = { ...e.detail, opening: 'pending', completionId: undefined };
      this.publish();
      void this.continueAfterRead(e, step.afterRead, value, step.skipped);
      return;
    }
    const related = e.form?.related;
    const { confirmed, settled } = e;
    e.confirmed = e.settled = e.followUp = e.continuation = undefined;
    this.publish();
    if (deliver && !this.ended) {
      settled?.(e.state);
      confirmed?.(value as never, e.detail.requestId);
    }
    if (e.open) void this.open(e.state);
    else {
      for (const s of e.sends) s.finish?.();
      if (deliver) this.deliver(e, value);
    }
    this.afterAnswer(e, related);
  }

  /** Only these safe fields outlive the one-time response. */
  private project(e: Entry, value: unknown) {
    const op = e.detail.operation;
    const add = (fields: Partial<Detail>) => {
      e.detail = { ...e.detail, ...fields };
    };
    switch (op) {
      case 'artifact.version-commit':
      case 'artifact.version-file-commit':
        add({ reference: String((value as Output<'artifact.version-commit'>).artifact.version) });
        break;
      case 'workspace.invitation-create':
        if (e.detail.home === 'invitation-links') {
          const { invitationId, revision, effectiveStatus, workspaceId } = (
            value as Output<'workspace.invitation-create'>
          ).invitation;
          add({ link: Object.freeze({ invitationId, revision, effectiveStatus, workspaceId }) });
        }
        break;
      case 'artifact.folder-extract':
        add({ reference: (value as Output<'artifact.folder-extract'>).status });
        break;
      case 'evaluation.candidate-set-create':
        add({ reference: (value as Output<'evaluation.candidate-set-create'>).candidateSetId });
        break;
      case 'evaluation.judgement-add':
      case 'material.range-correct':
        add({ judgement: (value as Output<'material.range-correct'>).judgement });
        break;
      case 'goal.create': {
        const goal = (value as Output<'goal.create'>).goal;
        if (goal)
          add({
            destination: {
              receivingWorkspaceId: goal.workspaceId,
              receivingThreadId: goal.threadId,
            },
          });
        break;
      }
      case 'thread.create': {
        const thread = value as Output<'thread.create'>;
        add({
          destination: {
            receivingWorkspaceId: workspaceIdForOwner(thread.owner),
            receivingThreadId: thread.id,
          },
        });
        break;
      }
      case 'conversation.submit': {
        const { receivingWorkspaceId, receivingThreadId } = value as Output<'conversation.submit'>;
        add({ destination: { receivingWorkspaceId, receivingThreadId } });
        break;
      }
      case 'config.apply':
      case 'config.bundle-apply':
      case 'vault.provider-api-key-set': {
        const items =
          op === 'config.apply'
            ? [value as Output<'config.apply'>]
            : op === 'config.bundle-apply'
              ? (value as Output<'config.bundle-apply'>).results
              : [];
        add({ revisions: freeze(items.map(({ key, revisionId }) => ({ key, revisionId }))) });
        for (const key of new Set(e.keys)) this.commits.set(key, this.commitCount(key) + 1);
      }
    }
  }
  async open(state: ChangeSnapshot) {
    const e = this.exact(state);
    if (!e?.open || e.detail.opening === 'pending') return;
    e.detail = { ...e.detail, opening: 'pending' };
    this.publish();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const destination = await Promise.race([
        e.open(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(reject, deadline);
        }),
      ]);
      if (this.ended) return;
      e.open = undefined;
      e.detail = {
        ...e.detail,
        opening: undefined,
        destination: destination ?? e.detail.destination,
      };
    } catch {
      e.detail = { ...e.detail, opening: 'failed' };
    } finally {
      clearTimeout(timer);
      if (!this.ended) {
        this.publish();
        for (const s of e.sends) s.finish?.();
        if (!e.open) this.deliver(e);
      }
    }
  }
  private matchesCandidate(e: Entry, receipt: Output<'administration.configuration-apply'>) {
    const c = e.candidate;
    return (
      c &&
      c.artifactId === receipt.candidate.artifactId &&
      c.artifactVersion === receipt.candidate.artifactVersion &&
      c.contentDigest === receipt.candidate.contentDigest
    );
  }
  private witness(e: Entry, ok: boolean, value?: unknown, reason?: string) {
    if (e.receipt || e.saved || refused(e)) return;
    e.receipt = true;
    if (ok) this.save(e, value);
    else {
      for (const s of e.sends) s.refusal = this.tick();
      e.detail = { ...e.detail, reason };
      this.finish(e, e.sends.at(-1)!);
    }
  }
  configurationReceipt(key: string, receipt: Output<'administration.configuration-apply'>) {
    for (const e of this.entries.values())
      if (
        e.detail.operation === 'administration.configuration-apply' &&
        e.detail.key === key &&
        this.matchesCandidate(e, receipt)
      )
        this.witness(e, receipt.persisted, receipt);
  }
  updateReceipt(key: string, receipt: Output<'app-update.status'>) {
    if (receipt.outcome !== 'running' && receipt.outcome !== 'succeeded') return;
    for (const e of this.entries.values())
      if (
        e.detail.operation === 'app-update.start' &&
        e.detail.key === key &&
        e.detail.requestId === receipt.requestId
      )
        this.witness(e, true, receipt);
  }
  receipt(
    key: string,
    requestId: string,
    delivery: 'unknown' | 'sending' | 'accepted' | 'not-delivered',
    turnId: string,
    reason?: string
  ) {
    for (const e of this.entries.values()) {
      const d = e.detail;
      if (
        d.operation !== 'task.steer' ||
        !e.keys.includes(key) ||
        d.turnId !== turnId ||
        d.requestId !== requestId
      )
        continue;
      if (delivery === 'accepted' || delivery === 'not-delivered')
        this.witness(e, delivery === 'accepted', undefined, reason);
      else if (e.run) {
        e.run = undefined;
        this.publish();
      }
    }
  }
}
