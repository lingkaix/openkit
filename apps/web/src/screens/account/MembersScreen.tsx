import { type ReactNode, useState } from 'react';
import { ChangeStatus, DialogHolds } from '../../app/ChangeStatus';
import { currentList, held } from '../../app/sent-change';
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
import { isObservedAccessDenied } from '../../primitives/ObservedState';
import { useWorkspaceStore } from '../workspace-store';
import {
  type AccountWorkspaceInvitation,
  type AccountWorkspaceMember,
  useSelfLeave,
  useWorkspaceMemberManagement,
} from './data';
import { InvitePerson } from './InvitePerson';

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
  pending,
  notice,
  workspaceName,
  onConfirm,
}: {
  pending: boolean;
  notice: ReactNode;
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
        {notice}
        <DialogFooter>
          <Button slot="close" variant="secondary">
            Cancel
          </Button>
          <Button slot="close" variant="negative" isDisabled={pending} onPress={onConfirm}>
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
  notice,
  onConfirm,
}: {
  label: string;
  message: string;
  pending: boolean;
  notice: ReactNode;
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
        {notice}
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

  const { leave } = selfLeave;
  function notices(members: boolean) {
    const list = members ? management.members : management.invitations;
    const attempts = management.attempts.filter(
      (state) =>
        (state.operation === 'workspace.member-remove' ||
          state.operation === 'workspace.ownership-transfer') === members
    );
    // A denied write and its denied verification describe the same loss of access.
    const denial = isObservedAccessDenied(list.error)
      ? attempts.findLast(
          (state) => state.phase === 'refused' && state.status === 403 && state.reason
        )
      : undefined;
    return (
      <>
        {attempts.map((state) =>
          state === denial ? null : (
            <ChangeStatus
              key={state.id}
              changes={management.changes}
              state={state}
              current={state.looked ? currentList : undefined}
            />
          )
        )}
        {list.isError ? (
          <InlineAlert
            message={
              denial?.reason ??
              (members
                ? "Couldn't load Workspace members."
                : "Couldn't load Workspace invitations.")
            }
            onRetry={() => void list.refetch()}
          />
        ) : null}
      </>
    );
  }
  const transferSuccess = management.attempts.findLast(
    (s) =>
      s.operation === 'workspace.ownership-transfer' &&
      s.phase === 'confirmed' &&
      s.reference === workspace?.ownerUserId
  )
    ? workspace
    : null;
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
                  notice={
                    leave.state &&
                    (held(leave.state) || leave.state.awaitingRead) && (
                      <ChangeStatus changes={leave.changes} state={leave.state} />
                    )
                  }
                  pending={paused || held(leave.state) || !!leave.state?.awaitingRead}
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
      {leave.attempts.map((state) => (
        <ChangeStatus
          key={state.id}
          changes={leave.changes}
          state={state}
          refused={
            state.code === 'owner_transfer_required' ? (
              <InlineAlert message="Transfer ownership before leaving this Workspace." />
            ) : undefined
          }
          current={state.looked ? currentList : undefined}
        />
      ))}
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
              {notices(true)}
              {management.members.isPending ? (
                <CollectionLoading label="Workspace members" />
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
                        const remove = management.remove(member.userId, member.revision);
                        const transfer = management.transfer(
                          member.userId,
                          workspace.registryRevision
                        );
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
                                    notice={
                                      <DialogHolds
                                        changes={management.changes}
                                        form={remove.form}
                                      />
                                    }
                                    pending={paused || !remove.confirm}
                                    onConfirm={() => remove.confirm?.()}
                                  />
                                  <ConfirmAction
                                    label="Transfer ownership"
                                    message={`Transfer Workspace ownership to ${memberIdentity}?`}
                                    notice={
                                      <DialogHolds
                                        changes={management.changes}
                                        form={transfer.form}
                                      />
                                    }
                                    pending={paused || !transfer.confirm}
                                    onConfirm={() => transfer.confirm?.()}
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
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-bold">Invite by email</h3>
                <InvitePerson
                  workspace={workspace.workspace}
                  disabled={
                    paused || !management.invitations.isSuccess || management.invitations.isFetching
                  }
                />
              </div>
              <form
                className="flex flex-wrap items-end gap-2"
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
                    if (management.createInvitation.state)
                      management.changes.dismiss(management.createInvitation.state);
                    setInviteeEmail(value);
                  }}
                  isDisabled={management.createInvitation.locked}
                  isRequired
                />
                <Button
                  type="submit"
                  isDisabled={
                    paused ||
                    management.createInvitation.locked ||
                    !inviteeEmail ||
                    !management.invitations.isSuccess ||
                    management.invitations.isFetching
                  }
                >
                  Create invitation
                </Button>
              </form>
              {notices(false)}
              {management.createInvitation.state?.phase === 'sending' ? (
                <p role="status" aria-live="polite" className="mt-3 text-sm text-fg-muted">
                  Creating invitation…
                </p>
              ) : null}
              {management.createInvitation.state?.phase === 'confirmed' ? (
                <p role="status">Invitation created.</p>
              ) : null}
              {management.invitations.isPending ? (
                <CollectionLoading label="Workspace invitations" />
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
                          const withdraw = management.withdraw(
                            invitation.invitationId,
                            invitation.revision
                          );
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
                                    notice={
                                      <DialogHolds
                                        changes={management.changes}
                                        form={withdraw.form}
                                      />
                                    }
                                    pending={paused || !withdraw.confirm}
                                    onConfirm={() => withdraw.confirm?.()}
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
