import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Page,
  PageHeader,
  Skeleton,
  TextField,
} from '../../primitives';
import { AccountLookup, type NamedAccount } from './AccountLookup';

/** Disable one deliberately entered canonical user using session-derived administrator authority. */
export function DisableUserScreen() {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();
  const [target, setTarget] = useState<NamedAccount | null>(null);
  const [confirmation, setConfirmation] = useState('');

  const adminAccess = useQuery({
    queryKey: ['settings', 'disable-user', 'admin-access'],
    queryFn: async () => {
      const credentials = await client.operations['credential.list']({});
      if (!credentials.canManageServerCredentials)
        throw new ApiCallError(403, 'Current deployment administrator authority is required.', {
          code: 'deployment_admin_required',
        });
      return true;
    },
    retry: false,
    refetchOnMount: 'always',
  });
  const disable = useMutation({
    mutationFn: async (targetUserId: string) => {
      try {
        const response = await client.operations['user.disable']({
          targetUserId,
          requestId: createRequestId(),
        });
        const { userId, status, disabledAt } = response.user;
        if (userId !== targetUserId || status !== 'disabled')
          throw new Error('The account change could not be confirmed.');
        return { status, disabledAt };
      } catch (error) {
        throw new ApiCallError(
          error instanceof ApiCallError ? error.status : 0,
          'Could not confirm the account change.'
        );
      }
    },
    retry: false,
  });
  const denied = [adminAccess.error, disable.error].some(
    (error) => error instanceof ApiCallError && (error.status === 401 || error.status === 403)
  );
  const busy =
    disconnected ||
    disable.isPending ||
    adminAccess.fetchStatus !== 'idle' ||
    !adminAccess.isFetchedAfterMount;
  const canDisable =
    !!target && confirmation === target.name && !busy && !disable.isSuccess && !disable.isError;
  const summary = disable.data;

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Disable user"
        subtitle="Disable one exact user while preserving their identity and history. This screen cannot re-enable a user."
      />
      {adminAccess.isLoading ? (
        <Skeleton lines={6} />
      ) : denied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Disabling users requires derived server-admin authority on the signed-in session."
          action={
            <Button
              variant="secondary"
              onPress={() => {
                disable.reset();
                setTarget(null);
                setConfirmation('');
                void adminAccess.refetch();
              }}
            >
              Retry
            </Button>
          }
        />
      ) : adminAccess.isError ? (
        <InlineAlert
          message="Couldn't verify deployment-admin authority."
          onRetry={() => void adminAccess.refetch()}
        />
      ) : (
        <>
          {disable.isError ? (
            <InlineAlert
              message="User disable request failed. Its outcome may be unknown. Inspect the user before explicitly submitting another request."
              onRetry={() => {
                disable.reset();
                setTarget(null);
                setConfirmation('');
              }}
            />
          ) : null}
          <Card className="flex flex-col gap-4">
            <AccountLookup
              disabled={busy}
              onChange={(person) => {
                setTarget(person);
                setConfirmation('');
                disable.reset();
              }}
            />
            {target && !summary ? (
              <p>
                Disabling {target.name} ends their access across the deployment. You cannot
                re-enable this account here.
              </p>
            ) : null}
            <TextField
              label="Confirm display name"
              description="Type the verified name again to confirm."
              value={confirmation}
              onChange={setConfirmation}
              isDisabled={!target || busy || disable.isSuccess || disable.isError}
            />
            <Button
              variant="negative"
              isDisabled={!canDisable}
              onPress={() => {
                if (!canDisable || !target) return;
                setConfirmation('');
                disable.mutate(target.userId);
              }}
            >
              Disable user
            </Button>
          </Card>
          {disable.isPending ? (
            <p role="status" className="text-sm text-fg-muted">
              Disabling user…
            </p>
          ) : null}
          {summary ? (
            <Card className="flex flex-col gap-3">
              <h2 className="text-sm font-bold text-fg-strong">User disabled</h2>
              <dl className="grid grid-cols-2 gap-2 text-sm text-fg [overflow-wrap:anywhere]">
                <dt>Account</dt>
                <dd>{target?.name}</dd>
                <dt>Status</dt>
                <dd>{summary.status}</dd>
                <dt>Disabled at</dt>
                <dd>{summary.disabledAt}</dd>
              </dl>
            </Card>
          ) : null}
        </>
      )}
    </Page>
  );
}
