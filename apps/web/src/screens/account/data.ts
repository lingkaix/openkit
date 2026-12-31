import { ApiCallError, type CoreClient, parseWorkspaceSharingError } from '@openkit/core-client';
import { useIsFetching, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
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
  myInvitationDecisionMutationKey,
  myInvitationsKey,
  useAccountAdmission,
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

/** Authoritative invitation mutation response. */
type InvitationMutationResponse = Awaited<
  ReturnType<CoreClient['operations']['workspace.invitation-create']>
>;

/** Authoritative member mutation response. */
type MemberMutationResponse = Awaited<
  ReturnType<CoreClient['operations']['workspace.member-remove']>
>;

/** Authoritative ownership-transfer response. */
type OwnershipMutationResponse = Awaited<
  ReturnType<CoreClient['operations']['workspace.ownership-transfer']>
>;

/** Authoritative current-user invitation collection. */
type MyInvitationCollection = Awaited<
  ReturnType<CoreClient['operations']['workspace.my-invitation-list']>
>;

/** Authoritative current-user invitation decision response. */
type MyInvitationMutationResponse = Awaited<
  ReturnType<CoreClient['operations']['workspace.my-invitation-accept']>
>;

/** Authoritative current-user membership leave response. */
type LeaveWorkspaceMutationResponse = Awaited<
  ReturnType<CoreClient['operations']['workspace.leave']>
>;

/** Safe client projection of one failed sharing operation. */
export interface WorkspaceSharingFailure {
  /** Stable failure code used for bounded presentation. */
  code: string;
  /** Safe plain-language message containing no transient input. */
  message: string;
  /** Safe current record returned by the server when available. */
  current?: AccountWorkspaceSummary | AccountWorkspaceMember | AccountWorkspaceInvitation;
  /** Current record family for a compare-and-swap conflict. */
  resource?: 'workspace' | 'membership' | 'invitation' | 'workspace_recovery';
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

/** Converts one request failure through the closed sharing parser into safe UI state. */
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
  const parsed = parseWorkspaceSharingError(error);
  if (parsed) {
    if (parsed.code === 'invitation_not_pending') {
      return {
        code: parsed.code,
        current: parsed.details.current,
        message: 'Invitation is not pending.',
        resource: 'invitation',
      };
    }
    if (parsed.code === 'revision_conflict') {
      return {
        code: parsed.code,
        current: parsed.details.current as WorkspaceSharingFailure['current'],
        message: 'Workspace sharing conflict. The record changed.',
        resource: parsed.details.resource,
      };
    }
    return {
      code: parsed.code,
      message:
        parsed.code === 'workspace_access_denied'
          ? 'Workspace access denied.'
          : parsed.code === 'invitee_unavailable'
            ? "Couldn't create invitation. Invitee unavailable."
            : parsed.code === 'owner_transfer_required'
              ? 'Transfer ownership before leaving this Workspace.'
              : 'Workspace sharing operation failed.',
    };
  }
  if (error instanceof ApiCallError && error.code === 'idempotency_key_conflict') {
    return { code: error.code, message: 'Request conflict.' };
  }
  if (error instanceof ApiCallError && error.code === 'recovery_required') {
    return { code: error.code, message: 'Recovery required.' };
  }
  if (error instanceof ApiCallError && (error.status === 401 || error.status === 403)) {
    return error.status === 401
      ? { code: 'unauthenticated', message: 'Please sign in again.' }
      : { code: 'forbidden', message: 'Workspace access denied.' };
  }
  return {
    code: 'unknown',
    message: "We couldn't confirm the change. Check the current records before trying again.",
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
          item.invitationId === invitation.invitationId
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

/** Owns the selected-Workspace member reads and four exact member mutations. */
export function useWorkspaceMemberManagement() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const { selectedWorkspace, selectedWorkspaceId } = useSelectedAccountWorkspace();

  const connection = useConnection();
  const effectiveWorkspace = selectedWorkspace;
  const canManage =
    (effectiveWorkspace?.membershipStatus === 'active' ||
      effectiveWorkspace?.accessCause === 'administrator') &&
    effectiveWorkspace.workspace.kind !== 'personal';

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
      setActionRefusal({ message: 'Workspace access denied.', workspaceId });
    }
  }

  // Only the Workspace enters the mutation cache. Consume the address once, before awaiting Core.
  const address = useRef('');
  const createInvitation = useMutation<InvitationMutationResponse, WorkspaceSharingFailure, string>(
    {
      mutationKey: ['account', 'createInvitation', selectedWorkspaceId],
      retry: false,
      networkMode: 'always',
      mutationFn: async (workspaceId) => {
        const request = { workspaceId, inviteeEmail: address.current };
        address.current = '';
        try {
          return await client.operations['workspace.invitation-create'](request);
        } catch (error) {
          throw safeSharingFailure(error);
        }
      },
      onMutate: () => setActionRefusal(null),
      onError: async (error, workspaceId) => {
        rememberAccessRefusal(error, workspaceId);
        refreshAccess(error);
        if (error.code === 'unknown') {
          await queryClient.invalidateQueries({
            queryKey: memberManagementKeys.invitations(workspaceId),
          });
        }
      },
      onSuccess: ({ invitation }, workspaceId) => {
        queryClient.setQueryData<
          Awaited<ReturnType<CoreClient['operations']['workspace.invitation-list']>>
        >(memberManagementKeys.invitations(workspaceId), (current) => ({
          items: current
            ? current.items.some((item) => item.invitationId === invitation.invitationId)
              ? current.items.map((item) =>
                  item.invitationId === invitation.invitationId ? invitation : item
                )
              : [invitation, ...current.items]
            : [invitation],
        }));
      },
    }
  );

  const revokeInvitation = useMutation<
    InvitationMutationResponse,
    WorkspaceSharingFailure,
    RevokeInvitationVariables
  >({
    mutationKey: ['account', 'revokeInvitation', selectedWorkspaceId],
    retry: false,
    mutationFn: async (variables: RevokeInvitationVariables) => {
      try {
        return await client.operations['workspace.invitation-revoke']({
          workspaceId: variables.workspaceId,
          invitationId: variables.invitationId,
          expectedRevision: variables.expectedRevision,
        });
      } catch (error) {
        throw safeSharingFailure(error);
      }
    },
    onSuccess: ({ invitation }, variables) => {
      queryClient.setQueryData<
        Awaited<ReturnType<CoreClient['operations']['workspace.invitation-list']>>
      >(memberManagementKeys.invitations(variables.workspaceId), (current) =>
        current
          ? {
              items: current.items.map((item) =>
                item.invitationId === invitation.invitationId
                  ? mergeProjectedInvitation(item, invitation)
                  : item
              ),
            }
          : current
      );
    },
    onMutate: () => setActionRefusal(null),
    onError: (error, variables) => {
      rememberAccessRefusal(error, variables.workspaceId);
      refreshAccess(error);
      if (error.code === 'unknown')
        void queryClient.invalidateQueries({
          queryKey: memberManagementKeys.invitations(variables.workspaceId),
        });
      if (error.resource !== 'invitation' || !error.current) return;
      const invitation = error.current as AccountWorkspaceInvitation;
      queryClient.setQueryData<
        Awaited<ReturnType<CoreClient['operations']['workspace.invitation-list']>>
      >(memberManagementKeys.invitations(variables.workspaceId), (current) =>
        current
          ? {
              items: current.items.map((item) =>
                item.invitationId === invitation.invitationId
                  ? mergeProjectedInvitation(item, invitation)
                  : item
              ),
            }
          : current
      );
    },
  });

  const removeMember = useMutation<
    MemberMutationResponse,
    WorkspaceSharingFailure,
    RemoveMemberVariables
  >({
    mutationKey: ['account', 'removeMember', selectedWorkspaceId],
    retry: false,
    mutationFn: async (variables: RemoveMemberVariables) => {
      try {
        return await client.operations['workspace.member-remove']({
          workspaceId: variables.workspaceId,
          targetUserId: variables.userId,
          expectedRevision: variables.expectedRevision,
        });
      } catch (error) {
        throw safeSharingFailure(error);
      }
    },
    onSuccess: async ({ member }, variables) => {
      const queryKey = memberManagementKeys.members(variables.workspaceId);
      await queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData<
        Awaited<ReturnType<CoreClient['operations']['workspace.member-list']>>
      >(queryKey, (current) =>
        current
          ? {
              items: current.items.map((item) =>
                item.userId === member.userId ? mergeProjectedMember(item, member) : item
              ),
            }
          : current
      );
    },
    onMutate: () => setActionRefusal(null),
    onError: (error, variables) => {
      rememberAccessRefusal(error, variables.workspaceId);
      refreshAccess(error);
      if (error.code === 'unknown')
        void queryClient.invalidateQueries({
          queryKey: memberManagementKeys.members(variables.workspaceId),
        });
      if (error.resource !== 'membership' || !error.current) return;
      const member = error.current as AccountWorkspaceMember;
      queryClient.setQueryData<
        Awaited<ReturnType<CoreClient['operations']['workspace.member-list']>>
      >(memberManagementKeys.members(variables.workspaceId), (current) =>
        current
          ? {
              items: current.items.map((item) =>
                item.userId === member.userId ? mergeProjectedMember(item, member) : item
              ),
            }
          : current
      );
    },
  });

  // The registry write changes ownership, not the membership revisions.
  function settleOwnership(workspace: AccountWorkspaceSummary) {
    const id = workspace.workspace.id;
    queryClient.setQueryData<Awaited<ReturnType<CoreClient['operations']['workspace.list']>>>(
      accountAdmissionKey,
      (current) =>
        current && {
          items: current.items.map((item) => (item.workspace.id === id ? workspace : item)),
        }
    );
    queryClient.setQueryData<
      Awaited<ReturnType<CoreClient['operations']['workspace.member-list']>>
    >(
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

  const transferOwnership = useMutation<
    OwnershipMutationResponse,
    WorkspaceSharingFailure,
    TransferOwnershipVariables
  >({
    mutationKey: ['account', 'transferOwnership', selectedWorkspaceId],
    retry: false,
    mutationFn: async (variables: TransferOwnershipVariables) => {
      try {
        return await client.operations['workspace.ownership-transfer']({
          workspaceId: variables.workspaceId,
          expectedRegistryRevision: variables.expectedRegistryRevision,
          targetUserId: variables.targetUserId,
        });
      } catch (error) {
        throw safeSharingFailure(error);
      }
    },
    onSuccess: ({ workspace }) => settleOwnership(workspace),
    onMutate: () => setActionRefusal(null),
    onError: (error) => {
      refreshAccess(error);
      if (error.code === 'unknown')
        void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      if (error.resource === 'workspace' && error.current)
        settleOwnership(error.current as AccountWorkspaceSummary);
    },
  });

  const members = useQuery({
    queryKey: memberManagementKeys.members(selectedWorkspaceId ?? ''),
    queryFn: () =>
      client.operations['workspace.member-list']({ workspaceId: selectedWorkspaceId as string }),
    enabled: Boolean(selectedWorkspaceId) && canManage,
    retry: false,
    structuralSharing: false,
  });
  const invitations = useQuery({
    queryKey: memberManagementKeys.invitations(selectedWorkspaceId ?? ''),
    queryFn: () =>
      client.operations['workspace.invitation-list']({
        workspaceId: selectedWorkspaceId as string,
      }),
    enabled: Boolean(selectedWorkspaceId) && canManage,
    retry: false,
    structuralSharing: false,
  });

  return {
    actionRefusal,
    createInvitation,
    sendInvitation(inviteeEmail: string, onSuccess: () => void) {
      if (
        !canManage ||
        !selectedWorkspaceId ||
        connection.failed ||
        createInvitation.isPending ||
        address.current
      )
        return;
      address.current = inviteeEmail;
      createInvitation.mutate(selectedWorkspaceId, { onSuccess });
    },
    writesPaused: connection.failed,
    effectiveWorkspace,
    invitations,
    canManage,
    members,
    removeMember,
    revokeInvitation,
    selectedWorkspaceId,
    transferOwnership,
  };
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
  const decision = useMutation<
    MyInvitationMutationResponse,
    WorkspaceSharingFailure,
    MyInvitationDecisionVariables
  >({
    mutationKey: myInvitationDecisionMutationKey,
    retry: false,
    // The core-client transport already waits out a capture fence; a refusal here is final.
    mutationFn: async (variables) => {
      try {
        const input = { expectedRevision: variables.expectedRevision };
        return variables.operation === 'accept'
          ? await client.operations['workspace.my-invitation-accept']({
              invitationId: variables.invitationId,
              ...input,
            })
          : await client.operations['workspace.my-invitation-decline']({
              invitationId: variables.invitationId,
              ...input,
            });
      } catch (error) {
        throw safeSharingFailure(error);
      }
    },
    onSuccess: ({ invitation }) => {
      queryClient.setQueryData<MyInvitationCollection>(myInvitationsKey, (current) =>
        replaceInvitation(current, invitation)
      );
    },
    onError: (error) => {
      if (error.resource === 'invitation' && error.current) {
        queryClient.setQueryData<MyInvitationCollection>(myInvitationsKey, (current) =>
          replaceInvitation(current, error.current as AccountWorkspaceInvitation)
        );
        return;
      }
      if (needsAccessCheck(error)) {
        void queryClient.invalidateQueries({ exact: true, queryKey: accountAdmissionKey });
      }
      if (
        needsAccessCheck(error) ||
        ['idempotency_key_conflict', 'recovery_required', 'unknown'].includes(error.code)
      ) {
        void queryClient.invalidateQueries({ exact: true, queryKey: myInvitationsKey });
      }
    },
  });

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

  const leave = useMutation<
    LeaveWorkspaceMutationResponse,
    WorkspaceSharingFailure,
    LeaveWorkspaceVariables
  >({
    retry: false,
    mutationFn: async (variables) => {
      if (visit.ended) throw safeSharingFailure(new RequestNotSentError());
      // Every read scoped to this Workspace stops before membership changes.
      // Discovery lists are included because they recheck admission and otherwise finish as a 403.
      watchWorkspaceLeave(queryClient);
      const scoped = workspaceQueryFilter(variables.workspaceId);
      const cancelled = queryClient.cancelQueries(scoped);
      beginWorkspaceLeave(variables.workspaceId);
      await cancelled;
      await queryClient.cancelQueries({ queryKey: accountAdmissionKey, exact: true });
      await queryClient.cancelQueries({ queryKey: chatKeys.workspaces, exact: true });
      try {
        return await client.operations['workspace.leave']({
          workspaceId: variables.workspaceId,
          expectedRevision: variables.expectedRevision,
        });
      } catch (error) {
        throw safeSharingFailure(error);
      }
    },
    onSettled: (result, error, { workspaceId }) => {
      if (visit.ended) return;
      const member =
        result?.member ??
        (error?.resource === 'membership'
          ? (error.current as AccountWorkspaceMember | undefined)
          : undefined);
      const scoped = workspaceQueryFilter(workspaceId);
      if (result || member?.status === 'removed') {
        completeWorkspaceLeave(workspaceId);
        queryClient.removeQueries(scoped);
      } else {
        resumeWorkspaceReads(workspaceId);
        void queryClient.invalidateQueries(scoped);
        void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
        void queryClient.invalidateQueries({ queryKey: chatKeys.workspaces, exact: true });
      }
      if (member) settleMembership(member);
    },
  });

  const canLeave = selectedWorkspace?.membershipStatus === 'active' && !selectedWorkspace.isOwner;

  return { canLeave, leave, selectedWorkspace, selectedWorkspaceId };
}
