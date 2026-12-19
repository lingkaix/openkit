import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useCoreClient } from '../../app/core-client';
import { Button, Dialog, DialogFooter, Modal, Picker } from '../../primitives';
import { redactSecretShapedText } from './secret-safe';

type Choice = { id: string; label: string };

/** IDs remain selectors. A missing or ambiguous label must never silently widen a grant. */
export function namedChoices(rows: Choice[]) {
  const labels = rows.map((row) => row.label.trim());
  return rows.flatMap(({ id }, i) => {
    const label = labels[i];
    return label &&
      label !== id &&
      id !== 'unrestricted' &&
      redactSecretShapedText(id) === id &&
      rows.filter((row) => row.id === id).length === 1 &&
      !label.includes('@') &&
      redactSecretShapedText(label) === label &&
      labels.indexOf(label) === labels.lastIndexOf(label)
      ? [{ id, label }]
      : [];
  });
}

export function referenceChoices(
  references: readonly {
    referenceId: string;
    secretKind?: string;
    currentVersion: number;
    status: string;
  }[]
) {
  return namedChoices(
    references
      .filter((r) => r.status === 'active')
      .map((r) => ({
        id: r.referenceId,
        label: [r.secretKind || 'Server MCP credential', `version ${r.currentVersion}`].join(' · '),
      }))
  );
}

// The catalog spans authorized Workspaces. Only a Server grant can use that whole list.
export function useVaultAgents(workspaceId?: string) {
  const client = useCoreClient();
  const agents = useQuery({
    staleTime: 0,
    queryKey: ['settings', 'vault-agents', workspaceId ?? null],
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const items =
          workspaceId === undefined
            ? (await client.operations['agent.list']({}, { signal })).items
            : (await client.operations['workspace.resources']({ workspaceId }, { signal })).agents;
        signal.throwIfAborted();
        return namedChoices(
          items
            .filter((item) => item.status === 'enabled')
            .map(({ id, name }) => ({ id, label: name }))
        );
      } catch {
        throw new Error("Couldn't load agents.");
      }
    },
  });
  return {
    choices:
      agents.isFetchedAfterMount && agents.isSuccess && !agents.isFetching ? agents.data : [],
    failed: agents.isError,
    retry: agents.refetch,
  };
}

export function VaultAgent({
  label,
  agents,
  value,
  onChange,
  disabled,
}: {
  label: string;
  agents: ReturnType<typeof useVaultAgents>;
  value: string;
  onChange: (id: string) => void;
  disabled: boolean;
}) {
  return (
    <>
      <Picker
        label={label}
        selectedKey={value || 'unrestricted'}
        items={[{ id: 'unrestricted', label: 'No new restriction' }, ...agents.choices]}
        isDisabled={disabled}
        onSelectionChange={(key) => onChange(key === 'unrestricted' ? '' : String(key))}
      />
      {agents.failed ? (
        <Button variant="secondary" onPress={() => void agents.retry()}>
          Retry loading agents
        </Button>
      ) : null}
      {value && !agents.choices.some((item) => item.id === value) ? (
        <p role="status">The selected agent is unavailable. Choose again.</p>
      ) : null}
    </>
  );
}

/** The caller supplies the observed target and the exact change. No material enters a dialog. */
export function VaultAction({
  label,
  disabled,
  children,
  onConfirm,
  destructive = false,
}: {
  label: string;
  disabled: boolean;
  children: ReactNode;
  onConfirm: () => void;
  destructive?: boolean;
}) {
  return (
    <Modal
      trigger={
        <Button size="lg" variant="secondary" isDisabled={disabled}>
          {label}
        </Button>
      }
    >
      <Dialog title={`${label}?`}>
        <div className="flex flex-col gap-2 [overflow-wrap:anywhere]">{children}</div>
        <DialogFooter>
          <Button slot="close" variant="secondary">
            Cancel
          </Button>
          <Button
            slot="close"
            variant={destructive ? 'negative' : 'accent'}
            isDisabled={disabled}
            onPress={onConfirm}
          >
            Confirm
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}
type Reference = Parameters<typeof referenceChoices>[0][number];
type Grant = {
  grantId: string;
  vaultReferenceId: string;
  targetAgentId: string | null;
  targetLaunchId: string | null;
  targetCapabilityId: string | null;
  expiresAt: string | null;
  status: string;
  allowedInjectionPaths?: readonly string[];
  lifetime?: string;
};

export function VaultInventory({
  references,
  grants,
  agents,
  disabled,
  server,
  delivery,
  restricting,
  restrictions,
  grantBlocked,
  onRotate,
  onRevoke,
  onGrant,
  onNarrow,
  onRevokeGrant,
}: {
  references: readonly Reference[];
  grants: readonly Grant[];
  agents: ReturnType<typeof useVaultAgents>;
  disabled: boolean;
  server?: boolean;
  delivery?: string;
  restricting: boolean;
  restrictions: string;
  grantBlocked: boolean;
  onRotate: (id: string) => void;
  onRevoke: (id: string) => void;
  onGrant: (id: string) => void;
  onNarrow: (id: string) => void;
  onRevokeGrant: (id: string) => void;
}) {
  const choices = referenceChoices(references);
  const labelFor = (id: string) => choices.find((item) => item.id === id)?.label;
  const active = grants.filter((grant) => grant.status === 'active');
  function target(grant: Grant) {
    const agent = grant.targetAgentId
      ? agents.choices.find((item) => item.id === grant.targetAgentId)?.label
      : 'Any agent';
    const visibility = grant.allowedInjectionPaths?.join(', ') ?? 'Gateway only';
    const expires = grant.expiresAt ? new Date(grant.expiresAt).toLocaleString() : 'No expiry';
    return [
      labelFor(grant.vaultReferenceId) ?? 'Credential name unavailable',
      agent || 'Agent name unavailable',
      grant.targetLaunchId ? 'Restricted launch' : 'Any launch',
      grant.targetCapabilityId || 'Any capability',
      grant.lifetime ?? 'Server',
      visibility,
      expires,
    ].join(' · ');
  }
  const labels = active.map(target);
  return (
    <>
      <h3 className="font-bold">Credentials and grants</h3>
      {references.length === 0 ? <p>No credentials in this scope.</p> : null}
      {references.map((reference) => {
        const label = labelFor(reference.referenceId);
        const count = active.filter(
          (grant) => grant.vaultReferenceId === reference.referenceId
        ).length;
        return (
          <div
            key={reference.referenceId}
            className="flex flex-col gap-2 border-t border-separator pt-3 [overflow-wrap:anywhere]"
          >
            <p className="font-bold">
              {reference.secretKind || 'Server MCP credential'} · version {reference.currentVersion}{' '}
              · {reference.status}
            </p>
            <p>
              {count} active {count === 1 ? 'grant' : 'grants'}
            </p>
            {reference.status === 'active' && !label ? (
              <p>These credentials do not have distinct names. Changes are unavailable.</p>
            ) : null}
            {label ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  isDisabled={disabled}
                  onPress={() => onRotate(reference.referenceId)}
                >
                  Rotate
                </Button>
                <VaultAction
                  label="Create grant"
                  disabled={
                    disabled ||
                    grantBlocked ||
                    (delivery === 'runtime-env' && reference.secretKind !== 'github-token')
                  }
                  onConfirm={() => onGrant(reference.referenceId)}
                >
                  <p>{label}</p>
                  <p>{delivery ?? 'Gateway only'}</p>
                  {delivery === 'runtime-file' || delivery === 'runtime-env' ? (
                    <p>
                      Worker processes can read the credential. Revocation may require stopping or
                      replacing the environment.
                    </p>
                  ) : null}
                  <p>{restrictions}</p>
                  <p>
                    Unspecified targets are unrestricted. Granting access does not configure
                    delivery.
                  </p>
                </VaultAction>
                <VaultAction
                  label="Revoke credential"
                  destructive
                  disabled={disabled}
                  onConfirm={() => onRevoke(reference.referenceId)}
                >
                  <p>{label}</p>
                  <p>
                    This destroys the stored values and revokes all {count} active grants. It cannot
                    be undone.
                  </p>
                </VaultAction>
              </div>
            ) : null}
          </div>
        );
      })}
      <h3 className="font-bold">Grants</h3>
      {grants.length === 0 ? <p>No grants in this scope.</p> : null}
      {grants.map((grant) => {
        const summary = target(grant);
        const exact =
          !!labelFor(grant.vaultReferenceId) &&
          labels.indexOf(summary) === labels.lastIndexOf(summary) &&
          (!grant.targetAgentId || agents.choices.some((item) => item.id === grant.targetAgentId));
        return (
          <div
            key={grant.grantId}
            className="flex flex-col gap-2 border-t border-separator pt-3 [overflow-wrap:anywhere]"
          >
            <p>{summary}</p>
            <p>
              {grant.status} · {grant.lifetime || 'Server'}
            </p>
            {grant.status === 'active' &&
              (!exact ? (
                <p>This grant cannot be identified safely. Check the credential and agent names.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {server || grant.lifetime === 'workspace' ? (
                    <VaultAction
                      label="Narrow grant"
                      disabled={disabled || grantBlocked || !restricting}
                      onConfirm={() => onNarrow(grant.grantId)}
                    >
                      <p>{summary}</p>
                      <p>New restrictions</p>
                      <p>{restrictions}</p>
                      <p>
                        The current grant is revoked and replaced with a stricter one. Existing
                        restrictions remain unless further limited.
                      </p>
                    </VaultAction>
                  ) : null}
                  <VaultAction
                    label="Revoke grant"
                    destructive
                    disabled={disabled}
                    onConfirm={() => onRevokeGrant(grant.grantId)}
                  >
                    <p>{summary}</p>
                    <p>Access through this grant ends. The credential remains stored.</p>
                  </VaultAction>
                </div>
              ))}
          </div>
        );
      })}
    </>
  );
}
