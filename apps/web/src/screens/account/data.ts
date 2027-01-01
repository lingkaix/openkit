import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { type QueryClient, useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { defineForm, type FormDefinition } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { operationFailure } from '../../app/operation-failure';
import { type ChangeSnapshot, held, useSentChanges } from '../../app/sent-change';
import { chatKeys, useCurrentWorkspaceId } from '../chat/data';
import { parseWorkspaceFreezeRefusal } from '../workspace-freeze';
import { useWorkspaceStore } from '../workspace-store';
import { useAccountVisit } from './AccountScope';
import { notSentMessage, RequestNotSentError } from './account-visit';
import {
  beginWorkspaceLeave,
  completeWorkspaceLeave,
  resumeWorkspaceReads,
  watchWorkspaceLeave,
  workspaceQueryFilter,
} from './leave-scope';
import {
  accountAdmissionKey,
  myInvitationsKey,
  useAccountAdmission,
  waitForSetupAnswer,
} from './session';

/** One authorized Workspace summary returned by the protected account read. */
export type AccountWorkspaceSummary = Awaited<
  ReturnType<CoreClient['operations']['workspace.list']>
>['items'][number];

/** One member-visible Workspace member. */
export type AccountWorkspaceMember = Awaited<
  ReturnType<CoreClient['operations']['workspace.member-list']>
>['items'][number];

/** One member-visible Workspace invitation. */
export type AccountWorkspaceInvitation = Awaited<
  ReturnType<CoreClient['operations']['workspace.invitation-list']>
>['items'][number];

/** Authoritative current-user invitation collection. */
type MyInvitationCollection = Awaited<
  ReturnType<CoreClient['operations']['workspace.my-invitation-list']>
>;

/** Safe client projection of one failed sharing operation. */
export interface WorkspaceSharingFailure {
  /** Stable failure code used for bounded presentation. */
  code: string;
  /** Safe plain-language message containing no transient input. */
  message: string;
}

/** Exact current member removal command. */
export interface RemoveMemberVariables {
  workspaceId: string;
  userId: string;
  expectedRevision: number;
}

/** Exact current invitation revocation command. */
export interface RevokeInvitationVariables {
  workspaceId: string;
  invitationId: string;
  expectedRevision: number;
}

/** Exact current Workspace ownership-transfer command. */
export interface TransferOwnershipVariables {
  workspaceId: string;
  targetUserId: string;
  expectedRegistryRevision: number;
}

/** One pending current-user invitation decision. */
export interface MyInvitationDecisionVariables {
  /** Exact invitation identity. */
  invitationId: string;
  /** Exact current invitation revision. */
  expectedRevision: number;
  /** Existing decision operation selected by the user. */
  operation: 'accept' | 'decline';
}

/** One confirmed leave of the selected active non-owner membership. */
export interface LeaveWorkspaceVariables {
  /** Exact selected Workspace identity. */
  workspaceId: string;
  /** Exact current membership revision. */
  expectedRevision: number;
}

/** Member-management collection keys, scoped to one exact Workspace. */
export const memberManagementKeys = {
  members: (workspaceId: string) => ['account', 'workspace-members', workspaceId] as const,
  invitations: (workspaceId: string) => ['account', 'workspace-invitations', workspaceId] as const,
};

/** Keep only the public reason and the code needed to reload sharing or admission. */
function safeSharingFailure(error: unknown): WorkspaceSharingFailure {
  const local = notSentMessage(error);
  if (local) return { code: 'not_sent', message: local };
  const refusal = parseWorkspaceFreezeRefusal(error);
  if (refusal?.retryable) {
    return {
      code: 'workspace_frozen',
      message: 'A backup is in progress. Retry this action shortly after the freeze clears.',
    };
  }
  if (refusal)
    return {
      code: 'workspace_blocked',
      message: 'Workspace sharing operation failed. Check the Workspace before trying again.',
    };
  const result = operationFailure(error);
  if (result.kind !== 'refused' || !(error instanceof ApiCallError)) {
    return {
      code: 'unknown',
      message: "We couldn't confirm the change. Check the current records before trying again.",
    };
  }
  const code =
    error.status === 401
      ? 'unauthenticated'
      : error.status === 403
        ? 'forbidden'
        : (error.code ?? 'refused');
  if (code === 'owner_transfer_required')
    return { code, message: 'Transfer ownership before leaving this Workspace.' };
  const fallback =
    code === 'unauthenticated'
      ? 'Please sign in again.'
      : code === 'forbidden' || code === 'workspace_access_denied'
        ? 'Workspace access denied.'
        : 'OpenKit refused the change. Check the current Workspace records.';
  return { code, message: result.reason ?? fallback };
}

/** Project only the public sharing message from the live refusal. A later
 * decision about the same invitation gets a different request ID. */
function useSharingReplies(changes: ReturnType<typeof useSentChanges>, scope: string) {
  const [failures, setFailures] = useState<Record<string, string>>({});
  const target = useRef(new AbortController());
  useLayoutEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    target.current = controller;
    return () => controller.abort();
  }, [scope]);
  return {
    failures,
    callbacks(
      key: string,
      confirmed?: () => void,
      onRefusal?: (failure: WorkspaceSharingFailure) => void
    ) {
      return {
        signal: target.current.signal,
        confirmed,
        refused(error: unknown) {
          const state = changes.get(key);
          if (state?.phase !== 'refused') return;
          const failure = safeSharingFailure(error);
          setFailures((prev) => ({ ...prev, [state.requestId]: failure.message }));
          onRefusal?.(failure);
        },
      };
    },
  };
}

function needsAccessCheck(error: WorkspaceSharingFailure) {
  return (
    error.code === 'workspace_access_denied' ||
    error.code === 'unauthenticated' ||
    error.code === 'forbidden'
  );
}

/** Preserves projected labels across pending/accepted mutation replies while clearing terminal ones. */
function mergeProjectedInvitation(
  previous: AccountWorkspaceInvitation,
  incoming: AccountWorkspaceInvitation
): AccountWorkspaceInvitation {
  if (incoming.effectiveStatus === 'pending' || incoming.effectiveStatus === 'accepted') {
    return {
      ...incoming,
      workspaceName:
        incoming.workspaceName !== undefined ? incoming.workspaceName : previous.workspaceName,
      inviterName: incoming.inviterName !== undefined ? incoming.inviterName : previous.inviterName,
      inviteeName: incoming.inviteeName !== undefined ? incoming.inviteeName : previous.inviteeName,
    };
  }
  return {
    ...incoming,
    workspaceName: null,
    inviterName: null,
    inviteeName: null,
  };
}

/** Preserves projected active member displayName across raw mutation replies while clearing removed ones. */
function mergeProjectedMember(
  previous: AccountWorkspaceMember,
  incoming: AccountWorkspaceMember
): AccountWorkspaceMember {
  if (incoming.status === 'active') {
    return {
      ...incoming,
      displayName: incoming.displayName !== undefined ? incoming.displayName : previous.displayName,
    };
  }
  return {
    ...incoming,
    displayName: null,
  };
}

/** Replaces one exact invitation row while preserving collection order and siblings. */
function replaceInvitation(
  current: MyInvitationCollection | undefined,
  invitation: AccountWorkspaceInvitation
): MyInvitationCollection | undefined {
  return current
    ? {
        items: current.items.map((item) =>
          item.invitationId === invitation.invitationId && item.revision <= invitation.revision
            ? mergeProjectedInvitation(item, invitation)
            : item
        ),
      }
    : current;
}

/** Resolves the exact selected authorized Workspace without scanning another collection. */
function useSelectedAccountWorkspace() {
  const selectedWorkspaceId = useCurrentWorkspaceId();
  const { data: admission } = useAccountAdmission({ enabled: false });

  return {
    selectedWorkspace:
      admission?.items.find((item) => item.workspace.id === selectedWorkspaceId) ?? null,
    selectedWorkspaceId,
  };
}

export function invitationList(client: CoreClient, workspaceId: string) {
  return {
    queryKey: memberManagementKeys.invitations(workspaceId),
    queryFn: () =>
      waitForSetupAnswer(client.operations['workspace.invitation-list']({ workspaceId })),
    retry: false,
    structuralSharing: false,
  };
}

export function shareableWorkspace(row: AccountWorkspaceSummary) {
  return (
    (row.membershipStatus === 'active' || row.accessCause === 'administrator') &&
    row.workspace.kind !== 'personal'
  );
}

// The registry write changes ownership, not the membership revisions.
function settleOwnership(queryClient: QueryClient, workspace: AccountWorkspaceSummary) {
  const id = workspace.workspace.id;
  const latest = queryClient
    .getQueryData<{ items: AccountWorkspaceSummary[] }>(accountAdmissionKey)
    ?.items.find((row) => row.workspace.id === id);
  if (latest && latest.registryRevision > workspace.registryRevision) return;
  queryClient.setQueryData<Awaited<ReturnType<CoreClient['operations']['workspace.list']>>>(
    accountAdmissionKey,
    (current) =>
      current && {
        items: current.items.map((item) => (item.workspace.id === id ? workspace : item)),
      }
  );
  queryClient.setQueryData<Awaited<ReturnType<CoreClient['operations']['workspace.member-list']>>>(
    memberManagementKeys.members(id),
    (current) =>
      current && {
        items: current.items.map((item) =>
          item.status === 'active'
            ? { ...item, isOwner: item.userId === workspace.ownerUserId }
            : item
        ),
      }
  );
}

type Invitations = Awaited<ReturnType<CoreClient['operations']['workspace.invitation-list']>>;
const memberHome = (id: string) => JSON.stringify(['sharing', id]);
const ready = { revision: null, values: {} };
function installInvitation(
  cache: QueryClient,
  workspaceId: string,
  invitation: AccountWorkspaceInvitation
) {
  cache.setQueryData<Invitations>(memberManagementKeys.invitations(workspaceId), (current) => ({
    items: current?.items.some((item) => item.invitationId === invitation.invitationId)
      ? current.items.map((item) =>
          item.invitationId === invitation.invitationId && item.revision <= invitation.revision
            ? mergeProjectedInvitation(item, invitation)
            : item
        )
      : [invitation, ...(current?.items ?? [])],
  }));
}
const addressInvitation = defineForm<string, Record<never, never>, null>()({
  id: 'addressed-invitation',
  operation: 'workspace.invitation-create',
  words: 'the invitation was created',
  refusal: "Couldn't create that invitation.",
  identity: (id) => [id],
  things: (id) => [['addressed-invitation', id]],
  labels: {},
  home: memberHome,
  input: (workspaceId) => ({ workspaceId }),
  install: (cache, id, { invitation }) => installInvitation(cache, id, invitation),
  answerIsRead: true,
  refresh: async () => {},
});

export const revokeInvitation = defineForm<RevokeInvitationVariables, Record<never, never>, null>()(
  {
    id: 'withdraw-invitation',
    operation: 'workspace.invitation-revoke',
    words: 'the invitation was withdrawn',
    refusal: "Couldn't revoke that invitation.",
    reference: (t) => t.invitationId,
    identity: (t) => [t.workspaceId, t.invitationId],
    things: (t) => [['withdraw-invitation', t.workspaceId, t.invitationId]],
    labels: {},
    home: (t) => memberHome(t.workspaceId),
    input: (t) => t,
    install: (cache, t, { invitation }) => installInvitation(cache, t.workspaceId, invitation),
    answerIsRead: true,
    refresh: async () => {},
  }
);

const removeMember = defineForm<RemoveMemberVariables, Record<never, never>, null>()({
  id: 'remove-member',
  operation: 'workspace.member-remove',
  words: 'the member was removed',
  refusal: "Couldn't remove that member.",
  reference: (t) => t.userId,
  identity: (t) => [t.workspaceId, t.userId],
  things: (t) => [['remove-member', t.workspaceId, t.userId]],
  alsoBlocks: (t) => [['membership', t.workspaceId, t.userId]],
  labels: {},
  home: (t) => memberHome(t.workspaceId),
  input: ({ workspaceId, userId, expectedRevision }) => ({
    workspaceId,
    targetUserId: userId,
    expectedRevision,
  }),
  install(cache, { workspaceId }, { member }) {
    const queryKey = memberManagementKeys.members(workspaceId);
    void cache.cancelQueries({ queryKey, exact: true });
    cache.setQueryData<Awaited<ReturnType<CoreClient['operations']['workspace.member-list']>>>(
      queryKey,
      (current) =>
        current && {
          items: current.items.map((item) =>
            item.userId === member.userId && item.revision <= member.revision
              ? mergeProjectedMember(item, member)
              : item
          ),
        }
    );
  },
  answerIsRead: true,
  refresh: async () => {},
});

const transferOwnership = defineForm<TransferOwnershipVariables, Record<never, never>, null>()({
  id: 'transfer-ownership',
  operation: 'workspace.ownership-transfer',
  words: 'ownership was transferred',
  refusal: "Couldn't transfer ownership.",
  reference: (t) => t.targetUserId,
  identity: (t) => [t.workspaceId],
  things: (t) => [
    ['ownership', t.workspaceId],
    ['membership', t.workspaceId, t.targetUserId],
  ],
  labels: {},
  home: (t) => memberHome(t.workspaceId),
  input: (t) => t,
  install: (cache, _, { workspace }) => settleOwnership(cache, workspace),
  answerIsRead: true,
  refresh: async () => {},
});
/** Owns the selected-Workspace member reads and four exact member mutations. */
export function useWorkspaceMemberManagement() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const { selectedWorkspace, selectedWorkspaceId } = useSelectedAccountWorkspace();

  const connection = useConnection();
  const effectiveWorkspace = selectedWorkspace;
  const canManage = !!effectiveWorkspace && shareableWorkspace(effectiveWorkspace);

  // The invitations panel unmounts when this refusal removes the Workspace from the list.
  // Keep the message on the Account page until the person selects a Workspace or starts another sharing action.
  const [actionRefusal, setActionRefusal] = useState<{
    readonly message: string;
    readonly workspaceId: string;
  } | null>(null);

  useEffect(() => {
    if (actionRefusal && selectedWorkspaceId && selectedWorkspaceId !== actionRefusal.workspaceId) {
      setActionRefusal(null);
    }
  }, [actionRefusal, selectedWorkspaceId]);

  function refreshAccess(error: WorkspaceSharingFailure) {
    if (needsAccessCheck(error)) {
      void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
    }
  }

  function rememberAccessRefusal(error: WorkspaceSharingFailure, workspaceId: string) {
    if (error.code === 'workspace_access_denied' || error.code === 'forbidden') {
      setActionRefusal({ message: error.message, workspaceId });
    }
  }

  const members = useQuery({
    queryKey: memberManagementKeys.members(selectedWorkspaceId ?? ''),
    queryFn: () =>
      client.operations['workspace.member-list']({ workspaceId: selectedWorkspaceId as string }),
    enabled: Boolean(selectedWorkspaceId) && canManage,
    retry: false,
    structuralSharing: false,
  });
  const invitations = useQuery({
    ...invitationList(client, selectedWorkspaceId ?? ''),
    enabled: Boolean(selectedWorkspaceId) && canManage,
  });

  const changes = useSentChanges(client);
  const id = selectedWorkspaceId ?? '';
  const createInvitation = changes.forms.bind(addressInvitation, id, ready, queryClient);
  const attempts = changes.read().filter((s) => s.home === memberHome(id));
  const replies = useSharingReplies(changes, id);
  function refresh(change: ChangeSnapshot) {
    const queryKey =
      change.operation === 'workspace.member-remove' ||
      change.operation === 'workspace.ownership-transfer'
        ? memberManagementKeys.members(id)
        : memberManagementKeys.invitations(id);
    return Promise.all([
      queryClient.invalidateQueries({ queryKey }, { throwOnError: true }),
      change.operation === 'workspace.ownership-transfer'
        ? queryClient.invalidateQueries(
            { queryKey: accountAdmissionKey, exact: true },
            { throwOnError: true }
          )
        : undefined,
    ]);
  }
  function callbacks(key: string, onSuccess?: () => void) {
    setActionRefusal(null);
    return replies.callbacks(key, onSuccess, (failure) => {
      rememberAccessRefusal(failure, id);
      refreshAccess(failure);
    });
  }
  async function check(result: Promise<ChangeSnapshot | undefined> | undefined) {
    const state = await result;
    if (
      !changes.ended &&
      state &&
      (state.phase === 'unknown' ||
        state.code === 'revision_conflict' ||
        state.code === 'invitation_not_pending')
    )
      void refresh(state).catch(() => {});
  }
  function action<
    T extends RevokeInvitationVariables | TransferOwnershipVariables | RemoveMemberVariables,
    K extends
      | 'workspace.invitation-revoke'
      | 'workspace.ownership-transfer'
      | 'workspace.member-remove',
  >(definition: FormDefinition<T, Record<never, never>, null, K>, variables: T) {
    const form = changes.forms.bind(definition, variables, ready, queryClient);
    if (!form.send || !canManage || connection.failed) return;
    const send = form.send;
    return () => void check(send(undefined, callbacks(form.key)));
  }
  return {
    actionRefusal,
    createInvitation,
    changes,
    attempts,
    failures: replies.failures,
    refresh,
    sendInvitation(inviteeEmail: string, onSuccess: () => void) {
      if (!canManage || !id || connection.failed || !inviteeEmail || !createInvitation.send) return;
      void check(createInvitation.send(inviteeEmail, callbacks(createInvitation.key, onSuccess)));
    },
    writesPaused: connection.failed,
    effectiveWorkspace,
    invitations,
    canManage,
    members,
    selectedWorkspaceId,
    remove: (userId: string, expectedRevision: number) =>
      action(removeMember, { workspaceId: id, userId, expectedRevision }),
    withdraw: (invitationId: string, expectedRevision: number) =>
      action(revokeInvitation, { workspaceId: id, invitationId, expectedRevision }),
    transfer: (targetUserId: string, expectedRegistryRevision: number) =>
      action(transferOwnership, { workspaceId: id, targetUserId, expectedRegistryRevision }),
  };
}
type InvitationTarget = { invitationId: string; expectedRevision: number };
export const invitationDecisionPath = (t: InvitationTarget) => ['my-invitation', t.invitationId];
const decide = defineForm<InvitationTarget, Record<never, never>, null>();
function decisionDefinition(
  operation: 'workspace.my-invitation-accept' | 'workspace.my-invitation-decline'
) {
  return decide({
    id: 'my-invitation',
    operation,
    identity: invitationDecisionPath,
    things: (t) => [invitationDecisionPath(t)],
    words:
      operation === 'workspace.my-invitation-accept'
        ? 'the invitation was accepted'
        : 'the invitation was declined',
    refusal: "Couldn't save your invitation decision.",
    home: () => 'my-invitations',
    reference: (t) => t.invitationId,
    labels: {},
    input: ({ invitationId, expectedRevision }) => ({ invitationId, expectedRevision }),
    validate({ invitation }) {
      if (
        invitation.effectiveStatus !==
        (operation === 'workspace.my-invitation-accept' ? 'accepted' : 'declined')
      )
        throw new Error();
    },
    install(cache, _, { invitation }) {
      cache.setQueryData<MyInvitationCollection>(myInvitationsKey, (current) =>
        replaceInvitation(current, invitation)
      );
    },
    answerIsRead: true,
    refresh: async () => {},
  });
}

export const declineInvitation = decisionDefinition('workspace.my-invitation-decline');
const acceptInvitation = decisionDefinition('workspace.my-invitation-accept');

export function refreshMyInvitations(cache: QueryClient) {
  return Promise.all([
    cache.invalidateQueries({ exact: true, queryKey: myInvitationsKey }, { throwOnError: true }),
    cache.invalidateQueries({ exact: true, queryKey: accountAdmissionKey }, { throwOnError: true }),
  ]);
}
/** Owns the account-level current-user invitation read and exact pending-row decisions. */
export function useMyWorkspaceInvitations() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const admissionIsFetching = useIsFetching({ queryKey: accountAdmissionKey, exact: true }) > 0;
  const invitations = useQuery<MyInvitationCollection, WorkspaceSharingFailure>({
    queryKey: myInvitationsKey,
    queryFn: async () => {
      try {
        return await client.operations['workspace.my-invitation-list']({});
      } catch (error) {
        throw safeSharingFailure(error);
      }
    },
    enabled: !admissionIsFetching,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    structuralSharing: false,
  });
  const changes = useSentChanges(client);
  // A link can outlive its page. Show its unanswered join here without
  // turning its eventual result into a decision made from this list.
  const attempts = changes
    .read()
    .filter(
      (s) =>
        s.home === 'my-invitations' && (s.operation !== 'workspace.invitation-redeem' || held(s))
    );
  const state = attempts.at(-1);
  const replies = useSharingReplies(changes, 'account');
  const decision = {
    failures: replies.failures,
    changes,
    attempts,
    state,
    status:
      state?.phase === 'confirmed'
        ? 'success'
        : state?.phase === 'sending'
          ? 'pending'
          : state
            ? 'error'
            : 'idle',
    refresh: () => refreshMyInvitations(queryClient),
    blocked(invitationId: string) {
      return attempts.some((s) => s.reference === invitationId && held(s));
    },
    async mutate({ operation, ...target }: MyInvitationDecisionVariables) {
      const form = changes.forms.bind(
        operation === 'accept' ? acceptInvitation : declineInvitation,
        target,
        { revision: null, values: {} },
        queryClient
      );
      const answer = await form.send?.(undefined, replies.callbacks(form.key));
      if (!answer || answer.phase === 'confirmed' || changes.ended) return;
      if (answer.status === 401 || answer.status === 403)
        void queryClient.invalidateQueries({ exact: true, queryKey: accountAdmissionKey });
      if (
        answer.phase === 'unknown' ||
        answer.status === 409 ||
        answer.status === 401 ||
        answer.status === 403
      )
        void queryClient.invalidateQueries({ exact: true, queryKey: myInvitationsKey });
    },
  };
  return { decision, invitations };
}

/** Owns confirmed self-leave for the exact selected active non-owner membership. */
export function useSelfLeave() {
  const visit = useAccountVisit();
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const { selectedWorkspace, selectedWorkspaceId } = useSelectedAccountWorkspace();

  /** Settles one exact membership into account admission and removes departed discovery projections. */
  function settleMembership(member: AccountWorkspaceMember) {
    const departed = member.status === 'removed';
    queryClient.setQueryData<Awaited<ReturnType<CoreClient['operations']['workspace.list']>>>(
      accountAdmissionKey,
      (current) =>
        current
          ? {
              items: departed
                ? current.items.filter((item) => item.workspace.id !== member.workspaceId)
                : current.items.map((item) =>
                    item.workspace.id === member.workspaceId
                      ? {
                          ...item,
                          isOwner: member.isOwner,
                          membershipStatus: member.status,
                          membershipRevision: member.revision,
                        }
                      : item
                  ),
            }
          : current
    );
    if (!departed) return;
    if (useWorkspaceStore.getState().currentWorkspaceId === member.workspaceId) {
      useWorkspaceStore.getState().setCurrentWorkspaceId(null);
    }
    queryClient.setQueryData<Array<{ id: string }>>(chatKeys.workspaces, (current) =>
      current?.filter((item) => item.id !== member.workspaceId)
    );
    // Confirmed removal must reach sidebar choices before rediscovery can settle or fail.
    queryClient.setQueryData<AccountWorkspaceSummary[]>(chatKeys.workspaceSummaries, (current) =>
      current?.filter((item) => item.workspace.id !== member.workspaceId)
    );
    void queryClient.refetchQueries({ exact: true, queryKey: chatKeys.workspaces });
  }

  const changes = useSentChanges(client);
  const leaveWorkspace = defineForm<LeaveWorkspaceVariables, Record<never, never>, null>()({
    id: 'workspace.leave',
    operation: 'workspace.leave',
    identity: (v) => [v.workspaceId],
    things: (v) => [['leave-workspace', v.workspaceId]],
    words: 'you left the Workspace',
    home: () => 'my-memberships',
    reference: (v) => v.workspaceId,
    refusal: 'OpenKit refused the change. Check the current Workspace records.',
    labels: {},
    async input({ workspaceId, expectedRevision }) {
      if (visit.ended) throw new RequestNotSentError();
      watchWorkspaceLeave(queryClient);
      const cancelled = queryClient.cancelQueries(workspaceQueryFilter(workspaceId));
      beginWorkspaceLeave(workspaceId);
      await cancelled;
      await queryClient.cancelQueries({ queryKey: accountAdmissionKey, exact: true });
      await queryClient.cancelQueries({ queryKey: chatKeys.workspaces, exact: true });
      if (visit.ended) throw new RequestNotSentError();
      return { workspaceId, expectedRevision };
    },
    install(cache, { workspaceId }, { member }) {
      completeWorkspaceLeave(workspaceId);
      void cache.cancelQueries({ queryKey: accountAdmissionKey, exact: true });
      void cache.cancelQueries({ queryKey: chatKeys.workspaces, exact: true });
      cache.removeQueries(workspaceQueryFilter(workspaceId));
      settleMembership(member);
    },
    answerIsRead: true,
    refresh: async () => {},
  });
  const attempts = changes.read().filter((change) => change.operation === 'workspace.leave');
  const state = attempts.findLast((change) => change.reference === selectedWorkspaceId);
  const leave = {
    changes,
    state,
    attempts,
    async refresh() {
      await queryClient.invalidateQueries(
        { queryKey: accountAdmissionKey, exact: true },
        { throwOnError: true }
      );
      await queryClient.invalidateQueries({ queryKey: chatKeys.workspaces, exact: true });
    },
    async mutate(variables: LeaveWorkspaceVariables) {
      const { workspaceId } = variables;
      const form = changes.forms.bind(
        leaveWorkspace,
        variables,
        { revision: null, values: {} },
        queryClient
      );
      const answer = await form.send?.();
      if (!answer || visit.ended || answer.phase === 'confirmed') return;
      const scoped = workspaceQueryFilter(workspaceId);
      if (answer.code === 'revision_conflict') {
        completeWorkspaceLeave(workspaceId);
        queryClient.removeQueries(scoped);
      } else {
        resumeWorkspaceReads(workspaceId);
        void queryClient.invalidateQueries(scoped);
      }
      void leave.refresh().catch(() => {});
    },
  };
  const canLeave = selectedWorkspace?.membershipStatus === 'active' && !selectedWorkspace.isOwner;

  return { canLeave, leave, selectedWorkspace, selectedWorkspaceId };
}
