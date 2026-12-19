import {
  type VaultGrantRequestTerms,
  VaultGrantRequestTermsSchema,
  type VaultGrantRequestView,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Picker,
  Skeleton,
  TextField,
} from '../../primitives';

/** Keep only fixed safe error text while preserving the status for access-denied presentation. */
function safeFailure(error: unknown): ApiCallError {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Credential request failed. Refresh requests and grant inventory before another action.'
  );
}

/** Request and review supported grant intent while keeping approval, issue and actual use visibly distinct. */
export function VaultGrantRequestsPanel({ workspaceId }: { readonly workspaceId: string }) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const { failed: disconnected } = useConnection();
  const [selectedThreadId, setSelectedThreadId] = useState('');
  const [referenceId, setReferenceId] = useState('');
  const [scope, setScope] = useState<'workspace' | 'server'>('workspace');
  const [visibility, setVisibility] = useState<'gateway-only' | 'runtime-env'>('gateway-only');
  const [agentId, setAgentId] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [capabilityId, setCapabilityId] = useState<'' | 'mcp.list-tools' | 'mcp.call-tool'>('');
  const [expiresAt, setExpiresAt] = useState('');
  const [reviewedId, setReviewedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const threads = useQuery({
    queryKey: ['settings', 'vault-request-threads', workspaceId],
    queryFn: async ({ signal }) => {
      try {
        const result = await client.operations['thread.list']({ workspaceId });
        signal.throwIfAborted();
        return result.items
          .filter((row) => row.status !== 'archived')
          .map(({ id, name }) => ({ id, label: name ?? id }));
      } catch (error) {
        signal.throwIfAborted();
        throw safeFailure(error);
      }
    },
    retry: false,
    staleTime: 0,
  });
  const threadsCurrent =
    threads.isFetchedAfterMount && threads.isSuccess && threads.fetchStatus === 'idle';
  const threadItems = threadsCurrent ? threads.data : [];
  const threadId =
    threadItems.find(({ id }) => id === selectedThreadId)?.id || threadItems[0]?.id || '';
  const requestsKey = ['settings', 'vault-grant-requests', workspaceId, threadId];
  const requests = useQuery({
    queryKey: requestsKey,
    enabled: Boolean(threadId),
    queryFn: async ({ signal }) => {
      try {
        const result = await client.operations['vault.grant-request-list']({
          workspaceId,
          threadId,
        });
        signal.throwIfAborted();
        return result;
      } catch (error) {
        signal.throwIfAborted();
        throw safeFailure(error);
      }
    },
    retry: false,
    staleTime: 0,
  });
  const requestsCurrent =
    threadsCurrent &&
    requests.isFetchedAfterMount &&
    requests.isSuccess &&
    requests.fetchStatus === 'idle';
  const requestItems = requestsCurrent ? requests.data.items : [];
  const action = useMutation({
    mutationKey: ['vault-grant-request-action', workspaceId, threadId],
    retry: false,
    mutationFn: async (
      input:
        | { kind: 'request'; terms: VaultGrantRequestTerms }
        | { kind: 'approve' | 'deny' | 'withdraw' | 'issue'; record: VaultGrantRequestView }
    ) => {
      try {
        if (input.kind === 'request')
          await client.operations['vault.grant-request']({
            workspaceId,
            threadId,
            requestId: crypto.randomUUID(),
            terms: input.terms,
          });
        else if (input.kind === 'withdraw')
          await client.operations['pending-request.withdraw']({
            workspaceId,
            threadId,
            pendingRequestId: input.record.approvalRequestId,
            requestId: crypto.randomUUID(),
          });
        else if (input.kind === 'issue')
          await client.operations['vault.grant-issue']({
            workspaceId,
            threadId,
            approvalRequestId: input.record.approvalRequestId,
          });
        else
          await client.operations['approval.respond']({
            workspaceId,
            threadId,
            turnId: input.record.raisingTurnId,
            approvalRequestId: input.record.approvalRequestId,
            decision: input.kind === 'approve' ? 'granted' : 'denied',
            requestId: crypto.randomUUID(),
          });
      } catch (error) {
        throw safeFailure(error);
      }
    },
    // Account replacement removes settings queries. A departed mutation must not revive them.
    onMutate: () => cache.getQueryCache().find({ queryKey: requestsKey, exact: true }),
    onSuccess: async (_, input, sourceQuery) => {
      if (
        !sourceQuery ||
        cache.getQueryCache().find({ queryKey: requestsKey, exact: true }) !== sourceQuery
      )
        return;
      setReviewedId(null);
      setNotice(
        input.kind === 'issue'
          ? 'Grant issue completed. Inspect the actual grant and bind its ID explicitly before use.'
          : input.kind === 'approve'
            ? 'Request approved. A currently authorized administrator must issue the grant separately.'
            : 'Credential request updated.'
      );
      await requests.refetch();
      if (cache.getQueryCache().find({ queryKey: requestsKey, exact: true }) !== sourceQuery)
        return;
      await Promise.all([
        cache.invalidateQueries({ queryKey: ['settings', 'vault', workspaceId] }),
        cache.invalidateQueries({ queryKey: ['settings', 'vault-secrets', workspaceId] }),
      ]);
    },
  });
  const busy = action.isPending || requests.isFetching || threads.isFetching;
  const disabled =
    busy || disconnected || !threadsCurrent || !requestsCurrent || action.isError || !threadId;
  const denied = [threads.error, requests.error, action.error].some(
    (error) => error instanceof ApiCallError && [401, 403].includes(error.status)
  );
  /** An uncertain mutation is inspected through reads and is never replayed by Refresh. */
  function refresh() {
    setReviewedId(null);
    setNotice(null);
    action.reset();
    void threads.refetch();
    if (threadId) void requests.refetch();
  }
  /** Validate before mutation retention; rejected input never enters a request or server-state cache. */
  function requestGrant() {
    const parsed = VaultGrantRequestTermsSchema.safeParse({
      referenceId: referenceId.trim(),
      ownerScope: scope,
      lifetime: scope,
      injectionPath: visibility,
      ...(agentId.trim() ? { targetAgentId: agentId.trim() } : {}),
      ...(sessionId.trim() ? { targetLaunchId: sessionId.trim() } : {}),
      ...(capabilityId ? { targetCapabilityId: capabilityId } : {}),
      ...(expiresAt.trim() ? { expiresAt: expiresAt.trim() } : {}),
    });
    if (!parsed.success) {
      setReferenceId('');
      setAgentId('');
      setSessionId('');
      setExpiresAt('');
      setNotice(
        'Credential request fields are invalid. Enter reference IDs and supported bounds only.'
      );
      return;
    }
    setNotice(null);
    action.mutate({ kind: 'request', terms: parsed.data });
  }
  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-lg font-heading text-fg">Credential-use requests</h2>
      <p className="text-sm text-fg-muted">
        Request exact credential-use bounds. Approval, grant issue, secret delivery and completed
        work are separate facts. Enter reference IDs only.
      </p>
      {threads.isLoading ? <Skeleton lines={3} /> : null}
      {denied ? (
        <p>Access denied. Current request or administrator authority is required.</p>
      ) : null}
      {threads.isError || requests.isError || action.isError ? (
        <InlineAlert message="Credential request failed. Refresh requests and grant inventory before another action." />
      ) : null}
      {disconnected ? (
        <p>Connection unavailable. Requests may be stale; actions are disabled.</p>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
      <Button variant="secondary" isDisabled={busy} onPress={refresh}>
        Refresh credential requests
      </Button>
      {!denied ? (
        <>
          <Picker
            label="Request Thread"
            selectedKey={threadId}
            items={threadItems}
            isDisabled={busy || disconnected || !threadsCurrent}
            onSelectionChange={(key) => {
              setSelectedThreadId(String(key));
              setReviewedId(null);
              action.reset();
              setNotice(null);
            }}
          />
          {threadsCurrent && !threadItems.length ? (
            <EmptyState
              title="No request Thread"
              hint="Create a conversation Thread, then refresh to request credential use."
            />
          ) : null}
          {requests.isLoading ? <Skeleton lines={3} /> : null}
          {requestsCurrent && requestItems.length === 0 ? (
            <p>No credential-use requests on this Thread.</p>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
