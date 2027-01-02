import {
  NarrowWorkspaceVaultGrantRequestSchema,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChangeStatus, DialogHolds } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy } from '../../app/DraftConflictNotice';
import { currentList, held, useSentChanges } from '../../app/sent-change';
import { Button, Card, InlineAlert, Picker, Skeleton, Switch, TextField } from '../../primitives';
import { refusedSecretVersion } from './outside-systems-model';
import { redactSecretShapedText } from './secret-safe';
import { type AccountConfirmation, serverSecretConnections } from './server-secret-connections';
import { useRecipient } from './setting-forms';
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

export const serverVaultHome = 'server-mcp-vault';

/** Operate the existing Server shared-MCP Vault family without retaining material in server-state caches. */
export function ServerVaultSecretsPanel() {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();
  const [material, setMaterial] = useState('');
  const [rotationPhase, setRotationPhase] = useState<'review' | 'save' | null>(null);
  const [ended, setEnded] = useState<string[] | null | undefined>();
  const [notice, setNotice] = useState<string | null>(null);
  const changes = useSentChanges(client);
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
  const queryClient = useQueryClient();
  const workspaceId = 'server';
  const scope = { workspaceId, referenceId: '', grantId: '' };
  const base = {
    values: initial,
    revision: inventory.data
      ? { references: inventory.data.references, grants: inventory.data.grants }
      : undefined,
  };
  const form = changes.forms.bind(createSecret, scope, base, queryClient);
  const rotation = changes.forms.bind(rotateSecret, scope, base, queryClient);
  const grantForm = changes.forms.bind(createGrant, scope, base, queryClient);
  const receive = useRecipient(form.key);
  const states = changes.read().filter((s) => s.home === serverVaultHome);
  const { rotating, confirmed } = rotation.values;
  const panelLocked =
    rotation.locked ||
    form.locked ||
    grantForm.locked ||
    states.some((state) => state.operation === narrowGrant.operation && held(state));

  function grantTarget(id: string) {
    return {
      workspaceId,
      grantId: id,
      referenceId: inventory.data?.grants.find((g) => g.grantId === id)?.vaultReferenceId ?? id,
    };
  }
  const { agentId, capabilityId, expiresAt } = grantForm.values;
  const edit = grantForm.edit;
  const constraints: OperationInput<'vault.server-mcp-grant-narrow'>['constraints'] = {
    ...(agentId.trim() ? { targetAgentId: agentId.trim() } : {}),
    ...(capabilityId ? { targetCapabilityId: capabilityId } : {}),
    ...(expiresAt.trim() ? { expiresAt: expiresAt.trim() } : {}),
  };

  const denied =
    inventory.error instanceof ApiCallError && [401, 403].includes(inventory.error.status);
  function command() {
    setMaterial('');
    setNotice(null);
    setEnded(undefined);
    return { signal: receive() };
  }
  function saved(narrow = false) {
    setNotice(
      narrow
        ? 'Grant replaced. An authorized operator must explicitly bind the replacement through the administrator CLI.'
        : 'Shared MCP Vault updated. An authorized operator can bind grants through the administrator CLI.'
    );
  }
  const selectionChanged =
    rotating !== null &&
    (!referenceChoices(inventory.data?.references ?? []).some(
      (choice) => choice.id === rotating.referenceId
    ) ||
      inventory.data?.references.find((item) => item.referenceId === rotating.referenceId)
        ?.currentVersion !== rotating.expectedVersion);
  useEffect(() => {
    if (inventory.isError || disconnected || selectionChanged) setMaterial('');
  }, [inventory.isError, disconnected, selectionChanged]);
  const agents = useVaultAgents();
  const chosenAgent = agents.choices.find((item) => item.id === agentId);
  const grantBlocked = !!agentId && !chosenAgent;
  const restrictions = [
    chosenAgent?.label || 'No new agent restriction',
    capabilityId || 'No new capability restriction',
    redactSecretShapedText(expiresAt) || 'No new expiry',
  ].join(' · ');
  const waiting = <DialogHolds changes={changes} states={states.filter((s) => s.awaitingRead)} />;
  const busy = inventory.isFetching || panelLocked || rotationPhase !== null;
  const disabled =
    selectionChanged || !inventory.isFetchedAfterMount || busy || disconnected || inventory.isError;

  async function reviewReplacement(referenceId: string) {
    const reference = inventory.data?.references.find(
      (item) => item.referenceId === referenceId && item.status === 'active'
    );
    if (disabled || !reference || !inventory.data) return;
    setRotationPhase('review');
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
      if (receive().aborted) return;
      const reviewed = changes.forms.bind(
        rotateSecret,
        scope,
        {
          values: initial,
          revision: { references: fresh.data.references, grants: fresh.data.grants },
        },
        queryClient
      );
      reviewed.discard();
      reviewed.edit({
        confirmed: [],
        rotating: {
          referenceId,
          expectedVersion: reference.currentVersion,
          activeGrantCount: active.length,
          connections,
        },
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
    const { referenceId } = rotating;
    if (!rotation.send) return;
    setRotationPhase('save');
    await rotation.send(material, {
      ...command(),
      confirmed: async (result) => {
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
      },
      refused: (error) => {
        const version = refusedSecretVersion(error);
        if (version !== null) {
          setNotice(
            `Someone else replaced this secret. The Server reported version ${version}. This request changed nothing. Review the current version before deciding again.`
          );
          void inventory.refetch();
        }
      },
    });
    setRotationPhase(null);
  }
  /** Refresh never repeats a material or grant mutation. */
  function refresh() {
    setMaterial('');
    rotation.discard();
    setNotice(null);
    setEnded(undefined);

    void inventory.refetch();
  }
  /** Apply the existing target schema before retaining grant restrictions in a mutation. */
  function changeGrant(action: 'grant' | 'narrow', id: string) {
    if (disabled || grantBlocked) return;
    const parsed = NarrowWorkspaceVaultGrantRequestSchema.shape.constraints.safeParse(constraints);
    if (!parsed.success) {
      setMaterial('');
      edit({ agentId: '', expiresAt: '' });
      setNotice('Grant restriction fields are invalid. Enter exact supported bounds only.');
      return;
    }
    const grant =
      action === 'grant'
        ? changes.forms.bind(createGrant, { ...scope, referenceId: id }, base, queryClient)
        : changes.forms.bind(
            narrowGrant,
            { ...grantTarget(id), constraints: parsed.data },
            { values: {}, revision: null },
            queryClient
          );
    void grant.send?.(undefined, {
      ...command(),
      confirmed: () => {
        if (action === 'narrow') edit({ agentId: '', capabilityId: '', expiresAt: '' });
        saved(action === 'narrow');
      },
    });
  }
  return (
    <Card className="flex flex-col gap-4" data-held={panelLocked}>
      <h2 className="text-lg font-heading text-fg">Shared MCP secrets</h2>
      <p className="text-sm text-fg-muted">
        Server-owned MCP credentials use Gateway-only visibility and Server lifetime. Grant issue
        does not configure delivery.
      </p>
      {inventory.isLoading ? <Skeleton lines={3} /> : null}
      {inventory.isError ? (
        <InlineAlert message="Shared MCP Vault request failed. Refresh inventory before another action." />
      ) : null}
      {rotationPhase && !notice ? (
        <p role="status">
          {rotationPhase === 'review' ? 'Checking connections…' : 'Replacing secret…'}
        </p>
      ) : null}
      {selectionChanged ? <InlineAlert message={SECRET_CHANGED} /> : null}
      {notice ? <p role="status">{notice}</p> : null}
      <BlockedBy change={form.by ?? rotation.by ?? grantForm.by} />
      {states.map((state) => (
        <ChangeStatus
          key={state.id}
          changes={changes}
          state={state}
          refused={state?.code === 'vault_version_conflict' && notice ? false : undefined}
          current={state.looked ? <p>{currentList}</p> : null}
        />
      ))}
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
      <Button
        variant="secondary"
        isDisabled={busy && !states.some((s) => s.phase === 'unknown')}
        onPress={refresh}
      >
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
                      rotation.edit({
                        confirmed: same
                          ? [...confirmed, grantId]
                          : confirmed.filter((id) => id !== grantId),
                      })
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
            waiting={waiting}
            key={JSON.stringify([
              rotating?.referenceId,
              rotating?.expectedVersion,
              inventory.dataUpdatedAt,
            ])}
            label={rotating ? 'Save replacement' : 'Add shared MCP secret'}
            disabled={
              disabled || !(rotating ? rotation : form).send || !material || material.length > 65536
            }
            onConfirm={() => {
              if (disabled || !material) return;
              if (rotating) {
                void replaceSecret();
                return;
              }
              void form.send?.(material, { ...command(), confirmed: () => saved() });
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
                rotation.discard();
                setMaterial('');
              }}
            >
              Cancel shared MCP replacement
            </Button>
          ) : null}
          <VaultAgent
            label="Shared grant Agent"
            agents={agents}
            value={agentId}
            onChange={(agentId) => edit({ agentId })}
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
              edit({ capabilityId: key === 'mcp.list-tools' || key === 'mcp.call-tool' ? key : '' })
            }
          />
          <TextField
            label="Shared grant expiry (UTC)"
            value={expiresAt}
            onChange={(expiresAt) => edit({ expiresAt })}
            isDisabled={disabled}
          />
          <p>
            Blank restrictions are unconstrained at issue and preserve existing restrictions when
            narrowing. Narrowing must reduce authority.
          </p>
          {inventory.data && !inventory.isError ? (
            <VaultInventory
              waiting={waiting}
              key={JSON.stringify([inventory.dataUpdatedAt, chosenAgent?.label])}
              server
              references={inventory.data.references}
              grants={inventory.data.grants}
              agents={agents}
              disabled={disabled || Boolean(rotating)}
              withdrawalDisabled={(kind, id) =>
                disconnected ||
                inventory.isFetching ||
                !inventory.isFetchedAfterMount ||
                inventory.isError ||
                (kind === 'secret'
                  ? !changes.forms.bind(
                      revokeSecret,
                      { ...scope, referenceId: id },
                      base,
                      queryClient
                    ).send
                  : !changes.forms.bind(revokeGrant, grantTarget(id), base, queryClient).send)
              }
              grantBlocked={grantBlocked}
              restrictions={restrictions}
              restricting={Object.keys(constraints).length > 0}
              onRotate={(id) => void reviewReplacement(id)}
              onRevoke={(id, label) =>
                void changes.forms
                  .bind(revokeSecret, { ...scope, referenceId: id, label }, base, queryClient)
                  .send?.(undefined, { ...command(), confirmed: () => saved() })
              }
              onGrant={(id) => changeGrant('grant', id)}
              onNarrow={(id) => changeGrant('narrow', id)}
              onRevokeGrant={(id, label) =>
                void changes.forms
                  .bind(revokeGrant, { ...grantTarget(id), label }, base, queryClient)
                  .send?.(undefined, { ...command(), confirmed: () => saved() })
              }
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

const initial = {
  rotating: null as {
    referenceId: string;
    expectedVersion: number;
    activeGrantCount: number;
    connections: AccountConfirmation[];
  } | null,
  confirmed: [] as string[],
  agentId: '',
  capabilityId: '' as '' | 'mcp.list-tools' | 'mcp.call-tool',
  expiresAt: '',
};
type Selection = { workspaceId: string; referenceId: string; grantId: string; label?: string };
const defineVault = defineForm<Selection, typeof initial, unknown>();
const common = {
  result: ['settings', 'server-mcp-vault'],
  id: 'server-mcp-secrets',
  identity: (t: Selection) => [t.workspaceId],
  home: () => serverVaultHome,
  refusal: 'Shared MCP Vault request failed. Refresh inventory before another action.',
  labels: {
    rotating: 'Replacement',
    confirmed: 'Accounts',
    agentId: 'Agent',
    capabilityId: 'Capability',
    expiresAt: 'Expiry',
  },
};
const root = (_t: Selection) => ['vault', 'server'];
const secretThings = (t: Selection) => [[...root(t), t.referenceId]];
const grantThings = (t: Selection) => [[...root(t), t.referenceId, t.grantId]];
const createSecret = defineVault({
  risk: 'duplicate' as const,
  ...common,
  operation: 'vault.server-mcp-secret-create',

  words: 'the secret was saved',
  things: secretThings,
  input: () => ({}),
});
const rotateSecret = defineVault({
  risk: 'replace' as const,
  ...common,
  id: 'server-mcp-secret-rotate',
  dependsOn: { confirmed: ['rotating'] } as const,
  operation: 'vault.server-mcp-secret-rotate',
  words: 'the secret was replaced',
  things: (t, v) => [[...root(t), v.rotating?.referenceId ?? 'replacement']],
  input: (_, v) => {
    if (!v.rotating) throw new Error('Select a credential.');
    const { referenceId, expectedVersion, connections } = v.rotating;
    return {
      referenceId,
      expectedVersion,
      confirmedAccounts: connections.filter(({ grantId }) => v.confirmed.includes(grantId)),
    };
  },
});
function restrictionsOf({ agentId, capabilityId, expiresAt }: typeof initial) {
  return NarrowWorkspaceVaultGrantRequestSchema.shape.constraints.parse({
    ...(agentId.trim() ? { targetAgentId: agentId.trim() } : {}),
    ...(capabilityId ? { targetCapabilityId: capabilityId } : {}),
    ...(expiresAt.trim() ? { expiresAt: expiresAt.trim() } : {}),
  });
}
const revokeSecret = defineVault({
  ...common,
  id: 'server-mcp-secret-revoke',
  identity: (t) => [t.referenceId, t.grantId],
  operation: 'vault.server-mcp-secret-revoke',
  words: ({ label }) => `the credential ${label} was withdrawn`,
  things: (t) => [['server-withdraw-secret', t.referenceId]],
  input: ({ referenceId }) => ({ referenceId }),
});
const revokeGrant = defineVault({
  ...common,
  id: 'server-mcp-grant-revoke',
  identity: (t) => [t.referenceId, t.grantId],
  operation: 'vault.server-mcp-grant-revoke',
  words: ({ label }) => `the grant for ${label} was withdrawn`,
  things: (t) => [['server-withdraw-grant', t.grantId]],
  input: ({ grantId }) => ({ grantId }),
});
const createGrant = defineVault({
  risk: 'duplicate' as const,
  ...common,
  id: 'vault.server-mcp-grant-create',
  operation: 'vault.server-mcp-grant-create',
  words: 'the grant was created',
  things: secretThings,
  input: ({ referenceId }, v) => ({ referenceId, ...restrictionsOf(v) }),
});
const narrowGrant = defineForm<
  Selection & { constraints: OperationInput<'vault.server-mcp-grant-narrow'>['constraints'] },
  Record<never, never>,
  null
>()({
  ...common,
  id: 'vault.server-mcp-grant-narrow',
  identity: (t) => [t.workspaceId, t.grantId],
  labels: {},
  operation: 'vault.server-mcp-grant-narrow',
  words: 'the grant was replaced',
  things: grantThings,
  input: ({ grantId, constraints }) => ({ grantId, constraints }),
});
