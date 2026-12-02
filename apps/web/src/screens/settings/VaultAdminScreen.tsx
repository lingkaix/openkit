import { ApiCallError } from '@openkit/core-client';
import { useIsMutating, useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  isObservedAccessDenied,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  useObservedQuery,
} from '../../primitives';
import { useCurrentWorkspaceId } from './data';
import { ServerVaultSecretsPanel } from './ServerVaultSecretsPanel';
import { redactSecretShapedText } from './secret-safe';
import { VaultSecretsPanel } from './VaultSecretsPanel';

/** Preserve only HTTP status for denial handling; raw errors never enter either cache. */
function vaultRequestError(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Vault backend request failed.'
  );
}

/** Administer the deployment Vault with session-derived authority. */
export function VaultAdminScreen() {
  const client = useCoreClient();
  const secretWrites = useIsMutating({ mutationKey: ['vault-admin-secret'] });
  const [operationError, setOperationError] = useState<Error | null>(null);
  const status = useObservedQuery(
    {
      queryKey: ['settings', 'vault-admin'],
      queryFn: async () => {
        try {
          const { backendKind, state, diagnostic } = await client.operations['vault.status']({});
          return { backendKind, state, diagnostic: redactSecretShapedText(diagnostic) };
        } catch (error) {
          throw vaultRequestError(error);
        }
      },
      retry: false,
    },
    {
      staleAfterMs: 60_000,
      externalError: isObservedAccessDenied(operationError) ? operationError : null,
    }
  );
  const operation = useMutation({
    mutationFn: async (action: 'unlock' | 'lock') => {
      try {
        if (action === 'unlock') {
          await client.operations['vault.unlock']({});
        } else {
          await client.operations['vault.lock']({});
        }
      } catch (error) {
        throw vaultRequestError(error);
      }
    },
    retry: false,
    onError: (error) => setOperationError(error),
    onSuccess: async () => {
      setOperationError(null);
      await status.refetch();
    },
  });
  const denied = status.kind === 'denied' || isObservedAccessDenied(operation.error);
  const statusRetained = status.kind === 'observed' && status.retained;
  const busy = status.isFetching || operation.isPending || secretWrites > 0;
  const vault = status.kind === 'observed' ? status.data : undefined;
  const canUnlock = !busy && !statusRetained && !operation.isError && vault?.state === 'locked';
  const canLock = !busy && !statusRetained && !operation.isError && vault?.state === 'available';

  /** Recheck current authority and state without replaying a prior mutation. */
  function retry() {
    operation.reset();
    setOperationError(null);
    void status.refetch();
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Vault backend"
        subtitle="Inspect and control the deployment Vault. Locking makes Vault-dependent operations unavailable until unlocked."
      />
      {status.kind === 'loading' || (status.isFetching && !operation.isPending && !vault) ? (
        <Skeleton lines={6} />
      ) : denied ? (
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
        <InlineAlert message="Couldn't load Vault backend status." onRetry={retry} />
      ) : (
        <>
          {operation.isError ? (
            <InlineAlert
              message="Vault request failed. Its outcome may be unknown. Refresh status before explicitly trying again; rate-limited unlock attempts may require waiting."
              onRetry={retry}
            />
          ) : null}
          {statusRetained ? (
            <InlineAlert
              message="Couldn't refresh Vault backend status. Retained values stay visible below."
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
                <dt>Backend kind</dt>
                <dd>{vault.backendKind}</dd>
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
                operation.mutate('unlock');
              }}
            >
              Unlock
            </Button>
            <Button
              variant="secondary"
              isDisabled={!canLock}
              onPress={() => {
                if (canLock) operation.mutate('lock');
              }}
            >
              Lock
            </Button>
            <Button variant="secondary" isDisabled={busy} onPress={retry}>
              Refresh status
            </Button>
          </Card>
          {vault?.state === 'available' &&
          !status.isFetching &&
          !statusRetained &&
          !operation.isPending &&
          !operation.isError ? (
            <>
              <SelectedWorkspaceSecrets />
              <ServerVaultSecretsPanel />
            </>
          ) : null}
          {operation.isPending ? (
            <p role="status" className="text-sm text-fg-muted">
              Updating Vault backend…
            </p>
          ) : null}
        </>
      )}
    </Page>
  );
}

/** Keep backend administration available even when no Workspace is selected. */
function SelectedWorkspaceSecrets() {
  const workspaceId = useCurrentWorkspaceId();
  return workspaceId ? (
    <VaultSecretsPanel key={workspaceId} workspaceId={workspaceId} />
  ) : (
    <p className="text-sm text-fg-muted">Select a Workspace to manage its secrets.</p>
  );
}
