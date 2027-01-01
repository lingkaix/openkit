import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { useSentChanges } from '../../app/sent-change';
import { Button, Card, InlineAlert, Picker, RadioGroup, Skeleton } from '../../primitives';
import { AccountBoundary, AccountFrame } from './SignInScreen';
import { useAccountAdmission, useAccountIdentity } from './session';
import { tokenWorkspaceChoices } from './token-workspaces';

/** Preserve one request across sign-in, outside browser history and storage. */
export function McpAuthorizationRoute() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!search && !hash) return;
    setQuery(hash ? '' : search);
    navigate(pathname, { replace: true });
  }, [hash, navigate, pathname, search]);
  if (search || hash) return null;
  return (
    <AccountBoundary>
      <AccountFrame>
        <Card className="flex min-w-0 flex-col gap-4 text-sm">
          <h1 className="text-title font-heading text-fg-strong">Connect a desktop client</h1>
          {query ? (
            <Visit query={query} />
          ) : (
            <InlineAlert message="Start the connection again in your client." />
          )}
        </Card>
      </AccountFrame>
    </AccountBoundary>
  );
}

function Visit({ query }: { query: string }) {
  const admission = useAccountAdmission({ enabled: false });
  const identity = useAccountIdentity();
  // Keep this visit mounted but hidden until the refreshed account is known.
  const [accountId, setAccountId] = useState<string>();
  const caller = admission.isFetching || identity.isFetching ? undefined : identity.data;
  if (caller && caller.userId !== accountId) setAccountId(caller.userId);
  if (identity.isError)
    return (
      <InlineAlert message="Couldn’t check your account." onRetry={() => void identity.refetch()} />
    );
  if (!accountId) return <Skeleton lines={3} />;
  return (
    <>
      {caller && <p className="break-all">Signed in as {caller.name ?? caller.userId}</p>}
      <Decision key={accountId} query={query} userId={accountId} checking={!caller} />
    </>
  );
}

type Result = OperationOutput<'mcp.oauth-approve'>;

type Authorization = { visit: string; resource: string; approve: boolean; expires: string };
type Choice = { selected: string[]; access: string; days: string };
function expiry(expires: string, days: string) {
  return new Date(Date.parse(expires) - (30 - Number(days)) * 86400000).toISOString();
}

const consentForm = defineForm<Authorization, Choice, null>()({
  id: 'authorize-client',
  operation: 'mcp.oauth-approve',
  answerIsRead: true,
  words: (t) =>
    t.approve ? 'access was granted to the client' : 'access was denied to the client',
  refusal: 'OpenKit declined this decision. Check the connection request in your client.',
  identity: (t) => [t.visit],
  things: (t) => [['client-consent', t.visit]],
  labels: { selected: 'Workspaces', access: 'Access', days: 'Access ends' },
  input({ approve, resource, expires }, { selected, access, days }) {
    const choice: OperationInput<'mcp.oauth-approve'>['choice'] = approve
      ? {
          decision: 'approve',
          workspaceIds: selected,
          access: access === 'write' ? 'write' : 'read',
          expiresAt: expiry(expires, days),
        }
      : { decision: 'deny' };
    return { resource, choice };
  },
  refresh: async () => {},
});

function Decision({
  query,
  userId,
  checking,
}: {
  query: string;
  userId: string;
  checking: boolean;
}) {
  const client = useCoreClient();
  const connection = useConnection();
  const visit = useId();
  const consent = useRef('');
  const [completed, setCompleted] = useState<{ result: Result; returnAt: number }>();
  const returned = useRef(false);
  const preview = useQuery({
    queryKey: ['account', 'mcp-authorization', userId, visit],
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const { consentToken, ...summary } = await client.operations['mcp.oauth-preview'](
        { query },
        { signal }
      );
      signal.throwIfAborted();
      if (summary.userId !== userId) throw new Error('The signed-in account changed.');
      consent.current = consentToken;
      return summary;
    },
  });
  const offer = preview.data;
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const bind = (approve: boolean) =>
    changes.forms.bind(
      consentForm,
      {
        visit,
        approve,
        resource: offer?.resource ?? '',
        expires: offer?.expiresAt ?? '',
      },
      { revision: null, values: { selected: [], access: 'read', days: '30' } },
      cache
    );
  const decision = bind(true);
  const { selected, access, days } = decision.values;
  const expiresAt = offer && expiry(offer.expiresAt, days);
  function decide(approve: boolean) {
    if (!offer || checking || !consent.current || !decision.send) return;
    const controller = new AbortController();
    active.current = controller;
    const once = consent.current;
    consent.current = '';
    void bind(approve).send?.(once, {
      signal: controller.signal,
      confirmed: (result) => setCompleted({ result, returnAt: Date.now() + 5000 }),
    });
  }
  const returnToClient = useCallback(() => {
    if (!completed || checking || returned.current) return;
    returned.current = true;
    window.location.replace(completed.result.redirectTo);
  }, [completed, checking]);
  useEffect(() => {
    if (!completed || checking) return;
    const timer = window.setTimeout(returnToClient, Math.max(0, completed.returnAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [completed, checking, returnToClient]);

  if (checking) return <Skeleton lines={3} />;
  const result = completed?.result;
  if (result)
    return (
      <>
        {'tokenId' in result ? (
          <div role="status" className="flex flex-col gap-2">
            <p>
              Approved until {new Date(result.expiresAt).toLocaleString()}. After the client
              connects, use this reference to end access in{' '}
              <Link
                className="underline"
                to="/settings/access-tokens"
                target="_blank"
                rel="noopener noreferrer"
              >
                Access Tokens
              </Link>
              .
            </p>
            <code className="break-all">{result.tokenId}</code>
          </div>
        ) : (
          <p role="status">Access denied.</p>
        )}
        <p>Returning to the client…</p>
        <a
          className="underline"
          href={result.redirectTo}
          rel="noreferrer"
          onClick={(event) => {
            event.preventDefault();
            returnToClient();
          }}
        >
          Continue to client
        </a>
      </>
    );
  const error = preview.error;
  const unreachable =
    error instanceof TypeError ||
    (error instanceof ApiCallError && !error.code && [502, 503, 504].includes(error.status));
  const connectionAlert = (
    <InlineAlert
      message="Can’t reach OpenKit. Check your connection."
      onRetry={() => {
        if (connection.failed) connection.retry();
        if (!offer || preview.isError) void preview.refetch();
      }}
    />
  );
  if (unreachable || (!offer && connection.failed)) return connectionAlert;
  if (preview.isError) {
    const message =
      error instanceof ApiCallError &&
      error.status === 503 &&
      error.code === 'mcp_sign_in_unavailable' &&
      error.coreMessage?.trim()
        ? error.coreMessage
        : error instanceof ApiCallError && error.status === 403
          ? 'This connection isn’t available for your account or server.'
          : 'Couldn’t verify this request. Start the connection again in your client.';
    return <InlineAlert message={message} />;
  }
  if (!offer || !expiresAt) return <Skeleton lines={5} />;
  const busy = !decision.send || !consent.current || connection.failed;
  const choices = tokenWorkspaceChoices(offer.workspaces);
  return (
    <>
      <div className="flex flex-col gap-1">
        <p className="break-words">
          <strong>
            <bdi>{offer.clientName}</bdi>
          </strong>{' '}
          (name not verified) wants access to your Workspaces.
        </p>
        <p className="break-all">{offer.resource}</p>
        <p className="mt-2 font-bold">Return address</p>
        <code className="break-all" dir="ltr">
          {offer.redirectUri}
        </code>
        <p className="text-fg-muted">
          Approve only if you started this connection and recognize the address.
        </p>
      </div>
      <fieldset
        data-held={decision.locked || undefined}
        disabled={busy}
        className="flex flex-col gap-2"
      >
        <legend className="mb-1 font-bold">Choose Workspaces</legend>
        {offer.workspaces.length === 0 && <p>Join a Workspace before connecting this client.</p>}
        {choices.length < offer.workspaces.length && (
          <p>
            Some Workspaces are hidden. Each name must differ from the Workspace ID and contain no @
            sign.
          </p>
        )}
        {choices.map(({ id, label }) => (
          <label key={id} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={selected.includes(id)}
              onChange={(event) =>
                decision.edit({
                  selected: event.target.checked
                    ? [...selected, id]
                    : selected.filter((item) => item !== id),
                })
              }
            />
            <span className="break-words">{label}</span>
          </label>
        ))}
      </fieldset>
      <RadioGroup
        label="Access"
        value={access}
        onChange={(access) => decision.edit({ access })}
        isDisabled={busy}
        items={[
          { id: 'read', label: 'Read-only' },
          ...(offer.canWrite ? [{ id: 'write', label: 'Read and write' }] : []),
        ]}
      />
      <p className="text-sm text-fg-muted">
        Read-only lets the client read Workspaces and ask team Knowledge. Read and write also lets
        it record results, add Knowledge, and start Tasks.
      </p>
      <Picker
        label="Access ends"
        selectedKey={days}
        onSelectionChange={(value) => decision.edit({ days: String(value) })}
        isDisabled={busy}
        items={[1, 7, 30].map((value) => ({
          id: String(value),
          label: value === 1 ? 'In 1 day' : `In ${value} days`,
        }))}
        description={new Date(expiresAt).toLocaleString()}
      />
      {connection.failed && connectionAlert}
      <ChangeStatus
        changes={changes}
        state={decision.state}
        current="Check Access Tokens before starting again."
      />
      {!consent.current && !decision.state && !completed ? (
        <p>Start the connection again in your client.</p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" isDisabled={busy} onPress={() => decide(false)}>
          Deny
        </Button>
        <Button isDisabled={busy || !selected.length} onPress={() => decide(true)}>
          Approve
        </Button>
      </div>
      {decision.state?.phase === 'sending' && <p role="status">Confirming your decision…</p>}
    </>
  );
}
