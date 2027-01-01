import type {
  ApplyAdministrationConfigurationResponse,
  GetWorkerEnvironmentStatusResponse,
  OperationInput,
  PrepareWorkerEnvironmentResponse,
  WorkerEnvironmentAuthoredCandidateArtifact,
  WorkerEnvironmentCandidateRef,
  WorkerEnvironmentResolvedCandidateArtifact,
  WorkerEnvironmentSummary,
} from '@openkit/app-api-schemas';
import {
  ApplyAdministrationConfigurationResponseSchema,
  ConfigurationCandidateArtifactSchema,
  sameConfigReadSet,
  WorkerEnvironmentAuthoredCandidateArtifactSchema,
  WorkerEnvironmentPrepareInputSchema,
  WorkerEnvironmentResolvedCandidateArtifactSchema,
  workerEnvironmentActivationConfirmation,
  workerEnvironmentPurgeConfirmation,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { compareCodeUnits, isRecord, isSealedTurnTerminal } from '@openkit/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { changeKey, held, useChangeResult, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  InlineAlert,
  ListRow,
  Modal,
  ObservedState,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  StatusLight,
  type StatusTone,
  TextAreaField,
  useObservedQuery,
} from '../../primitives';
import { InvitePerson } from '../account/InvitePerson';
import { workspaceOfferText } from '../account/workspace-offer-label';
import {
  callerQuickChatWorkspace,
  chatKeys,
  resetWorkerEnvironments,
  useCurrentWorkspaceId,
  useThreadDashboard,
  useThreadItems,
  useThreads,
  useWorkerEnvironments,
  useWorkspaceSummaries,
  useWorkspaces,
} from '../chat/data';
import { ThreadStream } from '../chat/ThreadStream';
import { timelineCopy } from '../chat/timeline/copy';
import { OwnerRunError, recordedFailureText } from '../chat/timeline/owner-error';
import { selectAgentProfile } from '../chat/timeline/profiles';
import { timelineKey } from '../chat/timeline/window';
import { useWorkspaceStore } from '../workspace-store';
import {
  AdministrationConfigurationReview,
  type ConfigurationCandidate,
  PreUpdatePolicyConfigurationCandidateSchema,
} from './AdministrationConfigurationReview';
import { serverConfigKey } from './config-draft';
import { useRecipient } from './setting-forms';

const adminMessage = defineForm<
  { workspace: string; threadId: string | null },
  { input: string },
  null
>()({
  id: 'administration.conversation-submit',
  operation: 'administration.conversation-submit',
  creates: true,
  words: 'the administration message was sent',
  refusal: "Couldn't send that administration request.",
  identity: (t) => [t.workspace, t.threadId ?? ''],
  things: (t) => [['administration', t.workspace, t.threadId ?? '']],
  labels: { input: 'Administration message' },
  input: ({ threadId }, { input }) => ({ input: input.trim(), ...(threadId ? { threadId } : {}) }),
  refresh: async () => {},
  followUp:
    ({ receivingWorkspaceId, receivingThreadId }, _t, _v, _id, cache) =>
    async () => {
      const receiver = [receivingWorkspaceId, receivingThreadId] as const;
      void cache.invalidateQueries({ queryKey: chatKeys.items(...receiver) });
      void cache.invalidateQueries({ queryKey: timelineKey(...receiver) });
      void cache.invalidateQueries({ queryKey: chatKeys.threads(receiver[0]) });
      await cache.invalidateQueries(
        { queryKey: chatKeys.dashboard(...receiver) },
        { throwOnError: true }
      );
      return { receivingWorkspaceId, receivingThreadId };
    },
});
const purgeEnvironment = defineForm<
  {
    workspaceId: string;
    storageRef: string;
    expectedRevision: WorkerEnvironmentSummary['revision'];
  },
  Record<never, never>,
  null
>()({
  id: 'worker-environment.purge',
  operation: 'worker-environment.purge',
  words: 'the Sandbox was deleted',
  identity: (t) => [t.workspaceId, t.storageRef],
  things: (t) => [['environment', t.workspaceId, t.storageRef]],
  labels: {},
  reference: (t) => t.storageRef,
  home: (t) => changeKey('worker-environment.purge', t.workspaceId),
  input: (t) => ({
    ...t,
    confirmation: workerEnvironmentPurgeConfirmation({
      storageRef: t.storageRef,
      expectedRevision: t.expectedRevision,
    }),
  }),
  refresh: async (cache, t) => resetWorkerEnvironments(cache, t.workspaceId),
});
const administrationKeys = {
  access: ['settings', 'administration', 'access'] as const,
};

interface PreparedCandidate {
  activationConfirmation: string;
  kind: 'resolved';
  details: WorkerEnvironmentResolvedCandidateArtifact;
  resolvedCandidate: WorkerEnvironmentCandidateRef;
}

interface RecoverableCandidate {
  kind: 'authored';
  origin: { turnId: string; requestId: string };
  details: WorkerEnvironmentAuthoredCandidateArtifact;
  recoverFrom: WorkerEnvironmentCandidateRef;
}

type EnvironmentCandidate = PreparedCandidate | RecoverableCandidate;

type PrepareInput = Omit<OperationInput<'worker-environment.prepare'>, 'requestId'>;

type PrepTarget = { workspaceId: string; thread: string; workspace: string };
type PrepValues = {
  selectedAgentId: string | null;
  selectedThreadId: string | null;
  replaceMode: 'later' | 'now';
  prompt: string;
};
const preparationHome = (t: PrepTarget) => changeKey('environment-preparation', t.thread);
const preparationScope = {
  identity: (t: PrepTarget) => [t.workspaceId, t.thread, t.workspace],
  home: preparationHome,
  refresh: async (cache: import('@tanstack/react-query').QueryClient, t: PrepTarget) =>
    cache.invalidateQueries(
      { queryKey: chatKeys.items(t.workspaceId, t.thread) },
      { throwOnError: true }
    ),
};
const prepareEnvironment = defineForm<
  PrepTarget & { request: PrepareInput | null },
  PrepValues,
  null
>()({
  ...preparationScope,
  id: 'worker-environment.prepare',
  operation: 'worker-environment.prepare',
  words: 'the environment preparation started',
  dependsOn: { selectedThreadId: ['replaceMode'], prompt: ['replaceMode'] } as const,
  labels: {
    selectedAgentId: 'Agent',
    selectedThreadId: 'Thread',
    prompt: 'Successor Turn prompt',
    replaceMode: 'Replacement',
  },
  things: (t, v) => [
    ['preparation', t.thread],
    ['agent-environment', v.selectedAgentId ?? ''],
  ],
  input: (t, v) => {
    if (!t.request || t.request.target.agentId !== v.selectedAgentId)
      throw new Error('No reviewed environment.');
    return t.request;
  },
});
const recoverEnvironment = defineForm<
  PrepTarget & { candidate: RecoverableCandidate },
  Record<never, never>,
  null
>()({
  ...preparationScope,
  id: 'worker-environment.recover',
  operation: 'worker-environment.recover',
  words: 'the original result was recovered',
  refusal: 'Could not recover the original result.',
  labels: {},
  reference: (t) => t.candidate.recoverFrom.contentDigest,
  things: (t) => [
    ['preparation', t.thread],
    ['agent-environment', t.candidate.details.target.agentId],
  ],
  input: (t) => ({ administrationThreadId: t.thread, recoverFrom: t.candidate.recoverFrom }),
});
const activateEnvironment = defineForm<PreparedCandidate, Record<never, never>, null>()({
  id: 'worker-environment.activate',
  operation: 'worker-environment.activate',
  home: () => 'administration',
  words: 'the prepared environment was activated',
  identity: (c) => [c.resolvedCandidate.artifactId, c.resolvedCandidate.contentDigest],
  labels: {},
  things: (c) => [
    ['candidate', c.resolvedCandidate.artifactId],
    ['agent-environment', c.details.target.agentId],
  ],
  input: ({ details, resolvedCandidate, activationConfirmation }) => ({
    affectedStorage: details.affectedStorage,
    configuration: details.configuration,
    replaceNow: details.replaceNow,
    target: details.target,
    resolvedCandidate,
    confirmation: activationConfirmation,
  }),
  install: (cache, _, result) => {
    if (result.replaceNow) resetWorkerEnvironments(cache, result.replaceNow.workspaceId);
  },
  refresh: (cache) =>
    Promise.all(
      ['agent-configs', 'agent-config'].map((kind) =>
        cache.invalidateQueries({ queryKey: ['settings', 'administration', kind] })
      )
    ),
});
type ActivationResult = Awaited<
  ReturnType<CoreClient['operations']['worker-environment.activate']>
>;

/** Workspaces visible through administrator eligibility that the signed-in user does not own. */
function AdministratorWorkspaces() {
  const navigate = useNavigate();
  const setWorkspaceId = useWorkspaceStore((state) => state.setCurrentWorkspaceId);
  const summaries = useWorkspaceSummaries();
  const foreign = (summaries.data ?? []).filter(
    (item) => item.accessCause === 'administrator' && item.membershipStatus !== 'active'
  );
  if (foreign.length === 0) return null;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="other-workspaces">
      <div>
        <h2 id="other-workspaces" className="text-lg font-heading text-fg-strong">
          Other workspaces
        </h2>
        <p className="text-sm text-fg-muted">
          These workspaces belong to other people. Open one here to inspect it. They stay out of the
          sidebar switcher.
        </p>
      </div>
      <Card>
        {foreign.map((item) => {
          const label = workspaceOfferText(item.workspace.name, item.workspace.id);
          return (
            <ListRow key={item.workspace.id}>
              <div className="min-w-0 flex-1">
                <p className="wrap-anywhere text-sm font-bold text-fg-strong">{label}</p>
                <p className="truncate text-xs text-fg-muted">Owner {item.ownerUserId}</p>
              </div>
              <Button
                variant="secondary"
                aria-label={`Open ${label} owned by ${item.ownerUserId}`}
                onPress={() => {
                  setWorkspaceId(item.workspace.id);
                  navigate('/new');
                }}
              >
                Open
              </Button>
            </ListRow>
          );
        })}
      </Card>
    </section>
  );
}

/** Private administrator conversation plus target-Workspace Sandbox status. */
export function AdministrationScreen() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const connection = useConnection();
  const workspaces = useWorkspaces();
  const summaries = useWorkspaceSummaries();
  const workspaceId = useCurrentWorkspaceId();
  const workspace = workspaces.data?.find((candidate) => candidate.id === workspaceId) ?? null;
  // Administrator eligibility does not make another user's personal Workspace our conversation.
  const quickChat = callerQuickChatWorkspace(summaries.data);
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedThreadId = searchParams.get('threadId')?.trim() || null;
  const privateThreads = useThreads(quickChat?.id ?? null);
  // Newest updatedAt wins. Equal timestamps select the smaller Thread id by UTF-16
  // code units, so the destination does not follow the host locale or list order.
  const threadId =
    requestedThreadId ??
    privateThreads.data
      ?.filter((thread) => thread.entryPath === 'administration')
      .toSorted(
        (left, right) =>
          compareCodeUnits(right.updatedAt, left.updatedAt) || compareCodeUnits(left.id, right.id)
      )[0]?.id ??
    null;

  const access = useQuery({
    queryKey: administrationKeys.access,
    queryFn: async ({ signal }) => {
      const result = await client.operations['credential.list']({});
      if (!result.canManageServerCredentials)
        throw new ApiCallError(403, 'Current deployment administrator authority is required.', {
          code: 'deployment_admin_required',
        });
      signal.throwIfAborted();
      return result;
    },
    refetchOnMount: 'always',
    retry: false,
  });
  const currentAccess =
    access.isFetchedAfterMount && access.isSuccess && access.fetchStatus === 'idle';
  const administrationThread = useQuery({
    queryKey: ['settings', 'administration', 'thread', quickChat?.id ?? '', threadId ?? ''],
    queryFn: async ({ signal }) => {
      const thread = await client.operations['thread.read']({
        workspaceId: quickChat?.id as string,
        threadId: threadId as string,
      });
      signal.throwIfAborted();
      if (thread.entryPath !== 'administration') {
        throw new Error('This Thread is not an administration conversation.');
      }
      return thread;
    },
    enabled: Boolean(quickChat && threadId && currentAccess),
    refetchOnMount: 'always',
    staleTime: 0,
    retry: false,
  });
  const currentParent =
    administrationThread.isFetchedAfterMount &&
    administrationThread.isSuccess &&
    administrationThread.fetchStatus === 'idle';
  // Keep the admitted source key through access failures so dispatched candidate observers retain outcomes.
  // Current access and parent reads still gate private output and every new candidate effect.
  const itemsWorkspaceId = threadId && quickChat && access.data !== undefined ? quickChat.id : null;
  const administrationItems = useThreadItems(itemsWorkspaceId, threadId ?? '');
  const dashboard = useThreadDashboard(
    quickChat?.id ?? null,
    threadId ?? '',
    Boolean(quickChat && threadId && currentAccess),
    true
  );
  const newestTurn = dashboard.data?.turns.at(-1);
  const newestTurnEnded = newestTurn !== undefined && isSealedTurnTerminal(newestTurn.status);
  const turnInProgress = newestTurn !== undefined && !newestTurnEnded;
  const failedTurn = newestTurn?.status === 'failed' ? newestTurn : undefined;
  const endedTurnId = newestTurnEnded ? newestTurn.id : null;
  // A Turn can end long after Core accepted it, and what it prepared is in its last Items. So its end
  // starts one new read, and a read that began before the page knew the end does not count.
  useEffect(() => {
    if (!itemsWorkspaceId || !threadId || !endedTurnId) return;
    const items = { queryKey: chatKeys.items(itemsWorkspaceId, threadId), exact: true };
    void queryClient.cancelQueries(items).then(() => queryClient.invalidateQueries(items));
  }, [endedTurnId, itemsWorkspaceId, queryClient, threadId]);
  const artifactReferences = useMemo(
    () =>
      (administrationItems.data ?? []).flatMap((item) =>
        item.type === 'artifact-reference' && item.status === 'completed'
          ? [{ artifactId: item.artifactId, artifactVersion: item.artifactVersion }]
          : []
      ),
    [administrationItems.data]
  );
  const candidateFingerprint = artifactReferences
    .map((item) => `${item.artifactId}:${item.artifactVersion}`)
    .join('|');
  const threadCandidates = useQuery({
    queryKey: [
      'settings',
      'administration',
      'prepared-candidate',
      quickChat?.id ?? '',
      threadId ?? '',
      candidateFingerprint,
    ],
    queryFn: async ({ signal }) => {
      const result = await discoverAdministrationCandidates(
        client,
        quickChat?.id as string,
        threadId as string,
        artifactReferences
      );
      signal.throwIfAborted();
      return result;
    },
    refetchOnMount: 'always',
    staleTime: 0,
    enabled: Boolean(
      quickChat && threadId && currentAccess && currentParent && artifactReferences.length
    ),
    retry: false,
  });
  // Cached private facts do not establish this mount's authority. Keep command owners mounted while hidden.
  const candidateHidden =
    !access.isFetchedAfterMount ||
    !access.isSuccess ||
    !administrationThread.isFetchedAfterMount ||
    !administrationThread.isSuccess ||
    [access.failureReason, administrationThread.failureReason].some(isAccessDenied) ||
    administrationItems.isError ||
    administrationItems.failureReason !== null ||
    threadCandidates.isError ||
    threadCandidates.failureReason !== null;
  const candidateBlocked =
    connection.failed ||
    !currentAccess ||
    !currentParent ||
    !administrationItems.isSuccess ||
    administrationItems.fetchStatus !== 'idle' ||
    (artifactReferences.length > 0 &&
      (!threadCandidates.isSuccess || threadCandidates.fetchStatus !== 'idle'));
  const changes = useSentChanges(client);
  const messageForm = changes.forms.bind(
    adminMessage,
    { workspace: quickChat?.id ?? '', threadId },
    { values: { input: '' }, revision: null },
    queryClient
  );
  const {
    state: conversation,
    values: { input },
  } = messageForm;
  useChangeResult(changes, messageForm.key, 'administration.conversation-submit', (s) => {
    if (s.destination)
      setSearchParams({ threadId: s.destination.receivingThreadId }, { replace: true });
  });
  // Core refuses a second request while a Turn of the same Thread runs.
  const requestInProgress =
    conversation?.phase === 'sending' || conversation?.opening === 'pending' || turnInProgress;
  const sendBlocked =
    requestInProgress ||
    held(conversation) ||
    !!conversation?.opening ||
    connection.failed ||
    !access.isSuccess ||
    Boolean(threadId && !(administrationThread.isSuccess && dashboard.isFetched));

  function submit(event: FormEvent) {
    event.preventDefault();
    const message = input.trim();
    if (!message || sendBlocked) return;
    void messageForm.send?.();
  }

  const denied = isAccessDenied(access.error);
  const waitDescription = requestInProgress ? 'administration-turn-wait' : undefined;
  const waitNotice = waitDescription ? (
    <span id={waitDescription} className="text-xs text-fg-muted" role="status">
      A request is running in this conversation. Wait for it to finish before sending another.
    </span>
  ) : null;
  const profile = selectAgentProfile({
    entryPath: 'administration',
    loadFailed: Boolean(threadId && administrationThread.isError),
  });

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Administration"
        subtitle="Invite people, prepare changes in a private conversation, or inspect Sandboxes."
        actions={
          access.isFetchedAfterMount && access.data && !denied ? (
            <InvitePerson
              workspaces={summaries.data ?? []}
              checkAccess={currentAccess ? undefined : () => void access.refetch()}
            />
          ) : null
        }
      />
      {!access.isFetchedAfterMount || access.isPending ? (
        <Skeleton lines={7} />
      ) : denied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Administration requires current server-admin authority on the signed-in session."
          action={<Button onPress={() => void access.refetch()}>Retry</Button>}
        />
      ) : access.isError ? (
        <InlineAlert
          message="Couldn't verify administrator authority."
          onRetry={() => void access.refetch()}
        />
      ) : null}
      {access.data !== undefined && access.isFetchedAfterMount ? (
        <>
          {currentAccess ? (
            <>
              <AdministratorWorkspaces />
              <section
                className="flex flex-col gap-3"
                aria-labelledby="administration-conversation"
                data-agent-profile={profile.state === 'ready' ? profile.profile.id : 'error'}
              >
                <div>
                  <h2
                    id="administration-conversation"
                    className="text-lg font-heading text-fg-strong"
                  >
                    Private conversation
                  </h2>
                  <p className="text-sm text-fg-muted">
                    This conversation stays in your Quick Chat Workspace. It can prepare and inspect
                    an exact change; activation and deletion still require your explicit action.
                  </p>
                </div>
                {administrationThread.isError ? (
                  <InlineAlert
                    message="This private administration Thread is unavailable."
                    onRetry={() => void administrationThread.refetch()}
                  />
                ) : null}
                {threadId &&
                quickChat &&
                administrationThread.isFetchedAfterMount &&
                administrationThread.isSuccess ? (
                  <Card className="max-h-[420px] overflow-y-auto">
                    <ThreadStream
                      hostFailureTurnId={failedTurn?.id}
                      workspaceId={quickChat.id}
                      threadId={threadId}
                      readOnly={connection.failed}
                      running={newestTurn?.status === 'running'}
                      pending={newestTurn?.status === 'pending'}
                      emptyTitle="No administration messages yet"
                    />
                  </Card>
                ) : null}
                {failedTurn?.error?.presentation ? (
                  <OwnerRunError presentation={failedTurn.error.presentation} />
                ) : failedTurn ? (
                  <InlineAlert message={failedTurn.error?.message ?? timelineCopy.runFailed} />
                ) : null}
                {administrationItems.isError ? (
                  <InlineAlert
                    message="Couldn't check whether this conversation prepared a change."
                    onRetry={() => void administrationItems.refetch()}
                  />
                ) : null}
                <ChangeStatus
                  changes={changes}
                  state={conversation}
                  refresh={() => privateThreads.refetch()}
                  openingError="The message was sent. Couldn't refresh the conversation."
                />
                {profile.state === 'error' ? (
                  waitNotice
                ) : (
                  <form
                    className="rounded-ok-lg border border-border bg-card p-3 has-[textarea:focus-visible]:border-accent has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-solid has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-focus"
                    onSubmit={submit}
                  >
                    <textarea
                      aria-label="Administration message"
                      value={input}
                      disabled={!messageForm.editable || connection.failed}
                      onChange={(event) => messageForm.edit({ input: event.target.value })}
                      placeholder="Describe the technical change or inspection you need"
                      rows={3}
                      className="w-full resize-y bg-transparent text-sm text-fg outline-none placeholder:text-fg-muted disabled:cursor-not-allowed"
                    />
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
                      {waitNotice ?? (
                        <span className="text-xs text-fg-muted" role="status">
                          {threadId
                            ? 'Continuing this private Thread'
                            : 'A private Thread will be created'}
                        </span>
                      )}
                      <Button type="submit" isDisabled={!input.trim() || sendBlocked}>
                        Send to administration
                      </Button>
                    </div>
                  </form>
                )}
              </section>
            </>
          ) : null}

          <EarlierChanges
            changes={changes}
            home="administration"
            refresh={() => administrationItems.refetch()}
          />
          {threadCandidates.data?.configuration && quickChat && threadId ? (
            <AdministrationConfigurationReview
              key={`${quickChat.id}:${threadId}:${threadCandidates.data.configuration.candidate.artifactId}:${threadCandidates.data.configuration.candidate.artifactVersion}:${threadCandidates.data.configuration.candidate.contentDigest}`}
              candidate={threadCandidates.data.configuration}
              confirmationBlocked={candidateBlocked}
              hidden={candidateHidden}
              threadId={threadId}
              workspaceId={quickChat.id}
            />
          ) : null}

          <WorkerEnvironmentSection
            key={workspaceId ?? 'no-workspace'}
            administrationVisible={currentAccess}
            administrationThreadId={threadId}
            sendBlocked={sendBlocked}
            waitDescription={waitDescription}
            administrationWorkspaceId={quickChat?.id ?? null}
            candidate={threadCandidates.data?.environment ?? null}
            candidateBlocked={candidateBlocked}
            candidateHidden={candidateHidden}
            candidateError={threadCandidates.isError}
            candidateLoading={threadCandidates.isLoading && artifactReferences.length > 0}
            disconnected={connection.failed}
            onRetryCandidate={() => void threadCandidates.refetch()}
            workspaceId={workspaceId}
            workspaceName={workspace?.name ?? null}
          />
        </>
      ) : null}
    </Page>
  );
}

/** Target-scoped environment state; changing the global Workspace invalidates every pending review. */
function WorkerEnvironmentSection({
  administrationVisible,
  administrationThreadId,
  sendBlocked,
  waitDescription,
  administrationWorkspaceId,
  candidate,
  candidateBlocked,
  candidateHidden,
  candidateError,
  candidateLoading,
  disconnected,
  onRetryCandidate,
  workspaceId,
  workspaceName,
}: {
  administrationVisible: boolean;
  administrationThreadId: string | null;
  sendBlocked: boolean;
  waitDescription: string | undefined;
  administrationWorkspaceId: string | null;
  candidate: EnvironmentCandidate | null;
  candidateBlocked: boolean;
  candidateHidden: boolean;
  candidateError: boolean;
  candidateLoading: boolean;
  disconnected: boolean;
  onRetryCandidate: () => void;
  workspaceId: string | null;
  workspaceName: string | null;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const environments = useWorkerEnvironments(workspaceId);
  const changes = useSentChanges(client);
  const purgeHome = changeKey('worker-environment.purge', workspaceId);
  const recipient = useRecipient(workspaceId);
  const purgeForm = (environment: WorkerEnvironmentSummary) =>
    changes.forms.bind(
      purgeEnvironment,
      {
        workspaceId: workspaceId ?? '',
        storageRef: environment.storageRef,
        expectedRevision: environment.revision,
      },
      { values: {}, revision: null },
      queryClient
    );
  const [result, setResult] = useState<'purged' | 'retained'>();
  function purge(environment: WorkerEnvironmentSummary) {
    if (!administrationVisible || !workspaceId) return;
    const { storageRef } = environment;
    setResult(undefined);
    void purgeForm(environment)
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (response) => {
          if (response.outcome === 'purged') {
            queryClient.removeQueries({
              queryKey: ['settings', 'administration', 'worker-environment-status', storageRef],
              exact: true,
            });
            setInspectedStorageRef((current) => (current === storageRef ? null : current));
          }
          if (response.outcome !== 'unknown') setResult(response.outcome);
        },
      })
      .then((s) => {
        if (s && s.phase !== 'confirmed') resetWorkerEnvironments(queryClient, workspaceId);
      });
  }
  const [inspectedStorageRef, setInspectedStorageRef] = useState<string | null>(null);
  const status = useObservedQuery(
    {
      queryKey: ['settings', 'administration', 'worker-environment-status', inspectedStorageRef],
      queryFn: () =>
        client.operations['worker-environment.status']({
          workspaceId: workspaceId as string,
          storageRef: inspectedStorageRef as string,
        }),
      enabled: Boolean(workspaceId && inspectedStorageRef),
      retry: false,
    },
    {
      // The row joins host-owned environment state with the selected Workspace association.
      scope: [{ kind: 'server' }, { kind: 'workspace', workspaceId: workspaceId ?? undefined }],
      staleAfterMs: 5 * 60_000,
    }
  );
  const statusRetained = status.kind === 'observed' && status.retained;
  const shownStatus = status.kind === 'observed' ? status.data : undefined;
  useEffect(() => {
    if (shownStatus && !statusRetained && workspaceId)
      void queryClient.invalidateQueries({ queryKey: chatKeys.workerEnvironments(workspaceId) });
  }, [shownStatus, statusRetained, workspaceId, queryClient]);
  const shownStatusObservedAt = status.kind === 'observed' ? status.observedAt : null;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="worker-environments">
      {administrationVisible ? (
        <div>
          <h2 id="worker-environments" className="text-lg font-heading text-fg-strong">
            Sandboxes
          </h2>
          <p className="text-sm font-bold text-fg">Target Workspace: {workspaceName ?? 'None'}</p>
          <p className="text-xs text-fg-muted">
            The global Workspace selection controls this list. Retained files remain private
            execution storage and are not a browsable volume catalog.
          </p>
        </div>
      ) : null}
      <EnvironmentPreparation
        administrationVisible={administrationVisible}
        administrationThreadId={administrationThreadId}
        sendBlocked={sendBlocked}
        waitDescription={waitDescription}
        administrationWorkspaceId={administrationWorkspaceId}
        candidate={candidate}
        candidateBlocked={candidateBlocked}
        candidateHidden={candidateHidden}
        candidateError={candidateError}
        candidateLoading={candidateLoading}
        disconnected={disconnected}
        onRetryCandidate={onRetryCandidate}
        workspaceId={workspaceId}
      />
      {administrationVisible ? (
        <>
          {!workspaceId ? (
            <EmptyState
              icon="folder"
              title="Select a Workspace"
              hint="Choose one of your workspaces in the sidebar, or open another person's workspace above."
            />
          ) : environments.isLoading ? (
            <Skeleton lines={4} />
          ) : environments.isError ? (
            <InlineAlert
              message="Couldn't load Sandboxes."
              onRetry={() => void environments.refetch()}
            />
          ) : environments.data?.items.length ? (
            <>
              <Card>
                {environments.data.items.map((environment) => (
                  <EnvironmentRow
                    key={environment.storageRef}
                    environment={environment}
                    pending={
                      (status.isFetching && inspectedStorageRef === environment.storageRef) ||
                      purgeForm(environment).state?.phase === 'sending'
                    }
                    purgeBlocked={
                      environment.state !== 'idle' ||
                      (shownStatus?.storage.state === 'unknown' &&
                        inspectedStorageRef === environment.storageRef) ||
                      held(purgeForm(environment).state)
                    }
                    onInspect={() => {
                      if (administrationVisible) {
                        if (inspectedStorageRef === environment.storageRef) void status.refetch();
                        else setInspectedStorageRef(environment.storageRef);
                      }
                    }}
                    onPurge={() => purge(environment)}
                  />
                ))}
              </Card>
              {environments.data.nextCursor ? (
                <p className="text-xs text-fg-muted">
                  More Sandboxes exist than this bounded view can display.
                </p>
              ) : null}
            </>
          ) : (
            <EmptyState
              icon="agents"
              title="No Sandboxes"
              hint="New Worker work creates retained storage when no environment is selected."
            />
          )}
          {changes
            .read()
            .filter((s) => s.home === purgeHome)
            .map((s) => (
              <ChangeStatus
                key={s.key}
                changes={changes}
                state={s}
                refresh={async () => {
                  if (!workspaceId || !s.reference) return;
                  const storageRef = s.reference;
                  const fresh = await client.operations['worker-environment.status']({
                    workspaceId,
                    storageRef,
                  });
                  queryClient.setQueryData(
                    ['settings', 'administration', 'worker-environment-status', storageRef],
                    fresh
                  );
                  setInspectedStorageRef(storageRef);
                }}
              />
            ))}
          {result ? <PurgeResult outcome={result} /> : null}
          {status.kind === 'failed' || statusRetained ? (
            <InlineAlert message="Couldn't inspect that environment." />
          ) : null}
          {status.kind === 'denied' ? (
            <InlineAlert message="Access denied. Sandbox status stays hidden until authority is restored." />
          ) : null}
          {shownStatus ? (
            <EnvironmentStatus
              status={shownStatus}
              observedAt={shownStatusObservedAt}
              retained={Boolean(statusRetained)}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** Direct preparation and result-only recovery rooted in one private administration Thread. */
function EnvironmentPreparation({
  administrationVisible,
  administrationThreadId,
  sendBlocked,
  waitDescription,
  administrationWorkspaceId,
  candidate,
  candidateBlocked,
  candidateHidden,
  candidateError,
  candidateLoading,
  disconnected,
  onRetryCandidate,
  workspaceId,
}: {
  administrationVisible: boolean;
  administrationThreadId: string | null;
  sendBlocked: boolean;
  waitDescription: string | undefined;
  administrationWorkspaceId: string | null;
  candidate: EnvironmentCandidate | null;
  candidateBlocked: boolean;
  candidateHidden: boolean;
  candidateError: boolean;
  candidateLoading: boolean;
  disconnected: boolean;
  onRetryCandidate: () => void;
  workspaceId: string | null;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const threads = useThreads(workspaceId);
  const agentConfigs = useQuery({
    queryKey: ['settings', 'administration', 'agent-configs'],
    queryFn: () =>
      client.operations['config.list']({
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'agent',
        includeRemoved: false,
      }),
    retry: false,
  });
  const agents = useMemo(
    () => (agentConfigs.data?.items ?? []).filter((item) => !item.removed),
    [agentConfigs.data?.items]
  );
  const replaceableThreads = useMemo(
    () =>
      (threads.data ?? []).filter(
        (thread) => thread.entryPath !== 'administration' && thread.status === 'active'
      ),
    [threads.data]
  );

  const changes = useSentChanges(client);
  const preparationTarget = {
    workspaceId: administrationWorkspaceId ?? '',
    thread: administrationThreadId ?? '',
    workspace: workspaceId ?? '',
  };
  const recipient = useRecipient(administrationThreadId);
  const preparation = changes.forms.bind(
    prepareEnvironment,
    { ...preparationTarget, request: null },
    {
      revision: null,
      values: {
        selectedAgentId: agents[0]?.key.instanceId ?? null,
        selectedThreadId: replaceableThreads[0]?.id ?? null,
        replaceMode: 'later',
        prompt: '',
      },
    },
    queryClient
  );
  const { selectedAgentId, selectedThreadId, replaceMode, prompt } = preparation.values;
  const agentConfig = useQuery({
    queryKey: ['settings', 'administration', 'agent-config', selectedAgentId],
    queryFn: () =>
      client.operations['config.read']({
        key: serverConfigKey('agent', selectedAgentId as string),
      }),
    enabled: Boolean(selectedAgentId),
    retry: false,
  });
  const source = useMemo(
    () =>
      agentConfig.data &&
      agentConfig.data.selectedRevision &&
      !agentConfig.data.selectedRevision.removed &&
      agentConfig.data.document
        ? readAgentEnvironmentSource(agentConfig.data.document)
        : null,
    [agentConfig.data]
  );
  const agentConfiguration =
    agentConfig.data?.key.kind === 'agent' &&
    agentConfig.data.key.instanceId === selectedAgentId &&
    agentConfig.data.selectedRevision &&
    !agentConfig.data.selectedRevision.removed &&
    agentConfig.data.readSet.expectedRevision
      ? {
          ...agentConfig.data.readSet,
          expectedRevision: agentConfig.data.readSet.expectedRevision,
        }
      : null;
  const replaceNow =
    replaceMode === 'now' && workspaceId && selectedThreadId && prompt.trim()
      ? { prompt: prompt.trim(), threadId: selectedThreadId, workspaceId }
      : null;
  const prepareInput =
    administrationThreadId && agentConfiguration && source
      ? prepareRequest({
          administrationThreadId,
          configuration: agentConfiguration,
          declaration: source.declaration,
          replaceNow,
          target: { agentId: source.agentId, kind: 'agent' },
        })
      : null;
  const prepare = changes.read().findLast((s) => s.home === preparationHome(preparationTarget));
  const currentAttempt = administrationVisible && !candidateHidden;
  const [acceptedTurn, setAcceptedTurn] = useState<{
    workspaceId: string;
    turnId: string;
    requestId: string;
    input: PrepareInput;
  }>();
  const [recovery, setRecovery] = useState<PreparedCandidate | null>();
  const receipt =
    currentAttempt &&
    acceptedTurn &&
    acceptedTurn.workspaceId === administrationWorkspaceId &&
    acceptedTurn.input.administrationThreadId === administrationThreadId
      ? acceptedTurn
      : undefined;
  const previousPreparation =
    receipt && prepareInput && samePrepareInput(receipt.input, prepareInput) ? receipt : undefined;
  const recovered =
    currentAttempt && prepare?.operation === 'worker-environment.recover' ? recovery : undefined;
  const authored =
    administrationVisible && !candidateHidden && candidate?.kind === 'authored' && !recovered
      ? candidate
      : null;
  const accepted =
    receipt ??
    (authored && administrationWorkspaceId
      ? { workspaceId: administrationWorkspaceId, turnId: authored.origin.turnId }
      : undefined);
  const requestId = receipt?.requestId ?? authored?.origin.requestId;
  const expectedCandidate =
    authored?.origin.turnId === accepted?.turnId ? authored?.recoverFrom : undefined;
  const observation = useQuery({
    queryKey: [
      'settings',
      'administration',
      'preparation',
      accepted?.workspaceId,
      administrationThreadId,
      accepted?.turnId,
      expectedCandidate,
    ],
    enabled: !!accepted && !!administrationThreadId && !disconnected,
    queryFn: async ({ signal }) => {
      if (!accepted || !administrationThreadId) throw new Error('Missing preparation Turn.');
      const turn = await client.operations['turn.read']({
        workspaceId: accepted.workspaceId,
        turnId: accepted.turnId,
        threadId: administrationThreadId,
      });
      signal.throwIfAborted();
      const resolvedCandidate =
        turn.preparation?.state === 'resolved'
          ? tryPreparedCandidateFromResponse(turn.preparation.result)
          : null;
      if (
        turn.id !== accepted.turnId ||
        turn.threadId !== administrationThreadId ||
        turn.owner.kind !== 'workspace' ||
        turn.owner.workspaceId !== accepted.workspaceId ||
        (receipt && !turn.preparation) ||
        (turn.preparation?.state === 'resolved' &&
          (turn.status !== 'completed' ||
            !resolvedCandidate ||
            turn.preparation.result.requestId !== requestId ||
            (expectedCandidate &&
              !sameCandidateRef(expectedCandidate, turn.preparation.result.authoredCandidate)))) ||
        (expectedCandidate &&
          turn.preparation?.state === 'recovery-required' &&
          !sameCandidateRef(expectedCandidate, turn.preparation.authoredCandidate))
      )
        throw new Error('Preparation observation unavailable.');
      return {
        preparation: turn.preparation,
        resolvedCandidate,
        running: !isSealedTurnTerminal(turn.status) || turn.preparation?.state === 'pending',
        failureText: recordedFailureText(turn.error, null),
      };
    },
    retry: false,
    refetchOnMount: 'always',
    refetchInterval: (query) =>
      query.state.status === 'success' && query.state.data?.running ? 1000 : false,
  });
  const preparationTurn =
    accepted && observation.isSuccess && observation.isFetchedAfterMount
      ? observation.data
      : undefined;
  const observed = preparationTurn?.preparation;
  const preparing =
    preparation.locked ||
    held(prepare) ||
    Boolean(accepted && (preparationTurn?.running || (!preparationTurn && !observation.isError)));
  const resolvedCandidate = preparationTurn?.resolvedCandidate ?? recovered;
  const displayedCandidate = resolvedCandidate
    ? resolvedCandidate
    : observed?.state === 'recovery-required' &&
        authored &&
        sameCandidateRef(authored.recoverFrom, observed.authoredCandidate)
      ? authored
      : receipt || observed
        ? null
        : candidate;
  useEffect(() => {
    if (
      administrationWorkspaceId &&
      administrationThreadId &&
      observed &&
      !preparationTurn?.running
    ) {
      void queryClient.invalidateQueries({
        queryKey: chatKeys.items(administrationWorkspaceId, administrationThreadId),
      });
    }
  }, [
    administrationWorkspaceId,
    administrationThreadId,
    observed,
    preparationTurn?.running,
    queryClient,
  ]);
  const sameSource =
    candidate && prepareInput ? candidateMatchesInput(candidate, prepareInput) : false;
  // An authored candidate alone does not prove that its preparation Turn has ended.
  const canPrepareAgain =
    preparationTurn &&
    !preparationTurn.running &&
    (observed?.state === 'failed' || observed?.state === 'recovery-required') &&
    (previousPreparation ? previousPreparation.requestId === requestId : !receipt && sameSource);
  const actionsBlocked =
    sendBlocked || candidateBlocked || candidateHidden || disconnected || preparing;
  const prepareDisabled =
    !preparation.send ||
    actionsBlocked ||
    Boolean(accepted && !preparationTurn) ||
    !prepareInput ||
    (!canPrepareAgain && (sameSource || previousPreparation !== undefined)) ||
    (replaceMode === 'now' && !replaceNow);
  const recoveryDisabled =
    actionsBlocked ||
    !preparationTurn ||
    !administrationThreadId ||
    (displayedCandidate?.kind === 'authored' &&
      prepare?.operation === 'worker-environment.recover' &&
      prepare.reference === displayedCandidate.recoverFrom.contentDigest);
  function refreshPreparation() {
    if (administrationWorkspaceId && administrationThreadId)
      return queryClient.invalidateQueries(
        { queryKey: chatKeys.items(administrationWorkspaceId, administrationThreadId) },
        { throwOnError: true }
      );
  }
  function submitPrepare() {
    if (prepareDisabled || !prepareInput) return;
    const press = changes.forms.bind(
      prepareEnvironment,
      { ...preparationTarget, request: prepareInput },
      preparation.base,
      queryClient
    );
    void press
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (result, requestId) => {
          if (result.workspaceId === administrationWorkspaceId)
            setAcceptedTurn({
              workspaceId: result.workspaceId,
              turnId: result.turnId,
              requestId,
              input: prepareInput,
            });
        },
      })
      .then((s) => {
        if (s && s.phase !== 'confirmed') void refreshPreparation()?.catch(() => {});
      });
  }
  function submitRecovery(candidate: RecoverableCandidate) {
    if (recoveryDisabled || !administrationThreadId) return;
    const form = changes.forms.bind(
      recoverEnvironment,
      { ...preparationTarget, candidate },
      { values: {}, revision: null },
      queryClient
    );
    void form
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (result) => setRecovery(tryPreparedCandidateFromResponse(result)),
      })
      .then((s) => {
        if (s && s.phase !== 'confirmed') void refreshPreparation()?.catch(() => {});
      });
  }
  return (
    <Card className="flex flex-col gap-3">
      {administrationVisible ? (
        <>
          <div>
            <h3 className="font-bold text-fg-strong">Prepare an Agent environment</h3>
            <p className="mt-1 text-xs text-fg-muted">
              The selected Server Agent manifest supplies its actual runtime image. Activating a
              candidate changes later admissions using that Agent across every Workspace and
              profile.
            </p>
          </div>
          {agentConfigs.isError ? (
            <InlineAlert
              message="Couldn't load Server Agent configurations."
              onRetry={() => void agentConfigs.refetch()}
            />
          ) : agents.length ? (
            <div className="grid gap-3 md:grid-cols-2">
              <Picker
                label="Server Agent configuration"
                items={agents.map((item) => ({
                  id: item.key.instanceId,
                  label: item.key.instanceId,
                }))}
                selectedKey={selectedAgentId}
                isDisabled={preparing}
                onSelectionChange={(key) => preparation.edit({ selectedAgentId: String(key) })}
              />
              <Picker
                label="Activation impact"
                items={[
                  { id: 'later', label: 'Later Agent admissions' },
                  { id: 'now', label: 'Replace current Thread now' },
                ]}
                selectedKey={replaceMode}
                isDisabled={preparing}
                onSelectionChange={(key) =>
                  preparation.edit({ replaceMode: key === 'now' ? 'now' : 'later' })
                }
              />
            </div>
          ) : agentConfigs.isSuccess ? (
            <p className="text-sm text-fg-muted">
              No published Server Agent configuration is available.
            </p>
          ) : (
            <Skeleton lines={2} />
          )}
          {agentConfig.isError ? (
            <InlineAlert
              message="Couldn't read the selected Server Agent configuration."
              onRetry={() => void agentConfig.refetch()}
            />
          ) : null}
          {agentConfig.isSuccess && !source ? (
            <p role="alert" className="text-sm font-bold text-negative-fg">
              The selected configuration does not contain a usable Agent id and runtime image
              declaration.
            </p>
          ) : null}
          {source && agentConfiguration ? (
            <div className="text-xs text-fg-muted">
              <p>Agent {source.agentId}</p>
              <p className="break-all">
                Configuration revision {agentConfiguration.expectedRevision}
              </p>
              <p className="break-all">Target generation {agentConfiguration.targetGeneration}</p>
            </div>
          ) : null}
          {replaceMode === 'now' ? (
            <div className="flex flex-col gap-3 rounded-ok border border-border bg-sunken p-3">
              {!workspaceId ? (
                <p className="text-sm text-fg-muted">
                  Select one of your workspaces in the sidebar, or open another person's workspace
                  above.
                </p>
              ) : (
                <Picker
                  label="Current Thread to replace"
                  items={(threads.data ?? []).map((thread) => ({
                    id: thread.id,
                    label: thread.name ?? thread.id,
                  }))}
                  selectedKey={selectedThreadId}
                  isDisabled={preparing || threads.isLoading}
                  onSelectionChange={(key) => preparation.edit({ selectedThreadId: String(key) })}
                />
              )}
              <TextAreaField
                label="Successor Turn prompt"
                value={prompt}
                isDisabled={preparing}
                onChange={(prompt) => preparation.edit({ prompt })}
                placeholder="Write the exact prompt for the ordinary successor Turn"
              />
            </div>
          ) : null}
          {!administrationThreadId ? (
            <p className="text-sm text-fg-muted">
              Send a first message in the private administration conversation above and wait for its
              reply. Once that conversation has started, Prepare candidate becomes available.
            </p>
          ) : null}
          <ChangeStatus changes={changes} state={prepare} refresh={refreshPreparation} />
          {currentAttempt &&
          recovery === null &&
          prepare?.operation === 'worker-environment.recover' ? (
            <InlineAlert message="Could not recover the original result." />
          ) : null}
          {held(prepare) ? null : accepted && observation.isError ? (
            <InlineAlert
              message="Preparation outcome unavailable. Could not read the preparation Turn."
              onRetry={() => void observation.refetch()}
            />
          ) : preparationTurn?.running ? (
            <p role="status" className="text-sm text-fg-muted">
              Preparation is still running.
            </p>
          ) : observed?.state === 'failed' || observed?.state === 'recovery-required' ? (
            <InlineAlert
              message={
                preparationTurn?.failureText ??
                'No preparation result is available. Inspect the private Turn.'
              }
            />
          ) : null}
          <div className="flex justify-end">
            <Button
              isDisabled={prepareDisabled}
              aria-describedby={waitDescription}
              onPress={submitPrepare}
            >
              {preparing ? 'Preparing…' : canPrepareAgain ? 'Prepare again' : 'Prepare candidate'}
            </Button>
          </div>
        </>
      ) : null}
      {administrationVisible && candidateLoading ? (
        <Skeleton lines={5} />
      ) : administrationVisible && candidateError ? (
        <InlineAlert
          message="Couldn't inspect the prepared candidate."
          onRetry={onRetryCandidate}
        />
      ) : null}
      {displayedCandidate?.kind === 'resolved' &&
      displayedCandidate.details.replaceNow &&
      displayedCandidate.details.replaceNow.workspaceId !== workspaceId ? (
        candidateHidden ? null : (
          <div className="rounded-ok border border-border bg-sunken p-3">
            <p className="text-sm font-bold text-fg-strong">
              Prepared replacement targets another Workspace
            </p>
            <p className="mt-1 break-all text-xs text-fg-muted">
              Select Workspace {displayedCandidate.details.replaceNow.workspaceId} with the global
              switcher to review its exact Thread, storage group, and successor prompt.
            </p>
          </div>
        )
      ) : displayedCandidate?.kind === 'resolved' ? (
        <PreparedCandidateReview
          candidate={displayedCandidate}
          disconnected={disconnected}
          confirmationBlocked={candidateBlocked}
          hidden={candidateHidden}
        />
      ) : displayedCandidate?.kind === 'authored' ? (
        candidateHidden ? null : (
          <RecoverableCandidateCard
            candidate={displayedCandidate}
            disabled={recoveryDisabled}
            waitDescription={waitDescription}
            onRecover={() => submitRecovery(displayedCandidate)}
          />
        )
      ) : accepted || preparing || candidateHidden || candidateLoading || candidateError ? null : (
        <div className="rounded-ok border border-border bg-sunken p-3">
          <p className="text-sm font-bold text-fg-strong">No environment candidate</p>
          <p className="mt-1 text-xs text-fg-muted">
            Prepare from a published Agent manifest or ask the private administration conversation
            to prepare one. Only its structured Artifact is eligible for activation or recovery.
          </p>
        </div>
      )}
    </Card>
  );
}

/** Result-only recovery for the newest exact authored candidate without a resolved successor. */
function RecoverableCandidateCard({
  candidate,
  disabled,
  waitDescription,
  onRecover,
}: {
  candidate: RecoverableCandidate;
  disabled: boolean;
  waitDescription: string | undefined;
  onRecover: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-ok border border-border bg-sunken p-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-bold text-fg-strong">Authored candidate needs recovery</h3>
            <StatusLight tone="notice">Recovery required</StatusLight>
          </div>
          <p className="mt-1 break-all text-sm text-fg">
            Agent {candidate.details.target.agentId} · configuration revision{' '}
            {candidate.details.configuration.expectedRevision} · target generation{' '}
            {candidate.details.configuration.targetGeneration}
          </p>
        </div>
        <Button isDisabled={disabled} aria-describedby={waitDescription} onPress={onRecover}>
          Recover result
        </Button>
      </div>
      <p className="break-all text-xs text-fg-muted">
        Authored Artifact {candidate.recoverFrom.artifactId} v
        {candidate.recoverFrom.artifactVersion} · {candidate.recoverFrom.contentDigest}
      </p>
      <p className="text-xs text-fg-muted">
        Recovery uses the immutable declaration, configuration revision, audience, and affected
        storage group from this Artifact. It cannot dispatch another image build or acquisition.
      </p>
    </div>
  );
}

/** Human review and one-shot activation for an exact structured candidate Artifact. */
function PreparedCandidateReview({
  candidate,
  confirmationBlocked,
  hidden,
  disconnected,
}: {
  candidate: PreparedCandidate;
  confirmationBlocked: boolean;
  hidden: boolean;
  disconnected: boolean;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const changes = useSentChanges(client);
  const activation = changes.forms.bind(
    activateEnvironment,
    candidate,
    { values: {}, revision: null },
    queryClient
  );
  const { state } = activation;
  const recipient = useRecipient(activation.key);
  const [activated, setActivated] = useState<ActivationResult>();
  const blocked = hidden || confirmationBlocked || disconnected || !!state || !activation.send;
  function activate() {
    void activation.send?.(undefined, { signal: recipient(), confirmed: setActivated });
  }
  return (
    <div className="ok-card flex flex-col gap-3 rounded-ok-lg border border-separator bg-card p-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {hidden ? (
            <p className="text-sm text-fg">{timelineCopy.hiddenCandidate}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-bold text-fg-strong">Prepared environment change</h3>
                <StatusLight tone="notice">Ready for review</StatusLight>
              </div>
              <p className="mt-1 text-sm text-fg">
                Agent {candidate.details.target.agentId} · all later admissions across Workspaces
                and profiles
              </p>
              <p className="break-all text-xs text-fg-muted">
                Configuration revision {candidate.details.configuration.expectedRevision} · target
                generation {candidate.details.configuration.targetGeneration}
              </p>
            </>
          )}
        </div>
        <Modal trigger={<Button isDisabled={blocked}>Review activation</Button>}>
          <Dialog title="Activate prepared candidate?">
            {hidden ? (
              <p>{timelineCopy.hiddenCandidate}</p>
            ) : (
              <>
                <CandidateFacts candidate={candidate} />
                <p className="break-all text-xs text-fg-muted">
                  Exact confirmation: {candidate.activationConfirmation}
                </p>
                <p className="font-bold text-negative-fg">
                  This writes the exact shared Agent manifest. If immediate replacement is selected,
                  it also fences the displayed retained environment group and submits the displayed
                  prompt as an ordinary successor Turn. Unknown results require inspection and a
                  fresh candidate.
                </p>
              </>
            )}
            <DialogFooter>
              <Button slot="close" variant="secondary">
                Cancel
              </Button>
              <Button
                slot="close"
                variant="negative"
                isDisabled={blocked}
                onPress={() => {
                  if (blocked) return;
                  activate();
                }}
              >
                Activate candidate
              </Button>
            </DialogFooter>
          </Dialog>
        </Modal>
      </div>
      {hidden ? null : <CandidateFacts candidate={candidate} compact />}
      <ChangeStatus
        changes={changes}
        state={state}
        refresh={() =>
          queryClient.invalidateQueries(
            { queryKey: ['settings', 'administration', 'agent-config'] },
            { throwOnError: true }
          )
        }
      />
      {activated && !hidden ? <ActivationResultCard result={activated} /> : null}
    </div>
  );
}

/** Displays immutable candidate identity and names-only defaults before confirmed admission. */
function CandidateFacts({
  candidate,
  compact = false,
}: {
  candidate: PreparedCandidate;
  compact?: boolean;
}) {
  const { details, resolvedCandidate } = candidate;
  return (
    <div className="flex flex-col gap-1 text-xs text-fg-muted">
      <p className="break-all">
        Resolved Artifact {resolvedCandidate.artifactId} v{resolvedCandidate.artifactVersion} ·{' '}
        {resolvedCandidate.contentDigest}
      </p>
      <p className="break-all">
        Authored Artifact {details.authoredCandidate.artifactId} v
        {details.authoredCandidate.artifactVersion} · {details.authoredCandidate.contentDigest}
      </p>
      <p>Agent {details.target.agentId}</p>
      <p className="break-all">Configuration revision {details.configuration.expectedRevision}</p>
      <p className="break-all">Target generation {details.configuration.targetGeneration}</p>
      <p>
        Image {details.image.digest} · {details.image.platform.os}/
        {details.image.platform.architecture}
      </p>
      {details.image.environmentDefaults ? (
        <>
          <p className="break-all">
            Environment defaults {details.image.environmentDefaults.defaultsDigest}
          </p>
          <p>Default names: {details.image.environmentDefaults.names.join(', ') || 'None'}</p>
          <p>Default values apply only to this activation.</p>
        </>
      ) : null}
      <p>
        Storage layout {details.image.storageLayout.family ?? 'unlabeled'} /
        {details.image.storageLayout.version ?? 'unversioned'} · user{' '}
        {details.image.storageLayout.uid}:{details.image.storageLayout.gid} · working directory{' '}
        {details.image.storageLayout.workingDirectory}
      </p>
      <p>
        Persistent targets:{' '}
        {details.image.storageLayout.targets.map(({ target }) => target).join(', ')}
      </p>
      {!compact || details.affectedStorage.length ? (
        <p className="break-all">
          Affected storage:{' '}
          {details.affectedStorage.length
            ? details.affectedStorage
                .map(
                  ({ expectedRevision, storageRef }) =>
                    `${storageRef} at revision ${expectedRevision}`
                )
                .join(', ')
            : 'None; resident work remains unchanged.'}
        </p>
      ) : null}
      {details.replaceNow ? (
        <>
          <p className="break-all">
            Replace now: Workspace {details.replaceNow.workspaceId} · Thread{' '}
            {details.replaceNow.threadId}
          </p>
          <p className="whitespace-pre-wrap">Successor prompt: {details.replaceNow.prompt}</p>
        </>
      ) : (
        <p>Activation changes later Agent admissions across every Workspace and profile.</p>
      )}
    </div>
  );
}

function ActivationResultCard({ result }: { result: ActivationResult }) {
  const incomplete =
    result.configuration === null ||
    result.affected.some((environment) => environment.disposition === 'unknown');
  const body = (
    <>
      <p className="text-sm font-bold text-fg-strong">Activation command result</p>
      {result.configuration ? (
        <p className="break-all text-xs text-fg-muted">
          Agent configuration written at revision {result.configuration.revision}
        </p>
      ) : (
        <p className="text-xs text-fg-muted">No configuration write was confirmed.</p>
      )}
      {result.affected.map((environment) => (
        <p key={environment.storageRef} className="break-all text-xs text-fg-muted">
          {environment.storageRef} · expected revision {environment.expectedRevision} ·{' '}
          {environment.disposition}
        </p>
      ))}
      {incomplete ? (
        <p className="mt-2 text-sm font-bold text-negative-fg">
          Activation is incomplete or includes an unknown host result. Inspect the exact
          configuration and environment status, then prepare a fresh candidate.
        </p>
      ) : null}
      {result.replaceNow ? (
        <p className="mt-2 whitespace-pre-wrap text-xs text-fg-muted">
          Successor Turn prompt: {result.replaceNow.prompt}
        </p>
      ) : null}
    </>
  );
  const className = 'rounded-ok border border-border bg-sunken p-3';
  if (incomplete) {
    return (
      <div role="alert" aria-label="Activation command result" className={className}>
        {body}
      </div>
    );
  }
  return (
    <div role="status" aria-label="Activation command result" className={className}>
      {body}
    </div>
  );
}

function EnvironmentRow({
  environment,
  onInspect,
  onPurge,
  pending,
  purgeBlocked,
}: {
  environment: WorkerEnvironmentSummary;
  onInspect: () => void;
  onPurge: () => void;
  pending: boolean;
  purgeBlocked: boolean;
}) {
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-fg-strong">
            Environment {shortRef(environment.storageRef)}
          </span>
          <StatusLight tone={environmentTone(environment.state)}>{environment.state}</StatusLight>
        </div>
        <p className="mt-1 text-xs text-fg-muted">
          Revision {environment.revision} · {environment.layout.targets.length} retained targets ·{' '}
          {environment.contributors.length} contributors
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="sm" isDisabled={pending} onPress={onInspect}>
          Refresh status
        </Button>
        <Modal
          trigger={
            <Button variant="negative" size="sm" isDisabled={pending || purgeBlocked}>
              Delete
            </Button>
          }
        >
          <Dialog title="Delete this Sandbox?">
            <p>
              This deletes the complete Sandbox and its stored files. This action cannot be undone.
            </p>
            <p className="break-all text-xs text-fg-muted">
              Sandbox {environment.storageRef} at revision {environment.revision}
            </p>
            <p className="text-xs text-fg-muted">
              Retained targets: {environment.layout.targets.map(({ target }) => target).join(', ')}
            </p>
            <DialogFooter>
              <Button slot="close" variant="secondary">
                Cancel
              </Button>
              <Button slot="close" variant="negative" onPress={onPurge}>
                Delete environment
              </Button>
            </DialogFooter>
          </Dialog>
        </Modal>
      </div>
    </ListRow>
  );
}

function PurgeResult({ outcome }: { outcome: 'purged' | 'retained' }) {
  return (
    <Card>
      <p role="status" className="text-sm text-fg">
        {outcome === 'purged'
          ? 'The Sandbox was deleted.'
          : 'The Sandbox was kept because it cannot be deleted in its current state.'}
      </p>
    </Card>
  );
}

function EnvironmentStatus({
  status,
  observedAt,
  retained = false,
}: {
  status: GetWorkerEnvironmentStatusResponse;
  observedAt: string | null;
  retained?: boolean;
}) {
  return (
    <Card className="flex flex-col gap-2">
      <h3 className="font-bold text-fg-strong">
        Environment {shortRef(status.environment.storageRef)}
      </h3>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-fg">Core association</span>
        <StatusLight tone={environmentTone(status.environment.state)}>
          {status.environment.state}
        </StatusLight>
        <span className="text-xs text-fg-muted">revision {status.environment.revision}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-fg">Host storage</span>
        <StatusLight tone={environmentTone(status.storage.state)}>
          {status.storage.state}
        </StatusLight>
      </div>
      <p className="text-sm text-fg">
        {status.storage.attachment
          ? `Attached at generation ${status.storage.attachment.generation}.`
          : 'No current attachment.'}
      </p>
      <p className="text-xs text-fg-muted">
        Available capacity {formatBytes(status.storage.capacity.availableBytes)} of{' '}
        {formatBytes(status.storage.capacity.totalBytes)}.
      </p>
      <ObservedState observedAt={observedAt} retained={retained} staleAfterMs={5 * 60_000} />
      <p className="text-xs text-fg-muted">Host availability alone does not authorize reuse.</p>
      {status.storage.state === 'unknown' ? (
        <p className="text-sm font-bold text-negative-fg">
          The host result is unknown. Inspect again before requesting another effect.
        </p>
      ) : null}
    </Card>
  );
}

function environmentTone(
  state: WorkerEnvironmentSummary['state'] | GetWorkerEnvironmentStatusResponse['storage']['state']
): StatusTone {
  if (state === 'idle' || state === 'available') return 'positive';
  if (state === 'attached' || state === 'reserved' || state === 'initializing')
    return 'informative';
  if (
    state === 'unknown' ||
    state === 'incomplete' ||
    state === 'conflicted' ||
    state === 'missing'
  )
    return 'negative';
  return 'notice';
}

function shortRef(storageRef: string): string {
  return storageRef.slice(-8);
}

function formatBytes(bytes: number): string {
  return new Intl.NumberFormat(undefined, {
    notation: 'compact',
    style: 'unit',
    unit: 'byte',
  }).format(bytes);
}

/** Finds newest environment and catalog candidates from one authorized private Thread read. */
async function discoverAdministrationCandidates(
  client: CoreClient,
  workspaceId: string,
  threadId: string,
  references: readonly { artifactId: string; artifactVersion: number }[]
): Promise<{
  configuration: ConfigurationCandidate | null;
  environment: EnvironmentCandidate | null;
}> {
  const candidates: EnvironmentCandidate[] = [];
  const outcomes: ApplyAdministrationConfigurationResponse[] = [];
  let configuration: ConfigurationCandidate | null = null;
  for (const reference of references.toReversed()) {
    const artifact = await client.operations['artifact.read']({
      workspaceId,
      artifactId: reference.artifactId,
    });
    if (
      artifact.id !== reference.artifactId ||
      artifact.version !== reference.artifactVersion ||
      artifact.version !== 1 ||
      artifact.workspaceId !== workspaceId ||
      artifact.threadId !== threadId ||
      artifact.status !== 'ready' ||
      artifact.origin.kind !== 'turn-output' ||
      artifact.origin.threadId !== threadId ||
      artifact.content.format !== 'json'
    ) {
      continue;
    }
    let content: unknown;
    try {
      content = JSON.parse(artifact.content.body);
    } catch {
      continue;
    }
    const artifactRef = {
      artifactId: artifact.id,
      artifactVersion: 1 as const,
      contentDigest: artifact.contentDigest,
    };
    const resolved = WorkerEnvironmentResolvedCandidateArtifactSchema.safeParse(content);
    if (resolved.success) {
      const binding = {
        affectedStorage: resolved.data.affectedStorage,
        configuration: resolved.data.configuration,
        image: resolved.data.image,
        replaceNow: resolved.data.replaceNow,
        resolvedCandidate: artifactRef,
        target: resolved.data.target,
      };
      candidates.push({
        activationConfirmation: workerEnvironmentActivationConfirmation(binding),
        details: resolved.data,
        kind: 'resolved',
        resolvedCandidate: artifactRef,
      });
      continue;
    }
    const authored = WorkerEnvironmentAuthoredCandidateArtifactSchema.safeParse(content);
    if (authored.success) {
      candidates.push({
        details: authored.data,
        kind: 'authored',
        origin: artifact.origin,
        recoverFrom: artifactRef,
      });
      continue;
    }
    const catalog = ConfigurationCandidateArtifactSchema.safeParse(content);
    if (catalog.success) {
      if (!configuration) {
        configuration = { candidate: artifactRef, details: catalog.data, outcome: null };
      }
      continue;
    }
    const preUpdatePolicy = PreUpdatePolicyConfigurationCandidateSchema.safeParse(content);
    if (preUpdatePolicy.success) {
      if (!configuration) {
        configuration = {
          candidate: artifactRef,
          details: preUpdatePolicy.data,
          outcome: null,
          preparedBeforeUpdate: true,
        };
      }
      continue;
    }
    const outcome = ApplyAdministrationConfigurationResponseSchema.safeParse(content);
    if (outcome.success) outcomes.push(outcome.data);
  }
  if (configuration) {
    const selected = configuration;
    const recorded =
      outcomes.find(
        (outcome) =>
          outcome.candidate.artifactId === selected.candidate.artifactId &&
          outcome.candidate.artifactVersion === selected.candidate.artifactVersion &&
          outcome.candidate.contentDigest === selected.candidate.contentDigest
      ) ?? null;
    configuration = { ...selected, outcome: recorded };
  }
  let environment: EnvironmentCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.kind === 'resolved') {
      environment = candidate;
      break;
    }
    const alreadyResolved = candidates.some(
      (other) =>
        other.kind === 'resolved' &&
        sameCandidateRef(other.details.authoredCandidate, candidate.recoverFrom)
    );
    if (!alreadyResolved) {
      environment = candidate;
      break;
    }
  }
  return { configuration, environment };
}

function tryPreparedCandidateFromResponse(
  response: PrepareWorkerEnvironmentResponse
): PreparedCandidate | null {
  const parsed = WorkerEnvironmentResolvedCandidateArtifactSchema.safeParse({
    affectedStorage: response.affectedStorage,
    authoredCandidate: response.authoredCandidate,
    configuration: response.configuration,
    image: response.image,
    kind: 'worker-environment-resolved-candidate',
    replaceNow: response.replaceNow,
    schemaVersion: 1,
    target: response.target,
  });
  if (!parsed.success) return null;
  const expectedConfirmation = workerEnvironmentActivationConfirmation({
    affectedStorage: parsed.data.affectedStorage,
    configuration: parsed.data.configuration,
    image: parsed.data.image,
    replaceNow: parsed.data.replaceNow,
    resolvedCandidate: response.resolvedCandidate,
    target: parsed.data.target,
  });
  if (response.activationConfirmation !== expectedConfirmation) return null;
  return {
    activationConfirmation: expectedConfirmation,
    details: parsed.data,
    kind: 'resolved',
    resolvedCandidate: response.resolvedCandidate,
  };
}

function readAgentEnvironmentSource(
  document: Record<string, unknown>
): { agentId: string; declaration: unknown } | null {
  if (typeof document.id !== 'string') return null;
  if (!isRecord(document.runtime) || !Object.hasOwn(document.runtime, 'image')) return null;
  return { agentId: document.id, declaration: document.runtime.image };
}

function prepareRequest(
  input: Omit<PrepareInput, 'declaration'> & { declaration: unknown }
): PrepareInput | null {
  const parsed = WorkerEnvironmentPrepareInputSchema.omit({ requestId: true }).safeParse(input);
  return parsed.success ? parsed.data : null;
}

function candidateMatchesInput(candidate: EnvironmentCandidate, input: PrepareInput): boolean {
  return (
    sameConfigReadSet(candidate.details.configuration, input.configuration) &&
    candidate.details.target.agentId === input.target.agentId &&
    JSON.stringify(candidate.details.replaceNow) === JSON.stringify(input.replaceNow)
  );
}

function samePrepareInput(left: PrepareInput, right: PrepareInput): boolean {
  return (
    left.administrationThreadId === right.administrationThreadId &&
    sameConfigReadSet(left.configuration, right.configuration) &&
    left.target.agentId === right.target.agentId &&
    JSON.stringify(left.declaration) === JSON.stringify(right.declaration) &&
    JSON.stringify(left.replaceNow) === JSON.stringify(right.replaceNow)
  );
}

function sameCandidateRef(
  left: WorkerEnvironmentCandidateRef,
  right: WorkerEnvironmentCandidateRef
): boolean {
  return (
    left.artifactId === right.artifactId &&
    left.artifactVersion === right.artifactVersion &&
    left.contentDigest === right.contentDigest
  );
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}
