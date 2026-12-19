import {
  NarrowWorkspaceVaultGrantRequestSchema,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, Picker, Skeleton, TextField } from '../../primitives';
import { redactSecretShapedText } from './secret-safe';
import {
  referenceChoices,
  useVaultAgents,
  VaultAction,
  VaultAgent,
  VaultInventory,
} from './vault-choices';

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
  const [rotating, setRotating] = useState<string | null>(null);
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
        const [references, grants, plans, receipts, uses] = await Promise.all([
          client.operations['vault.server-mcp-reference-list']({}),
          client.operations['vault.server-mcp-grant-list']({}),
          client.operations['vault.server-mcp-injection-plan-list']({}),
          client.operations['vault.server-mcp-injection-receipt-list']({}),
          client.operations['vault.server-use-list']({}),
        ]);
        const referenceIds = new Set(references.items.map((reference) => reference.referenceId));
        return {
          plans: plans.items.map(({ planId, grantId, injectionVisibility, status }) => ({
            planId,
            grantId,
            injectionVisibility,
            status,
          })),
          receipts: receipts.items.map(
            ({ receiptId, planId, grantId, capabilityCallId, injectedAt, revocationStatus }) => ({
              receiptId,
              planId,
              grantId,
              capabilityCallId,
              injectedAt,
              revocationStatus,
            })
          ),
          uses: uses.vaultUseRecords
            .filter((use) => referenceIds.has(use.vaultReferenceId))
            .map(
              ({
                useId,
                vaultReferenceId,
                grantId,
                planId,
                receiptId,
                capabilityCallId,
                outcome,
                failureCode,
              }) => ({
                useId,
                vaultReferenceId,
                grantId,
                planId,
                receiptId,
                capabilityCallId,
                outcome,
                failureCode,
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
        const requestId = crypto.randomUUID();
        if (input.action === 'save') {
          if (!secret) throw new Error('Secret input is required.');
          if (input.id)
            await client.operations['vault.server-mcp-secret-rotate']({
              requestId,
              referenceId: input.id,
              material: secret,
            });
          else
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
    onMutate: () => setNotice(null),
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
  useEffect(() => {
    if (denied || inventory.isError || disconnected) {
      hold.current = null;
      setMaterial('');
    }
  }, [denied, inventory.isError, disconnected]);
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
  const choices = referenceChoices(inventory.data?.references ?? []);
  const current = choices.find((choice) => choice.id === rotating);
  const count =
    inventory.data?.grants.filter(
      (grant) => grant.status === 'active' && grant.vaultReferenceId === rotating
    ).length ?? 0;
  const busy = inventory.isFetching || mutation.isPending;
  const disabled =
    !inventory.isFetchedAfterMount || busy || disconnected || inventory.isError || mutation.isError;
  /** Refresh never repeats a material or grant mutation. */
  function refresh() {
    hold.current = null;
    setMaterial('');
    setRotating(null);
    setNotice(null);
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
      {notice ? <p role="status">{notice}</p> : null}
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
          {rotating ? <p>Replacing {current?.label ?? 'an unavailable credential'}</p> : null}
          <VaultAction
            key={JSON.stringify([rotating, current?.label, inventory.dataUpdatedAt])}
            label={rotating ? 'Save replacement' : 'Add shared MCP secret'}
            disabled={
              disabled || !material || material.length > 65536 || (rotating !== null && !current)
            }
            onConfirm={() => {
              if (disabled || !material || (rotating && !current)) return;
              hold.current = material;
              setMaterial('');
              mutation.mutate({ action: 'save', ...(rotating ? { id: rotating } : {}) });
            }}
          >
            {rotating ? (
              <p>
                {current?.label} will be replaced. {count} active grants refer to this credential.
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
              disabled={disabled}
              grantBlocked={grantBlocked}
              restrictions={restrictions}
              restricting={Object.keys(constraints).length > 0}
              onRotate={(id) => {
                setMaterial('');
                setRotating(id);
              }}
              onRevoke={(id) => mutation.mutate({ action: 'revoke', id })}
              onGrant={(id) => changeGrant('grant', id)}
              onNarrow={(id) => changeGrant('narrow', id)}
              onRevokeGrant={(id) => mutation.mutate({ action: 'revoke-grant', id })}
            />
          ) : null}
          <h3 className="font-bold text-fg">Shared MCP delivery evidence</h3>
          <p>
            A plan describes intended delivery. A successful use records backend resolution. A
            receipt confirms credential delivery, independently of the upstream work result.
          </p>
          {inventory.data?.plans.map((plan) => (
            <p key={plan.planId}>
              Plan {plan.planId} · grant {plan.grantId} · {plan.injectionVisibility} · {plan.status}
            </p>
          ))}
          {inventory.data?.uses.map((use) => (
            <p key={use.useId}>
              Resolution {use.useId} · reference {use.vaultReferenceId} · grant{' '}
              {use.grantId ?? 'None'} · plan {use.planId ?? 'None'} · receipt link{' '}
              {use.receiptId ?? 'None'} · call {use.capabilityCallId ?? 'None'} · {use.outcome} ·{' '}
              {use.failureCode ?? 'No resolution failure'}
            </p>
          ))}
          {inventory.data?.receipts.map((receipt) => (
            <p key={receipt.receiptId}>
              Completed delivery {receipt.receiptId} · plan {receipt.planId} · grant{' '}
              {receipt.grantId} · call {receipt.capabilityCallId ?? 'None'} · {receipt.injectedAt} ·{' '}
              {receipt.revocationStatus}
            </p>
          ))}
          {!inventory.data?.plans.length &&
          !inventory.data?.uses.length &&
          !inventory.data?.receipts.length ? (
            <p>No shared MCP delivery evidence.</p>
          ) : null}
        </>
      )}
    </Card>
  );
}
