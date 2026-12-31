import type { OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, Skeleton } from '../../primitives';
import { callerQuickChatWorkspace, chatKeys, workspaceBelongsToCaller } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { AccountScope } from './AccountScope';
import { notSentMessage } from './account-visit';
import { AccountBoundary, AccountFrame } from './SignInScreen';
import {
  accountAdmissionKey,
  isUnauthenticated,
  myInvitationsKey,
  useAccountAdmission,
  useAccountIdentity,
  useAccountMutation,
} from './session';
import { workspaceOfferText } from './workspace-offer-label';

const unavailable = new Error(
  'This link may already be used, expired or revoked. It may also be for another account. Check who you’re signed in as or ask for a new invitation.'
);
const retryPreview = new Error(
  'Couldn’t check the invitation. Check your connection and try again.'
);

/** Keep the offer in this route only, above the sign-in gate. Never put it in navigation state. */
export function WorkspaceInvitationRoute() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const [code, setCode] = useState<string>();
  useEffect(() => {
    if (!search && !hash) return;
    const params = new URLSearchParams(search);
    const value = params.get('code');
    setCode(
      !hash && params.size === 1 && value && /^[A-Za-z0-9_-]{16,128}$/.test(value)
        ? value
        : undefined
    );
    navigate(pathname, { replace: true });
  }, [hash, navigate, pathname, search]);

  if (search || hash) return null;
  return (
    <AccountScope>
      <InvitationVisit code={code} />
    </AccountScope>
  );
}

/** A new link unmounts this visit. Retrying admission only remounts the protected content. */
function InvitationVisit({ code }: { code: string | undefined }) {
  const decision = useInvitationDecision(code);
  return (
    <AccountBoundary
      readFailureMessage={
        decision.data?.workspaceId
          ? 'Invitation accepted. We couldn’t refresh your Workspace access.'
          : undefined
      }
    >
      <AccountFrame>
        <Card className="flex min-w-0 flex-col gap-4">
          <header>
            <p className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">OpenKit</p>
            <h1 className="mt-1 text-title font-heading text-fg-strong">Workspace invitation</h1>
          </header>
          {code ? (
            <Invitation code={code} decision={decision} />
          ) : (
            <InlineAlert message="Open the original invitation link. If it’s incomplete, ask for a new one." />
          )}
        </Card>
      </AccountFrame>
    </AccountBoundary>
  );
}

type Offer = OperationOutput<'workspace.invitation-preview'>;
type Decision =
  | { action: 'accept'; workspaceName: Offer['workspaceName'] }
  | { action: 'decline'; addressed: Offer['addressedInvitation'] };

/** Keep transport diagnostics out of both the screen and the cache. */
function invitationFailure(error: unknown, stage: 'preview' | 'decision') {
  const local = notSentMessage(error);
  if (local) return new Error(local);
  if (error === unavailable) return unavailable;
  if (isUnauthenticated(error)) return new Error('Sign in again to check this invitation.');
  if (
    error instanceof ApiCallError &&
    ([400, 403, 404, 410].includes(error.status) ||
      error.code === 'invitation_not_pending' ||
      error.code === 'revision_conflict')
  )
    return unavailable;
  return stage === 'preview'
    ? retryPreview
    : new Error(
        'We couldn’t confirm your decision. Check your Workspaces and invitations before trying again.'
      );
}

/** The code stays in this visit's closure, outside mutation variables and query keys. */
function useInvitationDecision(code: string | undefined) {
  const client = useCoreClient();
  const queries = useQueryClient();
  return useMutation({
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    mutationFn: async (choice: Decision & { userId: string }) => {
      if (!code) throw unavailable;
      try {
        if (choice.action === 'decline') {
          if (!choice.addressed)
            return { message: 'You didn’t join. You left the link available to others.' };
          const { invitation } = await client.operations['workspace.my-invitation-decline']({
            invitationId: choice.addressed.invitationId,
            expectedRevision: choice.addressed.revision,
          });
          if (invitation.effectiveStatus !== 'declined') throw unavailable;
          return { message: 'Invitation declined.' };
        }
        const { invitation } = await client.operations['workspace.invitation-redeem']({ code });
        if (invitation.effectiveStatus !== 'accepted') throw unavailable;
        return {
          message: `You joined ${choice.workspaceName ?? 'the Workspace'}.`,
          workspaceId: invitation.workspaceId,
        };
      } catch (error) {
        if (isUnauthenticated(error))
          void queries.invalidateQueries({ queryKey: accountAdmissionKey });
        throw invitationFailure(error, 'decision');
      }
    },
    onSettled: (result, _error, choice) => {
      if (choice.action === 'decline' && !choice.addressed) return;
      void queries.invalidateQueries({ queryKey: myInvitationsKey });
      if (choice.action === 'accept') {
        void queries.invalidateQueries({ queryKey: chatKeys.workspaces });
        void queries.invalidateQueries({
          queryKey: accountAdmissionKey,
          refetchType: result ? 'active' : 'none',
        });
      }
    },
  });
}

function Invitation({
  code,
  decision,
}: {
  code: string;
  decision: ReturnType<typeof useInvitationDecision>;
}) {
  const client = useCoreClient();
  const connection = useConnection();
  const admission = useAccountAdmission({ enabled: false });
  const identity = useAccountIdentity();
  const account = useAccountMutation();
  const navigate = useNavigate();
  const visit = useId();
  const caller = identity.isSuccess && !identity.isFetching ? identity.data : undefined;
  const { reset, variables } = decision;
  const changedCaller = !!caller && !!variables && variables.userId !== caller.userId;
  useEffect(() => {
    if (changedCaller) reset();
  }, [changedCaller, reset]);
  const result = caller && !changedCaller ? decision.data : undefined;
  const preview = useQuery({
    queryKey: ['account', 'invitation-preview', visit, caller?.userId],
    enabled: !!caller && !connection.failed && decision.isIdle && !account.isPending,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      try {
        return await client.operations['workspace.invitation-preview']({ code }, { signal });
      } catch (error) {
        if (!signal.aborted && isUnauthenticated(error)) void admission.refetch();
        throw invitationFailure(error, 'preview');
      }
    },
  });
  const offer = preview.data;
  const busy = decision.isPending || account.isPending || connection.failed || admission.isFetching;
  const joined =
    result?.workspaceId &&
    admission.data?.items.find(
      (item) => item.workspace.id === result?.workspaceId && workspaceBelongsToCaller(item)
    );
  const error = changedCaller ? null : (decision.error ?? preview.error);

  return (
    <>
      {connection.failed && (
        <InlineAlert
          message="Can’t reach OpenKit. Check your connection."
          onRetry={connection.retry}
        />
      )}
      {result ? (
        <div className="flex flex-col gap-2">
          <p role="status">{result.message}</p>
          {result.workspaceId ? (
            <p className="text-sm text-fg-muted">
              To connect a desktop agent, give it{' '}
              <code className="break-all font-mono text-xs">{`${window.location.origin}/mcp`}</code>{' '}
              and approve access to this Workspace.
            </p>
          ) : null}
        </div>
      ) : error ? (
        <InlineAlert
          message={error.message}
          onRetry={
            !connection.failed && error === retryPreview ? () => void preview.refetch() : undefined
          }
        />
      ) : identity.isError ? (
        <InlineAlert
          message="Couldn’t check your account. Check your connection."
          onRetry={() => void identity.refetch()}
        />
      ) : !caller || !offer || preview.isFetching ? (
        <div role="status">
          <span className="sr-only">Checking invitation…</span>
          <Skeleton lines={3} />
        </div>
      ) : (
        <>
          <div aria-live="polite">
            <h2 className="text-lg font-heading text-fg-strong">
              {offer.workspaceId
                ? workspaceOfferText(offer.workspaceName, offer.workspaceId)
                : (offer.workspaceName ?? offer.workspaceId)}
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              {offer.inviterName ? `Invited by ${offer.inviterName}` : 'Inviter name unavailable'}
            </p>
          </div>
          {offer.membershipStatus === 'active' ? (
            <p role="status">You’re already a member of this Workspace.</p>
          ) : (
            <>
              <p>
                Accept to join as a full member.{' '}
                {offer.addressedInvitation
                  ? 'If you decline, you’ll need a new invitation to join.'
                  : 'Declining leaves this link available to others.'}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  isDisabled={busy}
                  onPress={() =>
                    decision.mutate({
                      action: 'accept',
                      userId: caller.userId,
                      workspaceName: offer.workspaceName,
                    })
                  }
                >
                  Accept
                </Button>
                <Button
                  variant="secondary"
                  isDisabled={busy}
                  onPress={() =>
                    decision.mutate({
                      action: 'decline',
                      userId: caller.userId,
                      addressed: offer.addressedInvitation,
                    })
                  }
                >
                  Decline
                </Button>
              </div>
              {decision.isPending && (
                <p role="status">
                  {decision.variables.action === 'accept' ? 'Joining…' : 'Declining…'}
                </p>
              )}
            </>
          )}
        </>
      )}
      {result || error || offer?.membershipStatus === 'active' ? (
        <Button
          variant="secondary"
          isDisabled={busy}
          onPress={() => {
            if (joined) {
              const store = useWorkspaceStore.getState();
              store.bindSelectionUserKey(
                callerQuickChatWorkspace(admission.data?.items)?.id ?? null
              );
              store.setCurrentWorkspaceId(joined.workspace.id);
            }
            navigate(joined ? '/new' : '/', { replace: true });
          }}
        >
          {joined ? 'Open Workspace' : 'Continue to OpenKit'}
        </Button>
      ) : null}
      {!result && caller && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator pt-3">
          <p className="text-sm text-fg-muted">
            {caller.name ? `Signed in as ${caller.name}` : 'Signed in'}
          </p>
          {caller.kind === 'session' && (
            <Button
              size="sm"
              variant="secondary"
              isDisabled={decision.isPending || account.isPending}
              onPress={() =>
                account.mutate({ operation: 'signOut', email: '', password: '', name: '' })
              }
            >
              {account.waitingToSignOut ? 'Waiting to sign out…' : 'Switch account'}
            </Button>
          )}
        </div>
      )}
      {account.isPending && !account.waitingToSignOut && <p role="status">Signing out…</p>}
      {account.isError && <InlineAlert message={account.error.message} />}
    </>
  );
}
