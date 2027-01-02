import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChangeStatus, DialogHolds } from '../../app/ChangeStatus';
import { useConnection } from '../../app/core-client';
import { currentList } from '../../app/sent-change';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  StatusLight,
} from '../../primitives';
import { chatKeys } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { useMyWorkspaceInvitations } from './data';
import { useAccountAdmission } from './session';
import { workspaceOfferText } from './workspace-offer-label';

/** Account-level current-user invitation lifecycle across Workspaces. */
export function InvitationsPanel() {
  const caller = useWorkspaceStore((state) => state.selectionUserKey);
  return <CallerInvitations key={caller} />;
}

/** A change of caller dismisses any pending confirmation and receipt. */
function CallerInvitations() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const connection = useConnection();
  const admission = useAccountAdmission({ enabled: false });
  const myInvitations = useMyWorkspaceInvitations();
  const authorizedWorkspaces = admission.isSuccess ? admission.data.items : [];
  const { decision, invitations } = myInvitations;
  const busy =
    connection.failed ||
    decision.status === 'pending' ||
    invitations.isFetching ||
    admission.isFetching;
  const accepted = invitations.data?.items.find(
    (item) => item.invitationId === decision.state?.reference
  );
  const [checkedId, setCheckedId] = useState<string>();

  const joined =
    accepted?.effectiveStatus === 'accepted' &&
    checkedId === accepted.invitationId &&
    authorizedWorkspaces.find(
      (item) => item.workspace.id === accepted.workspaceId && item.membershipStatus === 'active'
    );

  async function refreshAccess() {
    const [rows, workspaces] = await Promise.all([invitations.refetch(), admission.refetch()]);
    if (rows.isSuccess && workspaces.isSuccess) {
      await queryClient.refetchQueries({ queryKey: chatKeys.workspaces, exact: true });
      setCheckedId(accepted?.invitationId);
    }
  }

  return (
    <section aria-label="My invitations">
      <Card className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-heading text-fg-strong">My invitations</h2>
          <p className="mt-1 text-xs text-fg-muted">
            Invitations addressed to this account across Workspaces.
          </p>
        </div>

        {connection.failed ? (
          <p role="status">Showing saved invitations. Reconnect to make changes.</p>
        ) : null}
        {decision.status === 'pending' ? <p role="status">Saving your decision…</p> : null}
        {decision.status === 'success' ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status">
              {decision.state?.operation === 'workspace.my-invitation-accept'
                ? 'Invitation accepted.'
                : 'Invitation declined.'}
            </p>
            {accepted?.effectiveStatus === 'accepted' &&
              (joined &&
              !busy &&
              invitations.isSuccess &&
              invitations.data.items.some(
                (row) =>
                  row.invitationId === accepted.invitationId && row.effectiveStatus === 'accepted'
              ) ? (
                <Button
                  variant="secondary"
                  onPress={() => {
                    useWorkspaceStore.getState().setCurrentWorkspaceId(joined.workspace.id);
                    navigate('/new');
                  }}
                >
                  Open {workspaceOfferText(joined.workspace.name, joined.workspace.id)}
                </Button>
              ) : (
                <Button variant="secondary" isDisabled={busy} onPress={() => void refreshAccess()}>
                  Refresh access
                </Button>
              ))}
          </div>
        ) : null}
        {myInvitations.invitations.isPending ? (
          <div role="status" aria-live="polite" className="flex flex-col gap-2 py-3">
            <span className="sr-only">Loading My invitations.</span>
            <span className="h-3 w-full rounded bg-skeleton" />
            <span className="h-3 w-3/4 rounded bg-skeleton" />
            <span className="h-3 w-1/2 rounded bg-skeleton" />
          </div>
        ) : null}
        {myInvitations.invitations.isError ? (
          <InlineAlert
            message="Couldn't load My invitations."
            onRetry={() => void myInvitations.invitations.refetch()}
          />
        ) : null}
        {decision.attempts.map((state) => (
          <ChangeStatus
            key={state.id}
            state={state}
            changes={decision.changes}
            current={state.looked ? currentList : undefined}
          />
        ))}
        {myInvitations.invitations.isSuccess ? (
          myInvitations.invitations.data.items.length > 0 ? (
            <table
              aria-label="My invitation records"
              className="w-full divide-y divide-separator wrap-anywhere"
            >
              <tbody>
                {myInvitations.invitations.data.items.map((invitation) => {
                  const workspaceName = invitation.workspaceName?.trim() || null;
                  const inviterName = invitation.inviterName?.trim() || null;
                  return (
                    <tr
                      key={JSON.stringify([
                        invitation.invitationId,
                        invitation.revision,
                        workspaceName,
                        inviterName,
                      ])}
                      className="align-top"
                    >
                      <td className="min-w-0 py-3 pr-3">
                        <p className="text-sm font-bold text-fg-strong">
                          {workspaceOfferText(workspaceName, invitation.workspaceId)}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <StatusLight
                            tone={invitation.effectiveStatus === 'pending' ? 'notice' : 'neutral'}
                          >
                            {invitation.effectiveStatus}
                          </StatusLight>
                          {inviterName ? (
                            <span className="text-xs text-fg-muted">Invited by {inviterName}</span>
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
                      <td className="py-3">
                        {invitation.effectiveStatus === 'pending' ? (
                          <div className="flex flex-wrap justify-end gap-2">
                            {(['accept', 'decline'] as const).map((operation) => {
                              const accepting = operation === 'accept';
                              return (
                                <Modal
                                  key={operation}
                                  trigger={
                                    <Button
                                      size="sm"
                                      variant={accepting ? 'secondary' : 'negative'}
                                      fillStyle="outline"
                                      isDisabled={busy || decision.blocked(invitation.invitationId)}
                                    >
                                      {accepting ? 'Accept' : 'Decline'}
                                    </Button>
                                  }
                                >
                                  <Dialog
                                    title={accepting ? 'Confirm acceptance' : 'Confirm decline'}
                                  >
                                    <DialogHolds
                                      changes={decision.changes}
                                      states={decision.attempts.filter(
                                        (s) => s.reference === invitation.invitationId
                                      )}
                                    />
                                    <p className="wrap-anywhere">
                                      {accepting
                                        ? `Join ${workspaceOfferText(workspaceName, invitation.workspaceId)} as a full member?`
                                        : `Decline this invitation to ${workspaceOfferText(workspaceName, invitation.workspaceId)}? You will need another invitation to join.`}
                                    </p>
                                    {inviterName ? (
                                      <p className="text-sm text-fg-muted">
                                        Invited by {inviterName}
                                      </p>
                                    ) : null}
                                    <p>Expires {new Date(invitation.expiresAt).toLocaleString()}</p>
                                    <DialogFooter>
                                      <Button variant="secondary" slot="close">
                                        Cancel
                                      </Button>
                                      <Button
                                        variant={accepting ? 'accent' : 'negative'}
                                        slot="close"
                                        isDisabled={
                                          busy || decision.blocked(invitation.invitationId)
                                        }
                                        onPress={() =>
                                          decision.mutate({
                                            invitationId: invitation.invitationId,
                                            expectedRevision: invitation.revision,
                                            operation,
                                          })
                                        }
                                      >
                                        Confirm
                                      </Button>
                                    </DialogFooter>
                                  </Dialog>
                                </Modal>
                              );
                            })}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="py-3 text-sm text-fg-muted">No invitations.</p>
          )
        ) : null}
      </Card>
    </section>
  );
}
