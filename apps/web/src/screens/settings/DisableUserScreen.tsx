import { ApiCallError } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { held, useSentChanges } from '../../app/sent-change';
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
import { useRecipient } from './setting-forms';

const disablePerson = defineForm<null, { target: NamedAccount | null }, null>()({
  id: 'user.disable',
  operation: 'user.disable',
  labels: { target: 'Account' },
  identity: () => [],
  things: (_, v) => (v.target ? [['person', v.target.userId]] : []),
  words: (_, v) => `access for ${v.target?.name} was disabled`,
  input: (_, v) => {
    if (!v.target) throw new Error('Choose an account.');
    return { targetUserId: v.target.userId };
  },
  answerIsRead: true as const,
  refresh: async () => {},
});

/** Disable one deliberately entered canonical user using session-derived administrator authority. */
export function DisableUserScreen() {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();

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
  const changes = useSentChanges(client);
  const form = changes.forms.bind(
    disablePerson,
    null,
    { revision: null, values: { target: null } },
    useQueryClient()
  );
  const { target } = form.values;
  const { key, state } = form;
  const recipient = useRecipient(client);
  const [confirmation, setConfirmation] = useState('');
  const [summary, setSummary] = useState<{
    name: string;
    status: string;
    disabledAt: string | null;
  }>();
  const denied =
    (adminAccess.error instanceof ApiCallError && [401, 403].includes(adminAccess.error.status)) ||
    (state?.phase === 'refused' && (state.status === 401 || state.status === 403));
  const busy =
    disconnected ||
    held(state) ||
    adminAccess.fetchStatus !== 'idle' ||
    !adminAccess.isFetchedAfterMount;
  const canDisable = !!form.send && !!target && confirmation === target.name && !busy && !summary;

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
                changes.dismiss(key);
                setSummary(undefined);
                form.discard();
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
          <Card className="flex flex-col gap-4">
            <AccountLookup
              value={target}
              disabled={busy}
              onChange={(person) => {
                form.edit({ target: person });
                setConfirmation('');
                setSummary(undefined);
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
              isDisabled={!target || busy || !!summary}
            />
            <Button
              variant="negative"
              isDisabled={!canDisable}
              onPress={() => {
                if (!canDisable || !target) return;
                setConfirmation('');
                void form.send?.(undefined, {
                  signal: recipient(),
                  confirmed: ({ user }) => {
                    if (user.userId === target.userId && user.status === 'disabled')
                      setSummary({
                        name: target.name,
                        status: user.status,
                        disabledAt: user.disabledAt,
                      });
                  },
                });
              }}
            >
              Disable user
            </Button>
          </Card>
          <ChangeStatus changes={changes} state={state} />
          {state?.phase === 'sending' ? (
            <p role="status" className="text-sm text-fg-muted">
              Disabling user…
            </p>
          ) : null}
          {summary ? (
            <Card className="flex flex-col gap-3">
              <h2 className="text-sm font-bold text-fg-strong">User disabled</h2>
              <dl className="grid grid-cols-2 gap-2 text-sm text-fg [overflow-wrap:anywhere]">
                <dt>Account</dt>
                <dd>{summary.name}</dd>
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
