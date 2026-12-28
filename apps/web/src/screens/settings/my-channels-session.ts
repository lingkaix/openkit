import type { CoreClient } from '@openkit/core-client';
import { hashKey, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useCoreClient } from '../../app/core-client';
import { isObservedAccessDenied } from '../../primitives';
import { accountGeneration } from '../account/generation';
import { accountAdmissionKey } from '../account/session';
import {
  basisOf,
  belongs,
  type ChannelsSnapshot,
  type CredentialList,
  type Draft,
  eligibleDesktopGrants,
  isCloseAction,
  pendingMessagesOf,
  type Request,
  type ReSetupPrefill,
  refusalOf,
  requestOf,
  type Secret,
  unknownOutcomeOf,
  viewOf,
  type Workspace,
} from './my-channels-model';

const ANSWER_LIMIT_MS = 30_000;
const UNKNOWN =
  "Outcome not known. Couldn't confirm whether this was done. Look at the current list below before you try again.";
const CHANGED = 'This changed while you were looking. Look at the current list and try again.';

export const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** Everything that the page holds for the person besides the list. */
interface Held {
  readonly draft: Draft | null;
  readonly secrets: readonly Secret[];
  readonly notice: {
    readonly variant: 'positive' | 'notice' | 'negative';
    readonly message: string;
  } | null;
}
const NOTHING: Held = { draft: null, secrets: [], notice: null };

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

/**
 * Which operations still run, for each sign-in of the running App. This outlives the page and its
 * session, because Core goes on with an operation that nobody waits for any more. Together with the
 * list, which is invalid from the end of an operation until a newer read, it is the lock of the page.
 */
const locks = new WeakMap<QueryClient, Map<string, Lock>>();
const newLock = () => store<ReadonlySet<'change' | 'close'>>(new Set());
type Lock = ReturnType<typeof newLock>;
function lockOf(queryClient: QueryClient, account: string) {
  const all = locks.get(queryClient) ?? new Map<string, Lock>();
  locks.set(queryClient, all);
  const lock = all.get(account) ?? newLock();
  all.set(account, lock);
  return lock;
}

/** One answer or none: a request that takes too long has an unknown outcome. */
async function withinLimit<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('No answer in time.'));
    }, ANSWER_LIMIT_MS);
  });
  try {
    return await Promise.race([run(controller.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

export const withoutCode = (draft: Draft): Draft => {
  const { code: _, ...entered } = draft.entered;
  return { ...draft, entered };
};

/** The identity that counts now: the one that was read after the newest admission. */
const identityKey = (queryClient: QueryClient) => [
  'account',
  'session-user',
  queryClient.getQueryState(accountAdmissionKey)?.dataUpdatedAt,
];

interface Account {
  readonly queryClient: QueryClient;
  readonly operations: CoreClient['operations'];
  readonly generation: number;
  readonly user: string;
  readonly listKey: readonly unknown[];
  readonly credentialsKey: readonly unknown[];
}

/**
 * The one owner of what the page holds for a confirmed sign-in, and the only place that sends. It
 * ends once: with the page, with the sign-in, or when Core refuses the identity or the list. From
 * then on it holds nothing and takes nothing, also not the answer to an operation that still runs.
 */
function createSession({
  queryClient,
  operations,
  generation,
  user,
  listKey,
  credentialsKey,
}: Account) {
  const held = store<Held>(NOTHING);
  const lock = lockOf(queryClient, `${generation}:${user}`);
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

  async function perform(
    request: Request,
    kind: 'change' | 'close',
    fromDialog: boolean,
    reSetupAfterClose: ReSetupPrefill | null
  ) {
    lock.set(new Set([...lock.get(), kind]));
    let settle: (now: Held) => Partial<Held>;
    try {
      const answer = await withinLimit((signal) => request.run(operations, { signal }));
      const nextProposeBasis =
        fromDialog && reSetupAfterClose
          ? (() => {
              const currentData = queryClient.getQueryState<ChannelsSnapshot>(listKey)?.data;
              return currentData ? basisOf({ kind: 'pair-propose' }, view(currentData)) : null;
            })()
          : null;
      const doneMessage = typeof request.done === 'function' ? request.done(answer) : request.done;
      settle = ({ draft, secrets }) => ({
        secrets: answer && 'value' in answer ? [...secrets, answer] : secrets,
        draft:
          fromDialog && reSetupAfterClose && nextProposeBasis
            ? {
                target: { kind: 'pair-propose' },
                basis: nextProposeBasis,
                entered: {
                  workspaceId: reSetupAfterClose.workspaceId,
                  peerUserId: reSetupAfterClose.peerUserId,
                  grantId: reSetupAfterClose.grantId,
                  sendLimit: reSetupAfterClose.sendLimit,
                },
                refusal: null,
                pendingMessages: null,
                reSetup: reSetupAfterClose,
              }
            : fromDialog
              ? null
              : draft,
        notice: {
          variant: 'positive',
          message:
            fromDialog && reSetupAfterClose && nextProposeBasis
              ? 'Pair closed. Confirm the new proposal below; both members must confirm again.'
              : doneMessage,
        },
      });
    } catch (error) {
      const pendingMessages = pendingMessagesOf(error);
      const refusal = pendingMessages ? null : refusalOf(error);
      settle = ({ draft }) =>
        pendingMessages && fromDialog
          ? { draft: draft && { ...draft, refusal: null, pendingMessages } }
          : refusal && fromDialog
            ? { draft: draft && { ...draft, refusal, pendingMessages: null } }
            : {
                draft: fromDialog ? null : draft,
                notice: {
                  variant: refusal ? 'negative' : 'notice',
                  message: refusal ?? unknownOutcomeOf(error, UNKNOWN),
                },
              };
    }
    // A list whose read is still running began before this answer and may not decide about it.
    await queryClient.cancelQueries({ queryKey: listKey, exact: true });
    update(settle);
    void queryClient.invalidateQueries({ queryKey: listKey, exact: true });
    lock.set(new Set([...lock.get()].filter((other) => other !== kind)));
  }

  return {
    held,
    lock,
    update,
    end() {
      ended = true;
      held.set(NOTHING);
    },
    /** Every accepted list decides once and in order, also when React combines two of them. */
    accept(list: ChannelsSnapshot) {
      const newest = view(list);
      update(({ draft, secrets }) => ({
        secrets: secrets.flatMap((secret) =>
          belongs(secret, list) ? [secret.shown ? secret : { ...secret, shown: true as const }] : []
        ),
        draft:
          draft?.entered.code && basisOf(draft.target, newest) !== draft.basis
            ? withoutCode(draft)
            : draft,
      }));
    },
    /**
     * Decides on the state at the moment of the press, not on the rendered one, and sends now or
     * never. Without an action it is the open dialog that is sent; one that was cancelled is gone.
     */
    send(action: Omit<Draft, 'refusal'> | null = held.get().draft) {
      if (!action) return;
      // The basis is what the person saw when they decided.
      const { target, basis, entered } = action;
      const list = queryClient.getQueryState<ChannelsSnapshot>(listKey);
      const running = lock.get();
      const kind = isCloseAction(target.kind) ? 'close' : 'change';
      if (!isConfirmed() || isOffline() || !list?.data || running.has('close')) return;
      if (
        kind === 'change' &&
        (running.has('change') || list.isInvalidated || list.status !== 'success')
      )
        return;
      const fromDialog = held.get().draft !== null;
      const newest = view(list.data);
      if (basisOf(target, newest) !== basis) {
        if (!fromDialog) update(() => ({ notice: { variant: 'notice', message: CHANGED } }));
        return;
      }
      const request = requestOf(target, entered, newest);
      if (!request) return;
      const reSetupAfterClose =
        fromDialog && target.kind === 'pair-close' ? (held.get().draft?.reSetup ?? null) : null;
      update(({ draft, secrets }) => ({
        draft: draft && { ...withoutCode(draft), refusal: null, pendingMessages: null },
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
      void perform(request, kind, fromDialog, reSetupAfterClose);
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
  const { operations } = useCoreClient();
  const queryClient = useQueryClient();
  const [session, setSession] = useState<ReturnType<typeof createSession> | null>(null);
  useEffect(() => {
    const listHash = hashKey(listKey);
    const begin = () => {
      const next = createSession({
        queryClient,
        operations,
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
  }, [queryClient, operations, generation, user, listKey, credentialsKey]);
  const held = useSyncExternalStore(
    session?.held.subscribe ?? never,
    session?.held.get ?? (() => NOTHING)
  );
  const lock = useMemo(
    () => lockOf(queryClient, `${generation}:${user}`),
    [queryClient, generation, user]
  );
  return { session, held, running: useSyncExternalStore(lock.subscribe, lock.get) };
}
