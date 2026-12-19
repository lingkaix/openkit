import { ApiCallError } from '@openkit/core-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Page,
  PageHeader,
  Skeleton,
} from '../../primitives';

import { accountAdmissionKey, credentialsKey } from '../account/session';

function when(at: string) {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
}

const QUERY_KEY = ['settings', 'my-admin-tokens'] as const;

/** Signed-in user's redacted server-admin tokens and effective default selection. */
export function MyAdminAccessScreen() {
  const client = useCoreClient();
  const connection = useConnection();
  const queryClient = useQueryClient();
  const listed = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => client.operations['token.my-admin-list']({}, { signal }),
    retry: false,
  });
  const setDefault = useMutation({
    mutationFn: (tokenId: string) => client.operations['token.my-admin-default']({ tokenId }),
    retry: false,
    onSettled: async (_result, error) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEY, exact: true }),
        queryClient.invalidateQueries({ queryKey: credentialsKey, exact: true }),
        ...(error instanceof ApiCallError && error.status === 401
          ? [queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true })]
          : []),
      ]);
    },
  });

  const denied = isAccessDenied(listed.error);
  const counts = new Map<string, number>();
  for (const item of listed.data?.items ?? []) {
    const label = when(item.issuedAt);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return (
    <Page>
      <PageHeader
        eyebrow="User"
        title="My admin access"
        subtitle="Choose the default administrator token for your account. This does not grant an agent access."
      />

      {listed.isLoading ? (
        <Skeleton lines={4} />
      ) : listed.isError && denied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Sign in to manage your own administrator access."
          action={
            <Button variant="secondary" onPress={() => void listed.refetch()}>
              Retry
            </Button>
          }
        />
      ) : listed.isError ? (
        <InlineAlert
          message="Couldn't load your server-admin tokens."
          onRetry={() => void listed.refetch()}
        />
      ) : listed.data?.items.length === 0 ? (
        <EmptyState
          icon="key"
          title="No server-admin tokens"
          hint="Only a usable administrator token can become your default."
        />
      ) : (
        <div className="flex flex-col gap-3">
          {setDefault.isError ? (
            <InlineAlert message="Couldn't change the default server-admin token." />
          ) : null}
          {setDefault.isPending ? <p role="status">Changing the default…</p> : null}
          {setDefault.isSuccess ? <p role="status">Default updated.</p> : null}
          {listed.data?.items.map((item) => {
            const current = item.tokenId === listed.data?.defaultTokenId;
            const label = when(item.issuedAt);
            const distinct = counts.get(label) === 1;
            const usable =
              item.scope === 'server-admin' &&
              Date.parse(item.expiresAt) > Date.now() &&
              (item.status === 'active' ||
                (item.status === 'rotated' &&
                  item.rotatedGraceExpiresAt &&
                  Date.parse(item.rotatedGraceExpiresAt) > Date.now()));
            return (
              <Card
                key={item.tokenId}
                className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]"
              >
                <h3 className="font-bold">Issued {label}</h3>
                <p>
                  {item.status} · Expires {when(item.expiresAt)}
                </p>
                {item.rotatedGraceExpiresAt ? (
                  <p>Overlap ends {when(item.rotatedGraceExpiresAt)}</p>
                ) : null}
                {current ? <p>Current default</p> : null}
                {!distinct ? (
                  <p>These tokens have the same issue time and cannot be distinguished safely.</p>
                ) : null}
                {!current && distinct && usable ? (
                  <Button
                    variant="secondary"
                    isDisabled={setDefault.isPending || connection.failed || listed.isFetching}
                    onPress={() => setDefault.mutate(item.tokenId)}
                  >
                    Use as default
                  </Button>
                ) : null}
              </Card>
            );
          })}
        </div>
      )}
    </Page>
  );
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}
