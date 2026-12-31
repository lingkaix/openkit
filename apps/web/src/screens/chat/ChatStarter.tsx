import type { ConversationTargetCatalog } from '@openkit/app-api-schemas';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import { ConversationLoadMore } from '../../app/Sidebar';
import {
  Composer,
  type ComposerDraft,
  EmptyState,
  InlineAlert,
  ListRow,
  Skeleton,
} from '../../primitives';
import { useAccountCredentials, useAccountIdentity } from '../account/session';
import { useArtifacts } from '../artifacts/data';
import {
  threadPath,
  threadRouteState,
  useComposerWorkerEnvironments,
  useConversationNavigation,
  useConversationTargets,
  useCreateThread,
  useCurrentWorkspaceId,
  useSendTurn,
  useWorkspaceAcceptsChanges,
  useWorkspaces,
} from './data';
import { sendFailure } from './timeline/degraded';
import { composerDraftKey } from './timeline/draft-undo';
import { SendFailure } from './timeline/SendState';
import { composerVoice } from './voice';

/**
 * Chat starter (WP-4, board 01) — the usable workbench first screen.
 *
 * Composer-first: describe what you need and a thread opens. Recent conversations
 * reuse the authorized conversation-navigation projection for the current
 * Workspace. No landing page (DESIGN.md §1). Honors the §9.13 states: skeleton
 * while discovery and recent conversations load, an empty block only after a successful read, an inline
 * banner if creating a chat fails, and a disabled composer with a stated reason
 * when the runtime is unreachable.
 */
export function ChatStarter() {
  const navigate = useNavigate();
  const workspaceId = useCurrentWorkspaceId();
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const workspaces = useWorkspaces();
  const navigation = useConversationNavigation(workspaceId);
  const targets = useConversationTargets(workspaceId);
  const artifacts = useArtifacts(workspaceId);
  const create = useCreateThread();
  const send = useSendTurn();
  const currentWorkspace = useRef(workspaceId);
  currentWorkspace.current = workspaceId;
  const mounted = useRef(true);
  const workerEnvironments = useComposerWorkerEnvironments(workspaceId, null);
  const client = useCoreClient();
  const [startPending, setStartPending] = useState(false);
  const [retryRequestId, setRetryRequestId] = useState<string | null>(null);
  const startInFlight = useRef(false);
  const [routeFailure, setRouteFailure] = useState<{
    workspaceId: string;
    requestId: string;
    receivingWorkspaceId: string;
    receivingThreadId: string;
    message: string;
  } | null>(null);
  const [commandFailure, setCommandFailure] = useState<{
    workspaceId: string;
    draft: ComposerDraft;
    error: unknown;
    checking: boolean;
    threadId?: string;
  } | null>(null);
  const { failed: disconnected, retry: retryConnection } = useConnection();
  const failureKind =
    commandFailure?.workspaceId === workspaceId
      ? sendFailure(
          commandFailure.error,
          commandFailure.threadId ? commandFailure.draft.targetRef : undefined,
          commandFailure.checking
        ).kind
      : null;
  const conversations = navigation.data ?? [];
  // Retry the read that prevented authorized Workspace resolution, never navigation with a null ID.
  const recentRead = workspaces.isError ? workspaces : navigation;
  const workspaceUnavailable = !workspaceId && workspaces.isSuccess;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /**
   * Starts a chat in the current workspace.
   *
   * @param draft - The exact first-message request retained for visible retry.
   */
  async function openReceivingThread(
    receivingWorkspaceId: string,
    receivingThreadId: string,
    requestId: string,
    originWorkspaceId: string
  ) {
    let listed: Awaited<ReturnType<(typeof client.operations)['conversation.navigation']>>;
    try {
      listed = await client.operations['conversation.navigation']({
        workspaceId: receivingWorkspaceId,
      });
    } catch (error) {
      if (!mounted.current || currentWorkspace.current !== originWorkspaceId) return false;
      setRouteFailure({
        workspaceId: originWorkspaceId,
        requestId,
        receivingWorkspaceId,
        receivingThreadId,
        message: "OpenKit couldn't open that conversation. Try again.",
      });
      throw error;
    }
    if (!mounted.current || currentWorkspace.current !== originWorkspaceId) return false;
    const item = listed.items.find((row) => row.thread.id === receivingThreadId);
    if (!item) {
      setRouteFailure({
        workspaceId: originWorkspaceId,
        requestId,
        receivingWorkspaceId,
        receivingThreadId,
        message: 'The server did not classify that thread.',
      });
      throw new Error('The server did not classify that thread.');
    }
    setRouteFailure(null);
    navigate(threadPath(receivingWorkspaceId, receivingThreadId), {
      state: threadRouteState(item.activity),
    });
    return true;
  }

  async function retryClassification() {
    const pending = routeFailure;
    if (!pending || pending.workspaceId !== workspaceId) return;
    try {
      await openReceivingThread(
        pending.receivingWorkspaceId,
        pending.receivingThreadId,
        pending.requestId,
        pending.workspaceId
      );
    } catch {
      // The classification error stays visible. This retry does not submit again.
    }
  }

  const createdThreadId =
    commandFailure?.workspaceId === workspaceId ? commandFailure.threadId : undefined;
  const checkingSubmission = failureKind === 'unknown' && !!createdThreadId;

  function recordCommandFailure(
    origin: string,
    draft: ComposerDraft,
    error: unknown,
    threadId?: string
  ) {
    if (!mounted.current || currentWorkspace.current !== origin) return;
    setCommandFailure({
      workspaceId: origin,
      draft,
      error,
      threadId,
      checking: failureKind === 'unknown' && threadId === createdThreadId,
    });
  }

  async function startAdmitted(draft: ComposerDraft) {
    if (!workspaceId) return;
    const original = commandFailure?.draft;
    const exactDraft =
      failureKind === 'unknown' && original?.requestId === draft.requestId ? original : draft;
    const origin = workspaceId;
    // A missing or failed navigation read is not proof that the Workspace has no Assistant.
    if (!navigation.isSuccess) {
      throw new Error('Assistant navigation is not ready.');
    }
    setCommandFailure(null);
    // The origin always comes from Core: a private thread.create opens the caller's Assistant
    // Timeline (the existing one, or a new one). Navigation rows never pick it. A shared chat row
    // is refused (assistant_timeline_required), and a newer private Knowledge Manager Thread is
    // also a private chat row but another entry path (thread_entry_path_mismatch).
    const threadId =
      createdThreadId ??
      (
        await create.mutateAsync({ workspaceId: origin, draft: exactDraft }).catch((error) => {
          recordCommandFailure(origin, exactDraft, error);
          throw error;
        })
      ).id;
    if ((navigation.data ?? []).some((row) => row.thread.id === threadId)) {
      // A listed Timeline: follow wherever Core accepted the request.
      const response = await send
        .mutateAsync({
          workspaceId: origin,
          threadId,
          draft: exactDraft,
          checking: checkingSubmission,
        })
        .catch((error) => {
          recordCommandFailure(origin, exactDraft, error, threadId);
          throw error;
        });
      if (!mounted.current || currentWorkspace.current !== origin) return;
      await openReceivingThread(
        response.receivingWorkspaceId,
        response.receivingThreadId,
        exactDraft.requestId,
        origin
      );
      return;
    }
    // A Timeline that is not listed yet: open it now and show the submission there.
    const submission = send.mutateAsync({
      workspaceId: origin,
      threadId,
      draft: exactDraft,
      checking: checkingSubmission,
    });
    if (mounted.current && currentWorkspace.current === origin) {
      navigate(threadPath(origin, threadId), {
        state: { submissionRequestId: exactDraft.requestId, threadActivity: 'chat' },
      });
    }
    // Keep failure observable through the mutation cache after this Composer unmounts.
    await submission;
  }

  async function start(draft: ComposerDraft) {
    if (!acceptsChanges || startInFlight.current) return;
    startInFlight.current = true;
    const unknownRetry =
      failureKind === 'unknown' && commandFailure?.draft.requestId === draft.requestId;
    if (unknownRetry) setRetryRequestId(draft.requestId);
    setStartPending(true);
    try {
      await startAdmitted(draft);
    } finally {
      startInFlight.current = false;
      if (unknownRetry) setRetryRequestId(null);
      if (mounted.current) setStartPending(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-6 py-10">
      <div>
        <h1 className="text-title font-heading text-fg-strong">What can we get done?</h1>
        <p className="mt-1 text-fg-muted">
          Describe what you need — from a quick question to a whole project.
        </p>
      </div>

      {commandFailure?.workspaceId === workspaceId ? (
        <SendFailure
          error={commandFailure.error}
          targetRef={commandFailure.threadId ? commandFailure.draft.targetRef : undefined}
          checking={commandFailure.checking}
          requestId={commandFailure.draft.requestId}
          onRetry={() =>
            void start(commandFailure.draft).catch(() => {
              /* The command owns its error. */
            })
          }
          onEdit={() => document.querySelector<HTMLTextAreaElement>('textarea')?.focus()}
        />
      ) : null}
      {routeFailure?.workspaceId === workspaceId ? (
        <InlineAlert message={routeFailure.message} onRetry={() => void retryClassification()} />
      ) : null}

      {acceptsChanges ? <AssistantGuidance catalog={targets.data} /> : null}
      <Composer
        draftKey={composerDraftKey(workspaceId ?? '', 'starter')}
        variant="assistant"
        holdSubmit={
          !acceptsChanges || !workspaceId || disconnected || targets.isError
            ? undefined
            : navigation.isSuccess
              ? undefined
              : navigation.isError
                ? "Couldn't load the Assistant."
                : 'Checking the Assistant.'
        }
        fileWorkspaceLabel={
          workspaces.data?.find((workspace) => workspace.id === workspaceId)?.name
        }
        targetCatalog={targets.data ?? null}
        artifacts={(artifacts.data ?? []).map((artifact) => ({
          id: artifact.id,
          version: artifact.version,
          label: artifact.title,
        }))}
        workerEnvironments={workerEnvironments}
        disabledReason={
          !acceptsChanges
            ? 'This Workspace is archived, read only.'
            : disconnected
              ? 'OpenKit needs a connection.'
              : targets.isError
                ? "Couldn't load conversation agents."
                : undefined
        }
        cancelledRequestId={failureKind === 'stopped' ? commandFailure?.draft.requestId : undefined}
        frozenRequestId={
          failureKind === 'unknown'
            ? commandFailure?.draft.requestId
            : (retryRequestId ??
              (routeFailure?.workspaceId === workspaceId ? routeFailure.requestId : undefined))
        }
        isSubmitting={startPending}
        voice={composerVoice({
          client,
          workspaceId,
          catalog: targets.data,
        })}
        onSubmit={start}
      />

      <section className="flex flex-col gap-2">
        <p className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">Recent</p>
        {disconnected ? (
          <InlineAlert message="Couldn't reach the local runtime." onRetry={retryConnection} />
        ) : recentRead.isError || workspaceUnavailable ? (
          <InlineAlert
            message={
              workspaceUnavailable ? 'No workspace is available.' : "Couldn't load recent chats."
            }
            onRetry={() => void (workspaceUnavailable ? workspaces : recentRead).refetch()}
          />
        ) : !workspaceId || !navigation.isSuccess ? (
          <Skeleton lines={3} />
        ) : conversations.length === 0 ? (
          <EmptyState
            icon="chat"
            title="Start a chat"
            hint="Your recent chats will show up here."
          />
        ) : (
          conversations.map(({ thread, activity }) => (
            <ListRow key={thread.id}>
              <button
                type="button"
                onClick={() =>
                  navigate(
                    threadPath(
                      thread.owner.kind === 'workspace' ? thread.owner.workspaceId : '',
                      thread.id
                    ),
                    { state: threadRouteState(activity) }
                  )
                }
                className="flex min-w-0 flex-1 items-center gap-3 rounded-ok px-2 py-1 text-left outline-none hover:bg-overlay focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
              >
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
                  {thread.name ?? thread.preview}
                </span>
              </button>
            </ListRow>
          ))
        )}
        <ConversationLoadMore navigation={navigation} />
      </section>
    </div>
  );
}

/** Explain why the Assistant cannot reply and offer setup to current server administrators. */
function AssistantGuidance({ catalog }: { catalog?: ConversationTargetCatalog }) {
  const { failed: disconnected } = useConnection();
  const assistantTarget = catalog?.targets.find((target) => target.kind === 'assistant');
  const assistantUnavailable =
    !disconnected &&
    assistantTarget?.availability === 'unavailable' &&
    Boolean(assistantTarget.unavailableReason);
  const canManageServerModels = useCanManageServerModels(assistantUnavailable);

  return assistantUnavailable && assistantTarget?.unavailableReason ? (
    <InlineAlert
      variant="notice"
      message={assistantTarget.unavailableReason}
      action={
        canManageServerModels ? (
          <Link
            to="/settings/gateway"
            className="inline-flex items-center text-sm font-bold text-accent-content hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            Open Models and providers
          </Link>
        ) : undefined
      }
    />
  ) : null;
}

function useCanManageServerModels(unavailable: boolean) {
  const identity = useAccountIdentity();
  const caller = identity.isSuccess && identity.fetchStatus === 'idle' ? identity.data : undefined;
  const { current } = useAccountCredentials(unavailable && !!caller && caller.kind !== 'local');
  return caller?.kind === 'local' || current?.canManageServerCredentials === true;
}

/** Both actions fit the same line while account permissions refresh. */
export function MissingModel({ unavailable }: { unavailable: boolean }) {
  const canManage = useCanManageServerModels(unavailable);
  return (
    <span
      role="status"
      className={`flex flex-wrap items-baseline gap-x-2 text-xs text-fg-muted ${unavailable ? '' : 'invisible'}`}
    >
      <span>No model is available, so messages can't be sent.</span>
      {canManage ? (
        <Link
          to="/settings/gateway"
          className="min-w-36 font-bold text-accent-content hover:underline focus-visible:outline-2 focus-visible:outline-focus"
        >
          Models and providers
        </Link>
      ) : (
        <span className="min-w-36">Ask an administrator.</span>
      )}
    </span>
  );
}
