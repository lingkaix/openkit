import { hashKey, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { defineForm, readProjection } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import type { ChangeSnapshot, Input } from '../../app/sent-change';
import { changeKey, held as isHeld, useSentChanges } from '../../app/sent-change';
import { isObservedAccessDenied } from '../../primitives';
import { accountGeneration } from '../account/generation';
import { accountAdmissionKey } from '../account/session';
import {
  basisOf,
  belongs,
  type ChannelsSnapshot,
  type CredentialList,
  connectionLabel,
  type Draft,
  type Entered,
  eligibleDesktopGrants,
  grantLabel,
  initialEntered,
  isCloseAction,
  issuedSecret,
  ownerKey,
  pendingMessagesOf,
  type Request,
  type ReSetupPrefill,
  requestOf,
  type Secret,
  type Target,
  type View,
  valuesOf,
  viewOf,
  type Workspace,
  workspaceLabel,
} from './my-channels-model';
import { compareFields } from './setting-forms';

const CHANGED = 'This changed while you were looking. Look at the current list and try again.';

export const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** Everything that the page holds for the person besides the list. */
type Dialog = Omit<Draft, 'entered'> & { code?: string };
type Fields = Omit<Entered, 'code'>;

interface Held {
  readonly dialog: Dialog | null;
  readonly secrets: readonly Secret[];
  readonly notice: {
    readonly variant: 'positive' | 'notice' | 'negative';
    readonly message: string;
  } | null;
}
const NOTHING: Held = { dialog: null, secrets: [], notice: null };

function store<T>(value: T) {
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const operations = {
  add: 'channel.connection-add',
  edit: 'channel.connection-update',
  key: 'channel.connection-update',
  account: 'channel.connection-update',
  remove: 'channel.connection-remove',
  retry: 'channel.connection-retry',
  open: 'channel.open',
  code: 'channel.confirm',
  accept: 'channel.confirm',
  move: 'channel.update',
  inside: 'channel.update',
  pause: 'channel.update',
  resume: 'channel.update',
  renew: 'channel.update',
  close: 'channel.close',
  'pair-propose': 'channel.pair-propose',
  'pair-renew': 'channel.pair-propose',
  'pair-accept': 'channel.pair-accept',
  'pair-confirm': 'channel.pair-confirm',
  'pair-close': 'channel.pair-close',
  'pair-cancel': 'channel.pair-close',
  'pair-pause': 'channel.pair-update',
  'pair-resume': 'channel.pair-update',
  'pair-restore-authority': 'channel.pair-update',
} as const satisfies Record<Target['kind'], Request['operation']>;

const fieldLabels: Record<keyof Fields, string> = {
  name: 'Name',
  enabled: 'Enabled',
  connection: 'Connection',
  place: 'Address',
  owner: 'Owner',
  program: 'Program',
  scope: 'Workspace access',
  workspaces: 'Workspaces',
  workspaceId: 'Workspace',
  peerUserId: 'Member',
  grantId: 'Grant',
  sendLimit: 'Send limit',
};

function savedFields(target: Target, latest: View): Fields {
  const v = valuesOf(target, {}, latest);
  switch (target.kind) {
    case 'add':
      return { name: '', program: v.program?.id, owner: v.owner && ownerKey(v.owner) };
    case 'edit':
      return { name: v.name, enabled: v.enabled };
    case 'open':
    case 'move':
    case 'inside':
      return {
        connection: v.connection?.id,
        place: v.place,
        scope: v.scope,
        workspaces: v.workspaces,
      };
    default:
      return {};
  }
}

/** The identity that counts now: the one that was read after the newest admission. */
const identityKey = (queryClient: QueryClient) => [
  'account',
  'session-user',
  queryClient.getQueryState(accountAdmissionKey)?.dataUpdatedAt,
];

export function pairId(target: Draft['target']) {
  return 'offer' in target ? target.offer : 'pair' in target ? target.pair : undefined;
}

export function pairBlocked(state: ChangeSnapshot, id: string, closing: boolean) {
  return (
    state.context === id && isHeld(state) && (!closing || state.operation === 'channel.pair-close')
  );
}

const channelHome = (user: string, kind: 'close' | 'change') => changeKey('channels', user, kind);
const pairHome = (user: string) => changeKey('channel-pairs', user);

interface Account {
  readonly queryClient: QueryClient;
  readonly changes: ReturnType<typeof useSentChanges>;
  readonly generation: number;
  readonly user: string;
  readonly listKey: readonly unknown[];
  readonly credentialsKey: readonly unknown[];
}

/**
 * This session retains the active dialog and its feedback. Editable values belong to the form. It
 * ends once: with the page, with the sign-in, or when Core refuses the identity or the list. From
 * then on it holds nothing and takes nothing, also not the answer to an operation that still runs.
 */
function createSession({
  queryClient,
  changes,
  generation,
  user,
  listKey,
  credentialsKey,
}: Account) {
  const held = store<Held>(NOTHING);
  const lifetime = new AbortController();
  const pending = (kind: 'close' | 'change', channel?: string) =>
    changes
      .read()
      .some(
        (s) =>
          s.home === channelHome(user, kind) &&
          isHeld(s) &&
          (channel === undefined || s.reference === channel)
      );
  let ended = false;
  const isLive = () => !ended && generation === accountGeneration();
  const update = (change: (now: Held) => Partial<Held>) => {
    if (isLive()) held.set({ ...held.get(), ...change(held.get()) });
  };
  const admission = () =>
    queryClient.getQueryState<{ items: readonly { workspace: Workspace }[] }>(accountAdmissionKey);
  const grants = () => {
    const state = queryClient.getQueryState<CredentialList>(credentialsKey);
    return state?.status === 'success' && state.data
      ? eligibleDesktopGrants(state.data.items, user)
      : [];
  };
  const view = (list: ChannelsSnapshot) =>
    viewOf(list, admission()?.data?.items.map(({ workspace }) => workspace) ?? [], user, grants());

  /** Whether the identity is confirmed at this moment, with no check of it under way. */
  function isConfirmed() {
    const admitted = admission();
    const identity = queryClient.getQueryState<{ userId: string }>(identityKey(queryClient));
    return (
      isLive() &&
      [admitted, identity].every(
        (state) => state?.status === 'success' && state.fetchStatus === 'idle'
      ) &&
      identity?.data?.userId === user
    );
  }

  function bind(target: Target, latest: View) {
    const kind = target.kind;
    const operation = operations[kind];
    const pair = pairId(target);
    const close = kind === 'close';
    const current = { revision: basisOf(target, latest), values: savedFields(target, latest) };
    function request(values: Fields) {
      const result = requestOf(target, values, latest);
      if (!result || result.operation !== operation) throw new Error('Review this change again.');
      return result;
    }
    const thing = pair
      ? [isCloseAction(kind) ? 'pair-close' : 'pair', pair]
      : 'channel' in target
        ? [close ? 'close' : 'channel', target.channel]
        : 'connection' in target
          ? ['connection', target.connection]
          : [kind];
    const home = pair ? pairHome(user) : channelHome(user, close ? 'close' : 'change');
    const definition = defineForm<string[], Fields, string | null>()({
      id: operation,
      operation,
      creates: kind === 'add' || kind === 'pair-propose' ? true : undefined,
      identity: (t) => [user, ...t, kind],
      home: () => home,
      context: () => pair,
      reference: () => (target.kind === 'close' ? target.channel : undefined),
      dependsOn: {
        place: ['connection'],
        scope: ['connection'],
        workspaces: ['scope', 'connection'],
        peerUserId: ['workspaceId'],
        grantId: ['workspaceId'],
      } as const,
      labels: fieldLabels,
      words: (_, v) => (kind === 'code' ? 'the channel was confirmed' : request(v).words),
      input: (_, v): Input<Request['operation']> =>
        target.kind === 'code' ? { id: target.channel } : request(v).input,
      overwrites: kind === 'move' || kind === 'inside' || kind === 'edit' || kind === 'pair-renew',
      things: (t, entered) => [
        [user, ...t],
        ...(entered.connection && (kind === 'open' || kind === 'move')
          ? [[user, 'connection', entered.connection]]
          : []),
      ],
      refusal:
        kind === 'code'
          ? "This code wasn't accepted. Check the latest code you received and enter it again."
          : 'The server refused this change.',
      refresh: (cache) => readProjection(cache, listKey),
    });
    const form = changes.forms.bind(definition, thing, current, queryClient);
    return {
      form,
      comparison: compareFields(
        form.written,
        fieldLabels,
        current.values,
        form.values,
        (field, v) => {
          if (field === 'workspaces')
            return v.workspaces?.map((id) => workspaceLabel(id, latest)).join(', ');
          if (field === 'workspaceId' && v.workspaceId)
            return workspaceLabel(v.workspaceId, latest);
          if (field === 'connection' && v.connection)
            return connectionLabel(
              latest.list.connections.find((c) => c.id === v.connection),
              latest
            );
          if (field === 'grantId' && v.grantId) {
            const grant = latest.grants.find((g) => g.id === v.grantId);
            return grant ? grantLabel(grant) : 'Grant no longer available';
          }
          return undefined;
        }
      ),
    };
  }

  function perform(
    request: Request,
    form: ReturnType<typeof bind>['form'],
    fromDialog: boolean,
    reSetupAfterClose: ReSetupPrefill | null
  ) {
    const { done } = request;
    const code =
      request.operation === 'channel.confirm' && typeof request.input.answer === 'string'
        ? request.input.answer
        : undefined;
    const key = form.key;
    void form
      .send?.(code, {
        signal: lifetime.signal,
        confirmed: (answer) => {
          if (!isLive()) return;
          const secret = issuedSecret(answer);
          const nextProposeBasis =
            fromDialog && reSetupAfterClose
              ? (() => {
                  const currentData = queryClient.getQueryState<ChannelsSnapshot>(listKey)?.data;
                  return currentData ? basisOf({ kind: 'pair-propose' }, view(currentData)) : null;
                })()
              : null;
          if (nextProposeBasis && reSetupAfterClose) {
            const data = queryClient.getQueryData<ChannelsSnapshot>(listKey);
            if (data) {
              const { workspaceId, peerUserId, grantId, sendLimit } = reSetupAfterClose;
              bind({ kind: 'pair-propose' }, view(data)).form.edit({
                workspaceId,
                peerUserId,
                grantId,
                sendLimit,
              });
            }
          }
          const doneMessage = typeof done === 'function' ? done(answer) : done;
          update(({ dialog, secrets }) => ({
            secrets: secret ? [...secrets, secret] : secrets,
            dialog:
              fromDialog && reSetupAfterClose && nextProposeBasis
                ? {
                    target: { kind: 'pair-propose' },
                    basis: nextProposeBasis,
                    refusal: null,
                    pendingMessages: null,
                    reSetup: reSetupAfterClose,
                  }
                : fromDialog
                  ? null
                  : dialog,
            notice: {
              variant: 'positive',
              message:
                fromDialog && reSetupAfterClose && nextProposeBasis
                  ? 'Pair closed. Confirm the new proposal below; both members must confirm again.'
                  : doneMessage,
            },
          }));
        },
        refused: (error) => {
          const pendingMessages = pendingMessagesOf(error);
          const refusal = changes.get(key)?.reason ?? 'The server refused this change.';
          update(({ dialog }) =>
            fromDialog
              ? {
                  dialog: dialog && {
                    ...dialog,
                    refusal: pendingMessages ? null : refusal,
                    pendingMessages,
                  },
                }
              : { notice: { variant: 'negative', message: refusal } }
          );
        },
      })
      .then((state) => {
        if (!state || state.phase === 'confirmed') return;
        if (generation !== accountGeneration()) return;
        if (state.phase === 'unknown' && fromDialog) update(() => ({ dialog: null }));
        // An older list cannot unlock a second press, even after navigating back.
        void queryClient.cancelQueries({ queryKey: listKey, exact: true });
        void form.refresh().catch(() => {});
      });
  }
  return {
    held,
    update,
    bind,
    open(target: Target, basis: string, latest: View, credentialsReady: boolean) {
      const { form } = bind(target, latest);
      if (!form.dirty && form.editable) {
        const defaults = initialEntered(target, latest, credentialsReady);
        if (Object.keys(defaults).length) form.edit(defaults);
      }
      update(() => ({ dialog: { target, basis, refusal: null }, notice: null }));
    },
    end() {
      ended = true;
      lifetime.abort();
      held.set(NOTHING);
    },
    /** Every accepted list decides once and in order, also when React combines two of them. */
    accept(list: ChannelsSnapshot) {
      const newest = view(list);
      update(({ dialog, secrets }) => ({
        secrets: secrets.flatMap((secret) =>
          belongs(secret, list) ? [secret.shown ? secret : { ...secret, shown: true as const }] : []
        ),
        dialog:
          dialog?.code && basisOf(dialog.target, newest) !== dialog.basis
            ? { ...dialog, code: undefined }
            : dialog,
      }));
    },
    /**
     * Decides on the state at the moment of the press, not on the rendered one, and sends now or
     * never. Without an action it is the open dialog that is sent; one that was cancelled is gone.
     */
    send(action: Pick<Draft, 'target' | 'basis'>, bound?: ReturnType<typeof bind>['form']) {
      if (bound && held.get().dialog !== action) return;
      // The basis is what the person saw when they decided.
      const { target, basis } = action;
      const list = queryClient.getQueryState<ChannelsSnapshot>(listKey);
      const kind = isCloseAction(target.kind) ? 'close' : 'change';
      const pair = pairId(target);

      if (
        !isConfirmed() ||
        isOffline() ||
        !list?.data ||
        (pair
          ? changes
              .read()
              .some((s) => s.home === pairHome(user) && pairBlocked(s, pair, kind === 'close'))
          : pending('close', target.kind === 'close' ? target.channel : undefined))
      )
        return;
      if (
        kind === 'change' &&
        ((!pair && pending('change')) || list.isInvalidated || list.status !== 'success')
      )
        return;
      const fromDialog = !!bound;
      const newest = view(list.data);
      if (basisOf(target, newest) !== basis) {
        if (!fromDialog) update(() => ({ notice: { variant: 'notice', message: CHANGED } }));
        return;
      }
      const form = bound ?? bind(target, newest).form;
      if (!form.send) return;
      const request = requestOf(target, { ...form.values, code: held.get().dialog?.code }, newest);
      if (!request) return;
      const reSetupAfterClose =
        fromDialog && target.kind === 'pair-close' ? (held.get().dialog?.reSetup ?? null) : null;
      update(({ dialog, secrets }) => ({
        dialog: dialog && {
          ...dialog,
          code: undefined,
          refusal: null,
          pendingMessages: null,
        },
        // The previous key ends with the attempt to replace it, whatever the answer is.
        secrets:
          target.kind === 'key'
            ? secrets.filter(
                ({ channel, connection }) =>
                  channel !== undefined || connection !== target.connection
              )
            : secrets,
        notice: null,
      }));
      perform(request, form, fromDialog, reSetupAfterClose);
    },
  };
}

const never = () => () => {};

/** The session of the mounted page. A refusal or another person ends it, and an empty one follows. */
export function useMyChannelsSession(
  generation: number,
  user: string,
  listKey: readonly unknown[],
  credentialsKey: readonly unknown[]
) {
  const changes = useSentChanges(useCoreClient());
  const queryClient = useQueryClient();
  const [session, setSession] = useState<ReturnType<typeof createSession> | null>(null);
  useEffect(() => {
    const listHash = hashKey(listKey);
    const begin = () => {
      const next = createSession({
        queryClient,
        changes,
        generation,
        user,
        listKey,
        credentialsKey,
      });
      setSession(next);
      return next;
    };
    let current = begin();
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated') return;
      const { action, query } = event;
      const isList = query.queryHash === listHash;
      const isIdentity = query.queryHash === hashKey(identityKey(queryClient));
      if (action.type === 'success' && isList) current.accept(query.state.data as ChannelsSnapshot);
      const isRefused =
        action.type === 'error' && isObservedAccessDenied(action.error) && (isList || isIdentity);
      const isSomebodyElse =
        action.type === 'success' &&
        isIdentity &&
        (query.state.data as { userId: string }).userId !== user;
      if (isRefused || isSomebodyElse) {
        current.end();
        current = begin();
      }
    });
    return () => {
      unsubscribe();
      current.end();
    };
  }, [queryClient, changes, generation, user, listKey, credentialsKey]);
  const held = useSyncExternalStore(
    session?.held.subscribe ?? never,
    session?.held.get ?? (() => NOTHING)
  );
  return {
    session,
    held,
    changes,
    failedReads: changes
      .read()
      .filter(
        (s) =>
          (s.home === channelHome(user, 'change') ||
            s.home === channelHome(user, 'close') ||
            s.home === pairHome(user)) &&
          changes.forms.retryRead(s)
      ),
    change: changes.read().findLast((s) => s.home === channelHome(user, 'change') && isHeld(s)),
    pairChanges: changes.read().filter((state) => state.home === pairHome(user) && isHeld(state)),
    closingChanges: changes
      .read()
      .filter((s) => s.home === channelHome(user, 'close') && isHeld(s)),
  };
}
