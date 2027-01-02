import {
  GRANT_VALUE_HANDOUT_DISCLOSURE,
  handsOutSecretValue,
  VaultGrantRequestTermsSchema,
  type VaultGrantRequestView,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import type { QueryClient } from '@tanstack/react-query';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus, DialogHolds, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { currentList, threadHome, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Picker,
  Skeleton,
  TextField,
} from '../../primitives';
import { availableApprovalEffect } from '../chat/approval-effect';
import {
  decisionKey,
  useDecisionItem,
  usePendingRequestDecision,
  useThreadDashboard,
} from '../chat/data';
import { ApprovalActions } from '../chat/timeline/decision-sheet';
import { useHumanAttention, workspaceKeys } from '../workspace/data';
import type { VaultReferenceRow } from './data';
import { redactSecretShapedText } from './secret-safe';
import { useRecipient } from './setting-forms';
import {
  namedChoices,
  referenceChoices,
  useVaultAgents,
  VaultAction,
  VaultAgent,
  vaultDestination,
} from './vault-choices';

/** Keep only fixed safe error text while preserving the status for access-denied presentation. */
function safeFailure(error: unknown): ApiCallError {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Couldn’t verify the credential request.'
  );
}

/** Request and review supported grant intent while keeping approval, issue and actual use visibly distinct. */
export function VaultGrantRequestsPanel({
  workspaceId,
  references = [],
}: {
  readonly workspaceId: string;
  references?: readonly VaultReferenceRow[];
}) {
  const agents = useVaultAgents(workspaceId);
  const client = useCoreClient();
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const shares = useQuery({
    queryKey: ['settings', 'vault-workspace-shares', workspaceId],
    queryFn: async ({ signal }) =>
      (await client.operations['vault.workspace-share-list']({ workspaceId }, { signal })).items,
    retry: false,
  });
  const shared =
    shares.isSuccess && !shares.isFetching
      ? shares.data.filter(
          (share) => share.workspaceId === workspaceId && share.status === 'active'
        )
      : [];
  const choices = [
    ...referenceChoices(references),
    ...namedChoices(
      shared.map((share) => ({
        id: share.shareId,
        label: `Shared by ${share.userId} · ${share.referenceId} · ${share.shareId}`,
      }))
    ),
  ];
  const { failed: disconnected } = useConnection();
  const [selectedThreadId, setSelectedThreadId] = useState('');
  const [reviewedId, setReviewedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const threads = useQuery({
    queryKey: ['settings', 'vault-request-threads', workspaceId],
    queryFn: async ({ signal }) => {
      try {
        const result = await client.operations['thread.list']({ workspaceId });
        signal.throwIfAborted();
        return namedChoices(
          result.items
            .filter((row) => row.status !== 'archived')
            .map(({ id, name }) => ({ id, label: name ?? '' }))
        );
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
  const threadId = selectedThreadId
    ? (threadItems.find(({ id }) => id === selectedThreadId)?.id ?? '')
    : (threadItems[0]?.id ?? '');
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
  const requestItems = requestsCurrent
    ? requests.data.items.filter(
        (row) => row.workspaceId === workspaceId && row.threadId === threadId
      )
    : [];
  const scope = { workspaceId, threadId };
  const form = changes.forms.bind(
    grantRequest,
    { ...scope, shares: shared.map(({ shareId, referenceId }) => ({ shareId, referenceId })) },
    { values: emptyRequest, revision: null },
    cache
  );
  const receive = useRecipient(form.key);
  const { field, destination, referenceId, visibility, agentId, capabilityId, expiresAt } =
    form.values;
  const setField = (field: typeof emptyRequest.field) => form.edit({ field });
  const setDestination = (destination: typeof emptyRequest.destination) =>
    form.edit({ destination });
  const setReferenceId = (referenceId: typeof emptyRequest.referenceId) =>
    form.edit({ referenceId });
  const setVisibility = (visibility: typeof emptyRequest.visibility) => form.edit({ visibility });
  const setAgentId = (agentId: typeof emptyRequest.agentId) => form.edit({ agentId });
  const setCapabilityId = (capabilityId: typeof emptyRequest.capabilityId) =>
    form.edit({ capabilityId });
  const setExpiresAt = (expiresAt: typeof emptyRequest.expiresAt) => form.edit({ expiresAt });
  const consent = shared.find((share) => share.shareId === referenceId);
  const chosen = choices.find((item) => item.id === referenceId);
  const agent = agents.choices.find((item) => item.id === agentId);
  const supportsEnv = references.some(
    (item) => item.referenceId === referenceId && item.secretKind === 'github-token'
  );
  const origin = vaultDestination(destination, (value, refusal) => {
    setDestination(value);
    setNotice(refusal);
  });
  const permittedTerms =
    (visibility !== 'gateway-only' || origin.preview !== null) &&
    !!chosen &&
    (!consent || visibility === 'gateway-only' || consent.workersMayHold) &&
    (!agentId || !!agent) &&
    (visibility !== 'runtime-env' || supportsEnv);
  const action = changes.read().findLast((s) => s.home === grantScope.home(scope));
  const issue = (record: VaultGrantRequestView) =>
    changes.forms.bind(
      grantIssue,
      {
        ...scope,
        approvalRequestId: record.approvalRequestId,
        referenceId: record.terms.referenceId,
      },
      { values: {}, revision: record.state },
      cache
    );
  function reply(message: string) {
    return {
      signal: receive(),
      confirmed: () => {
        setReviewedId(null);
        setNotice(message);
      },
    };
  }
  const busy = form.locked || requests.isFetching || threads.isFetching;
  const disabled = busy || disconnected || !threadsCurrent || !requestsCurrent || !threadId;
  const denied = [threads.error, requests.error].some(
    (error) => error instanceof ApiCallError && [401, 403].includes(error.status)
  );
  /** An uncertain mutation is inspected through reads and is never replayed by Refresh. */
  function refresh() {
    setReviewedId(null);
    setNotice(null);
    if (action) changes.dismiss(action);
    void shares.refetch();
    void threads.refetch();
    if (threadId) void requests.refetch();
  }
  /** Validate before mutation retention; rejected input never enters a request or server-state cache. */
  function requestGrant() {
    if (disabled || !permittedTerms) return;
    const parsed = terms(form.values, consent?.referenceId);
    if (!parsed.success) {
      setReferenceId('');
      setAgentId('');

      setExpiresAt('');
      setNotice('Credential request fields are invalid. Check your selection and expiry.');
      return;
    }
    setNotice(null);
    void form.send?.(undefined, reply('Credential request updated.'));
  }
  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-lg font-heading text-fg">Credential-use requests</h2>
      <p className="text-sm text-fg-muted">
        Request exact credential-use bounds. Approval, grant issue, secret delivery and completed
        work are separate steps. Choose a credential by name and version.
      </p>
      <ChangeStatus
        changes={changes}
        state={action}
        sources="home"
        refused={
          action?.status === 401 || action?.status === 403 ? (
            <InlineAlert message="Access denied. Current request or administrator authority is required." />
          ) : undefined
        }
        current={action?.looked ? <p>{currentList}</p> : null}
      />
      {threads.isLoading ? <Skeleton lines={3} /> : null}
      {denied ? (
        <InlineAlert message="Access denied. Current request or administrator authority is required." />
      ) : threads.isError || requests.isError ? (
        <InlineAlert message="Couldn’t load credential requests. Refresh to try again." />
      ) : null}
      {disconnected ? (
        <p>Connection unavailable. Requests may be stale; actions are disabled.</p>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
      {threadId && reviewedId && (
        <EarlierChanges
          changes={changes}
          home={threadHome(workspaceId, threadId)}
          forKey={decisionKey(workspaceId, threadId, reviewedId)}
        />
      )}
      <Button
        variant="secondary"
        isDisabled={busy && action?.phase !== 'unknown'}
        onPress={refresh}
      >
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
              setNotice(null);
            }}
          />
          {threadsCurrent && !threadItems.length ? (
            <EmptyState
              title="No request Thread"
              hint="Create a conversation Thread, then refresh to request credential use."
            />
          ) : null}
          <Picker
            label="Requested credential"
            items={choices}
            selectedKey={chosen?.id ?? null}
            isDisabled={disabled || !choices.length}
            onSelectionChange={(key) => {
              setField('');
              setDestination('');
              setReferenceId(String(key));
              setVisibility('gateway-only');
            }}
          />
          {!choices.length ? (
            <p>No active credentials with distinct names are available for this Workspace.</p>
          ) : null}
          <Picker
            label="Requested visibility"
            selectedKey={visibility}
            items={[
              { id: 'gateway-only', label: 'Gateway only' },
              ...(!consent || consent.workersMayHold
                ? [{ id: 'runtime-file', label: 'Worker file' }]
                : []),
              ...(supportsEnv ? [{ id: 'runtime-env', label: 'Sandbox (GitHub token only)' }] : []),
            ]}
            isDisabled={disabled}
            onSelectionChange={(key) => {
              setVisibility(key === 'runtime-env' || key === 'runtime-file' ? key : 'gateway-only');
              if (key !== 'gateway-only') setCapabilityId('');
            }}
          />
          {handsOutSecretValue(visibility) ? <p>{GRANT_VALUE_HANDOUT_DISCLOSURE}</p> : null}
          <TextField
            label="Field (for multiple fields)"
            value={field}
            onChange={setField}
            isDisabled={disabled}
          />
          {visibility === 'gateway-only' ? (
            <TextField label="Destination origin" {...origin.field} isDisabled={disabled} />
          ) : null}
          <VaultAgent
            label="Requested Agent"
            agents={agents}
            value={agentId}
            onChange={setAgentId}
            disabled={disabled}
          />
          <Picker
            label="Requested capability"
            selectedKey={capabilityId || 'unrestricted'}
            items={[
              { id: 'unrestricted', label: 'No capability restriction' },
              { id: 'mcp.list-tools', label: 'MCP tool discovery' },
              { id: 'mcp.call-tool', label: 'MCP tool call' },
            ]}
            isDisabled={disabled || visibility !== 'gateway-only'}
            onSelectionChange={(key) =>
              setCapabilityId(key === 'mcp.list-tools' || key === 'mcp.call-tool' ? key : '')
            }
          />
          <TextField
            label="Requested expiry (UTC)"
            value={expiresAt}
            onChange={setExpiresAt}
            isDisabled={disabled}
          />
          <VaultAction
            key={JSON.stringify([threadId, referenceId, chosen?.label, agent?.label, agentId])}
            label="Request credential-use grant"
            disabled={disabled || !permittedTerms}
            onConfirm={requestGrant}
          >
            <DialogHolds changes={changes} form={form} />
            <p>
              {threadItems.find((t) => t.id === threadId)?.label} · {chosen?.label}
            </p>
            <p>
              {field ? redactSecretShapedText(field) : 'Default field'} ·{' '}
              {visibility === 'gateway-only' ? origin.preview : null}
            </p>
            <p>
              Workspace · {visibility} · {agent?.label || 'Any agent'} · Any launch ·{' '}
              {capabilityId || 'Any capability'} ·{' '}
              {redactSecretShapedText(expiresAt) || 'No expiry'}
            </p>
            {handsOutSecretValue(visibility) ? <p>{GRANT_VALUE_HANDOUT_DISCLOSURE}</p> : null}
            <p>This submits a request for approval. No grant is issued yet.</p>
          </VaultAction>
          {requests.isLoading ? <Skeleton lines={3} /> : null}
          {requestsCurrent && requestItems.length === 0 ? (
            <p>No credential-use requests on this Thread.</p>
          ) : null}
          {requestItems.map((record) => {
            const title = choices.find(
              (choice) => choice.id === (record.terms.shareId ?? record.terms.referenceId)
            )?.label;
            const recipient = record.terms.targetAgentId
              ? agents.choices.find((choice) => choice.id === record.terms.targetAgentId)?.label
              : 'Any agent';
            const known =
              !!title &&
              !!recipient &&
              !record.terms.targetLaunchId &&
              !record.terms.mcpSource &&
              ['gateway-only', 'runtime-env', 'runtime-file'].includes(
                record.terms.injectionPath
              ) &&
              record.terms.ownerScope === 'workspace';
            const awaiting =
              record.resolution === 'granted' &&
              record.claim === 'unclaimed' &&
              !record.disposition &&
              !record.grantId;
            const exact = availableApprovalEffect(record.effect).effect;
            const terms = (
              <>
                <p>
                  {title || 'Credential name unavailable'} · {record.terms.ownerScope} ·{' '}
                  {record.terms.lifetime} · {record.terms.injectionPath}
                  {record.terms.field ? ` · ${redactSecretShapedText(record.terms.field)}` : null}
                  {record.terms.destination
                    ? ` · ${redactSecretShapedText(record.terms.destination)}`
                    : null}
                </p>
                <p>
                  {recipient || 'Agent unavailable'} ·{' '}
                  {record.terms.targetLaunchId ? 'Restricted launch' : 'Any launch'} ·{' '}
                  {record.terms.targetCapabilityId || 'Any capability'} ·{' '}
                  {record.terms.expiresAt ?? 'No expiry'}
                </p>
              </>
            );
            return (
              <div
                key={JSON.stringify([
                  record.approvalRequestId,
                  record.terms,
                  record.state,
                  record.effect,
                  record.canIssue,
                ])}
                className="flex min-w-0 flex-col gap-2 border-t border-separator pt-3 [overflow-wrap:anywhere]"
              >
                <h3 className="font-bold text-fg">
                  Requested {new Date(record.createdAt).toLocaleString()}
                </h3>
                {terms}
                {handsOutSecretValue(record.terms.injectionPath) ? (
                  <p className="text-sm text-fg-muted">{GRANT_VALUE_HANDOUT_DISCLOSURE}</p>
                ) : null}
                <p>
                  {awaiting
                    ? 'Approved, awaiting issue'
                    : (record.resolution ?? record.ending ?? record.state)}
                </p>
                <p>
                  Grant {record.grantId ? 'issued' : 'not confirmed'} ·{' '}
                  {record.disposition ?? record.claim} · delivery {record.delivery}
                </p>
                {!known ? (
                  <p>
                    The exact target cannot be identified here. Check the request in its
                    conversation.
                  </p>
                ) : null}
                {record.state === 'pending' ? (
                  <>
                    <Button
                      variant="secondary"
                      onPress={() =>
                        setReviewedId(
                          reviewedId === record.approvalRequestId ? null : record.approvalRequestId
                        )
                      }
                    >
                      {reviewedId === record.approvalRequestId
                        ? 'Close review'
                        : 'Review exact effect'}
                    </Button>
                    {reviewedId === record.approvalRequestId ? (
                      <GrantReview record={record} disabled={disabled} known={known} />
                    ) : null}
                  </>
                ) : null}
                {awaiting && record.canIssue ? (
                  <VaultAction
                    label="Issue approved grant"
                    disabled={!known || disabled || !exact || !issue(record).send}
                    onConfirm={() =>
                      void issue(record).send?.(
                        undefined,
                        reply('Grant issue completed. Inspect the actual grant before use.')
                      )
                    }
                  >
                    {terms}
                    <DialogHolds changes={changes} form={issue(record)} />
                    <p>Issue only the approved terms. Delivery is separate.</p>
                    <p className="whitespace-pre-wrap break-all">{exact?.text}</p>
                  </VaultAction>
                ) : null}
                {record.disposition === 'outcome-unknown' ||
                record.claim === 'claimed' ||
                record.delivery === 'delivery-unknown' ? (
                  <p>
                    Outcome unknown. Inspect request, grant inventory and Audit. Do not repeat the
                    effect.
                  </p>
                ) : null}
              </div>
            );
          })}
        </>
      ) : null}
    </Card>
  );
}

/** A grant approval uses the same verified request, command identity and controls as its Thread. */
function GrantReview({
  record,
  disabled,
  known,
}: {
  record: VaultGrantRequestView;
  disabled: boolean;
  known: boolean;
}) {
  const { workspaceId, threadId, approvalRequestId, raisingTurnId } = record;
  const attention = useHumanAttention(workspaceId);
  const row = attention.isSuccess
    ? attention.data.find(
        (candidate) =>
          candidate.source.type === 'approval' &&
          candidate.source.approvalRequestId === approvalRequestId &&
          candidate.source.threadId === threadId &&
          candidate.source.turnId === raisingTurnId
      )
    : undefined;
  const dashboard = useThreadDashboard(workspaceId, threadId, true, true);
  const selected = useDecisionItem(workspaceId, threadId, row, null, !!row);
  const { controls } = usePendingRequestDecision(workspaceId, threadId, {
    dashboard: dashboard.data,
    statusFailed: dashboard.isError,
    holdReason:
      disabled ||
      dashboard.isError ||
      attention.isError ||
      dashboard.isFetching ||
      attention.isFetching
        ? 'Check the current request before continuing.'
        : undefined,
  });
  const control =
    row && selected.item?.type === 'approval-request' ? controls(selected.item, row) : undefined;
  const effect = availableApprovalEffect(record.effect).effect;
  const verified =
    !!effect &&
    record.effect.status === 'available' &&
    control?.effect?.status === 'available' &&
    control.effect.detail === record.effect.detail &&
    control.effect.summary === record.effect.summary;
  const canApprove = record.canApprove && known && verified;
  function refresh() {
    void attention.refetch();
    void dashboard.refetch();
    void selected.retry?.();
  }
  return (
    <>
      {handsOutSecretValue(record.terms.injectionPath) ? (
        <p>{GRANT_VALUE_HANDOUT_DISCLOSURE}</p>
      ) : null}
      {effect ? (
        <section aria-label="Complete exact effect">
          <p className="whitespace-pre-wrap break-all">{effect.text}</p>
        </section>
      ) : (
        <p>Exact effect unavailable. Approval is disabled.</p>
      )}
      {!record.canApprove ? (
        <p>Current administrator authority is required to approve grant issue.</p>
      ) : null}
      {attention.isPending || selected.loading ? (
        <Skeleton lines={3} />
      ) : !control || control.unavailable ? (
        <InlineAlert
          message={control?.unavailable ?? 'Request status is unavailable.'}
          onRetry={refresh}
        />
      ) : (
        <ApprovalActions
          sheet
          key={effect?.text}
          effectName={
            record.effect.status === 'available' ? record.effect.summary : 'Credential access'
          }
          canApprove={canApprove}
          pending={control.pending}
          pendingDecision={control.action}
          holdReason={control.hold}
          onApprove={control.approve}
          onDeny={control.deny}
          onWithdraw={control.onWithdraw}
        />
      )}
      {control?.outcome && (
        <ChangeStatus
          {...control.outcome}
          allowRepeat={control.outcome.allowRepeat && (control.action !== 'granted' || canApprove)}
        />
      )}
    </>
  );
}

type Scope = { workspaceId: string; threadId: string };
const emptyRequest = {
  field: '',
  destination: '',
  referenceId: '',
  visibility: 'gateway-only' as 'gateway-only' | 'runtime-env' | 'runtime-file',
  agentId: '',
  capabilityId: '' as '' | 'mcp.list-tools' | 'mcp.call-tool',
  expiresAt: '',
};
function terms(
  {
    referenceId,
    field,
    visibility,
    destination,
    agentId,
    capabilityId,
    expiresAt,
  }: typeof emptyRequest,
  sharedId?: string
) {
  return VaultGrantRequestTermsSchema.safeParse({
    referenceId: sharedId ?? referenceId.trim(),
    ...(sharedId ? { shareId: referenceId } : {}),
    ...(field.trim() ? { field: field.trim() } : {}),
    ...(visibility === 'gateway-only' && destination.trim()
      ? { destination: destination.trim() }
      : {}),
    ownerScope: 'workspace',
    lifetime: 'workspace',
    injectionPath: visibility,
    ...(agentId.trim() ? { targetAgentId: agentId.trim() } : {}),
    ...(capabilityId ? { targetCapabilityId: capabilityId } : {}),
    ...(expiresAt.trim() ? { expiresAt: expiresAt.trim() } : {}),
  });
}
const grantScope = {
  result: (t: Scope) => ['settings', 'vault-grant-requests', t.workspaceId, t.threadId],
  related: (cache: QueryClient, { workspaceId }: Scope) =>
    Promise.all([
      cache.invalidateQueries({ queryKey: workspaceKeys.attention(workspaceId) }),
      cache.invalidateQueries({ queryKey: ['settings', 'vault', workspaceId] }),
      cache.invalidateQueries({ queryKey: ['settings', 'vault-secrets', workspaceId] }),
    ]),
  id: 'grant-request',
  home: (t: Scope) => JSON.stringify(['grant-request', t.workspaceId, t.threadId]),
  identity: (t: Scope) => [t.workspaceId, t.threadId],
};
const grantRequest = defineForm<
  Scope & { shares: { shareId: string; referenceId: string }[] },
  typeof emptyRequest,
  null
>()({
  risk: 'duplicate' as const,
  ...grantScope,
  operation: 'vault.grant-request',

  words: 'the credential request was submitted',
  dependsOn: {
    destination: ['visibility'],
    capabilityId: ['visibility'],
    field: ['referenceId'],
  } as const,
  labels: {
    field: 'Field',
    destination: 'Destination',
    referenceId: 'Credential',
    visibility: 'Visibility',
    agentId: 'Agent',
    capabilityId: 'Capability',
    expiresAt: 'Expiry',
  },
  things: (t, v) => [
    ['vault', 'request', t.workspaceId, t.threadId],
    [
      'vault',
      'workspace',
      t.workspaceId,
      t.shares.find((s) => s.shareId === v.referenceId)?.referenceId ?? v.referenceId,
    ],
  ],
  input: ({ workspaceId, threadId, shares }, v) => {
    const parsed = terms(v, shares.find((s) => s.shareId === v.referenceId)?.referenceId);
    if (!parsed.success) throw new Error('Invalid grant request.');
    return { workspaceId, threadId, terms: parsed.data };
  },
});
const grantIssue = defineForm<
  Scope & { approvalRequestId: string; referenceId: string },
  Record<never, never>,
  string
>()({
  risk: 'duplicate' as const,
  ...grantScope,
  id: 'grant-issue',
  identity: (t) => [t.workspaceId, t.threadId, t.approvalRequestId],
  operation: 'vault.grant-issue',
  words: 'the grant was issued',
  labels: {},
  things: (t) => [
    ['vault', 'request', t.workspaceId, t.threadId, t.approvalRequestId],
    ['vault', 'workspace', t.workspaceId, t.referenceId],
  ],
  input: ({ workspaceId, threadId, approvalRequestId }) => ({
    workspaceId,
    threadId,
    approvalRequestId,
  }),
});
