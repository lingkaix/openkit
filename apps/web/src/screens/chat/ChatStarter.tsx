import { Link, useNavigate } from 'react-router-dom';
import { ChangeStatus, DraftNotice } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import { ConversationLoadMore } from '../../app/Sidebar';
import { held } from '../../app/sent-change';
import { Composer, EmptyState, InlineAlert, ListRow, Skeleton } from '../../primitives';
import { useAccountCredentials, useAccountIdentity } from '../account/session';
import { useArtifacts } from '../artifacts/data';
import {
  threadPath,
  threadRouteState,
  useComposerWorkerEnvironments,
  useConversationNavigation,
  useConversationTargets,
  useCurrentWorkspaceId,
  useFirstMessage,
  useWorkspaceAcceptsChanges,
  useWorkspaces,
} from './data';
import { SendFailure } from './timeline/SendState';
import { composerVoice, voiceKey } from './voice';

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
  const workerEnvironments = useComposerWorkerEnvironments(workspaceId, null);
  const client = useCoreClient();
  const { failed: disconnected, retry: retryConnection } = useConnection();
  const conversations = navigation.data ?? [];
  // Retry the read that prevented authorized Workspace resolution, never navigation with a null ID.
  const recentRead = workspaces.isError ? workspaces : navigation;
  const workspaceUnavailable = !workspaceId && workspaces.isSuccess;
  const { state, changes, start, source, sources, draft } = useFirstMessage(workspaceId ?? '', {
    task: false,
    listed: navigation.data,
  });
  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-6 py-10">
      <div>
        <h1 className="text-title font-heading text-fg-strong">What can we get done?</h1>
        <p className="mt-1 text-fg-muted">
          Describe what you need — from a quick question to a whole project.
        </p>
      </div>

      <ChangeStatus changes={changes} state={changes.get(voiceKey(workspaceId))} refused={null} />
      <DraftNotice draft={draft} />
      <SendFailure
        sources={sources}
        state={state}
        changes={changes}
        onEdit={() =>
          document.querySelector<HTMLTextAreaElement>('textarea[name="message"],textarea')?.focus()
        }
        openingError="OpenKit couldn't open that conversation. Try again."
      />
      {!workspaceId && !workspaces.isError ? (
        <Skeleton lines={3} />
      ) : (
        <Composer
          key={source}
          draft={draft}
          variant="assistant"
          assistantNotice={acceptsChanges ? <AssistantGuidance targets={targets} /> : undefined}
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
          targetCatalog={targets.isSuccess ? targets.data : null}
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
                : targets.isError && !draft.pending
                  ? "Couldn't load conversation agents."
                  : undefined
          }
          frozen={held(state) || !!state?.opening}
          onDiscard={() => state && changes.dismiss(state)}
          voice={composerVoice({
            client,
            workspaceId,
            catalog: targets.data,
          })}
          onSubmit={(message) => {
            if (workspaceId && (navigation.isSuccess || draft.takenBack)) start(message);
            return false;
          }}
        />
      )}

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
export function AssistantGuidance({
  targets,
}: {
  targets: ReturnType<typeof useConversationTargets>;
}) {
  const { failed: disconnected } = useConnection();
  const assistant = targets.data?.targets.find((target) => target.kind === 'assistant');
  const setup = assistant?.unavailableCode === 'model_not_ready';
  const canManageServerModels = useCanManageServerModels(setup);
  if (disconnected) return null;
  const retry = () => void targets.refetch();
  if (targets.isError)
    return <InlineAlert message="Couldn't load conversation agents." onRetry={retry} />;
  return assistant?.availability === 'unavailable' && assistant.unavailableReason ? (
    <InlineAlert
      variant="notice"
      message={assistant.unavailableReason}
      onRetry={assistant.unavailableCode === 'model_catalog_unreadable' ? retry : undefined}
      action={
        setup && canManageServerModels ? (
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
