import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm, readProjection } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { held, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  useObservedQuery,
} from '../../primitives';
import { useCurrentWorkspaceId } from './data';
import { ServerVaultSecretsPanel, serverVaultHome } from './ServerVaultSecretsPanel';
import { redactSecretShapedText } from './secret-safe';
import { VaultSecretsPanel } from './VaultSecretsPanel';

/** Preserve only HTTP status for denial handling; raw errors never enter either cache. */
function vaultRequestError(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Vault request failed.'
  );
}

function vaultAccess(operation: 'vault.lock' | 'vault.unlock') {
  return defineForm<null, Record<never, never>, null>()({
    id: operation,
    operation,
    labels: {},
    words: operation === 'vault.lock' ? 'the Vault was locked' : 'the Vault was unlocked',
    identity: () => [],
    things: () => [['vault-access']],
    home: () => 'vault-access',
    input: () => ({}),
    refresh: (cache) => readProjection(cache, ['settings', 'vault-admin']),
  });
}
const lockVault = vaultAccess('vault.lock');
const unlockVault = vaultAccess('vault.unlock');

/** Administer the deployment Vault with session-derived authority. */
export function VaultAdminScreen() {
  const client = useCoreClient();
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const operation = changes.read().findLast((s) => s.home === 'vault-access');
  const retryResult = operation && changes.forms.retryRead(operation);
  const pending = operation?.phase === 'sending';
  const base = { values: {}, revision: null };
  const lock = changes.forms.bind(lockVault, null, base, cache);
  const unlock = changes.forms.bind(unlockVault, null, base, cache);
  const status = useObservedQuery(
    {
      queryKey: ['settings', 'vault-admin'],
      queryFn: async () => {
        try {
          const { state, diagnostic } = await client.operations['vault.status']({});
          return { state, diagnostic: redactSecretShapedText(diagnostic) };
        } catch (error) {
          throw vaultRequestError(error);
        }
      },
      retry: false,
    },
    {
      // The backend is deployment-owned, and Workspace secret commands depend on the same Vault.
      scope: [{ kind: 'server' }, { kind: 'workspace' }],
      staleAfterMs: 60_000,
    }
  );
  const denied = status.kind === 'denied';
  const statusRetained = status.kind === 'observed' && status.retained;
  const busy = status.isFetching || held(operation) || lock.locked || unlock.locked;
  const vault = status.kind === 'observed' ? status.data : undefined;
  const canUnlock = !busy && !statusRetained && vault?.state === 'locked';
  const canLock = !busy && !statusRetained && vault?.state === 'available';

  /** Recheck current authority and state without replaying a prior mutation. */
  function retry() {
    void status.refetch();
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Vault administration"
        subtitle="Inspect and control the deployment Vault. Locking makes Vault-dependent operations unavailable until unlocked."
      />
      <ChangeStatus
        changes={changes}
        state={operation}
        readError={
          operation && changes.forms.readDenied(operation)
            ? (operation.operation === 'vault.lock'
                ? 'The Vault was locked.'
                : 'The Vault was unlocked.') + " Couldn't read the latest state. Check your access."
            : undefined
        }
        refused={
          operation?.operation === 'vault.unlock' && operation.code === 'vault_unlock_failed' ? (
            <InlineAlert message="The Vault is still locked. Check the Vault key file on the server and try again." />
          ) : operation?.operation === 'vault.unlock' &&
            operation.code === 'vault_unlock_rate_limited' ? (
            <InlineAlert message="Too many failed attempts. Wait a few minutes, then try again." />
          ) : undefined
        }
        refresh={() => status.refetch()}
        current={
          operation?.looked && vault && !statusRetained ? <p>Vault status: {vault.state}.</p> : null
        }
      />
      <EarlierChanges changes={changes} home={serverVaultHome} />
      {status.kind === 'loading' || (status.isFetching && !pending && !vault) ? (
        <Skeleton lines={6} />
      ) : retryResult && !vault ? null : denied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Vault administration requires derived server-admin authority on the signed-in session."
          action={
            <Button variant="secondary" onPress={retry}>
              Retry
            </Button>
          }
        />
      ) : status.kind === 'failed' ? (
        <InlineAlert message="Couldn't load Vault status." onRetry={retry} />
      ) : (
        <>
          {statusRetained && !retryResult ? (
            <InlineAlert
              message="Couldn't refresh Vault status. Retained values stay visible below."
              onRetry={retry}
            />
          ) : null}
          {vault ? (
            <Card className="flex flex-col gap-3">
              {status.kind === 'observed' ? (
                <ObservedState
                  observedAt={status.observedAt}
                  retained={status.retained}
                  staleAfterMs={60_000}
                />
              ) : null}
              <dl className="grid grid-cols-2 gap-2 text-sm text-fg">
                <dt>State</dt>
                <dd>{vault.state}</dd>
                <dt>Diagnostic</dt>
                <dd>{vault.diagnostic}</dd>
              </dl>
            </Card>
          ) : null}
          <Card className="flex flex-col gap-4">
            <p className="text-sm text-fg-muted">
              Unlock reloads the Vault key file configured on the server.
            </p>
            <Button
              isDisabled={!canUnlock}
              onPress={() => {
                if (!canUnlock) return;
                void unlock.send?.();
              }}
            >
              Unlock
            </Button>
            <Button
              variant="secondary"
              isDisabled={!canLock}
              onPress={() => {
                if (canLock) void lock.send?.();
              }}
            >
              Lock
            </Button>
            <Button
              variant="secondary"
              isDisabled={busy && operation?.phase !== 'unknown'}
              onPress={retry}
            >
              Refresh status
            </Button>
          </Card>
          {(vault?.state === 'available' || vault?.state === 'locked') &&
          !status.isFetching &&
          !statusRetained ? (
            <>
              <SelectedWorkspaceSecrets vaultLocked={vault.state === 'locked'} />
              {vault.state === 'available' ? <ServerVaultSecretsPanel /> : null}
            </>
          ) : null}
          {pending ? (
            <p role="status" className="text-sm text-fg-muted">
              Updating Vault…
            </p>
          ) : null}
        </>
      )}
    </Page>
  );
}

/** Keep backend administration available even when no Workspace is selected. */
function SelectedWorkspaceSecrets({ vaultLocked = false }: { readonly vaultLocked?: boolean }) {
  const workspaceId = useCurrentWorkspaceId();
  return workspaceId ? (
    <VaultSecretsPanel key={workspaceId} workspaceId={workspaceId} vaultLocked={vaultLocked} />
  ) : (
    <p className="text-sm text-fg-muted">Select a Workspace to manage its secrets.</p>
  );
}
