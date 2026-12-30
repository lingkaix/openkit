import { useState } from 'react';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  StatusLight,
  TextField,
} from '../../primitives';
import { useWorkspaceStore } from '../workspace-store';
import {
  type AccountWorkspaceInvitation,
  type AccountWorkspaceMember,
  useSelfLeave,
  useWorkspaceMemberManagement,
} from './data';

function personWithId(displayName: string | null | undefined, userId: string): string {
  const trimmed = displayName?.trim();
  return trimmed ? `${trimmed} (${userId})` : userId;
}

/** Compact collection placeholder labelled for its independently loading owner read. */
function CollectionLoading({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={`${label} loading`}
      aria-live="polite"
      className="flex flex-col gap-2 py-3"
    >
      <span className="h-3 w-full rounded bg-skeleton" />
      <span className="h-3 w-3/4 rounded bg-skeleton" />
      <span className="h-3 w-1/2 rounded bg-skeleton" />
    </div>
  );
}

/** Confirmation surface for leaving one selected active non-owner membership. */
function LeaveConfirmation({
  errorMessage,
  pending,
  workspaceName,
  onConfirm,
}: {
  errorMessage?: string;
  pending: boolean;
  workspaceName: string;
  onConfirm: () => void;
}) {
  return (
    <Modal
      trigger={
        <Button variant="negative" fillStyle="outline" size="sm">
          Leave Workspace
        </Button>
      }
    >
      <Dialog title="Confirm leave Workspace">
        <p>Leave {workspaceName}? You will lose access to this Workspace.</p>
        {errorMessage ? <InlineAlert message={errorMessage} /> : null}
        <DialogFooter>
          <Button slot="close" variant="secondary">
            Cancel
          </Button>
          <Button variant="negative" isDisabled={pending} onPress={onConfirm}>
            Confirm leave
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

/** Confirmation surface for one destructive member command. */
function ConfirmAction({
  label,
  message,
  pending,
  onConfirm,
}: {
  label: string;
  message: string;
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <Modal
      trigger={
        <Button aria-label={label} variant="negative" fillStyle="outline" size="sm">
          {label === 'Transfer ownership' ? 'Transfer' : label}
        </Button>
      }
    >
      <Dialog title={`Confirm ${label.toLowerCase()}`}>
        <p>{message}</p>
        <DialogFooter>
          <Button slot="close" variant="secondary">
            Cancel
          </Button>
          <Button slot="close" variant="negative" isDisabled={pending} onPress={onConfirm}>
            Confirm
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

/** Selected-Workspace member management and ownership projection. */
export function MembersScreen() {
  const selfLeave = useSelfLeave();
  const management = useWorkspaceMemberManagement();
  const caller = useWorkspaceStore((state) => state.selectionUserKey);
  return (
    <WorkspaceMembers
      key={JSON.stringify([caller, selfLeave.selectedWorkspaceId])}
      selfLeave={selfLeave}
      management={management}
    />
  );
}

/** A draft and its mutation results belong to one caller in one Workspace. */
function WorkspaceMembers({
  selfLeave,
  management,
}: {
  selfLeave: ReturnType<typeof useSelfLeave>;
  management: ReturnType<typeof useWorkspaceMemberManagement>;
}) {
  const paused = management.writesPaused;
  const [inviteeEmail, setInviteeEmail] = useState('');
  const workspaceId = management.selectedWorkspaceId;
  const workspace = management.effectiveWorkspace;
  const selectedWorkspace = selfLeave.selectedWorkspace;
  const membershipRevision = selectedWorkspace?.membershipRevision ?? null;

  const leaveError =
    selfLeave.leave.variables?.workspaceId === workspaceId ? selfLeave.leave.error : null;
  const transferSuccess = management.transferOwnership.data?.workspace;
  const transferConflict =
    management.transferOwnership.error?.resource === 'workspace'
      ? management.transferOwnership.error.current
      : undefined;
  const activeMemberName = (userId: string) =>
    management.members.data?.items.find(
      (member) => member.userId === userId && member.status === 'active'
    )?.displayName ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-6 wrap-anywhere">
      {paused ? (
        <p role="status">Showing saved Workspace access. Reconnect to make changes.</p>
      ) : null}
      <section aria-label="Current Workspace access">
        <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {workspace ? (
            <>
              <div className="min-w-0">
                <p className="text-sm font-bold text-fg-strong">{workspace.workspace.name}</p>
                <p className="mt-2 text-sm text-fg-muted">
                  {workspace.membershipStatus === 'active'
                    ? `Workspace access: Active member${workspace.isOwner ? ' · Owner' : ''}`
                    : 'You have administrator access'}
                </p>
                {workspace.isOwner && management.canManage ? (
                  <p className="mt-2 text-sm text-fg-muted">
                    Transfer ownership before leaving this Workspace.
                  </p>
                ) : null}
              </div>
              {selfLeave.canLeave &&
              selectedWorkspace &&
              membershipRevision !== null &&
              selfLeave.selectedWorkspaceId ? (
                <LeaveConfirmation
                  key={membershipRevision}
                  errorMessage={leaveError?.message}
                  pending={paused || selfLeave.leave.isPending}
                  workspaceName={selectedWorkspace.workspace.name}
                  onConfirm={() =>
                    selfLeave.leave.mutate({
                      expectedRevision: membershipRevision,
                      workspaceId: selectedWorkspace.workspace.id,
                    })
                  }
                />
              ) : null}
            </>
          ) : (
            <p className="text-sm text-fg-muted">No Workspace selected.</p>
          )}
        </Card>
      </section>
      {selfLeave.leave.error ? <InlineAlert message={selfLeave.leave.error.message} /> : null}
      {management.actionRefusal && !workspace ? (
        <InlineAlert message={management.actionRefusal.message} />
      ) : null}

      {transferSuccess ? (
        <p
          role="status"
          aria-label="Workspace ownership transfer"
          className="text-sm text-positive-fg"
        >
          Ownership transferred to{' '}
          {personWithId(activeMemberName(transferSuccess.ownerUserId), transferSuccess.ownerUserId)}
          . All active members have full Workspace eligibility.
        </p>
      ) : null}
      {transferConflict && 'ownerUserId' in transferConflict ? (
        <p role="status" aria-label="Workspace sharing conflict" className="text-sm text-notice-fg">
          Current owner:{' '}
          {personWithId(
            activeMemberName(transferConflict.ownerUserId),
            transferConflict.ownerUserId
          )}
          . All active members have full Workspace eligibility.
        </p>
      ) : null}
      {management.transferOwnership.isError ? (
        <InlineAlert message={management.transferOwnership.error.message} />
      ) : null}

      {management.canManage && workspaceId && workspace ? (
        <>
          <section aria-label="Workspace members">
            <Card className="flex flex-col gap-3">
              <div>
                <h2 className="text-lg font-heading text-fg-strong">Workspace members</h2>
                <p className="mt-1 text-xs text-fg-muted">
                  Current owner:{' '}
                  {personWithId(activeMemberName(workspace.ownerUserId), workspace.ownerUserId)}
                </p>
              </div>
              {management.members.isPending ? (
                <CollectionLoading label="Workspace members" />
              ) : null}
              {management.members.isError ? (
                <InlineAlert
                  message="Couldn't load Workspace members."
                  onRetry={() => void management.members.refetch()}
                />
              ) : null}
              {management.removeMember.isError ? (
                <InlineAlert message={management.removeMember.error.message} />
              ) : null}
              {management.members.isSuccess ? (
                management.members.data.items.length > 0 ? (
                  <table
                    aria-label="Workspace member records"
                    className="w-full divide-y divide-separator"
                  >
                    <tbody>
                      {management.members.data.items.map((member: AccountWorkspaceMember) => {
                        const isOwner = member.isOwner;
                        const activeNonOwner = member.status === 'active' && !isOwner;
                        const memberName =
                          member.status === 'active' ? member.displayName?.trim() || null : null;
                        const memberIdentity = personWithId(memberName, member.userId);
                        return (
                          <tr
                            key={JSON.stringify([
                              member.userId,
                              member.revision,
                              workspace.registryRevision,
                            ])}
                            className="align-top"
                          >
                            <td className="min-w-0 py-3 pr-3">
                              <p className="text-sm font-bold text-fg-strong">
                                {memberName ?? member.userId}
                              </p>
                              {memberName ? (
                                <p className="mt-0.5 font-mono text-xs text-fg-muted">
                                  {member.userId}
                                </p>
                              ) : null}
                              <div className="mt-1 flex items-center gap-2">
                                <StatusLight
                                  tone={member.status === 'removed' ? 'neutral' : 'informative'}
                                >
                                  {member.status === 'removed' ? (
                                    'removed'
                                  ) : (
                                    <span role="status" aria-label={isOwner ? 'owner' : 'member'}>
                                      {isOwner ? 'Owner' : 'Active member'}
                                    </span>
                                  )}
                                </StatusLight>
                              </div>
                            </td>
                            {activeNonOwner ? (
                              <td className="py-3">
                                <div className="flex flex-wrap items-end justify-end gap-2">
                                  <ConfirmAction
                                    label="Remove member"
                                    message={`Remove ${memberIdentity} from this Workspace?`}
                                    pending={paused || management.removeMember.isPending}
                                    onConfirm={() =>
                                      management.removeMember.mutate({
                                        expectedRevision: member.revision,
                                        userId: member.userId,
                                        workspaceId,
                                      })
                                    }
                                  />
                                  <ConfirmAction
                                    label="Transfer ownership"
                                    message={`Transfer Workspace ownership to ${memberIdentity}?`}
                                    pending={paused || management.transferOwnership.isPending}
                                    onConfirm={() =>
                                      management.transferOwnership.mutate({
                                        expectedRegistryRevision: workspace.registryRevision,
                                        targetUserId: member.userId,
                                        workspaceId,
                                      })
                                    }
                                  />
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <p className="py-3 text-sm text-fg-muted">No members.</p>
                )
              ) : null}
            </Card>
          </section>

          <section aria-label="Workspace invitations">
            <Card className="flex flex-col gap-3">
              <h2 className="text-lg font-heading text-fg-strong">Workspace invitations</h2>
              <form
                className="mt-3 flex flex-wrap items-end gap-2"
                aria-label="Create Workspace invitation"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (
                    inviteeEmail &&
                    management.invitations.isSuccess &&
                    !management.invitations.isFetching
                  ) {
                    management.sendInvitation(inviteeEmail, () => setInviteeEmail(''));
                  }
                }}
              >
                <p className="w-full text-sm text-fg-muted">
                  If accepted, this invitation grants full membership in {workspace.workspace.name},
                  including permission to manage members.
                </p>
                <TextField
                  label="Invitee email"
                  autoComplete="off"
                  type="email"
                  value={inviteeEmail}
                  onChange={(value) => {
                    if (!management.createInvitation.isIdle) management.createInvitation.reset();
                    setInviteeEmail(value);
                  }}
                  isDisabled={management.createInvitation.isPending}
                  isRequired
                />
                <Button
                  type="submit"
                  isDisabled={
                    paused ||
                    management.createInvitation.isPending ||
                    !inviteeEmail ||
                    !management.invitations.isSuccess ||
                    management.invitations.isFetching
                  }
                >
                  Create invitation
                </Button>
              </form>
              {management.createInvitation.isPending ? (
                <p role="status" aria-live="polite" className="mt-3 text-sm text-fg-muted">
                  Creating invitation…
                </p>
              ) : null}
              {management.createInvitation.isSuccess ? (
                <p role="status">Invitation created.</p>
              ) : null}
              {management.createInvitation.isError ? (
                <div className="mt-3">
                  <InlineAlert message={management.createInvitation.error.message} />
                </div>
              ) : null}
              {management.revokeInvitation.isError ? (
                <div className="mt-3">
                  <InlineAlert message={management.revokeInvitation.error.message} />
                </div>
              ) : null}
              {management.invitations.isPending ? (
                <CollectionLoading label="Workspace invitations" />
              ) : null}
              {management.invitations.isError ? (
                <InlineAlert
                  message="Couldn't load Workspace invitations."
                  onRetry={() => void management.invitations.refetch()}
                />
              ) : null}
              {management.invitations.isSuccess ? (
                management.invitations.data.items.length > 0 ? (
                  <table
                    aria-label="Workspace invitation records"
                    className="mt-3 w-full divide-y divide-separator"
                  >
                    <tbody>
                      {management.invitations.data.items.map(
                        (invitation: AccountWorkspaceInvitation) => {
                          const inviteeName = invitation.inviteeName?.trim() || null;
                          const inviterName = invitation.inviterName?.trim() || null;
                          const revokeLabel =
                            inviteeName && invitation.inviteeUserId
                              ? `${inviteeName} (${invitation.inviteeUserId})`
                              : (inviteeName ?? invitation.inviteeUserId ?? 'this link');
                          return (
                            <tr
                              key={JSON.stringify([
                                invitation.invitationId,
                                invitation.revision,
                                inviteeName,
                                inviterName,
                              ])}
                            >
                              <td className="min-w-0 py-3 pr-3">
                                <p className="text-sm font-bold text-fg-strong">
                                  {inviteeName ?? invitation.inviteeUserId ?? 'Invitation link'}
                                </p>
                                {inviteeName && invitation.inviteeUserId ? (
                                  <p className="mt-0.5 font-mono text-xs text-fg-muted">
                                    {invitation.inviteeUserId}
                                  </p>
                                ) : null}
                                <div className="mt-1 flex flex-wrap items-center gap-2">
                                  <StatusLight
                                    tone={
                                      invitation.effectiveStatus === 'pending'
                                        ? 'notice'
                                        : 'neutral'
                                    }
                                  >
                                    {invitation.effectiveStatus}
                                  </StatusLight>
                                  {inviterName ? (
                                    <span className="text-xs text-fg-muted">
                                      Invited by {inviterName}
                                    </span>
                                  ) : null}
                                  <span className="text-xs text-fg-muted">Full member access</span>
                                  <span className="text-xs text-fg-muted">
                                    Expires{' '}
                                    <time dateTime={invitation.expiresAt}>
                                      {new Date(invitation.expiresAt).toLocaleString()}
                                    </time>
                                  </span>
                                </div>
                              </td>
                              {invitation.effectiveStatus === 'pending' ? (
                                <td className="py-3 text-right">
                                  <ConfirmAction
                                    label="Revoke invitation"
                                    message={`Revoke the invitation for ${revokeLabel}?`}
                                    pending={paused || management.revokeInvitation.isPending}
                                    onConfirm={() =>
                                      management.revokeInvitation.mutate({
                                        expectedRevision: invitation.revision,
                                        invitationId: invitation.invitationId,
                                        workspaceId,
                                      })
                                    }
                                  />
                                </td>
                              ) : null}
                            </tr>
                          );
                        }
                      )}
                    </tbody>
                  </table>
                ) : (
                  <p className="py-3 text-sm text-fg-muted">No invitations.</p>
                )
              ) : null}
            </Card>
          </section>
        </>
      ) : null}
    </div>
  );
}
