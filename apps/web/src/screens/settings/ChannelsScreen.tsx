import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Button,
  Card,
  EmptyState,
  InlineAlert,
  isObservedAccessDenied,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  useObservedQuery,
} from '../../primitives';
import { accountChannelsKey } from '../account/session';
import { attentionSentence, isAttention, LongList, matchesLoadedRow } from './LongList';

const channelKey = [...accountChannelsKey, 'status'] as const;
const notificationKey = [...accountChannelsKey, 'deliveries'] as const;
/** One bounded notification.list page. The server maximum is 100. */
const NOTIFICATION_PAGE_LIMIT = 50;

/**
 * One notification page's continuation.
 *
 * A missing, empty, or repeated cursor stops the read. The cursor stays opaque.
 */
function nextNotificationCursor(
  nextCursor: string | null | undefined,
  pageParam: string | undefined,
  previousCursors: readonly (string | null | undefined)[]
): string | undefined {
  if (typeof nextCursor !== 'string' || nextCursor.length === 0) return undefined;
  if (pageParam !== undefined && nextCursor === pageParam) return undefined;
  if (previousCursors.includes(nextCursor)) return undefined;
  return nextCursor;
}
const labels = {
  queued: 'Queued',
  sending: 'Sending',
  sent: 'Sent',
  'failed-no-send': 'Not sent',
  'delivery-unknown': 'Delivery unknown',
} as const;

/** Loads notification history one server page at a time. */
function useNotificationDeliveries() {
  const client = useCoreClient();
  const query = useInfiniteQuery({
    queryKey: [...notificationKey, 'pages'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      signal.throwIfAborted();
      const page = await client.operations['notification.list']({
        limit: NOTIFICATION_PAGE_LIMIT,
        ...(pageParam ? { cursor: pageParam } : {}),
      });
      signal.throwIfAborted();
      return page;
    },
    getNextPageParam: (last, pages, pageParam) =>
      nextNotificationCursor(
        last.nextCursor,
        pageParam,
        pages.slice(0, -1).map((page) => page.nextCursor)
      ),
    retry: false,
  });
  return {
    ...query,
    data: query.data ? { items: query.data.pages.flatMap((page) => page.items) } : undefined,
  };
}

/** Current user's proven Discord binding and truthful Pending Request delivery observations. */
export function ChannelsScreen() {
  const client = useCoreClient();
  const queries = useQueryClient();
  const { failed: disconnected } = useConnection();
  const [challenge, setChallenge] = useState<{ challenge: string; expiresAt: number } | null>(null);
  const [actionError, setActionError] = useState<Error | null>(null);
  const status = useObservedQuery(
    {
      queryKey: channelKey,
      queryFn: () => client.operations['channel.discord.status']({}),
      retry: false,
    },
    {
      staleAfterMs: 5 * 60_000,
      externalError: isObservedAccessDenied(actionError) ? actionError : null,
    }
  );
  const deliveries = useNotificationDeliveries();
  const clearActionDenial = () => {
    setActionError(null);
    pair.reset();
    revoke.reset();
  };
  const refresh = () => {
    clearActionDenial();
    void queries.invalidateQueries({ queryKey: channelKey });
    void queries.invalidateQueries({ queryKey: notificationKey });
  };
  const pair = useMutation({
    mutationKey: [...accountChannelsKey, 'pair'],
    mutationFn: () => client.operations['channel.discord.pair']({}),
    onError: setActionError,
    onSuccess: (next) => {
      setActionError(null);
      setChallenge(next);
    },
  });
  const credentials = useQuery({
    queryKey: ['settings', 'access-tokens'],
    queryFn: () => client.operations['credential.list']({}),
    retry: false,
  });
  const revoke = useMutation({
    mutationKey: [...accountChannelsKey, 'revoke'],
    mutationFn: async () => {
      const binding = credentials.data?.items.find((item) => item.kind === 'discord-pairing');
      if (!binding) throw new Error('Current pairing is unavailable.');
      return client.operations['credential.revoke']({ kind: 'discord-pairing', id: binding.id });
    },
    onError: setActionError,
    onSuccess: () => {
      setActionError(null);
      void queries.invalidateQueries({ queryKey: ['settings', 'access-tokens'] });
      setChallenge(null);
      pair.reset();
      refresh();
    },
  });
  useEffect(() => {
    if (status.kind === 'denied') setChallenge(null);
  }, [status.kind]);
  const discord = status.kind === 'observed' ? status.data : undefined;
  const send = useMutation({
    mutationKey: [...accountChannelsKey, 'send'],
    mutationFn: (input: { deliveryId: string; expectedAttemptId: number | null }) =>
      client.operations['notification.send'](input),
    onSettled: refresh,
  });
  useEffect(() => {
    if (discord?.binding) {
      void queries.invalidateQueries({ queryKey: ['settings', 'access-tokens'] });
      setChallenge(null);
      pair.reset();
    }
  }, [discord?.binding, pair.reset, queries]);
  useEffect(() => {
    if (!challenge) return;
    const timeout = setTimeout(
      () => {
        setChallenge(null);
        pair.reset();
      },
      Math.max(0, challenge.expiresAt - Date.now())
    );
    return () => clearTimeout(timeout);
  }, [challenge, pair.reset]);
  const busy = pair.isPending || revoke.isPending || send.isPending;
  const statusDenied = status.kind === 'denied';
  const statusRetained = status.kind === 'observed' && status.retained;

  return (
    <Page>
      <PageHeader
        eyebrow="User"
        title="Channels"
        subtitle="Private Discord attention links and exact request responses."
        actions={
          <ActionButton isQuiet onPress={refresh}>
            Refresh
          </ActionButton>
        }
      />
      {disconnected ? (
        <StatusLight tone="notice">Disconnected. Changes are disabled.</StatusLight>
      ) : null}
      {status.kind === 'loading' ? (
        <Skeleton lines={4} />
      ) : statusDenied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Discord settings require current account authority."
          action={
            <Button
              onPress={() => {
                clearActionDenial();
                void status.refetch();
              }}
            >
              Retry
            </Button>
          }
        />
      ) : status.kind === 'failed' ? (
        <InlineAlert
          message="Could not load your Discord settings."
          onRetry={() => void status.refetch()}
        />
      ) : (
        <Card className="flex flex-col gap-3">
          {statusRetained ? (
            <InlineAlert
              message="Could not refresh your Discord settings. Retained values stay visible below."
              onRetry={() => void status.refetch()}
            />
          ) : null}
          <h2 className="text-sm font-bold text-fg-strong">Discord</h2>
          {status.kind === 'observed' ? (
            <ObservedState
              observedAt={status.observedAt}
              retained={status.retained}
              staleAfterMs={5 * 60_000}
            />
          ) : null}
          {!discord?.configured ? (
            <p>Discord is not configured on this deployment.</p>
          ) : (
            <>
              <p className="text-sm text-fg-muted">
                Pairing permits attention links to your private direct messages. Discord membership
                grants no Workspace access. Approval grants stay in OpenKit.
              </p>
              {!discord?.sendingAvailable ? (
                <p className="text-sm text-fg-muted">
                  Sending is unavailable. Pairing and request responses can still be used.
                </p>
              ) : null}
              {discord?.binding ? (
                <p className="text-sm">Paired account: {discord?.binding.discordUserId}</p>
              ) : (
                <Button isDisabled={disconnected || busy} onPress={() => pair.mutate()}>
                  Pair Discord account
                </Button>
              )}
              {challenge ? (
                <div role="status" className="flex flex-col gap-2">
                  <p>
                    Send this command in a private direct message to the configured bot before{' '}
                    {new Date(challenge.expiresAt).toLocaleTimeString()}.
                  </p>
                  <code className="break-all">/openkit pair challenge:{challenge.challenge}</code>
                  <p>
                    Use Refresh after pairing. The challenge is shown only here and expires shortly.
                  </p>
                </div>
              ) : null}
            </>
          )}
          {discord?.binding || challenge ? (
            <Button
              variant="secondary"
              isDisabled={disconnected || busy}
              onPress={() => revoke.mutate()}
            >
              Revoke Discord binding
            </Button>
          ) : null}
          {pair.isError || revoke.isError ? (
            <InlineAlert message="The account change could not be completed. Refresh before a new attempt." />
          ) : null}
        </Card>
      )}
      <section className="flex flex-col gap-3" aria-label="Notification deliveries">
        <h2 className="text-sm font-bold text-fg-strong">Notification deliveries</h2>
        <p className="text-sm text-fg-muted">
          Sent means the channel acknowledged a message. It does not mean the request was read or
          decided. Email carries links only.
        </p>
        {send.isError ? (
          <InlineAlert message="The send result could not be read. Refresh and inspect the request before retrying." />
        ) : null}
        {deliveries.isLoading ? (
          <Skeleton lines={3} />
        ) : deliveries.isError ? (
          <InlineAlert
            message="Could not load delivery observations."
            onRetry={() => void deliveries.refetch()}
          />
        ) : !deliveries.data?.items.length ? (
          <EmptyState
            icon="chat"
            title="No current notifications"
            hint="Current Pending Request attention appears here."
          />
        ) : (
          <>
            <LongList
              summary={(filter) => {
                const lines = (deliveries.data?.items ?? [])
                  .filter(
                    (delivery) =>
                      isAttention(delivery.status) &&
                      matchesLoadedRow(filter, {
                        outcome: delivery.status,
                        title: 'an attention link',
                        at: delivery.createdAt,
                      })
                  )
                  .map((delivery) => (
                    <p key={delivery.id}>
                      {attentionSentence(
                        delivery.status === 'failed-no-send'
                          ? 'A delivery failed'
                          : 'A delivery needs a decision',
                        'an attention link',
                        delivery.createdAt
                      )}
                    </p>
                  ));
                return lines.length > 0 ? (
                  lines
                ) : (
                  <p>Nothing failed, was denied, or needs a decision.</p>
                );
              }}
              records={(filter) =>
                (deliveries.data?.items ?? [])
                  .filter((delivery) =>
                    matchesLoadedRow(filter, {
                      outcome: delivery.status,
                      title: 'an attention link',
                      at: delivery.createdAt,
                    })
                  )
                  .map((delivery) => (
                    <Card key={delivery.id} className="flex flex-col gap-2">
                      <p role="status" className="text-sm font-bold">
                        {labels[delivery.status]}
                      </p>
                      <Link
                        to={delivery.appPath}
                        className="inline-flex items-center text-sm text-accent underline"
                      >
                        Inspect request
                      </Link>
                      {discord?.configured && discord?.binding ? (
                        <div className="flex flex-col gap-2">
                          <p className="text-sm text-fg-muted">
                            Copy this command to a private message with the bot:
                          </p>
                          <code className="break-all">
                            {`/openkit inspect workspace:${delivery.source.workspaceId} thread:${delivery.source.threadId} request:${delivery.source.requestId}`}
                          </code>
                        </div>
                      ) : null}
                      {delivery.status === 'delivery-unknown' ? (
                        <p className="text-sm text-fg-muted">
                          The channel might have received this message. Automatic resend is
                          disabled.
                        </p>
                      ) : null}
                      {delivery.status === 'queued' || delivery.status === 'failed-no-send' ? (
                        <Button
                          size="sm"
                          isDisabled={
                            disconnected || busy || !discord?.binding || !discord?.sendingAvailable
                          }
                          onPress={() =>
                            send.mutate({
                              deliveryId: delivery.id,
                              expectedAttemptId: delivery.attempt?.id ?? null,
                            })
                          }
                        >
                          {delivery.status === 'queued' ? 'Send attention link' : 'Retry send'}
                        </Button>
                      ) : null}
                    </Card>
                  ))
              }
            />
            {deliveries.hasNextPage ? (
              <ActionButton
                isQuiet
                className="justify-start px-3"
                isDisabled={deliveries.isFetchingNextPage}
                onPress={() => void deliveries.fetchNextPage()}
              >
                Load more
              </ActionButton>
            ) : null}
          </>
        )}
      </section>
    </Page>
  );
}
