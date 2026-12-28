import {
  CreateWorkspaceVaultGrantRequestSchema,
  NarrowWorkspaceVaultGrantRequestSchema,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, Picker, TextField } from '../../primitives';
import { classifyActivationError } from './outside-systems-model';
import { hasUrlCredentials, redactSecretShapedText } from './secret-safe';
import {
  formatOrdinaryWithdrawalStatus,
  holdersEmptyAndComplete,
  VaultRemainingHoldersBanner,
  VaultWithdrawalDialog,
  type VaultWithdrawalTarget,
  type WatchedVaultHolders,
} from './VaultWithdrawalDialog';
import {
  referenceChoices,
  useVaultAgents,
  VaultAction,
  VaultAgent,
  VaultInventory,
} from './vault-choices';

/** Retain status for access-denial handling without retaining server error content. */
function safeError(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Vault request failed. Refresh inventory before a new request.'
  );
}

/** Preserve Core's plain-language 400 refusal text when it contains no secret-shaped strings. */
function safeGrantRefusal(error: unknown): string | null {
  if (!(error instanceof ApiCallError) || error.status !== 400) return null;
  const message = error.message.trim();
  if (!message || redactSecretShapedText(message) !== message) return null;
  return message;
}

const ROTATION_FILES_NOTICE =
  'If OpenKit has not taken the files of Workers that had the earlier value, because it restarted or because the secret stands in one of them, no Worker starts in their directories again and the files there are not published. To save this work, wait until these Workers have ended and their files are here.';

const CREDENTIAL_DESTINATION_REFUSAL =
  'Destination addresses cannot include a username or password. Enter only scheme://host[:port].';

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
  const [visibility, setVisibility] = useState<'gateway-only' | 'runtime-env' | 'runtime-file'>(
    'gateway-only'
  );
  const queryClient = useQueryClient();
  const [secretKind, setSecretKind] = useState('');
  const [material, setMaterial] = useState('');
  const [rotating, setRotating] = useState<string | null>(null);
  const [targetAgentId, setTargetAgentId] = useState('');
  const [targetCapabilityId, setTargetCapabilityId] = useState<
    '' | 'mcp.list-tools' | 'mcp.call-tool'
  >('');
  const [grantDestination, setGrantDestination] = useState('');
  const [grantExpiry, setGrantExpiry] = useState('');
  const [grantStatus, setGrantStatus] = useState<string | null>(null);
  const [grantRefusal, setGrantRefusal] = useState<string | null>(null);
  const [grantUnknown, setGrantUnknown] = useState(false);
  const [withdrawTarget, setWithdrawTarget] = useState<VaultWithdrawalTarget | null>(null);
  const [watchedHolders, setWatchedHolders] = useState<WatchedVaultHolders | null>(null);

  const constraints: OperationInput<'vault.grant-narrow'>['constraints'] = {
    ...(targetAgentId.trim() ? { targetAgentId: targetAgentId.trim() } : {}),
    ...(targetCapabilityId ? { targetCapabilityId } : {}),
    ...(grantExpiry.trim() ? { expiresAt: grantExpiry.trim() } : {}),
  };
  const hold = useRef<string | null>(null);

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

  const mutation = useMutation({
    mutationKey: ['vault-admin-secret', workspaceId],
    mutationFn: async (input: {
      action: 'save' | 'revoke' | 'grant' | 'revoke-grant' | 'narrow-grant';
      id?: string;
      grantInput?: Omit<OperationInput<'vault.grant-create'>, 'workspaceId'>;
      constraints?: OperationInput<'vault.grant-narrow'>['constraints'];
    }): Promise<{
      readonly refused: boolean;
      readonly unknown: boolean;
      readonly message: string | null;
    }> => {
      const secret = hold.current;
      hold.current = null;
      try {
        if (input.action === 'save') {
          if (!secret) throw new Error('Secret is required.');
          if (input.id)
            await client.operations['vault.secret-rotate']({
              workspaceId,
              referenceId: input.id,
              material: secret,
            });
          else
            await client.operations['vault.secret-create']({
              workspaceId,
              secretKind,
              material: secret,
            });
          return { refused: false, unknown: false, message: null };
        }
        if (input.action === 'grant') {
          try {
            await client.operations['vault.grant-create']({
              workspaceId,
              ...(input.grantInput ?? { referenceId: input.id! }),
            });
            return { refused: false, unknown: false, message: null };
          } catch (error) {
            const refusal = safeGrantRefusal(error);
            if (refusal) return { refused: true, unknown: false, message: refusal };
            if (classifyActivationError(error) === 'unknown') {
              return { refused: false, unknown: true, message: null };
            }
            throw error;
          }
        }
        if (input.action === 'narrow-grant') {
          const result = await client.operations['vault.grant-narrow']({
            workspaceId,
            grantId: input.id!,
            constraints: input.constraints ?? {},
          });
          const hasHolders = result?.keptByTurns && !holdersEmptyAndComplete(result.keptByTurns);
          return {
            refused: false,
            unknown: false,
            message: hasHolders
              ? formatOrdinaryWithdrawalStatus(
                  result,
                  'Grant replaced. An authorized operator must configure delivery separately.'
                )
              : 'Grant replaced. An authorized operator must configure delivery separately.',
          };
        }
        if (input.action === 'revoke-grant') {
          const result = await client.operations['vault.grant-revoke']({
            workspaceId,
            grantId: input.id!,
          });
          return {
            refused: false,
            unknown: false,
            message: formatOrdinaryWithdrawalStatus(result),
          };
        }
        const result = await client.operations['vault.secret-revoke']({
          workspaceId,
          referenceId: input.id!,
        });
        return { refused: false, unknown: false, message: formatOrdinaryWithdrawalStatus(result) };
      } catch (error) {
        throw safeError(error);
      }
    },
    retry: false,
    onMutate: () => {
      setGrantStatus(null);
      setGrantRefusal(null);
      setGrantUnknown(false);
    },
    onSuccess: async (outcome, input) => {
      if (outcome.refused) {
        setGrantRefusal(outcome.message);
        return;
      }
      if (outcome.unknown) {
        setGrantUnknown(true);
        return;
      }
      setRotating(null);
      setGrantStatus(outcome.message);
      setGrantRefusal(null);
      setGrantUnknown(false);
      if (input.action === 'grant' || input.action === 'narrow-grant') {
        setTargetAgentId('');
        setTargetCapabilityId('');
        setGrantDestination('');
        setGrantExpiry('');
      }
      await inventory.refetch();
      await queryClient.invalidateQueries({ queryKey: ['settings', 'vault', workspaceId] });
    },
    onSettled: () => {
      hold.current = null;
      setMaterial('');
    },
  });

  useEffect(
    () => () => {
      hold.current = null;
    },
    []
  );
  const denied = [inventory.error, mutation.error].some(
    (error) => error instanceof ApiCallError && [401, 403].includes(error.status)
  );
  useEffect(() => {
    if (denied || inventory.isError || disconnected) {
      hold.current = null;
      setMaterial('');
    }
  }, [denied, inventory.isError, disconnected]);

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
  const busy = inventory.isFetching || mutation.isPending;
  const disabled =
    disconnected ||
    !inventory.isFetchedAfterMount ||
    busy ||
    inventory.isError ||
    mutation.isError ||
    grantUnknown;
  const materialDisabled = disabled || vaultLocked;

  /** Refresh metadata without replaying a mutation or retaining a secret draft. */
  function refresh() {
    hold.current = null;
    setMaterial('');
    setRotating(null);
    setGrantRefusal(null);
    setGrantUnknown(false);
    setWithdrawTarget(null);
    mutation.reset();
    void inventory.refetch();
  }

  /** Reject credential-bearing destination URLs immediately before preview or mutation. */
  function handleDestinationChange(next: string) {
    if (hasUrlCredentials(next)) {
      setGrantDestination('');
      setGrantStatus(null);
      setGrantRefusal(CREDENTIAL_DESTINATION_REFUSAL);
      return;
    }
    setGrantDestination(next);
    setGrantRefusal(null);
  }

  /** Validate before mutation retention; Core Client validation occurs after that cache boundary. */
  function submitGrant(action: 'grant' | 'narrow-grant', id: string) {
    if (materialDisabled || grantBlocked) return;
    if (action === 'grant') {
      const trimmedDestination = grantDestination.trim();
      if (visibility === 'gateway-only' && hasUrlCredentials(trimmedDestination)) {
        hold.current = null;
        setMaterial('');
        setGrantDestination('');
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
        hold.current = null;
        setMaterial('');
        setTargetAgentId('');
        setTargetCapabilityId('');
        setGrantDestination('');
        setGrantExpiry('');
        setGrantRefusal(null);
        setGrantStatus('Grant restriction fields are invalid. Enter exact supported bounds only.');
        return;
      }
      mutation.mutate({ action, id, grantInput: parsed.data });
      return;
    }
    const parsed = NarrowWorkspaceVaultGrantRequestSchema.shape.constraints.safeParse(constraints);
    if (!parsed.success) {
      hold.current = null;
      setMaterial('');
      setTargetAgentId('');
      setTargetCapabilityId('');
      setGrantExpiry('');
      setGrantRefusal(null);
      setGrantStatus('Grant restriction fields are invalid. Enter exact supported bounds only.');
      return;
    }
    mutation.mutate({ action, id, constraints: parsed.data });
  }

  if (denied)
    return (
      <Card>
        <p>Access denied.</p>
        <Button onPress={refresh}>Refresh inventory</Button>
      </Card>
    );

  return (
    <Card className="flex flex-col gap-4">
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
      {inventory.isError || mutation.isError ? (
        <InlineAlert message="Vault request failed. Refresh inventory before a new request." />
      ) : grantUnknown ? (
        <InlineAlert
          variant="notice"
          title="Outcome unknown"
          message="The reply from OpenKit was lost while creating this grant, so it may already have been saved. Refresh inventory to check the current grants before creating another grant."
        />
      ) : grantRefusal ? (
        <InlineAlert message={grantRefusal} />
      ) : null}
      {grantStatus ? <p role="status">{grantStatus}</p> : null}
      <VaultRemainingHoldersBanner workspaceId={workspaceId} watched={watchedHolders} />
      <TextField
        label="Secret kind"
        value={secretKind}
        onChange={setSecretKind}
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
        key={JSON.stringify([rotating, current?.label, inventory.dataUpdatedAt, vaultLocked])}
        label={rotating ? 'Save replacement' : 'Add secret'}
        disabled={
          materialDisabled ||
          !material ||
          material.length > 65536 ||
          (rotating
            ? !current
            : !/^[a-z][a-z0-9-]{0,63}$/.test(secretKind) ||
              redactSecretShapedText(secretKind) !== secretKind)
        }
        onConfirm={() => {
          if (materialDisabled || !material || (rotating && !current)) return;
          hold.current = material;
          setMaterial('');
          mutation.mutate({ action: 'save', ...(rotating ? { id: rotating } : {}) });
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
            setRotating(null);
            setMaterial('');
          }}
        >
          Cancel replacement
        </Button>
      ) : null}
      <Button variant="secondary" isDisabled={busy} onPress={refresh}>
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
        onChange={setTargetAgentId}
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
          setVisibility(next);
          setGrantRefusal(null);
          if (next !== 'gateway-only') {
            setTargetCapabilityId('');
            setGrantDestination('');
          }
        }}
      />
      {visibility === 'gateway-only' ? (
        <TextField
          label="Grant destination (scheme://host[:port])"
          placeholder="https://tools.example.com"
          value={grantDestination}
          onChange={handleDestinationChange}
          isDisabled={materialDisabled}
        />
      ) : null}
      <Picker
        label="Grant capability"
        selectedKey={targetCapabilityId || 'unchanged'}
        onSelectionChange={(key) =>
          setTargetCapabilityId(key === 'mcp.list-tools' || key === 'mcp.call-tool' ? key : '')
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
        onChange={setGrantExpiry}
        isDisabled={materialDisabled}
      />
      {inventory.data && !inventory.isError ? (
        <VaultInventory
          key={JSON.stringify([
            inventory.dataUpdatedAt,
            visibility,
            chosenAgent?.label,
            vaultLocked,
          ])}
          delivery={visibility}
          destination={
            visibility === 'gateway-only'
              ? hasUrlCredentials(grantDestination)
                ? ''
                : redactSecretShapedText(grantDestination.trim())
              : undefined
          }
          references={inventory.data.references}
          grants={inventory.data.grants}
          agents={agents}
          disabled={disabled}
          vaultLocked={vaultLocked}
          grantBlocked={grantBlocked}
          restrictions={restrictions}
          restricting={Object.keys(constraints).length > 0}
          onRotate={(id) => {
            setMaterial('');
            setRotating(id);
          }}
          onRevoke={(id) => mutation.mutate({ action: 'revoke', id })}
          onGrant={(id) => submitGrant('grant', id)}
          onNarrow={(id) => submitGrant('narrow-grant', id)}
          onRevokeGrant={(id) => mutation.mutate({ action: 'revoke-grant', id })}
          onRequestWithdraw={(target) => setWithdrawTarget(target)}
        />
      ) : null}

      <VaultWithdrawalDialog
        workspaceId={workspaceId}
        target={withdrawTarget}
        canRotate={!vaultLocked}
        onClose={() => setWithdrawTarget(null)}
        onRotate={(id) => {
          setMaterial('');
          setRotating(id);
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
