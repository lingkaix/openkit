import {
  NarrowWorkspaceVaultGrantRequestSchema,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, Picker, Skeleton, Switch, TextField } from '../../primitives';
import { refusedSecretVersion } from './outside-systems-model';
import { redactSecretShapedText } from './secret-safe';
import { type AccountConfirmation, serverSecretConnections } from './server-secret-connections';
import {
  referenceChoices,
  useVaultAgents,
  VaultAction,
  VaultAgent,
  VaultInventory,
} from './vault-choices';

const SECRET_CHANGED =
  'This secret changed. Review the current inventory and choose the secret again.';

/** Preserve only the HTTP status and fixed safe diagnostic, never backend or submitted material. */
function safeFailure(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Shared MCP Vault request failed. Refresh inventory before another action.'
  );
}

/** Operate the existing Server shared-MCP Vault family without retaining material in server-state caches. */
export function ServerVaultSecretsPanel() {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();
  const [material, setMaterial] = useState('');
  const hold = useRef<string | null>(null);
  const [rotating, setRotating] = useState<{
    referenceId: string;
    expectedVersion: number;
    activeGrantCount: number;
    connections: AccountConfirmation[];
  } | null>(null);
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [rotationPhase, setRotationPhase] = useState<'review' | 'save' | null>(null);
  const [uncertainRequest, setUncertainRequest] = useState<string | null>(null);
  const [ended, setEnded] = useState<string[] | null | undefined>();
  const [agentId, setAgentId] = useState('');
  const [capabilityId, setCapabilityId] = useState<'' | 'mcp.list-tools' | 'mcp.call-tool'>('');
  const [expiresAt, setExpiresAt] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const constraints: OperationInput<'vault.server-mcp-grant-narrow'>['constraints'] = {
    ...(agentId.trim() ? { targetAgentId: agentId.trim() } : {}),
    ...(capabilityId ? { targetCapabilityId: capabilityId } : {}),
    ...(expiresAt.trim() ? { expiresAt: expiresAt.trim() } : {}),
  };
  const inventory = useQuery({
    staleTime: 0,
    queryKey: ['settings', 'server-mcp-vault'],
    retry: false,
    queryFn: async () => {
      try {
        const [references, grants, uses] = await Promise.all([
          client.operations['vault.server-mcp-reference-list']({}),
          client.operations['vault.server-mcp-grant-list']({}),
          client.operations['vault.server-use-list']({}),
        ]);
        const referenceIds = new Set(references.items.map((reference) => reference.referenceId));
        return {
          uses: uses.vaultUseRecords
            .filter((use) => referenceIds.has(use.vaultReferenceId))
            .map(
              ({
                useId,
                vaultReferenceId,
                grantId,
                capabilityCallId,
                outcome,
                failureCode,
                deliveredAt,
              }) => ({
                useId,
                vaultReferenceId,
                grantId,
                capabilityCallId,
                outcome,
                failureCode,
                deliveredAt: deliveredAt ?? null,
              })
            ),
          references: references.items.map(({ referenceId, status, currentVersion }) => ({
            referenceId: redactSecretShapedText(referenceId),
            status,
            currentVersion,
          })),
          grants: grants.items.map(
            ({
              grantId,
              vaultReferenceId,
              status,
              targetAgentId,
              targetLaunchId,
              targetCapabilityId,
              expiresAt,
              approvalId,
              policyDecisionId,
            }) => ({
              grantId: redactSecretShapedText(grantId),
              vaultReferenceId: redactSecretShapedText(vaultReferenceId),
              status,
              targetAgentId: targetAgentId ? redactSecretShapedText(targetAgentId) : null,
              targetLaunchId: targetLaunchId ? redactSecretShapedText(targetLaunchId) : null,
              targetCapabilityId: targetCapabilityId
                ? redactSecretShapedText(targetCapabilityId)
                : null,
              expiresAt,
              approvalId: approvalId ? redactSecretShapedText(approvalId) : null,
              policyDecisionId: policyDecisionId ? redactSecretShapedText(policyDecisionId) : null,
            })
          ),
        };
      } catch (error) {
        throw safeFailure(error);
      }
    },
  });
  const mutation = useMutation({
    mutationKey: ['vault-admin-secret', 'server-mcp'],
    retry: false,
    mutationFn: async (input: {
      action: 'save' | 'revoke' | 'grant' | 'narrow' | 'revoke-grant';
      id?: string;
      constraints?: typeof constraints;
    }) => {
      const secret = hold.current;
      hold.current = null;
      try {
        const requestId = createRequestId();
        if (input.action === 'save') {
          if (!secret) throw new Error('Secret input is required.');
          await client.operations['vault.server-mcp-secret-create']({
            requestId,
            material: secret,
          });
        } else if (input.action === 'revoke')
          await client.operations['vault.server-mcp-secret-revoke']({
            requestId,
            referenceId: input.id!,
          });
        else if (input.action === 'grant')
          await client.operations['vault.server-mcp-grant-create']({
            requestId,
            referenceId: input.id!,
            ...input.constraints,
          });
        else if (input.action === 'narrow')
          await client.operations['vault.server-mcp-grant-narrow']({
            requestId,
            grantId: input.id!,
            constraints: input.constraints ?? {},
          });
        else
          await client.operations['vault.server-mcp-grant-revoke']({
            requestId,
            grantId: input.id!,
          });
        // Responses are discarded; only a whitelisted fresh inventory may enter TanStack caches.
      } catch (error) {
        throw safeFailure(error);
      }
    },
    onMutate: () => {
      setNotice(null);
      setEnded(undefined);
    },
    onSuccess: async (_, input) => {
      setRotating(null);
      setNotice(
        input.action === 'narrow'
          ? 'Grant replaced. An authorized operator must explicitly bind the replacement through the administrator CLI.'
          : 'Shared MCP Vault updated. An authorized operator can bind grants through the administrator CLI.'
      );
      await inventory.refetch();
    },
    onSettled: () => {
      hold.current = null;
      setMaterial('');
    },
  });
  const denied = [inventory.error, mutation.error].some(
    (error) => error instanceof ApiCallError && [401, 403].includes(error.status)
  );
  const selectionChanged =
    rotating !== null &&
    (!referenceChoices(inventory.data?.references ?? []).some(
      (choice) => choice.id === rotating.referenceId
    ) ||
      inventory.data?.references.find((item) => item.referenceId === rotating.referenceId)
        ?.currentVersion !== rotating.expectedVersion);
  useEffect(() => {
    if (denied || inventory.isError || disconnected || selectionChanged) {
      hold.current = null;
      setMaterial('');
    }
  }, [denied, inventory.isError, disconnected, selectionChanged]);
  useEffect(
    () => () => {
      hold.current = null;
    },
    []
  );
  const agents = useVaultAgents();
  const chosenAgent = agents.choices.find((item) => item.id === agentId);
  const grantBlocked = !!agentId && !chosenAgent;
  const restrictions = [
    chosenAgent?.label || 'No new agent restriction',
    capabilityId || 'No new capability restriction',
    redactSecretShapedText(expiresAt) || 'No new expiry',
  ].join(' · ');
  const busy = inventory.isFetching || mutation.isPending || rotationPhase !== null;
  const disabled =
    selectionChanged ||
    Boolean(uncertainRequest) ||
    !inventory.isFetchedAfterMount ||
    busy ||
    disconnected ||
    inventory.isError ||
    mutation.isError;

  async function reviewReplacement(referenceId: string) {
    const reference = inventory.data?.references.find(
      (item) => item.referenceId === referenceId && item.status === 'active'
    );
    if (disabled || !reference || !inventory.data) return;
    setRotationPhase('review');
    setConfirmed([]);
    setMaterial('');
    setNotice(null);
    setEnded(undefined);
    try {
      // Grants can change without a material version change. Keep the version the person selected.
      const fresh = await inventory.refetch();
      if (!fresh.isSuccess) throw fresh.error;
      const active = fresh.data.grants.filter(
        (grant) => grant.vaultReferenceId === referenceId && grant.status === 'active'
      );
      const present = fresh.data.references.find(
        (item) => item.referenceId === referenceId && item.status === 'active'
      );
      if (!present || present.currentVersion !== reference.currentVersion) {
        setNotice(SECRET_CHANGED);
        return;
      }
      const connections = await serverSecretConnections(
        client,
        new Set(active.map((grant) => grant.grantId))
      );
      setRotating({
        referenceId,
        expectedVersion: reference.currentVersion,
        activeGrantCount: active.length,
        connections,
      });
    } catch {
      setNotice(
        'Could not check which connections use this secret. Refresh shared MCP secrets and review again.'
      );
    } finally {
      setRotationPhase(null);
    }
  }

  async function replaceSecret() {
    if (!rotating || disabled || !material) return;
    const requestId = createRequestId();
    const { referenceId, expectedVersion, connections } = rotating;
    const input = {
      requestId,
      referenceId,
      expectedVersion,
      material,
      confirmedAccounts: connections.filter(({ grantId }) => confirmed.includes(grantId)),
    };
    setMaterial('');
    setRotating(null);
    setConfirmed([]);
    setRotationPhase('save');
    try {
      // Do not put the value or the response in query or mutation state.
      const result: { currentVersion: number; endedConnectorGrantIds?: unknown } =
        await client.operations['vault.server-mcp-secret-rotate'](input);
      const ids = result.endedConnectorGrantIds;
      setNotice(`Secret replaced. Saved version ${result.currentVersion}.`);
      const refreshed = await inventory.refetch();
      if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) {
        setEnded(null);
        return;
      }
      const related = refreshed.isSuccess
        ? refreshed.data.grants.filter(
            (grant) => grant.vaultReferenceId === referenceId && ids.includes(grant.grantId)
          )
        : [];
      const bindings = await serverSecretConnections(
        client,
        new Set(related.map(({ grantId }) => grantId))
      ).catch(() => []);
      setEnded(
        ids.map((id) => {
          const target = bindings.find((binding) => binding.grantId === id)?.connectorTarget;
          return target
            ? `${target.entryId} · ${target.connection.connectionId} (${target.audience}) · ${id}`
            : id;
        })
      );
    } catch (error) {
      const version = refusedSecretVersion(error);
      if (version === null) {
        setUncertainRequest(requestId);
      } else {
        setNotice(
          `Someone else replaced this secret. The Server reported version ${version}. This request changed nothing. Review the current version before deciding again.`
        );
        await inventory.refetch();
      }
    } finally {
      setRotationPhase(null);
    }
  }
  /** Refresh never repeats a material or grant mutation. */
  function refresh() {
    hold.current = null;
    setMaterial('');
    setRotating(null);
    setNotice(null);
    setEnded(undefined);
    mutation.reset();
    void inventory.refetch();
  }
  /** Apply the existing target schema before retaining grant restrictions in a mutation. */
  function changeGrant(action: 'grant' | 'narrow', id: string) {
    if (disabled || grantBlocked) return;
    const parsed = NarrowWorkspaceVaultGrantRequestSchema.shape.constraints.safeParse(constraints);
    if (!parsed.success) {
      hold.current = null;
      setMaterial('');
      setAgentId('');
      setExpiresAt('');
      setNotice('Grant restriction fields are invalid. Enter exact supported bounds only.');
      return;
    }
    mutation.mutate({ action, id, constraints: parsed.data });
  }
  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-lg font-heading text-fg">Shared MCP secrets</h2>
      <p className="text-sm text-fg-muted">
        Server-owned MCP credentials use Gateway-only visibility and Server lifetime. Grant issue
        does not configure delivery.
      </p>
      {inventory.isLoading ? <Skeleton lines={3} /> : null}
      {inventory.isError || mutation.isError ? (
        <InlineAlert message="Shared MCP Vault request failed. Refresh inventory before another action." />
      ) : null}
      {rotationPhase && !notice ? (
        <p role="status">
          {rotationPhase === 'review' ? 'Checking connections…' : 'Replacing secret…'}
        </p>
      ) : null}
      {selectionChanged ? <InlineAlert message={SECRET_CHANGED} /> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {uncertainRequest ? (
        <InlineAlert
          variant="notice"
          title="Replacement outcome unknown"
          message={`Request ID: ${uncertainRequest}. Do not send another replacement. Keep this ID for an administrator to check in Audit. Refresh shows current settings only.`}
        />
      ) : null}
      {ended !== undefined ? (
        <div role="status" className="flex flex-col gap-2 text-sm text-fg">
          {ended === null ? (
            <p>Which permissions ended is not known.</p>
          ) : ended.length ? (
            <>
              <p>Permissions ended:</p>
              <ul>
                {ended.map((label) => (
                  <li className="break-all" key={label}>
                    {label}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>No outside system permissions ended in this replacement.</p>
          )}
          {ended?.length !== 0 ? (
            <p>
              Review the connection in{' '}
              <Link className="text-accent underline" to="/settings/outside-systems">
                Outside systems
              </Link>
              . Choose this saved secret and give permission again if needed.
            </p>
          ) : null}
        </div>
      ) : null}
      <Button variant="secondary" isDisabled={busy} onPress={refresh}>
        Refresh shared MCP secrets
      </Button>
      {denied ? (
        <p>Access denied. Current administrator authority is required.</p>
      ) : (
        <>
          {disconnected ? (
            <p>Connection unavailable. Inventory may be stale; mutations are disabled.</p>
          ) : null}
          <TextField
            label="Shared MCP secret value"
            type="password"
            autoComplete="off"
            value={material}
            onChange={setMaterial}
            isDisabled={disabled}
          />
          {rotating ? (
            <div className="flex flex-col gap-2 text-sm text-fg">
              <p className="break-all">
                Replacing {rotating.referenceId} · version {rotating.expectedVersion}
              </p>
              <p>
                Confirm only accounts you have checked. Other affected outside system permissions
                end, including any not listed here. Previous approvals and Policy exceptions no
                longer apply.
              </p>
              {rotating.connections.map(({ grantId, connectorTarget: target }) => (
                <div key={grantId} className="flex flex-col gap-1">
                  <Switch
                    isSelected={confirmed.includes(grantId)}
                    isDisabled={disabled}
                    onChange={(same) =>
                      setConfirmed((ids) =>
                        same ? [...ids, grantId] : ids.filter((id) => id !== grantId)
                      )
                    }
                  >
                    Does the replacement still use account{' '}
                    {redactSecretShapedText(target.connection.accountId)} for {target.entryId} (
                    {target.audience})?
                  </Switch>
                  <p className="break-all text-xs text-fg-muted">
                    {target.connection.endpoint} · {target.connection.connectionId} ·{' '}
                    {target.authentication.headerName} ({target.authentication.scheme}) ·{' '}
                    {target.versionDigest} · {grantId}
                  </p>
                  <p className="break-all text-xs text-fg-muted">
                    Workspaces: {target.connection.workspaceIds.join(', ')} · Connection fields:{' '}
                    {redactSecretShapedText(JSON.stringify(target.connection.connectionValues))}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
          <VaultAction
            key={JSON.stringify([
              rotating?.referenceId,
              rotating?.expectedVersion,
              inventory.dataUpdatedAt,
            ])}
            label={rotating ? 'Save replacement' : 'Add shared MCP secret'}
            disabled={disabled || !material || material.length > 65536}
            onConfirm={() => {
              if (disabled || !material) return;
              if (rotating) {
                void replaceSecret();
                return;
              }
              hold.current = material;
              setMaterial('');
              mutation.mutate({ action: 'save' });
            }}
          >
            {rotating ? (
              <p>
                Replace version {rotating.expectedVersion} of {rotating.referenceId}?{' '}
                {rotating.activeGrantCount} active grants refer to this credential. Confirmed
                accounts:{' '}
                {rotating.connections
                  .filter(({ grantId }) => confirmed.includes(grantId))
                  .map(
                    ({ connectorTarget: target }) =>
                      `${target.entryId} · ${redactSecretShapedText(target.connection.accountId)} (${target.audience})`
                  )
                  .join(', ') || 'None'}
                . Unconfirmed outside system permissions end.
              </p>
            ) : (
              <p>Store the new credential in the Server Vault. This does not grant access.</p>
            )}
          </VaultAction>
          {rotating ? (
            <Button
              variant="secondary"
              isDisabled={busy}
              onPress={() => {
                setRotating(null);
                setMaterial('');
                hold.current = null;
              }}
            >
              Cancel shared MCP replacement
            </Button>
          ) : null}
          <VaultAgent
            label="Shared grant Agent"
            agents={agents}
            value={agentId}
            onChange={setAgentId}
            disabled={disabled}
          />
          <Picker
            label="Shared grant capability"
            selectedKey={capabilityId || 'unrestricted'}
            items={[
              { id: 'unrestricted', label: 'No new capability restriction' },
              { id: 'mcp.list-tools', label: 'MCP tool discovery' },
              { id: 'mcp.call-tool', label: 'MCP tool call' },
            ]}
            isDisabled={disabled}
            onSelectionChange={(key) =>
              setCapabilityId(key === 'mcp.list-tools' || key === 'mcp.call-tool' ? key : '')
            }
          />
          <TextField
            label="Shared grant expiry (UTC)"
            value={expiresAt}
            onChange={setExpiresAt}
            isDisabled={disabled}
          />
          <p>
            Blank restrictions are unconstrained at issue and preserve existing restrictions when
            narrowing. Narrowing must reduce authority.
          </p>
          {inventory.data && !inventory.isError ? (
            <VaultInventory
              key={JSON.stringify([inventory.dataUpdatedAt, chosenAgent?.label])}
              server
              references={inventory.data.references}
              grants={inventory.data.grants}
              agents={agents}
              disabled={disabled || Boolean(rotating)}
              grantBlocked={grantBlocked}
              restrictions={restrictions}
              restricting={Object.keys(constraints).length > 0}
              onRotate={(id) => void reviewReplacement(id)}
              onRevoke={(id) => mutation.mutate({ action: 'revoke', id })}
              onGrant={(id) => changeGrant('grant', id)}
              onNarrow={(id) => changeGrant('narrow', id)}
              onRevokeGrant={(id) => mutation.mutate({ action: 'revoke-grant', id })}
            />
          ) : null}
          <h3 className="font-bold text-fg">Shared MCP delivery evidence</h3>
          <p>
            A use record shows credential resolution and delivery independently of the upstream work
            result.
          </p>
          {inventory.data?.uses.map((use) => (
            <p key={use.useId}>
              Resolution {use.useId} · reference {use.vaultReferenceId} · grant{' '}
              {use.grantId ?? 'None'} · call {use.capabilityCallId ?? 'None'} · {use.outcome} ·{' '}
              {use.deliveredAt ?? 'Not delivered'} · {use.failureCode ?? 'No resolution failure'}
            </p>
          ))}
          {!inventory.data?.uses.length ? <p>No shared MCP delivery evidence.</p> : null}
        </>
      )}
    </Card>
  );
}
