import type { OperationOutput } from '@openkit/app-api-schemas';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { operationFailure } from '../../app/operation-failure';
import { useSentChanges } from '../../app/sent-change';
import { Button, Card, InlineAlert, Skeleton } from '../../primitives';
import { callerQuickChatWorkspace, chatKeys, workspaceBelongsToCaller } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { AccountScope } from './AccountScope';
import { notSentMessage } from './account-visit';
import { declineInvitation, invitationDecisionPath, refreshMyInvitations } from './data';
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
      inlineSetup={!!code}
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
type Decision = {
  action: 'accept' | 'decline';
  userId: string;
  offer: Offer;
};
const join = defineForm<
  { visit: string; workspaceId: string; addressed: Offer['addressedInvitation'] },
  Record<never, never>,
  null
>()({
  result: accountAdmissionKey,
  related: (cache) =>
    Promise.all([
      refreshMyInvitations(cache),
      cache.invalidateQueries({ queryKey: chatKeys.workspaces }),
    ]),
  id: 'invitation-link',
  operation: 'workspace.invitation-redeem',

  labels: {},
  identity: (t) => [t.visit],
  home: () => 'my-invitations',
  reference: (t) => t.addressed?.invitationId,
  things: (t) =>
    t.addressed
      ? [
          invitationDecisionPath({
            invitationId: t.addressed.invitationId,
            expectedRevision: t.addressed.revision,
          }),
        ]
      : [['join-workspace', t.workspaceId]],
  words: 'you joined the Workspace',
  refusal: unavailable.message,
  input: () => ({}),
  validate: ({ invitation }) => {
    if (invitation.effectiveStatus !== 'accepted') throw unavailable;
  },
});

function useInvitationDecision(code: string | undefined) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const visit = useId();
  const [last, setLast] = useState<{
    action: Decision['action'];
    key?: string;
    userId: string;
    result?: { workspaceId?: string; message: string };
  }>();
  const active = useRef<AbortController | null>(null);
  const reset = useCallback(() => {
    active.current?.abort();
    setLast(undefined);
  }, []);
  useEffect(() => () => active.current?.abort(), []);
  const state = last?.key ? changes.get(last.key) : undefined;
  function offerForm({ workspaceId, addressedInvitation: addressed }: Offer) {
    return changes.forms.bind(
      join,
      { visit, workspaceId, addressed },
      { revision: null, values: {} },
      cache
    );
  }
  async function decide({ action, offer, userId }: Decision) {
    const { addressedInvitation: addressed, workspaceName } = offer;
    if (!code || last || !offerForm(offer).send) return;
    if (action === 'decline' && !addressed) {
      setLast({
        action,
        userId,
        result: { message: 'You didn’t join. You left the link available to others.' },
      });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const pending = { action, userId };
    if (action === 'decline' && addressed) {
      const form = changes.forms.bind(
        declineInvitation,
        { invitationId: addressed.invitationId, expectedRevision: addressed.revision },
        { revision: null, values: {} },
        cache
      );
      if (!form.send) return;
      setLast({ ...pending, key: form.key });
      await form.send(undefined, {
        signal: controller.signal,
        confirmed: () => setLast({ ...pending, result: { message: 'Invitation declined.' } }),
      });
      if (!changes.ended) void cache.invalidateQueries({ queryKey: myInvitationsKey });
      return;
    }
    const form = offerForm(offer);
    setLast({ ...pending, key: form.key });
    const answer = await form.send?.(code, {
      signal: controller.signal,
      confirmed: ({ invitation }) =>
        setLast({
          ...pending,
          result: {
            message: `You joined ${workspaceName ?? 'the Workspace'}.`,
            workspaceId: invitation.workspaceId,
          },
        }),
    });
    if (!changes.ended && answer && answer.phase !== 'confirmed') {
      void cache.invalidateQueries({ queryKey: myInvitationsKey });
      void cache.invalidateQueries({ queryKey: chatKeys.workspaces });
      void cache.invalidateQueries({
        queryKey: accountAdmissionKey,
        refetchType: answer.status === 401 ? 'active' : 'none',
      });
    }
  }
  return { last, reset, state, changes, decide, offerForm, data: last?.result };
}

/** Keep transport diagnostics out of both the screen and the cache. */
function invitationFailure(error: unknown) {
  if (error === unavailable) return unavailable;
  const local = notSentMessage(error);
  if (local) return new Error(local);
  if (isUnauthenticated(error)) return new Error('Sign in again to check this invitation.');
  if (operationFailure(error).kind === 'refused') return unavailable;
  return retryPreview;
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
  const { reset, last: variables } = decision;
  const changedCaller = !!caller && !!variables && variables.userId !== caller.userId;
  useEffect(() => {
    if (changedCaller) reset();
  }, [changedCaller, reset]);
  const result = caller && !changedCaller && !admission.isFetching ? decision.data : undefined;
  const preview = useQuery({
    queryKey: ['account', 'invitation-preview', visit, caller?.userId],
    enabled: !!caller && !connection.failed && !decision.last && !account.isPending,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      try {
        return await client.operations['workspace.invitation-preview']({ code }, { signal });
      } catch (error) {
        if (!signal.aborted && isUnauthenticated(error)) void admission.refetch();
        throw invitationFailure(error);
      }
    },
  });
  const offer = preview.data;
  const pending = decision.state?.phase === 'sending';
  const other = offer ? decision.offerForm(offer).by : undefined;
  const busy = pending || !!other || account.isPending || connection.failed || admission.isFetching;
  const joined =
    result?.workspaceId &&
    admission.data?.items.find(
      (item) => item.workspace.id === result?.workspaceId && workspaceBelongsToCaller(item)
    );
  const error = changedCaller ? null : preview.error;
  const attempt = changedCaller ? undefined : decision.state;

  return (
    <>
      {connection.failed && (
        <InlineAlert
          message="Can’t reach OpenKit. Check your connection."
          onRetry={connection.retry}
        />
      )}
      {result && <ChangeStatus changes={decision.changes} state={attempt} />}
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
      ) : attempt && !pending ? (
        <ChangeStatus
          changes={decision.changes}
          state={attempt}
          refused={
            <InlineAlert
              message={
                attempt.notSent ? (attempt.reason ?? unavailable.message) : unavailable.message
              }
            />
          }
          afterLeave={() => navigate('/', { replace: true })}
          current="Check your Workspaces and invitations before trying again."
        />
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
          {other ? <ChangeStatus changes={decision.changes} state={other} /> : null}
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
                    decision.decide({
                      action: 'accept',
                      offer,
                      userId: caller.userId,
                    })
                  }
                >
                  Accept
                </Button>
                <Button
                  variant="secondary"
                  isDisabled={busy}
                  onPress={() =>
                    decision.decide({
                      action: 'decline',
                      userId: caller.userId,
                      offer,
                    })
                  }
                >
                  Decline
                </Button>
              </div>
              {pending && (
                <p role="status">{variables?.action === 'accept' ? 'Joining…' : 'Declining…'}</p>
              )}
            </>
          )}
        </>
      )}
      {result || error || (attempt && !pending) || offer?.membershipStatus === 'active' ? (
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
              isDisabled={pending || account.isPending}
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
