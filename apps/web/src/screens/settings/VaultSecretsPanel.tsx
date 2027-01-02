import {
  CreateWorkspaceVaultGrantRequestSchema,
  NarrowWorkspaceVaultGrantRequestSchema,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import type { QueryClient } from '@tanstack/react-query';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus, DialogHolds } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy } from '../../app/DraftConflictNotice';
import { currentList, held, useSentChanges } from '../../app/sent-change';
import { Button, Card, InlineAlert, Picker, TextField } from '../../primitives';
import { hasUrlCredentials, redactSecretShapedText } from './secret-safe';
import { useRecipient } from './setting-forms';
import {
  formatOrdinaryWithdrawalStatus,
  holdersEmptyAndComplete,
  useWithdrawalNotice,
  VaultRemainingHoldersBanner,
  VaultWithdrawalDialog,
  type VaultWithdrawalTarget,
  type WatchedVaultHolders,
} from './VaultWithdrawalDialog';
import {
  CREDENTIAL_DESTINATION_REFUSAL,
  referenceChoices,
  useVaultAgents,
  VaultAction,
  VaultAgent,
  VaultInventory,
  vaultDestination,
} from './vault-choices';

/** Retain status for access-denial handling without retaining server error content. */
function safeError(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Vault request failed. Refresh inventory before a new request.'
  );
}

const ROTATION_FILES_NOTICE =
  'If OpenKit has not taken the files of Workers that had the earlier value, because it restarted or because the secret stands in one of them, no Worker starts in their directories again and the files there are not published. To save this work, wait until these Workers have ended and their files are here.';

/** Administer selected-workspace secrets; material never enters query or mutation variables. */
export function VaultSecretsPanel({
  workspaceId,
  vaultLocked = false,
}: {
  readonly workspaceId: string;
  readonly vaultLocked?: boolean;
}) {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();
  const queryClient = useQueryClient();
  const [material, setMaterial] = useState('');
  const [grantStatus, setGrantStatus] = useState<string | null>(null);
  const [grantRefusal, setGrantRefusal] = useState<string | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<VaultWithdrawalTarget | null>(null);
  const notice = useWithdrawalNotice(workspaceId, setWithdrawTarget);
  const [watchedHolders, setWatchedHolders] = useState<WatchedVaultHolders | null>(null);

  const changes = useSentChanges(client);
  const inventory = useQuery({
    staleTime: 0,
    queryKey: ['settings', 'vault-secrets', workspaceId],
    queryFn: async () => {
      try {
        const [references, grants] = await Promise.all([
          client.operations['vault.reference-list']({ workspaceId }),
          client.operations['vault.grant-list']({ workspaceId }),
        ]);
        return {
          references: references.items.map(
            ({ referenceId, secretKind, currentVersion, status }) => ({
              referenceId: redactSecretShapedText(referenceId),
              secretKind: redactSecretShapedText(secretKind),
              currentVersion,
              status,
            })
          ),
          grants: grants.items.map(
            ({
              grantId,
              vaultReferenceId,
              status,
              targetAgentId,
              targetLaunchId,
              targetCapabilityId,
              allowedInjectionPaths,
              destination,
              lifetime,
              expiresAt,
              approvalId,
              policyDecisionId,
            }) => ({
              grantId: redactSecretShapedText(grantId),
              vaultReferenceId: redactSecretShapedText(vaultReferenceId),
              status,
              targetAgentId: targetAgentId === null ? null : redactSecretShapedText(targetAgentId),
              targetLaunchId:
                targetLaunchId === null ? null : redactSecretShapedText(targetLaunchId),
              targetCapabilityId:
                targetCapabilityId === null ? null : redactSecretShapedText(targetCapabilityId),
              allowedInjectionPaths: allowedInjectionPaths.map(redactSecretShapedText),
              destination: destination ? redactSecretShapedText(destination) : null,
              lifetime,
              expiresAt,
              approvalId: approvalId === null ? null : redactSecretShapedText(approvalId),
              policyDecisionId:
                policyDecisionId === null ? null : redactSecretShapedText(policyDecisionId),
            })
          ),
        };
      } catch (error) {
        throw safeError(error);
      }
    },
    retry: false,
  });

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
  const states = changes.read().filter((s) => s.home === common.home(scope));
  const state = states.at(-1);
  const { rotating } = rotation.values;
  const panelLocked =
    rotation.locked ||
    form.locked ||
    grantForm.locked ||
    (state?.operation === narrowGrant.operation && held(state));

  function grantTarget(id: string) {
    return {
      workspaceId,
      grantId: id,
      referenceId: inventory.data?.grants.find((g) => g.grantId === id)?.vaultReferenceId ?? id,
    };
  }
  const { visibility, targetAgentId, targetCapabilityId, grantDestination, grantExpiry } =
    grantForm.values;
  const { secretKind } = form.values;
  const edit = grantForm.edit;
  const constraints: OperationInput<'vault.grant-narrow'>['constraints'] = {
    ...(targetAgentId.trim() ? { targetAgentId: targetAgentId.trim() } : {}),
    ...(targetCapabilityId ? { targetCapabilityId } : {}),
    ...(grantExpiry.trim() ? { expiresAt: grantExpiry.trim() } : {}),
  };

  const denied =
    inventory.error instanceof ApiCallError && [401, 403].includes(inventory.error.status);
  useEffect(() => {
    if (inventory.isError || disconnected) setMaterial('');
  }, [inventory.isError, disconnected]);
  function command() {
    setMaterial('');
    setGrantStatus(null);
    setGrantRefusal(null);
    return { signal: receive() };
  }
  function saved(message: string | null = null) {
    setGrantStatus(message);
  }
  const agents = useVaultAgents(workspaceId);
  const chosenAgent = agents.choices.find((item) => item.id === targetAgentId);
  const grantBlocked = !!targetAgentId && !chosenAgent;
  const restrictions = [
    chosenAgent?.label || 'No new agent restriction',
    targetCapabilityId || 'No new capability restriction',
    redactSecretShapedText(grantExpiry) || 'No new expiry',
  ].join(' · ');
  const choices = referenceChoices(inventory.data?.references ?? []);
  const current = choices.find((choice) => choice.id === rotating);
  const count =
    inventory.data?.grants.filter(
      (grant) => grant.status === 'active' && grant.vaultReferenceId === rotating
    ).length ?? 0;
  const waiting = <DialogHolds changes={changes} states={states.filter((s) => s.awaitingRead)} />;
  const busy = inventory.isFetching || panelLocked;
  const disabled = disconnected || !inventory.isFetchedAfterMount || busy || inventory.isError;
  const materialDisabled = disabled || vaultLocked;

  /** Refresh metadata without replaying a mutation or retaining a secret draft. */
  function refresh() {
    setMaterial('');
    rotation.discard();
    setGrantRefusal(null);

    setWithdrawTarget(null);

    void inventory.refetch();
  }

  const destination = vaultDestination(grantDestination, (value, refusal) => {
    edit({ grantDestination: value });
    if (refusal) setGrantStatus(null);
    setGrantRefusal(refusal);
  });

  /** Validate before mutation retention; Core Client validation occurs after that cache boundary. */
  function submitGrant(action: 'grant' | 'narrow-grant', id: string) {
    if (materialDisabled || grantBlocked) return;
    if (action === 'grant') {
      const trimmedDestination = grantDestination.trim();
      if (visibility === 'gateway-only' && hasUrlCredentials(trimmedDestination)) {
        setMaterial('');
        edit({ grantDestination: '' });
        setGrantStatus(null);
        setGrantRefusal(CREDENTIAL_DESTINATION_REFUSAL);
        return;
      }
      const parsed = CreateWorkspaceVaultGrantRequestSchema.safeParse({
        referenceId: id,
        ...(visibility === 'gateway-only' ? {} : { injectionPath: visibility }),
        ...(visibility === 'gateway-only' && trimmedDestination
          ? { destination: trimmedDestination }
          : {}),
        ...constraints,
      });
      if (!parsed.success) {
        setMaterial('');
        edit({ targetAgentId: '', targetCapabilityId: '', grantDestination: '', grantExpiry: '' });
        setGrantRefusal(null);
        setGrantStatus('Grant restriction fields are invalid. Enter exact supported bounds only.');
        return;
      }
      void changes.forms
        .bind(createGrant, { ...scope, referenceId: id }, base, queryClient)
        .send?.(undefined, { ...command(), confirmed: () => saved() });
      return;
    }
    const parsed = NarrowWorkspaceVaultGrantRequestSchema.shape.constraints.safeParse(constraints);
    if (!parsed.success) {
      setMaterial('');
      edit({ targetAgentId: '', targetCapabilityId: '', grantExpiry: '' });
      setGrantRefusal(null);
      setGrantStatus('Grant restriction fields are invalid. Enter exact supported bounds only.');
      return;
    }
    void changes.forms
      .bind(
        narrowGrant,
        { ...grantTarget(id), constraints: parsed.data },
        { values: {}, revision: null },
        queryClient
      )
      .send?.(undefined, {
        ...command(),
        confirmed: (result) => {
          edit({ targetAgentId: '', targetCapabilityId: '', grantExpiry: '' });
          const message =
            'Grant replaced. An authorized operator must configure delivery separately.';
          saved(
            result?.keptByTurns && !holdersEmptyAndComplete(result.keptByTurns)
              ? formatOrdinaryWithdrawalStatus(result, message)
              : message
          );
        },
      });
  }

  if (denied)
    return (
      <Card>
        <p>Access denied.</p>
        <Button onPress={refresh}>Refresh inventory</Button>
      </Card>
    );

  return (
    <Card className="flex flex-col gap-4" data-held={panelLocked}>
      <h2 className="text-lg font-heading text-fg">Workspace secrets</h2>
      <p className="text-sm text-fg-muted">
        Manage secrets for the selected Workspace. Ordinary withdrawal stops giving the credential
        out without stopping running Workers; emergency withdrawal also stops Workers that hold the
        value.
      </p>
      {vaultLocked ? (
        <p className="text-sm text-fg-muted" role="status">
          The Vault is locked. You can still inspect holders and withdraw secrets or grants; unlock
          the Vault to add, replace, or grant secrets.
        </p>
      ) : null}
      {inventory.isError && !(state && state.awaitingRead && state.checkFailed) ? (
        <InlineAlert message="Vault request failed. Refresh inventory before a new request." />
      ) : null}
      {grantRefusal ? <InlineAlert message={grantRefusal} /> : null}
      <BlockedBy change={form.by ?? rotation.by ?? grantForm.by} />
      <ChangeStatus
        changes={changes}
        state={state}
        sources="home"
        refused={
          state?.operation === 'vault.grant-create' && state.code === 'invalid_request' ? (
            <InlineAlert message="The grant wasn't created. Check the destination: it must be one exact address without a path, for example https://api.example.com." />
          ) : undefined
        }
        current={state?.looked ? <p>{currentList}</p> : null}
      />
      {grantStatus ? <p role="status">{grantStatus}</p> : null}
      <VaultRemainingHoldersBanner workspaceId={workspaceId} watched={watchedHolders} />
      <TextField
        label="Secret kind"
        value={secretKind}
        onChange={(secretKind) => form.edit({ secretKind })}
        isDisabled={materialDisabled || rotating !== null}
      />
      <TextField
        label="Secret value"
        type="password"
        autoComplete="off"
        value={material}
        onChange={setMaterial}
        isDisabled={materialDisabled}
      />
      {rotating ? <p>Replacing {current?.label ?? 'an unavailable credential'}</p> : null}
      <VaultAction
        waiting={waiting}
        key={JSON.stringify([rotating, current?.label, inventory.dataUpdatedAt, vaultLocked])}
        label={rotating ? 'Save replacement' : 'Add secret'}
        disabled={
          materialDisabled ||
          !(rotating ? rotation : form).send ||
          !material ||
          material.length > 65536 ||
          (rotating
            ? !current
            : !/^[a-z][a-z0-9-]{0,63}$/.test(secretKind) ||
              redactSecretShapedText(secretKind) !== secretKind)
        }
        onConfirm={() => {
          if (materialDisabled || !material || (rotating && !current)) return;

          const secret = rotating ? rotation : form;
          void secret.send?.(material, { ...command(), confirmed: () => saved() });
        }}
      >
        {rotating ? (
          <>
            <p>
              {current?.label} will be replaced. {count} active grants refer to this credential.
            </p>
            <p>{ROTATION_FILES_NOTICE}</p>
          </>
        ) : (
          <p>Store {secretKind} in this Workspace. This does not grant access.</p>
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
          Cancel replacement
        </Button>
      ) : null}
      <Button variant="secondary" isDisabled={busy && state?.phase !== 'unknown'} onPress={refresh}>
        Refresh inventory
      </Button>
      <h3 className="font-bold text-fg">Grant restrictions</h3>
      <p className="text-sm text-fg-muted">
        These restrictions apply to the Create or Narrow action you select below. Blank targets add
        no restriction at creation and preserve existing targets when narrowing. Narrowing must
        reduce authority and creates a replacement grant.
      </p>
      <VaultAgent
        label="Grant target Agent"
        agents={agents}
        value={targetAgentId}
        onChange={(targetAgentId) => edit({ targetAgentId })}
        disabled={materialDisabled}
      />
      <Picker
        label="New grant delivery"
        selectedKey={visibility}
        isDisabled={materialDisabled}
        items={[
          { id: 'gateway-only', label: 'Gateway only' },
          { id: 'runtime-env', label: 'Worker environment (GitHub token only)' },
          { id: 'runtime-file', label: 'Worker file' },
        ]}
        onSelectionChange={(key) => {
          const next = key === 'runtime-env' || key === 'runtime-file' ? key : 'gateway-only';
          edit(
            next === 'gateway-only'
              ? { visibility: next }
              : { visibility: next, targetCapabilityId: '', grantDestination: '' }
          );
          setGrantRefusal(null);
        }}
      />
      {visibility === 'gateway-only' ? (
        <TextField
          label="Grant destination (scheme://host[:port])"
          placeholder="https://tools.example.com"
          {...destination.field}
          isDisabled={materialDisabled}
        />
      ) : null}
      <Picker
        label="Grant capability"
        selectedKey={targetCapabilityId || 'unchanged'}
        onSelectionChange={(key) =>
          edit({
            targetCapabilityId: key === 'mcp.list-tools' || key === 'mcp.call-tool' ? key : '',
          })
        }
        isDisabled={materialDisabled || visibility !== 'gateway-only'}
        items={[
          { id: 'unchanged', label: 'No new capability restriction' },
          { id: 'mcp.list-tools', label: 'MCP tool discovery only' },
          { id: 'mcp.call-tool', label: 'MCP tool calls only' },
        ]}
      />
      <TextField
        label="Grant expiry (UTC)"
        value={grantExpiry}
        onChange={(grantExpiry) => edit({ grantExpiry })}
        isDisabled={materialDisabled}
      />
      {inventory.data && !inventory.isError ? (
        <VaultInventory
          waiting={waiting}
          key={JSON.stringify([
            inventory.dataUpdatedAt,
            visibility,
            chosenAgent?.label,
            vaultLocked,
          ])}
          delivery={visibility}
          destination={visibility === 'gateway-only' ? destination.preview : undefined}
          references={inventory.data.references}
          grants={inventory.data.grants}
          agents={agents}
          disabled={disabled}
          withdrawalDisabled={() =>
            disconnected ||
            !inventory.isFetchedAfterMount ||
            inventory.isFetching ||
            inventory.isError
          }
          vaultLocked={vaultLocked}
          grantBlocked={grantBlocked}
          restrictions={restrictions}
          restricting={Object.keys(constraints).length > 0}
          onRotate={(id) => {
            setMaterial('');
            rotation.discard();
            rotation.edit({ rotating: id });
          }}
          onGrant={(id) => submitGrant('grant', id)}
          onNarrow={(id) => submitGrant('narrow-grant', id)}
          notice={notice}
          onRequestWithdraw={(target) => setWithdrawTarget(target)}
        />
      ) : null}

      <VaultWithdrawalDialog
        inventoryName="vault-secrets"
        workspaceId={workspaceId}
        inventory={inventory.isError ? undefined : inventory.data}
        target={withdrawTarget}
        canRotate={!vaultLocked}
        onClose={() => setWithdrawTarget(null)}
        onRotate={(id) => {
          setMaterial('');
          rotation.discard();
          rotation.edit({ rotating: id });
        }}
        onOrdinaryComplete={(message) => setGrantStatus(message)}
        onWatchedHoldersChange={(watched) => setWatchedHolders(watched)}
        onInventoryChanged={async () => {
          await inventory.refetch();
        }}
      />
    </Card>
  );
}

const initial = {
  rotating: null as string | null,
  secretKind: '',
  visibility: 'gateway-only' as 'gateway-only' | 'runtime-env' | 'runtime-file',
  targetAgentId: '',
  targetCapabilityId: '' as '' | 'mcp.list-tools' | 'mcp.call-tool',
  grantDestination: '',
  grantExpiry: '',
};
type Selection = { workspaceId: string; referenceId: string; grantId: string };
const defineVault = defineForm<Selection, typeof initial, unknown>();
const common = {
  result: (t: Selection) => ['settings', 'vault-secrets', t.workspaceId],
  related: (cache: QueryClient, t: Selection) =>
    Promise.all([cache.invalidateQueries({ queryKey: ['settings', 'vault', t.workspaceId] })]),
  id: 'vault-secrets',
  identity: (t: Selection) => [t.workspaceId],
  home: (t: Selection) => JSON.stringify(['vault-admin-secret', t.workspaceId]),
  refusal: 'Vault request failed. Refresh inventory before a new request.',
  labels: {
    rotating: 'Replacement',
    secretKind: 'Kind',
    visibility: 'Visibility',
    targetAgentId: 'Agent',
    targetCapabilityId: 'Capability',
    grantDestination: 'Destination',
    grantExpiry: 'Expiry',
  },
};
const root = (t: Selection) => ['vault', 'workspace', t.workspaceId];
const secretThings = (t: Selection) => [[...root(t), t.referenceId]];
const grantThings = (t: Selection) => [[...root(t), t.referenceId, t.grantId]];
const createSecret = defineVault({
  risk: 'duplicate' as const,
  ...common,
  operation: 'vault.secret-create',

  words: 'the secret was saved',
  things: secretThings,
  input: ({ workspaceId }, v) => ({ workspaceId, secretKind: v.secretKind }),
});
const rotateSecret = defineVault({
  risk: 'replace' as const,
  ...common,
  id: 'secret-rotate',
  operation: 'vault.secret-rotate',
  words: 'the secret was replaced',
  things: (t, v) => [[...root(t), v.rotating ?? 'replacement']],
  input: ({ workspaceId }, v) => {
    if (!v.rotating) throw new Error('Select a credential.');
    return { workspaceId, referenceId: v.rotating };
  },
});
function restrictionsOf({ targetAgentId, targetCapabilityId, grantExpiry }: typeof initial) {
  return {
    ...(targetAgentId.trim() ? { targetAgentId: targetAgentId.trim() } : {}),
    ...(targetCapabilityId ? { targetCapabilityId } : {}),
    ...(grantExpiry.trim() ? { expiresAt: grantExpiry.trim() } : {}),
  };
}
const createGrant = defineVault({
  risk: 'duplicate' as const,
  ...common,
  dependsOn: { grantDestination: ['visibility'], targetCapabilityId: ['visibility'] } as const,
  id: 'vault.grant-create',
  operation: 'vault.grant-create',
  words: 'the grant was created',
  things: secretThings,
  input: ({ workspaceId, referenceId }, v) => ({
    workspaceId,
    ...CreateWorkspaceVaultGrantRequestSchema.parse({
      referenceId,
      ...(v.visibility === 'gateway-only' ? {} : { injectionPath: v.visibility }),
      ...(v.visibility === 'gateway-only' && v.grantDestination.trim()
        ? { destination: v.grantDestination.trim() }
        : {}),
      ...restrictionsOf(v),
    }),
  }),
});
const narrowGrant = defineForm<
  Selection & { constraints: OperationInput<'vault.grant-narrow'>['constraints'] },
  Record<never, never>,
  null
>()({
  ...common,
  id: 'vault.grant-narrow',
  identity: (t) => [t.workspaceId, t.grantId],
  labels: {},
  operation: 'vault.grant-narrow',
  words: 'the grant was replaced',
  things: grantThings,
  input: ({ workspaceId, grantId, constraints }) => ({ workspaceId, grantId, constraints }),
});
