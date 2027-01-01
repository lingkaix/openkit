import {
  type CodexSubscriptionSettings,
  ProviderApiKeyProfileIdSchema,
  type ProviderSubscriptionResetResponse,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm, readProjection } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import { operationFailure } from '../../app/operation-failure';
import { held, useChangeResult, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  ObservedState,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  StatusLight,
  Switch,
  TextField,
  useObservedQueries,
  useObservedQuery,
} from '../../primitives';
import {
  ActivationNotices,
  type ConfigApplyResult,
  type ConfigBundleApplyResult,
  type ConfigReadSet,
  type ConfigSource,
  ConfigurationNotices,
  type ConfigWrite,
  configKeyId,
  externalErasureNotice,
  formatConfigDocument,
  prepareBundle,
  prepareDocument,
  readConfigSources,
  serverConfigKey,
  subscriptionKey,
  subscriptionTargets,
  useSubscriptionCreationBase,
} from './config-draft';
import {
  type ConnectedAppCodexHeldReason,
  type ConnectedAppProviderRow,
  type ConnectedAppQuotaWindow,
  type ConnectedAppRow,
  effectiveCodexSubscriptionSettings,
  overlayConnectedAppAccount,
  overlayConnectedAppQuota,
  projectConnectedApps,
  settingsKeys,
} from './data';
import {
  GatewayActivation,
  GatewayConfiguration,
  GuidedSubscriptionSetup,
  KeyProviderCard,
  LocalSmallLlmCard,
  LocalSpeechCard,
  ProfileRemoval,
  ProviderHeader,
  ProviderWriteFeedback,
  type ProviderWriteRefusal,
  usedByLabels,
} from './GatewayConfiguration';
import { projectSafeValue, providerSubscriptionAccountStatusLabel } from './secret-safe';
import { useRecipient } from './setting-forms';

type SubscriptionProviderId = ConnectedAppProviderRow['subscriptionProviderId'];
type ProviderSubscriptionAccount = Awaited<
  ReturnType<CoreClient['operations']['provider-subscription.account-status']>
>;
type ProviderRegistryEntry = Awaited<
  ReturnType<CoreClient['operations']['diagnostics.app']>
>['providers']['registry'][number];
type ProviderDiagnostic = Awaited<
  ReturnType<CoreClient['operations']['diagnostics.app']>
>['providers']['diagnostics'][number];
type GatewayDiagnostics = Awaited<
  ReturnType<CoreClient['operations']['diagnostics.app']>
>['gateway'];

const OAUTH_VENDORS: Record<SubscriptionProviderId, string> = {
  'openai-codex': 'openai_codex',
  xai: 'xai',
};

const PROVIDER_KINDS = ['direct', 'llm-gateway', 'local', 'oauth', 'custom'] as const;
const STATUS_POLL_MS = 2_000;
const PROVIDER_OBSERVATION_STALE_AFTER_MS = 5 * 60_000;

/** Checks whether a failed list read is a typed access denial. */
function isAdminDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}

/** A locked deployment Vault refuses account slots with this exact code. */
function isProviderVaultLocked(error: unknown): boolean {
  return error instanceof ApiCallError && error.code === 'provider_subscription_vault_locked';
}

/**
 * Gateway settings — active deployment-admin Provider, model, and routing workflow.
 *
 * Uses the signed-in session client. Derived server-admin authority is required.
 * Web never asks for a bearer token. Honors §9.13.
 */
export function AiInterfaceScreen() {
  const client = useCoreClient();
  const changes = useSentChanges(client);
  const queryClient = useQueryClient();
  const { failed: disconnected } = useConnection();
  const [initialAccountsObserved, setInitialAccountsObserved] = useState(false);
  const [quotaAccessDenied, setQuotaAccessDenied] = useState<{
    providerId: SubscriptionProviderId;
    slot: string;
  } | null>(null);
  const accountsKey = [...settingsKeys.aiInterface, 'accounts'] as const;
  const diagnosticsKey = [...settingsKeys.aiInterface, 'diagnostics'] as const;

  const inventory = useObservedQuery(
    {
      queryKey: [...settingsKeys.aiInterface, 'inventory'],
      queryFn: () => client.operations['provider-subscription.provider-list']({}),
      gcTime: 0,
      retry: false,
    },
    { scope: { kind: 'server' }, staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS }
  );
  const inventoryData = inventory.kind === 'observed' ? inventory.data : undefined;
  const accountLists = useObservedQueries(
    (inventoryData?.providers ?? []).map((provider) => ({
      queryKey: [...accountsKey, provider.subscriptionProviderId],
      queryFn: async () => {
        const listed = await client.operations['provider-subscription.account-list']({
          subscriptionProviderId: provider.subscriptionProviderId,
        });
        return projectConnectedApps(
          provider,
          listed,
          listed.accounts.map(() => null)
        );
      },
      gcTime: 0,
      retry: false,
    })),
    { scope: { kind: 'server' }, staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS }
  );
  const listedAccounts = accountLists.flatMap((query) =>
    query.kind === 'observed' ? [query.data] : []
  );
  const lockedProviders = accountLists.flatMap((query, index) =>
    (query.kind === 'failed' || query.kind === 'denied') && isProviderVaultLocked(query.error)
      ? [inventoryData?.providers[index]?.displayName ?? '']
      : []
  );
  const quotaPairs = listedAccounts.flatMap((provider) =>
    provider.accounts.map(
      (account) => `${provider.subscriptionProviderId}/${account.accountSlotId}`
    )
  );
  const quotaQueries = useObservedQueries(
    listedAccounts.flatMap((provider) =>
      provider.accounts.map((account) => ({
        queryKey: [
          ...settingsKeys.aiInterface,
          'quota',
          provider.subscriptionProviderId,
          account.accountSlotId,
        ],
        queryFn: () =>
          readAccountQuota(client, provider.subscriptionProviderId, account.accountSlotId),
        retry: false,
        gcTime: 0,
        staleTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      }))
    ),
    { scope: { kind: 'server' }, staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS }
  );
  const accounts = quotaQueries.reduce(
    (rows, query) =>
      query.kind === 'observed' ? overlayConnectedAppQuota(rows, query.data) : rows,
    listedAccounts
  );
  const accountsReady =
    accountLists.every((query) => query.kind !== 'loading') &&
    quotaQueries.every((query) => query.kind !== 'loading');
  const diagnostics = useObservedQuery(
    {
      queryKey: diagnosticsKey,
      queryFn: async () =>
        projectSafeValue(await client.operations['diagnostics.app']({})) as Awaited<
          ReturnType<CoreClient['operations']['diagnostics.app']>
        >,
      enabled: inventoryData !== undefined,
      gcTime: 0,
      retry: false,
    },
    { scope: { kind: 'server' }, staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS }
  );
  const diagnosticsData = diagnostics.kind === 'observed' ? diagnostics.data : undefined;

  useEffect(() => {
    if (inventoryData && accountsReady && diagnosticsData) setInitialAccountsObserved(true);
  }, [inventoryData, accountsReady, diagnosticsData]);

  function retry() {
    if (quotaAccessDenied) {
      const { providerId, slot } = quotaAccessDenied;
      void queryClient
        .fetchQuery({
          queryKey: [...settingsKeys.aiInterface, 'quota', providerId, slot],
          queryFn: () => readAccountQuota(client, providerId, slot),
          retry: false,
          staleTime: 0,
        })
        .catch(() => undefined);
    }
    setQuotaAccessDenied(null);
    void queryClient.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'status'] });
    void inventory.refetch();
    for (const query of accountLists) void query.refetch();
    for (const query of quotaQueries) if (query.kind === 'failed') void query.refetch();
    void diagnostics.refetch();
  }

  const adminDenied =
    quotaAccessDenied !== null ||
    inventory.kind === 'denied' ||
    accountLists.some((query) => query.kind === 'denied') ||
    quotaQueries.some((query) => query.kind === 'denied');
  const onAccountsChanged = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'status'] });
    void queryClient.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'diagnostics'] });
    void queryClient.invalidateQueries({
      queryKey: [...settingsKeys.aiInterface, 'accounts'],
    });
  }, [queryClient]);
  const onProfilesChanged = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: [...settingsKeys.aiInterface, 'accounts'],
    });
    void queryClient.invalidateQueries({
      queryKey: [...settingsKeys.aiInterface, 'diagnostics'],
    });
    void queryClient.invalidateQueries({
      queryKey: [...settingsKeys.aiInterface, 'source'],
    });
    void queryClient.invalidateQueries({
      queryKey: [...settingsKeys.aiInterface, 'provider-source'],
    });
  }, [queryClient]);
  const slotNames = Object.fromEntries(
    accounts.flatMap((provider) =>
      provider.accounts.map((account) => [
        `${provider.subscriptionProviderId}/${account.accountSlotId}`,
        account.displayName,
      ])
    )
  );
  const pilesReady = Boolean(diagnosticsData && (initialAccountsObserved || accountsReady));
  const showPiles =
    !adminDenied && inventory.kind !== 'loading' && inventoryData && pilesReady && diagnosticsData;
  const showNotSetUp = initialAccountsObserved || Boolean(showPiles);
  const diagnosticsFailure =
    diagnostics.kind === 'failed' || diagnostics.kind === 'denied' ? diagnostics : null;
  const diagnosticsLoading =
    diagnostics.kind !== 'failed' && diagnostics.kind !== 'denied' && !pilesReady;

  return (
    <Page>
      <PageHeader
        title="Models and providers"
        subtitle="Deployment administration. Manage Providers, effective model metadata, and model routing for this deployment."
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {diagnosticsData &&
            !adminDenied &&
            inventory.kind !== 'failed' &&
            diagnostics.isFetchedAfterMount ? (
              <ObservedState
                observedAt={diagnostics.kind === 'observed' ? diagnostics.observedAt : null}
                retained={diagnostics.kind === 'observed' && diagnostics.retained}
                staleAfterMs={PROVIDER_OBSERVATION_STALE_AFTER_MS}
              />
            ) : null}
            <Button
              variant="secondary"
              isDisabled={
                disconnected ||
                inventory.isFetching ||
                accountLists.some((query) => query.isFetching) ||
                adminDenied
              }
              onPress={retry}
            >
              Refresh status
            </Button>
          </div>
        }
      />

      <EarlierChanges changes={changes} home={accountHome} refresh={onAccountsChanged} />
      {inventory.kind === 'loading' ? (
        <Skeleton lines={6} />
      ) : adminDenied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Gateway requires derived server-admin authority on the signed-in session."
          action={
            <div className="flex flex-col gap-2">
              <Button variant="secondary" onPress={retry}>
                Retry
              </Button>
              {inventory.kind === 'denied' ? (
                <Button variant="secondary" onPress={() => void inventory.refetch()}>
                  Retry subscription inventory
                </Button>
              ) : null}
              {accountLists.map((query, index) =>
                query.kind === 'denied' ? (
                  <Button
                    key={inventoryData!.providers[index]!.subscriptionProviderId}
                    variant="secondary"
                    onPress={() => void query.refetch()}
                  >
                    Retry {inventoryData!.providers[index]!.displayName} account slots
                  </Button>
                ) : null
              )}
              {quotaQueries.map((query, index) =>
                query.kind === 'denied' ? (
                  <Button
                    key={quotaPairs[index]}
                    variant="secondary"
                    onPress={() => void query.refetch()}
                  >
                    Retry quota{' '}
                    {
                      listedAccounts.flatMap((provider) =>
                        provider.accounts.map(
                          (account) => `${provider.displayName} / ${account.accountSlotId}`
                        )
                      )[index]
                    }
                  </Button>
                ) : null
              )}
              {quotaAccessDenied ? (
                <p className="text-xs text-fg-muted">
                  Quota denied: {quotaAccessDenied.providerId} / {quotaAccessDenied.slot}. Retry
                  rechecks that exact dependency.
                </p>
              ) : null}
            </div>
          }
        />
      ) : inventory.kind === 'failed' ? (
        <InlineAlert
          message="Couldn't load Gateway subscription inventory."
          onRetry={() => void inventory.refetch()}
        />
      ) : (
        <>
          {inventory.kind === 'observed' && inventory.retained ? (
            <InlineAlert
              message="Couldn't refresh Gateway subscription inventory. Retained values stay visible below."
              onRetry={() => void inventory.refetch()}
            />
          ) : null}
          {/* F28: one Vault alert for every locked provider, not one card per provider. */}
          {lockedProviders.length > 0 ? (
            <InlineAlert
              variant="notice"
              title="Vault is locked."
              message={`Account slots for ${lockedProviders.join(', ')} stay unavailable until the Vault is unlocked.`}
              action={
                <Link
                  to="/settings/vault-admin"
                  className="inline-flex items-center text-sm font-bold text-accent-content hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  Open Vault
                </Link>
              }
            />
          ) : null}
          {accountLists.map((query, index) =>
            query.kind === 'failed' ||
            query.kind === 'denied' ||
            (query.kind === 'observed' && query.retained) ? (
              query.kind !== 'observed' && isProviderVaultLocked(query.error) ? null : (
                <InlineAlert
                  key={inventoryData!.providers[index]!.subscriptionProviderId}
                  message={dependencyMessage(
                    query.kind === 'observed' ? query.refreshError : query.error,
                    `${inventoryData!.providers[index]!.displayName} account slots`
                  )}
                  onRetry={() => void query.refetch()}
                />
              )
            ) : query.kind === 'loading' ? (
              <Skeleton key={inventoryData!.providers[index]!.subscriptionProviderId} lines={3} />
            ) : null
          )}
          {diagnosticsFailure ? (
            <InlineAlert
              message={dependencyMessage(diagnosticsFailure.error, 'Gateway diagnostics')}
              onRetry={() => void diagnostics.refetch()}
            />
          ) : diagnostics.kind === 'observed' && diagnostics.retained ? (
            <InlineAlert
              message={dependencyMessage(diagnostics.refreshError, 'Gateway diagnostics')}
              onRetry={() => void diagnostics.refetch()}
            />
          ) : null}
          {diagnostics.kind === 'failed' && (initialAccountsObserved || accountsReady) ? (
            <SubscriptionAccounts
              client={client}
              disconnected={disconnected}
              providers={accounts}
              onAccountsChanged={onAccountsChanged}
              onAccessDenied={(providerId, slot) => setQuotaAccessDenied({ providerId, slot })}
            />
          ) : null}
          {diagnosticsLoading ? <Skeleton lines={4} /> : null}
        </>
      )}
      <GatewayPiles
        client={client}
        disconnected={disconnected}
        diagnostics={showPiles ? diagnosticsData : undefined}
        accounts={accounts}
        slotNames={slotNames}
        diagnosticsRetained={diagnostics.kind === 'observed' && diagnostics.retained}
        onProfilesChanged={onProfilesChanged}
        onAccountsChanged={onAccountsChanged}
        onAccessDenied={(providerId, slot) => setQuotaAccessDenied({ providerId, slot })}
      />
      {showNotSetUp ? (
        <GatewayNotSetUp
          client={client}
          disconnected={disconnected}
          diagnostics={diagnosticsData}
          accounts={accounts}
          showDetails={Boolean(showPiles)}
          showSetup={initialAccountsObserved}
          setupDisconnected={
            disconnected ||
            adminDenied ||
            inventory.kind !== 'observed' ||
            inventory.retained ||
            accountLists.some((query) => query.kind !== 'observed' || query.retained) ||
            diagnostics.kind !== 'observed' ||
            diagnostics.retained
          }
          onProfilesChanged={onProfilesChanged}
          onAccountsChanged={onAccountsChanged}
          onAccessDenied={(providerId, slot) => setQuotaAccessDenied({ providerId, slot })}
        />
      ) : null}
      {showPiles && diagnosticsData ? <GatewayActivation diagnostics={diagnosticsData} /> : null}
    </Page>
  );
}

/** Drafts and command outcomes outlive verification. Provider rows require a fresh inventory. */
function GatewayPiles({
  client,
  disconnected,
  diagnostics,
  accounts,
  slotNames,
  diagnosticsRetained,
  onProfilesChanged,
  onAccountsChanged,
  onAccessDenied,
}: {
  client: CoreClient;
  disconnected: boolean;
  diagnostics: Awaited<ReturnType<CoreClient['operations']['diagnostics.app']>> | undefined;
  accounts: ConnectedAppProviderRow[];
  slotNames: Readonly<Record<string, string>>;
  diagnosticsRetained: boolean;
  onProfilesChanged: () => void;
  onAccountsChanged: () => void;
  onAccessDenied: (providerId: SubscriptionProviderId, slot: string) => void;
}) {
  const [removals, setRemovals] = useState<{ id: string; message: string }[]>([]);
  function removed(name: string, result: ConfigApplyResult) {
    const detail = result.externalErasure
      ? externalErasureNotice(result.externalErasure).text
      : result.replayed
        ? "We don't know if its saved API key was erased. Check the Vault."
        : '';
    const id = result.key.instanceId;
    setRemovals((rows) => [
      ...rows.filter((row) => row.id !== id),
      { id, message: [`${name} was removed.`, detail].filter(Boolean).join(' ') },
    ]);
  }
  const [refusals, setRefusals] = useState<ProviderWriteRefusal[]>([]);
  function setRefusal(providerId: string, message: ProviderWriteRefusal['message'] | null) {
    setRefusals((current) => {
      const others = current.filter((row) => row.providerId !== providerId);
      if (message) return [...others, { providerId, message }];
      return others.length === current.length ? current : others;
    });
  }
  const registry = diagnostics?.providers.registry;
  return (
    <ProviderWriteFeedback.Provider value={{ refusals, setRefusal, removed }}>
      {removals.map((row) => (
        <InlineAlert
          key={row.id}
          variant="notice"
          message={row.message}
          action={
            <Button
              variant="secondary"
              size="sm"
              onPress={() => setRemovals((rows) => rows.filter((item) => item !== row))}
            >
              Dismiss
            </Button>
          }
        />
      ))}
      {refusals.map((row) =>
        registry?.some((profile) => profile.id === row.providerId) ? null : (
          <InlineAlert key={row.providerId} message={row.message} />
        )
      )}
      <ConfigurationNotices
        client={client}
        scope="gateway"
        disconnected={disconnected}
        onChanged={onProfilesChanged}
      />
      <GatewayConfiguration
        client={client}
        disconnected={disconnected}
        diagnostics={diagnostics}
        onChanged={onProfilesChanged}
        slotNames={slotNames}
      />
      {diagnostics ? (
        <ProviderProfiles
          client={client}
          disconnected={disconnected}
          profiles={diagnostics.providers.registry}
          diagnostics={diagnostics.providers.diagnostics}
          accounts={accounts}
          gateway={diagnostics.gateway}
          diagnosticsRetained={diagnosticsRetained}
          onProfilesChanged={onProfilesChanged}
          onAccountsChanged={onAccountsChanged}
          onAccessDenied={onAccessDenied}
        />
      ) : null}
      <ProviderProfileForm
        client={client}
        disconnected={disconnected}
        accounts={accounts}
        visible={Boolean(diagnostics)}
        onCreated={onProfilesChanged}
      />
    </ProviderWriteFeedback.Provider>
  );
}

/** Not set up. The guided setup child keeps its place when account cards hide. */
function GatewayNotSetUp({
  client,
  disconnected,
  diagnostics,
  accounts,
  showDetails,
  showSetup,
  setupDisconnected,
  onProfilesChanged,
  onAccountsChanged,
  onAccessDenied,
}: {
  client: CoreClient;
  disconnected: boolean;
  diagnostics: Awaited<ReturnType<CoreClient['operations']['diagnostics.app']>> | undefined;
  accounts: ConnectedAppProviderRow[];
  showDetails: boolean;
  showSetup: boolean;
  setupDisconnected: boolean;
  onProfilesChanged: () => void;
  onAccountsChanged: () => void;
  onAccessDenied: (providerId: SubscriptionProviderId, slot: string) => void;
}) {
  const registry = diagnostics?.providers.registry ?? [];
  const unboundProviders = accounts.map((provider) => ({
    ...provider,
    accounts: provider.accounts.filter(
      (account) =>
        !registry.some(
          (profile) =>
            profile.subscriptionAccount?.subscriptionProviderId ===
              provider.subscriptionProviderId &&
            profile.subscriptionAccount.accountSlotId === account.accountSlotId
        )
    ),
  }));
  const profileless = accounts.filter(
    (provider) =>
      !registry.some(
        (profile) =>
          profile.subscriptionAccount?.subscriptionProviderId === provider.subscriptionProviderId
      )
  );
  const waiting =
    unboundProviders.some((provider) => provider.accounts.length > 0) || profileless.length > 0;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-labelledby="gateway-not-set-up">
      <h2 id="gateway-not-set-up" className="text-lg font-heading text-fg-strong">
        Not set up
      </h2>
      {diagnostics && !showDetails ? (
        <>
          <LocalSpeechCard
            client={client}
            disconnected={disconnected}
            onChanged={onProfilesChanged}
          />
          <LocalSmallLlmCard
            client={client}
            disconnected={disconnected}
            onChanged={onProfilesChanged}
          />
        </>
      ) : null}
      {showDetails ? (
        <>
          {waiting ? null : (
            <EmptyState
              icon="connect"
              title="Nothing waiting to be set up"
              hint="Unbound account slots and subscription providers without a profile appear here."
            />
          )}
          <SubscriptionAccounts
            client={client}
            disconnected={disconnected}
            providers={unboundProviders}
            onAccountsChanged={onAccountsChanged}
            onAccessDenied={onAccessDenied}
            showHeading={false}
          />
          {profileless.map((provider) => (
            <Card key={provider.subscriptionProviderId}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-base text-fg">{provider.displayName}</p>
                <Button
                  variant="secondary"
                  aria-label={`Set up ${provider.displayName}`}
                  onPress={() => {
                    const target = document.getElementById('guided-subscription-setup');
                    if (!(target instanceof HTMLElement)) return;
                    target.scrollIntoView({ block: 'start' });
                    target.focus({ preventScroll: true });
                  }}
                >
                  Set up
                </Button>
              </div>
            </Card>
          ))}
        </>
      ) : null}
      {showSetup ? (
        <GuidedSubscriptionSetup
          key="guided-setup"
          client={client}
          disconnected={setupDisconnected}
          accounts={accounts}
          onChanged={onProfilesChanged}
        />
      ) : null}
    </section>
  );
}

/** Subscription-account lifecycle for the fixed Codex and xAI providers. */
function SubscriptionAccounts({
  client,
  disconnected,
  providers,
  onAccountsChanged,
  onAccessDenied,
  showHeading = true,
}: {
  client: CoreClient;
  disconnected: boolean;
  providers: ConnectedAppProviderRow[];
  onAccountsChanged: () => void;
  onAccessDenied: (providerId: SubscriptionProviderId, slot: string) => void;
  /** When false, omit the pile heading and skip providers that have no slots. */
  showHeading?: boolean;
}) {
  const rows = showHeading
    ? providers
    : providers.filter((provider) => provider.accounts.length > 0);
  if (!showHeading && rows.length === 0) return null;
  return (
    <section
      className="flex min-w-0 w-full flex-col gap-3"
      aria-labelledby={showHeading ? 'ai-connected-apps' : undefined}
      aria-label={showHeading ? undefined : 'Unbound account slots'}
    >
      {showHeading ? (
        <div className="flex min-w-0 w-full flex-wrap items-baseline gap-2">
          <h2 id="ai-connected-apps" className="text-lg font-heading text-fg-strong">
            Retained subscription slots
          </h2>
          <span className="text-wrap text-sm text-fg-muted">
            OpenAI Codex and xAI device-code login
          </span>
        </div>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          icon="connect"
          title="No subscription providers"
          hint="Supported subscription providers appear here once inventory loads."
        />
      ) : (
        <div className="flex min-w-0 w-full flex-col gap-4">
          {rows.map((provider) => (
            <ProviderAccounts
              key={provider.subscriptionProviderId}
              client={client}
              disconnected={disconnected}
              provider={provider}
              onAccountsChanged={onAccountsChanged}
              onAccessDenied={onAccessDenied}
            />
          ))}
        </div>
      )}
    </section>
  );
}

const accountHome = 'subscription-accounts';
type AccountTarget = {
  subscriptionProviderId: SubscriptionProviderId;
  accountSlotId: string;
  name: string;
};
const accountId = (t: AccountTarget) => subscriptionKey(t.subscriptionProviderId, t.accountSlotId);
const accountInput = ({ subscriptionProviderId, accountSlotId }: AccountTarget) => ({
  subscriptionProviderId,
  accountSlotId,
});
const accountScope = {
  home: () => accountHome,
  identity: (t: AccountTarget) => [accountId(t)],
  reference: accountId,
  things: (t: AccountTarget) => [[accountId(t)]],
  labels: {},
  refresh: (cache: QueryClient, t: AccountTarget) => {
    void cache.invalidateQueries({
      queryKey: [...settingsKeys.aiInterface, 'accounts', t.subscriptionProviderId],
    });
    void cache.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'diagnostics'] });
    return readProjection(cache, [
      ...settingsKeys.aiInterface,
      'status',
      t.subscriptionProviderId,
      t.accountSlotId,
    ]);
  },
};
const createAccount = defineForm<
  SubscriptionProviderId,
  { slotId: string; displayName: string },
  ConfigReadSet | undefined
>()({
  id: 'provider-subscription.account-create',
  editableTarget: true,
  operation: 'provider-subscription.account-create',
  creates: true,
  words: 'the account slot was created',
  refusal: "Couldn't create that account slot.",
  home: () => accountHome,
  identity: (p) => [p],
  things: (p, v) => subscriptionTargets(p, v.slotId.trim()),
  labels: { slotId: 'Account slot', displayName: 'Account name' },
  input: (p, v, base) => {
    if (!base.revision) throw new Error('Check the current account slot.');
    return {
      subscriptionProviderId: p,
      accountSlotId: v.slotId.trim(),
      ...(v.displayName.trim() ? { displayName: v.displayName.trim() } : {}),
      expectedReadSet: base.revision,
    };
  },
  refresh: async () => {},
});
const renameAccount = defineForm<
  AccountTarget,
  { displayName: string },
  ConnectedAppRow['readSet']
>()({
  ...accountScope,
  id: 'provider-subscription.account-update',
  operation: 'provider-subscription.account-update',
  words: (t) => `the name for ${t.name} was saved`,
  refusal: "Couldn't rename this account.",
  overwrites: true,
  labels: { displayName: 'Account display name' },
  input: (t, v, b) => ({
    ...accountInput(t),
    displayName: v.displayName.trim(),
    expectedReadSet: b.revision,
  }),
});
const loginStart = defineForm<AccountTarget, Record<never, never>, null>()({
  ...accountScope,
  id: 'provider-subscription.login-start',
  operation: 'provider-subscription.login-start',
  words: (t) => `sign-in for ${t.name} started`,
  refusal: "Couldn't start login.",
  input: (t) => ({ ...accountInput(t), mode: 'device_code' }),
});
const loginCancel = defineForm<
  AccountTarget & { interactionId: string },
  Record<never, never>,
  null
>()({
  ...accountScope,
  id: 'provider-subscription.login-cancel',
  operation: 'provider-subscription.login-cancel',
  words: (t) => `sign-in for ${t.name} was cancelled`,
  refusal: "Couldn't cancel login.",
  input: (t) => ({ ...accountInput(t), interactionId: t.interactionId }),
});
const logoutAccount = defineForm<AccountTarget, Record<never, never>, null>()({
  ...accountScope,
  id: 'provider-subscription.account-logout',
  operation: 'provider-subscription.account-logout',
  words: (t) => `${t.name} was logged out`,
  refusal: "Couldn't log out this account.",
  input: accountInput,
});
const deleteAccount = defineForm<AccountTarget, Record<never, never>, ConnectedAppRow['readSet']>()(
  {
    ...accountScope,
    id: 'provider-subscription.account-delete',
    refresh: (cache, t) => {
      void cache.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'diagnostics'] });
      return readProjection(cache, [
        ...settingsKeys.aiInterface,
        'accounts',
        t.subscriptionProviderId,
      ]);
    },
    operation: 'provider-subscription.account-delete',
    words: (t) => `${t.name} was removed`,
    refusal: "Couldn't remove this account.",
    input: (t, _, base) => ({ ...accountInput(t), expectedReadSet: base.revision }),
  }
);
const codexChange = defineForm<
  AccountTarget & { field: keyof CodexSubscriptionSettings },
  { selected: boolean },
  ConnectedAppRow['readSet']
>()({
  ...accountScope,
  id: 'provider-subscription.codex-settings',
  // The reply includes the complete updated account, including the next reviewed read set.
  answerIsRead: true,
  refresh: (cache, t) =>
    Promise.all([
      cache.invalidateQueries({
        queryKey: [...settingsKeys.aiInterface, 'accounts', t.subscriptionProviderId],
      }),
      cache.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'diagnostics'] }),
    ]),
  operation: 'provider-subscription.codex-settings',
  words: 'the Codex settings were saved',
  refusal: "Couldn't update Codex settings.",
  overwrites: true,
  identity: (t) => [accountId(t), t.field],
  labels: { selected: 'Selected' },
  input: (t, v, b) => ({
    ...accountInput(t),
    subscriptionProviderId: 'openai-codex',
    settings: { [t.field]: v.selected },
    expectedReadSet: b.revision,
  }),
});
const resetAccount = defineForm<AccountTarget, Record<never, never>, null>()({
  ...accountScope,
  id: 'provider-subscription.account-use-reset',
  operation: 'provider-subscription.account-use-reset',
  words: 'a banked reset was used',
  refusal: "Couldn't use a Codex reset.",
  input: (t) => ({ ...accountInput(t), subscriptionProviderId: 'openai-codex' }),
});

/** Account list and slot controls for one subscription provider. */
function ProviderAccounts({
  client,
  disconnected,
  provider,
  onAccountsChanged,
  onAccessDenied,
}: {
  client: CoreClient;
  disconnected: boolean;
  provider: ConnectedAppProviderRow;
  onAccountsChanged: () => void;
  onAccessDenied: (providerId: SubscriptionProviderId, slot: string) => void;
}) {
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const recipient = useRecipient(provider.subscriptionProviderId);
  const initial = { slotId: '', displayName: '' };
  const creationDraft = changes.forms.bind(
    createAccount,
    provider.subscriptionProviderId,
    { values: initial, revision: undefined },
    cache
  );
  const creation = creationDraft.state;
  const { slotId, displayName } = creationDraft.values;
  const headingId = `provider-${provider.subscriptionProviderId}`;
  const slotReview = useSubscriptionCreationBase(
    client,
    provider.subscriptionProviderId,
    slotId.trim(),
    !disconnected
  );
  return (
    <section
      className="flex min-w-0 w-full flex-col gap-2"
      aria-label={provider.displayName}
      aria-labelledby={headingId}
    >
      <div className="flex min-w-0 w-full flex-wrap items-baseline justify-between gap-2">
        <h3 id={headingId} className="min-w-0 text-wrap text-sm font-bold text-fg-strong">
          {provider.displayName}
        </h3>
        <span className="text-xs text-fg-muted">
          {provider.accounts.length} account{provider.accounts.length === 1 ? '' : 's'}
        </span>
      </div>
      {provider.accounts.length === 0 ? (
        <p className="text-wrap text-xs text-fg-muted">No account slots configured.</p>
      ) : (
        <div className="flex min-w-0 w-full flex-col gap-3">
          {provider.accounts.map((account) => (
            <AccountControls
              key={account.identity}
              account={account}
              client={client}
              disconnected={disconnected}
              providerId={provider.subscriptionProviderId}
              onAccountsChanged={onAccountsChanged}
              onAccessDenied={onAccessDenied}
            />
          ))}
        </div>
      )}
      <ChangeStatus changes={changes} state={creation} refresh={onAccountsChanged} />
      <details className="min-w-0 w-full">
        <summary className="cursor-pointer text-sm font-medium text-fg">Add account slot</summary>
        <div className="mt-3 flex min-w-0 w-full flex-col gap-3">
          <TextField
            className="min-w-0 w-full"
            label="Account slot id"
            value={slotId}
            onChange={(slotId) => creationDraft.edit({ slotId })}
            isDisabled={disconnected || held(creation)}
          />
          <TextField
            className="min-w-0 w-full"
            label="Display name"
            value={displayName}
            onChange={(displayName) => creationDraft.edit({ displayName })}
            isDisabled={disconnected || held(creation)}
          />
          <BlockedBy change={creationDraft.by} />
          {slotReview.isError ? (
            <InlineAlert
              message="Could not confirm an available account slot."
              onRetry={() => void slotReview.refetch()}
            />
          ) : null}
          <div className="flex min-w-0 w-full flex-wrap justify-end gap-2">
            <Button
              size="sm"
              isDisabled={
                disconnected ||
                !creationDraft.send ||
                !slotId.trim() ||
                !slotReview.isSuccess ||
                slotReview.isFetching
              }
              onPress={() =>
                void changes.forms
                  .bind(
                    createAccount,
                    provider.subscriptionProviderId,
                    { values: initial, revision: slotReview.data },
                    cache
                  )
                  .send?.(undefined, { signal: recipient(), confirmed: onAccountsChanged })
              }
            >
              Create account slot
            </Button>
          </div>
        </div>
      </details>
    </section>
  );
}

/** Lifecycle controls for one provider-subscription account slot. */
function AccountControls({
  account,
  client,
  disconnected,
  providerId,
  onAccountsChanged,
  onAccessDenied,
  profile,
  affected = [],
  diagnosticsRetained = false,
}: {
  account: ConnectedAppRow;
  profile?: ProviderRegistryEntry;
  affected?: string[];
  client: CoreClient;
  disconnected: boolean;
  providerId: SubscriptionProviderId;
  onAccountsChanged: () => void;
  onAccessDenied: (providerId: SubscriptionProviderId, slot: string) => void;
  diagnosticsRetained?: boolean;
}) {
  const queryClient = useQueryClient();
  const [costsOpen, setCostsOpen] = useState(false);
  const statusKey = [
    ...settingsKeys.aiInterface,
    'status',
    providerId,
    account.accountSlotId,
  ] as const;
  const status = useObservedQuery(
    {
      queryKey: statusKey,
      queryFn: () =>
        client.operations['provider-subscription.account-status']({
          subscriptionProviderId: providerId,
          accountSlotId: account.accountSlotId,
        }),
      enabled: true,
      refetchInterval: (query) => (query.state.data?.status === 'pending' ? STATUS_POLL_MS : false),
      gcTime: 0,
      retry: false,
    },
    { scope: { kind: 'server' }, staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS }
  );
  const [started, setStarted] = useState<{
    account: ProviderSubscriptionAccount;
    version: number;
  }>();
  const version = queryClient.getQueryState(statusKey)?.dataUpdateCount ?? 0;
  const statusData =
    started && started.version === version && status.kind === 'observed'
      ? started.account
      : status.kind === 'observed'
        ? status.data
        : undefined;
  const quotaKey = [...settingsKeys.aiInterface, 'quota', providerId, account.accountSlotId];
  const quotaRead = useObservedQuery(
    {
      queryKey: quotaKey,
      queryFn: () => readAccountQuota(client, providerId, account.accountSlotId),
      gcTime: 0,
      retry: false,
      enabled: false,
    },
    { scope: { kind: 'server' }, staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS }
  );
  const quotaData = quotaRead.kind === 'observed' ? quotaRead.data : undefined;
  const quotaAccount = overlayConnectedAppQuota(
    [{ subscriptionProviderId: providerId, displayName: '', accounts: [account] }],
    !quotaData
      ? { subscriptionProviderId: providerId, accountSlotId: account.accountSlotId }
      : quotaData
  )[0]!.accounts[0]!;
  const live = overlayConnectedAppAccount(quotaAccount, statusData);
  const establishedStatusObserved = useRef(false);
  useEffect(() => {
    if (status.kind === 'observed' && status.data.status !== 'pending')
      establishedStatusObserved.current = true;
    if (
      (status.kind === 'denied' && establishedStatusObserved.current) ||
      quotaRead.kind === 'denied'
    )
      onAccessDenied(providerId, account.accountSlotId);
  }, [status, quotaRead.kind, onAccessDenied, providerId, account.accountSlotId]);
  const rejectedLogin =
    (live.status === 'logged_in' && live.quotaAvailability === 'authentication_required') ||
    Boolean(live.inferenceObservation?.accessRejected);
  const statusLabel = rejectedLogin
    ? { label: 'Access rejected', tone: 'negative' as const }
    : live.status === 'logged_in' && live.quotaAvailability !== 'available'
      ? { label: 'Login saved', tone: 'neutral' as const }
      : providerSubscriptionAccountStatusLabel(live.status);

  const previousStatus = useRef(live.status);
  useEffect(() => {
    if (!statusData) return;
    if (previousStatus.current === 'pending' && live.status !== 'pending') onAccountsChanged();
    previousStatus.current = live.status;
  }, [statusData, live.status, onAccountsChanged]);

  const changes = useSentChanges(client);
  const key = subscriptionKey(providerId, account.accountSlotId);
  const state = changes.read().findLast((s) => s.home === accountHome && s.reference === key);
  const recipient = useRecipient(key);
  const slot = {
    subscriptionProviderId: providerId,
    accountSlotId: account.accountSlotId,
    name: live.displayName,
  };
  const rename = changes.forms.bind(
    renameAccount,
    slot,
    { values: { displayName: live.displayName }, revision: live.readSet },
    queryClient
  );
  const busy = disconnected || held(state) || rename.locked;
  const { displayName } = rename.values;
  const empty = { values: {}, revision: null };
  // A replacement cache can have the same slot key after leaving this page.
  const statusQuery = queryClient.getQueryCache().find({ queryKey: statusKey, exact: true });
  function publishAccount(next: ProviderSubscriptionAccount) {
    if (
      statusQuery &&
      statusQuery.state.dataUpdateCount === version &&
      statusQuery === queryClient.getQueryCache().find({ queryKey: statusKey, exact: true })
    )
      queryClient.setQueryData(statusKey, next);
  }

  const quota = useMutation({
    mutationFn: async () => {
      const result = await quotaRead.refetch({ throwOnError: true });
      if (!result.data) throw new Error('Quota observation unavailable.');
      return result.data;
    },
    onError: (error) => {
      if (isAdminDenied(error)) onAccessDenied(providerId, account.accountSlotId);
    },
  });

  const autoTopup = useObservedQuery(
    {
      queryKey: [...settingsKeys.aiInterface, 'auto-topup', providerId, account.accountSlotId],
      queryFn: async () => {
        const result = await client.operations['provider-subscription.account-auto-topup']({
          subscriptionProviderId: providerId,
          accountSlotId: account.accountSlotId,
        });
        if (
          result.subscriptionProviderId !== providerId ||
          result.accountSlotId !== account.accountSlotId
        ) {
          throw new Error('Provider subscription projection failed.');
        }
        if (result.availability === 'temporarily_unavailable') {
          throw new Error('Auto top-up temporarily unavailable.');
        }
        return result;
      },
      enabled: false,
      gcTime: 0,
      retry: false,
    },
    {
      scope: { kind: 'server' },
      staleAfterMs: PROVIDER_OBSERVATION_STALE_AFTER_MS,
      observedAt: (observation) => observation.observedAt,
    }
  );
  useEffect(() => {
    if (autoTopup.kind === 'denied') onAccessDenied(providerId, account.accountSlotId);
  }, [autoTopup.kind, onAccessDenied, providerId, account.accountSlotId]);
  useEffect(() => {
    if (costsOpen && autoTopup.kind === 'loading' && !autoTopup.isFetching && !disconnected) {
      void autoTopup.refetch();
    }
  }, [costsOpen, autoTopup.kind, autoTopup.isFetching, autoTopup.refetch, disconnected]);
  const autoTopupError =
    autoTopup.kind === 'failed' || autoTopup.kind === 'denied'
      ? autoTopup.error
      : autoTopup.kind === 'observed'
        ? autoTopup.refreshError
        : null;
  const shownAutoTopup = autoTopup.kind === 'observed' ? autoTopup.data : null;
  const rule = shownAutoTopup?.availability === 'available' ? shownAutoTopup : null;
  const refresh = () => {
    void status.refetch();
    quota.mutate();
    if (costsOpen) void autoTopup.refetch();
  };

  return (
    <Card>
      <section className="flex min-w-0 w-full flex-col gap-3" aria-label={profile?.displayName}>
        {profile ? (
          <>
            <ProviderHeader profile={profile} retained={diagnosticsRetained} />
            <p className="text-sm text-fg">Used by: {affected.join(', ') || 'None'}</p>
            <ProfileRemoval
              client={client}
              profile={profile}
              disconnected={disconnected}
              onChanged={onAccountsChanged}
            />
          </>
        ) : null}
        {state ? (
          <ChangeStatus
            changes={changes}
            state={state}
            refresh={() => status.refetch()}
            current={
              state.looked && statusData ? <p>Account status: {statusLabel.label}.</p> : null
            }
            refused={
              state.code === 'config_revision_conflict' ? (
                <InlineAlert
                  message="This account changed. Review its current settings."
                  onRetry={() => {
                    if (state.key !== rename.key) changes.dismiss(state.key);
                    void status.refetch();
                  }}
                />
              ) : undefined
            }
          />
        ) : null}
        {status.kind === 'denied' ? (
          <InlineAlert
            message={dependencyMessage(status.error, 'login status')}
            onRetry={() => void status.refetch()}
          />
        ) : (
          <>
            <div className="flex min-w-0 w-full flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-wrap text-sm font-bold text-fg-strong">{live.displayName}</p>
                <p className="text-wrap text-xs text-fg-muted">
                  {live.quotaPlanType ?? live.planLabel ?? 'Plan not reported'}
                  {live.quotaBilling?.sharedAllowance === true ? ' · Shared allowance' : ''}
                </p>
              </div>
              <StatusLight tone={disconnected ? 'notice' : statusLabel.tone}>
                {disconnected ? `${statusLabel.label} · may be stale` : statusLabel.label}
              </StatusLight>
            </div>
            <div className="flex min-w-0 w-full flex-col gap-1">
              {status.kind === 'observed' ? (
                <ObservedState
                  observedAt={status.observedAt}
                  retained={status.retained}
                  staleAfterMs={PROVIDER_OBSERVATION_STALE_AFTER_MS}
                />
              ) : null}
            </div>
            <QuotaStatus
              account={live}
              providerId={providerId}
              retained={quotaRead.kind === 'observed' && quotaRead.retained}
            />
            {providerId === 'openai-codex' ? (
              <CodexSubscriptionControls
                account={live}
                client={client}
                disconnected={disconnected}
                providerId={providerId}
                onAccountSnapshot={publishAccount}
                onQuotaRefresh={() => quota.mutate()}
              />
            ) : null}
            {live.inferenceObservation?.accessRejected ? (
              <div className="flex min-w-0 w-full flex-col gap-1">
                <p className="text-wrap text-sm font-bold text-fg-strong">
                  Inference access rejected
                </p>
                <p className="text-wrap text-xs text-fg-muted">
                  Inference was rejected for the current credential. The login may still be
                  refreshable; use Sign in again to recover access.
                </p>
                <QuotaInstant
                  label="Inference rejection observed"
                  value={live.inferenceObservation.accessRejected.observedAt}
                />
              </div>
            ) : null}
            {live.inferenceObservation?.quotaExhausted ? (
              <div className="flex min-w-0 w-full flex-col gap-1">
                <p className="text-wrap text-sm font-bold text-fg-strong">
                  Inference quota exhausted
                </p>
                <p className="text-wrap text-xs text-fg-muted">
                  Inference reported quota exhaustion. Use Refresh quota to check the live quota
                  posture.
                </p>
                <QuotaInstant
                  label="Inference exhaustion observed"
                  value={live.inferenceObservation.quotaExhausted.observedAt}
                />
              </div>
            ) : null}
            {live.message ? (
              <p className="text-wrap text-xs text-fg-muted">{live.message}</p>
            ) : null}
            {live.status === 'pending' && live.verificationUrl && live.userCode ? (
              <p className="min-w-0 w-full text-wrap text-xs text-fg">
                Open{' '}
                <a
                  className="font-bold text-accent outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                  href={live.verificationUrl}
                  rel="noreferrer"
                  target="_blank"
                >
                  {live.verificationUrl}
                </a>{' '}
                and enter <code>{live.userCode}</code>
              </p>
            ) : null}
            {(quotaRead.kind === 'failed' || quotaRead.kind === 'denied') && !quota.isError ? (
              <InlineAlert
                message={dependencyMessage(quotaRead.error, 'account quota')}
                onRetry={() => void quotaRead.refetch()}
              />
            ) : null}
            {quota.isError ? (
              <InlineAlert
                message={dependencyMessage(quota.error, "Couldn't refresh quota.")}
                onRetry={refresh}
              />
            ) : null}
            {!(state && changes.forms.retryRead(state)) &&
            (status.kind === 'failed' || (status.kind === 'observed' && status.retained)) ? (
              <InlineAlert
                message={dependencyMessage(
                  status.kind === 'failed'
                    ? status.error
                    : status.kind === 'observed'
                      ? status.refreshError
                      : null,
                  "Couldn't refresh login status."
                )}
                onRetry={() => void status.refetch()}
              />
            ) : null}
            <div className="flex min-w-0 w-full flex-wrap gap-2">
              <Button size="sm" isDisabled={disconnected || quota.isPending} onPress={refresh}>
                Refresh quota
              </Button>
              {live.status === 'pending' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={busy || !live.interactionId}
                  onPress={() =>
                    live.interactionId &&
                    void changes.forms
                      .bind(
                        loginCancel,
                        { ...slot, interactionId: live.interactionId },
                        empty,
                        queryClient
                      )
                      .send?.()
                  }
                >
                  Cancel login
                </Button>
              ) : rejectedLogin ||
                live.status === 'logged_out' ||
                live.status === 'error' ||
                live.status === 'unavailable' ? (
                <Button
                  size="sm"
                  isDisabled={busy}
                  onPress={() =>
                    void changes.forms
                      .bind(loginStart, slot, empty, queryClient)
                      .send?.(undefined, {
                        signal: recipient(),
                        confirmed: (account) => {
                          if (queryClient.getQueryState(statusKey)?.dataUpdateCount === version)
                            setStarted({ account, version });
                        },
                      })
                  }
                >
                  {rejectedLogin ? 'Sign in again' : 'Start login'}
                </Button>
              ) : null}
            </div>
            {providerId === 'xai' ? (
              <details
                className="min-w-0 w-full border-t border-border pt-3"
                onToggle={(event) => {
                  setCostsOpen(event.currentTarget.open);
                }}
              >
                <summary className="cursor-pointer text-sm font-medium text-fg">
                  Balance and costs
                </summary>
                <div className="mt-3 flex min-w-0 w-full flex-col gap-2">
                  <BillingAmount label="Prepaid" cents={live.quotaBilling?.prepaidBalanceCents} />
                  <BillingAmount label="Extra spend" cents={live.quotaBilling?.onDemandUsedCents} />
                  <BillingAmount label="Spend cap" cents={live.quotaBilling?.onDemandCapCents} />
                  {autoTopup.isFetching ? (
                    <p className="text-xs text-fg-muted">Checking auto top-up…</p>
                  ) : null}
                  {autoTopupError ? (
                    <InlineAlert
                      message={
                        autoTopup.kind === 'denied'
                          ? dependencyMessage(autoTopup.error, 'auto top-up')
                          : 'Auto top-up query failed.'
                      }
                      onRetry={() => void autoTopup.refetch()}
                    />
                  ) : null}
                  {shownAutoTopup ? (
                    <>
                      <p className="text-xs text-fg">
                        Auto top-up{' '}
                        {rule?.enabled === true
                          ? 'enabled'
                          : rule?.enabled === false
                            ? 'disabled'
                            : 'not reported'}
                      </p>
                      {rule?.thresholdCents !== undefined ? (
                        <BillingAmount label="Top-up threshold" cents={rule.thresholdCents} />
                      ) : null}
                      {rule?.amountCents !== undefined ? (
                        <BillingAmount label="Top-up amount" cents={rule.amountCents} />
                      ) : null}
                      {rule?.monthlyCapCents !== undefined ? (
                        <BillingAmount label="Monthly top-up cap" cents={rule.monthlyCapCents} />
                      ) : null}
                      <ObservedState
                        observedAt={shownAutoTopup.observedAt}
                        retained={autoTopup.kind === 'observed' && autoTopup.retained}
                        staleAfterMs={PROVIDER_OBSERVATION_STALE_AFTER_MS}
                        label="Auto top-up checked"
                      />
                    </>
                  ) : null}
                </div>
              </details>
            ) : null}
            <details className="min-w-0 w-full border-t border-border pt-3">
              <summary className="cursor-pointer text-sm font-medium text-fg">
                Account settings
              </summary>
              <div className="mt-3 flex min-w-0 w-full flex-col gap-3">
                <p className="text-wrap text-xs text-fg-muted">
                  Slot {live.accountSlotId} · {live.boundProviderCount} provider bindings
                </p>
                {live.accountLabel ? (
                  <p className="text-wrap text-xs text-fg-muted">{live.accountLabel}</p>
                ) : null}
                {live.quotaSubscriptionActive !== null ? (
                  <p className="text-xs text-fg-muted">
                    Build subscription eligibility:{' '}
                    {live.quotaSubscriptionActive ? 'eligible' : 'not eligible'}
                  </p>
                ) : null}
                {live.quotaAccountObservedAt ? (
                  <QuotaInstant label="Account checked" value={live.quotaAccountObservedAt} />
                ) : null}
                <BlockedBy change={rename.by} />
                <DraftConflictNotice
                  form={rename}
                  label="Review account name"
                  currentText={live.displayName}
                  draftText={displayName}
                />
                <TextField
                  className="min-w-0 w-full"
                  label="Account display name"
                  value={displayName}
                  onChange={(name) => rename.edit({ displayName: name })}
                  isDisabled={busy}
                />
                <div className="flex min-w-0 w-full flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={busy || !rename.send || !displayName.trim()}
                    onPress={() =>
                      void rename.send?.(undefined, {
                        signal: recipient(),
                        confirmed: (next) => {
                          publishAccount(next);
                        },
                      })
                    }
                  >
                    Rename account
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={busy}
                    onPress={() =>
                      void changes.forms
                        .bind(logoutAccount, slot, empty, queryClient)
                        .send?.(undefined, {
                          signal: recipient(),
                          confirmed: (next) => {
                            queryClient.removeQueries({
                              queryKey: [
                                ...settingsKeys.aiInterface,
                                'auto-topup',
                                providerId,
                                account.accountSlotId,
                              ],
                              exact: true,
                            });
                            queryClient.removeQueries({ queryKey: quotaKey, exact: true });
                            publishAccount(next);
                          },
                        })
                    }
                  >
                    Log out
                  </Button>
                  <Button
                    size="sm"
                    variant="negative"
                    fillStyle="outline"
                    isDisabled={busy}
                    onPress={() => {
                      if (!window.confirm('Delete this account slot?')) return;
                      void changes.forms
                        .bind(
                          deleteAccount,
                          slot,
                          { values: {}, revision: live.readSet },
                          queryClient
                        )
                        .send?.();
                    }}
                  >
                    Remove account
                  </Button>
                </div>
              </div>
            </details>
          </>
        )}
      </section>
    </Card>
  );
}

/** Formats observed USD cents; absent amounts remain unknown, including a missing cap. */
function BillingAmount({ label, cents }: { label: string; cents: number | null | undefined }) {
  return (
    <p className="text-wrap text-xs text-fg">
      {label}{' '}
      {cents == null
        ? 'not reported'
        : new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(
            cents / 100
          )}
    </p>
  );
}

/** Labels Codex windows by exact reported duration, falling back to stable window ids. */
function subscriptionQuotaWindowLabel(window: ConnectedAppQuotaWindow): string {
  const seconds = window.limitWindowSeconds;
  if ((window.id === 'primary' || window.id === 'secondary') && seconds !== undefined) {
    if (seconds === 604_800) return 'Weekly';
    if (seconds % 86_400 === 0) return `${seconds / 86_400}-day`;
    if (seconds % 3_600 === 0) return `${seconds / 3_600}-hour`;
    if (seconds % 60 === 0) return `${seconds / 60}-minute`;
    return `${seconds}-second`;
  }
  switch (window.id) {
    case 'primary':
      return 'Primary';
    case 'secondary':
      return 'Secondary';
    case 'included':
      return 'Included';
    default:
      return window.id;
  }
}

/** Renders a browser-local instant, or an explicit unknown label when missing or invalid. */
function QuotaInstant({ label, value }: { label: string; value: string | null }) {
  const parsed = value ? Date.parse(value) : Number.NaN;
  if (!value || !Number.isFinite(parsed)) {
    return <p className="text-wrap text-xs text-fg-muted">{label} unknown</p>;
  }
  return (
    <p className="text-wrap text-xs text-fg-muted">
      {label}{' '}
      <time
        dateTime={value}
        title={`${new Date(value).toLocaleString(undefined, { timeZoneName: 'long' })} (${Intl.DateTimeFormat().resolvedOptions().timeZone}) · ${value}`}
      >
        {new Date(value).toLocaleString(undefined, { timeZoneName: 'short' })}
      </time>
    </p>
  );
}

/** Formats a quota percent without rounding positive tiny values to 0% or near-full values to 100%. */
function formatQuotaPercent(value: number): string {
  if (value > 0 && value < 0.01) {
    return '<0.01%';
  }
  if (value < 100 && value > 99.99) {
    return '>99.99%';
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value)}%`;
}

/** Renders one quota window with remaining as the prominent labeled meter. */
function QuotaWindow({ window }: { window: ConnectedAppQuotaWindow }) {
  const label = subscriptionQuotaWindowLabel(window);
  const remaining =
    window.remainingPercent === null ? null : formatQuotaPercent(window.remainingPercent);
  return (
    <li className="min-w-0 w-full text-wrap">
      {remaining !== null && window.remainingPercent !== null ? (
        <>
          <p className="text-sm font-bold text-fg-strong">
            {label} {remaining} remaining
          </p>
          <meter
            className="h-2 w-full min-w-0"
            min={0}
            max={100}
            value={window.remainingPercent}
            aria-label={`${label} remaining ${remaining}`}
          />
        </>
      ) : (
        <>
          <p className="text-sm font-bold text-fg-strong">{label}</p>
          {window.usedPercent === null ? (
            <p className="text-xs text-fg-muted">Provider did not report usage</p>
          ) : null}
        </>
      )}
      {remaining === null && window.usedPercent !== null ? (
        <p className="text-xs text-fg-muted">{formatQuotaPercent(window.usedPercent)} used</p>
      ) : null}
      {window.periodType ? (
        <p className="text-xs text-fg-muted">
          {window.periodType === 'weekly' ? 'Weekly' : 'Monthly'}
        </p>
      ) : null}
      {window.startsAt ? <QuotaInstant label="Period starts" value={window.startsAt} /> : null}
      <QuotaInstant label="Resets" value={window.resetsAt} />
    </li>
  );
}

/** Maps bounded Codex held reasons to operator-facing labels. */
function codexHeldReasonLabel(reason: ConnectedAppCodexHeldReason): string {
  switch (reason) {
    case 'spend_control_reached':
      return 'Spend control reached';
    case 'overage_limit_reached':
      return 'Overage limit reached';
    case 'rate_limit_reached':
      return 'Rate limit reached';
    case 'not_allowed':
      return 'Not allowed';
  }
}

/** Describes one manual Codex reset outcome without assuming success after unknown. */
function codexResetOutcomeLabel(outcome: ProviderSubscriptionResetResponse['outcome']): string {
  switch (outcome) {
    case 'reset':
      return 'Reset applied.';
    case 'nothing_to_reset':
      return 'Nothing to reset.';
    case 'no_credit':
      return 'No reset credit available.';
    case 'already_redeemed':
      return 'This reset was already redeemed.';
    case 'unknown':
      return 'Outcome unknown. Retry with the same request to learn the result.';
  }
}

/** Renders Codex-only quota extensions without treating missing values as zero. */
function CodexQuotaExtensions({
  account,
  updatedAt,
}: {
  account: ConnectedAppRow;
  updatedAt: string;
}) {
  const codex = account.quotaCodex;
  return (
    <div className="flex min-w-0 w-full flex-col gap-1 border-t border-border pt-2">
      <p className="text-wrap text-xs font-bold text-fg-strong">Codex credits and resets</p>
      <p className="text-wrap text-xs text-fg">
        Credits{' '}
        {codex.creditsHasCredits === null
          ? 'unknown'
          : codex.creditsHasCredits
            ? codex.creditsUnlimited === true
              ? 'available (unlimited)'
              : codex.creditsBalance !== null
                ? `balance ${codex.creditsBalance}`
                : 'available'
            : 'none reported'}
      </p>
      <p className="text-wrap text-xs text-fg">
        Banked resets{' '}
        {codex.resetAvailableCount === null ? 'unknown' : `${codex.resetAvailableCount} available`}
      </p>
      {codex.resetSoonestExpiresAt !== null ? (
        <QuotaInstant label="Soonest reset expires" value={codex.resetSoonestExpiresAt} />
      ) : codex.resetEntries !== null ? (
        <p className="text-wrap text-xs text-fg-muted">Soonest reset expires unknown</p>
      ) : null}
      {codex.resetEntries?.map((entry) => (
        <div key={entry.id} className="text-wrap text-xs text-fg-muted">
          <p>
            {entry.resetType} · {entry.id}
          </p>
          {entry.expiresAt === null ? (
            <p className="text-wrap text-xs text-fg-muted">No expiry</p>
          ) : (
            <QuotaInstant label="Expires" value={entry.expiresAt} />
          )}
        </div>
      ))}
      <p className="text-wrap text-xs text-fg">
        Held {codex.heldReason === null ? 'unknown' : codexHeldReasonLabel(codex.heldReason)}
      </p>
      <QuotaInstant label="Active until" value={codex.activeUntil} />
      <QuotaInstant label="Account updated" value={updatedAt} />
    </div>
  );
}

/** Codex reset and auto-use settings bound to deployment-admin mutations. */
function CodexSubscriptionControls({
  account,
  client,
  disconnected,
  providerId,
  onAccountSnapshot,
  onQuotaRefresh,
}: {
  account: ConnectedAppRow;
  client: CoreClient;
  disconnected: boolean;
  providerId: 'openai-codex';
  onAccountSnapshot: (next: ProviderSubscriptionAccount) => void;
  onQuotaRefresh: () => void;
}) {
  const queryClient = useQueryClient();
  const [resetOutcome, setResetOutcome] = useState<ProviderSubscriptionResetResponse | null>(null);
  const settings = effectiveCodexSubscriptionSettings(account);
  const changes = useSentChanges(client);
  const key = subscriptionKey(providerId, account.accountSlotId);
  const slot = {
    subscriptionProviderId: providerId,
    accountSlotId: account.accountSlotId,
    name: account.displayName,
  };
  const recipient = useRecipient(key);
  const reset = changes.forms.bind(resetAccount, slot, { values: {}, revision: null }, queryClient);
  useChangeResult(changes, reset.key, 'provider-subscription.account-use-reset', (_, result) => {
    if (result) setResetOutcome(result);
    onQuotaRefresh();
  });
  const busy = disconnected || reset.locked;
  function toggle(field: keyof CodexSubscriptionSettings, label: string) {
    const target = { ...slot, field };
    const current = { values: { selected: settings[field] === true }, revision: account.readSet };
    const form = changes.forms.bind(codexChange, target, current, queryClient);
    function update(selected: boolean) {
      if (!form.send) return;
      form.edit({ selected });
      void changes.forms.bind(codexChange, target, current, queryClient).send?.(undefined, {
        signal: recipient(),
        confirmed: (next) => {
          onAccountSnapshot(next);
        },
      });
    }
    return (
      <>
        <DraftConflictNotice
          form={form}
          label={`Review ${label}`}
          currentText={current.values.selected ? 'On' : 'Off'}
          draftText={form.values.selected ? 'On' : 'Off'}
        />
        <Switch isSelected={form.values.selected} isDisabled={busy || !form.send} onChange={update}>
          {label}
        </Switch>
        {form.dirty && form.send && !busy ? (
          <Button size="sm" onPress={() => update(form.values.selected)}>
            Save {label}
          </Button>
        ) : null}
      </>
    );
  }
  return (
    <div
      data-held={busy}
      className="flex min-w-0 w-full flex-col gap-3 border-t border-border pt-3"
    >
      <p className="text-wrap text-sm font-bold text-fg-strong">Codex reset and auto-use</p>
      {toggle('codexAutoUseWeeklyReset', 'Auto-use weekly reset')}
      {toggle('codexAutoUseExpiringReset', 'Auto-use expiring reset')}
      {toggle('codexUseCredits', 'Use credits')}
      <div className="flex min-w-0 w-full flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          isDisabled={busy}
          onPress={() => {
            setResetOutcome(null);
            void reset.send?.();
          }}
        >
          Use reset
        </Button>
      </div>
      {resetOutcome ? (
        <p className="text-wrap text-xs text-fg-muted" role="status">
          {codexResetOutcomeLabel(resetOutcome.outcome)}
        </p>
      ) : null}
    </div>
  );
}

/** Renders the bounded quota posture for one provider-subscription account. */
function QuotaStatus({
  account,
  providerId,
  retained = false,
}: {
  account: ConnectedAppRow;
  providerId: SubscriptionProviderId;
  retained?: boolean;
}) {
  if (account.quotaAvailability === null) {
    return <p className="text-wrap text-xs text-fg-muted">Quota query failed</p>;
  }
  const lastChecked = (
    <ObservedState
      observedAt={account.quotaObservedAt}
      retained={retained}
      staleAfterMs={PROVIDER_OBSERVATION_STALE_AFTER_MS}
      label="Last checked"
    />
  );
  if (account.quotaAvailability === 'authentication_required') {
    return (
      <div className="flex min-w-0 w-full flex-col gap-1">
        <p className="text-wrap text-xs text-fg-muted">
          Saved access was rejected; the login may still be refreshable.
        </p>
        {lastChecked}
      </div>
    );
  }
  if (account.quotaAvailability === 'temporarily_unavailable') {
    return (
      <div className="flex min-w-0 w-full flex-col gap-1">
        <p className="text-wrap text-xs text-fg-muted">Quota query failed</p>
        {account.quotaRetryAfter ? (
          <QuotaInstant label="Retry after" value={account.quotaRetryAfter} />
        ) : null}
        {lastChecked}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 w-full flex-col gap-1">
      {account.quotaWindows.length === 0 ? (
        <p className="text-wrap text-xs text-fg-muted">Provider did not report usage</p>
      ) : (
        <ul className="flex min-w-0 w-full flex-col gap-2">
          {account.quotaWindows.map((window) => (
            <QuotaWindow key={window.id} window={window} />
          ))}
        </ul>
      )}
      {lastChecked}
      {providerId === 'openai-codex' ? (
        <CodexQuotaExtensions account={account} updatedAt={account.updatedAt} />
      ) : null}
    </div>
  );
}

/** Composes each active profile with its exact account slot; unbound retained slots stay separately reachable. */
function ProviderProfiles({
  client,
  disconnected,
  profiles,
  diagnostics,
  accounts,
  gateway,
  diagnosticsRetained,
  onProfilesChanged,
  onAccountsChanged,
  onAccessDenied,
}: {
  client: CoreClient;
  disconnected: boolean;
  profiles: ProviderRegistryEntry[];
  diagnostics: ProviderDiagnostic[];
  accounts: ConnectedAppProviderRow[];
  gateway: GatewayDiagnostics | null;
  diagnosticsRetained: boolean;
  onProfilesChanged: () => void;
  onAccountsChanged: () => void;
  onAccessDenied: (providerId: SubscriptionProviderId, slot: string) => void;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-labelledby="gateway-providers">
      <h2 id="gateway-providers" className="text-lg font-heading text-fg-strong">
        Providers
      </h2>
      <p className="text-sm text-fg-muted">
        Active server state. Changes take effect according to the reported activation horizon.
      </p>
      {profiles.length === 0 ? (
        <EmptyState
          icon="connect"
          title="No Providers connected"
          hint="Add a Provider or edit authored configuration."
        />
      ) : (
        profiles.map((profile) => {
          const pair = profile.subscriptionAccount;
          const account = accounts
            .find((provider) => provider.subscriptionProviderId === pair?.subscriptionProviderId)
            ?.accounts.find((slot) => slot.accountSlotId === pair?.accountSlotId);
          const affected = usedByLabels(gateway, profile.id);
          return pair && account ? (
            <AccountControls
              key={profile.id}
              profile={profile}
              affected={affected}
              account={account}
              providerId={pair.subscriptionProviderId}
              client={client}
              disconnected={disconnected}
              onAccountsChanged={onAccountsChanged}
              onAccessDenied={onAccessDenied}
              diagnosticsRetained={diagnosticsRetained}
            />
          ) : pair ? (
            <Card key={profile.id}>
              <section aria-label={profile.displayName} className="flex flex-col gap-3">
                <ProviderHeader profile={profile} retained={diagnosticsRetained} />
                <p className="text-xs text-fg-muted">
                  Account slot {pair.subscriptionProviderId} / {pair.accountSlotId} is missing or
                  unavailable.
                </p>
                <Button variant="secondary" onPress={onAccountsChanged}>
                  Retry account slots
                </Button>
                <p className="text-sm text-fg">Used by: {affected.join(', ') || 'None'}</p>
                <ProfileRemoval
                  client={client}
                  profile={profile}
                  disconnected={disconnected}
                  onChanged={onProfilesChanged}
                />
              </section>
            </Card>
          ) : (
            <KeyProviderCard
              key={profile.id}
              client={client}
              profile={profile}
              affected={affected}
              disconnected={disconnected}
              onChanged={onProfilesChanged}
              retained={diagnosticsRetained}
            />
          );
        })
      )}
      {diagnostics.length > 0 ? (
        <Card aria-label="Provider diagnostics" className="flex flex-col gap-2">
          <h3 className="text-sm font-bold text-fg-strong">Provider diagnostics</h3>
          {diagnostics.map((diagnostic) => (
            <p
              key={`${diagnostic.source}:${diagnostic.profileId}:${diagnostic.code}`}
              className="text-xs text-fg-muted"
            >
              {diagnostic.status} · {diagnostic.code} · {diagnostic.message}
            </p>
          ))}
        </Card>
      ) : null}
    </section>
  );
}

/** Labels typed denial without displaying private error payloads; every caller supplies its own retry. */
export function dependencyMessage(error: unknown, dependency: string): string {
  const failure = operationFailure(error);
  if (failure.kind === 'refused' && failure.reason) return failure.reason;
  return isAdminDenied(error)
    ? `Access denied: ${dependency}. Retry with deployment-admin authority.`
    : dependency.startsWith("Couldn't")
      ? dependency
      : `Couldn't load ${dependency}.`;
}

class PresetReplacementRequiredError extends Error {
  readonly modelId: string;
  readonly gatewayRevisionId: string | null;
  constructor(modelId: string, gatewayRevisionId: string | null) {
    super(
      `Model setup "${modelId}" uses a preset${gatewayRevisionId ? ` (Gateway revision ${gatewayRevisionId})` : ''}. Edit its preset in Model routes instead, or explicitly choose to replace the preset below.`
    );
    this.modelId = modelId;
    this.gatewayRevisionId = gatewayRevisionId;
  }
}

class UnsupportedRoutesShapeError extends Error {
  constructor(modelId: string) {
    super(
      `Model setup "${modelId}" has an unsupported routes configuration. Edit it directly in Configuration.`
    );
  }
}

function buildBundledGatewayPlan(
  gatewaySource: ConfigSource,
  providerId: string,
  selectedDefault: string,
  bundledModelId: string,
  routeDisplayName: string
):
  | { readonly kind: 'ready'; readonly text: string }
  | { readonly kind: 'preset-confirmation-needed'; readonly replacementText: string }
  | { readonly kind: 'unsupported-routes-shape' } {
  const gatewayBase =
    gatewaySource.exists && gatewaySource.document
      ? gatewaySource.document
      : {
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: [],
        };
  const existingModels = Array.isArray(gatewayBase.logicalModels)
    ? [...(gatewayBase.logicalModels as Record<string, unknown>[])]
    : [];
  const newRoute = {
    id: `${providerId}-${selectedDefault}`.replace(/[^A-Za-z0-9._-]/g, '-'),
    providerProfileId: providerId,
    providerModel: selectedDefault,
  };
  const matchIndex = existingModels.findIndex((item) => item.id === bundledModelId);
  if (matchIndex >= 0) {
    const target = existingModels[matchIndex]!;
    if (target.routes === 'preset') {
      const replacementModels = [...existingModels];
      replacementModels[matchIndex] = { ...target, routes: [newRoute] };
      return {
        kind: 'preset-confirmation-needed',
        replacementText: formatConfigDocument({
          ...gatewayBase,
          logicalModels: replacementModels,
        }),
      };
    }
    if (Array.isArray(target.routes)) {
      existingModels[matchIndex] = { ...target, routes: [...target.routes, newRoute] };
      return {
        kind: 'ready',
        text: formatConfigDocument({ ...gatewayBase, logicalModels: existingModels }),
      };
    }
    return { kind: 'unsupported-routes-shape' };
  }
  existingModels.push({
    id: bundledModelId,
    displayName: routeDisplayName || bundledModelId,
    contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
    routes: [newRoute],
  });
  return {
    kind: 'ready',
    text: formatConfigDocument({ ...gatewayBase, logicalModels: existingModels }),
  };
}

function describeReviewedHead(
  sources: readonly ConfigSource[],
  providerId: string,
  bundledModelId: string
): { readonly summary: string; readonly blocked: boolean } {
  const providerSource =
    sources.find(
      (source) => source.key.kind === 'provider' && source.key.instanceId === providerId
    ) ?? sources.find((source) => source.key.kind === 'provider');
  const parts: string[] = [];
  let blocked = false;
  if (providerSource) {
    const reviewedProviderId = providerSource.key.instanceId;
    const sameTargetId = reviewedProviderId === providerId;
    if (providerSource.exists) {
      if (sameTargetId) blocked = true;
      parts.push(
        `Provider "${reviewedProviderId}" already exists at revision ${providerSource.currentRevisionId}. Choose a different provider id.`
      );
    } else {
      parts.push(
        `Provider "${reviewedProviderId}" is not active${providerSource.currentRevisionId ? ` (removed at revision ${providerSource.currentRevisionId})` : ''}.`
      );
    }
  }
  if (bundledModelId) {
    const gatewaySource = sources.find((source) => source.key.kind === 'gateway');
    if (gatewaySource) {
      const modelsList = Array.isArray(gatewaySource.document?.logicalModels)
        ? (gatewaySource.document.logicalModels as Record<string, unknown>[])
        : [];
      const existingModel = modelsList.find((item) => item.id === bundledModelId);
      if (!existingModel) {
        parts.push(
          `Gateway revision ${gatewaySource.currentRevisionId ?? 'absent'}: model setup "${bundledModelId}" is not present. Submitting now would create it.`
        );
      } else if (existingModel.routes === 'preset') {
        parts.push(
          `Gateway revision ${gatewaySource.currentRevisionId ?? 'absent'}: model setup "${bundledModelId}" uses a preset.`
        );
      } else {
        parts.push(
          `Gateway revision ${gatewaySource.currentRevisionId ?? 'absent'}: model setup "${bundledModelId}" has explicit routes.`
        );
      }
    }
  }
  return { summary: parts.join(' '), blocked };
}

/** Creates one Provider v2 standing configuration (optionally bundled with a Gateway model route). */
function ProviderProfileForm({
  client,
  disconnected,
  accounts,
  visible,
  onCreated,
}: {
  client: CoreClient;
  disconnected: boolean;
  accounts: ConnectedAppProviderRow[];
  visible: boolean;
  onCreated: () => void;
}) {
  const changes = useSentChanges(client);
  const vaultCandidate = useRef<{ providerId: string; referenceId: string } | null>(null);
  const [initialApiKey, setInitialApiKey] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [reviewingHead, setReviewingHead] = useState(false);
  const [localError, setLocalError] = useState<Error | null>(null);
  const cache = useQueryClient();
  const initial = {
    creating: '',
    displayName: '',
    kind: 'custom' as (typeof PROVIDER_KINDS)[number],
    vendor: '',
    baseUrl: '',
    models: '',
    defaultModel: '',
    oauthAccountKey: null as string | null,
    routeModelId: '',
    routeDisplayName: '',
    replacePresetConfirmed: false,
  };
  const hasInitialKey = (kind: typeof initial.kind) =>
    kind === 'direct' || kind === 'llm-gateway' || kind === 'custom';
  type Preset = { modelId: string; gatewayRevisionId: string | null };
  type Target = { write?: ConfigWrite; preset?: Preset };
  const [review, setReview] = useState<
    | 'required'
    | {
        sources: readonly ConfigSource[];
        preset?: Preset;
      }
  >();
  const scope = {
    dependsOn: {
      oauthAccountKey: ['kind'],
      vendor: ['kind'],
      baseUrl: ['kind'],
      routeModelId: ['kind'],
      routeDisplayName: ['routeModelId', 'kind'],
      replacePresetConfirmed: ['routeModelId', 'kind'],
    } as const,
    id: 'provider.create',
    creates: true as const,
    identity: () => [],
    editableTarget: true,
    home: () => 'gateway',
    // These fields describe a new profile. The checked absence and route read set
    // guard its publication, and a conflict requires a fresh review of both.
    labels: {
      creating: 'Provider',
      displayName: 'Name',
      kind: 'Kind',
      vendor: 'Vendor',
      baseUrl: 'Address',
      models: 'Models',
      defaultModel: 'Default model',
      oauthAccountKey: 'Account',
      routeModelId: 'Route',
      routeDisplayName: 'Route name',
      replacePresetConfirmed: 'Replace preset',
    },
    words: (t: Target, v: typeof initial) =>
      `the provider ${v.displayName.trim()} was created` +
      (t.preset ? ` and the preset routes for ${t.preset.modelId} were replaced` : ''),
    context: (t: Target) => ({ keys: t.write?.entries.map((e) => e.key), preset: t.preset }),
    things: (_: Target, v: typeof initial) => [
      [configKeyId(serverConfigKey('provider', v.creating.trim()))],
      ...(v.routeModelId.trim() && !hasInitialKey(v.kind)
        ? [[configKeyId(serverConfigKey('gateway'))]]
        : []),
    ],
    refresh: async () => {},
  };
  const create = defineForm<Target, typeof initial, null>()({
    ...scope,
    operation: 'config.apply',
    input: (t, _v, _b, _id, _preview, validate) =>
      prepareDocument(t.write!.entries[0]!, t.write!.reason, validate),
  });
  const bundle = defineForm<Target, typeof initial, null>()({
    ...scope,
    operation: 'config.bundle-apply',
    input: (t, _v, _b, _id, preview) => prepareBundle(t.write!, preview),
  });
  const base = { values: initial, revision: null };
  const draft = changes.forms.bind(create, {}, base, cache);
  const id = draft.values.creating;
  const providerId = id.trim();
  const providerKey = serverConfigKey('provider', providerId);
  const recipient = useRecipient(draft.key);
  const changeState = draft.state;

  const {
    displayName,
    kind,
    vendor,
    baseUrl,
    models,
    defaultModel,
    oauthAccountKey,
    routeModelId,
    routeDisplayName,
    replacePresetConfirmed,
  } = draft.values;
  const conflict = changeState?.phase === 'refused' && changeState.status === 409;
  const headReviewPending = conflict || review === 'required';
  const reviewed = review && review !== 'required' ? review.sources : undefined;
  const presetPrompt = review && review !== 'required' ? review.preset : undefined;
  // The sent choice explains a held save. Only a live review can authorize a new one.
  const shownPreset = held(changeState)
    ? (changeState?.context as Pick<Target, 'preset'> | undefined)?.preset
    : presetPrompt;
  function edit(patch: Partial<typeof initial>) {
    setLocalError(null);
    setActivation(undefined);
    const renamed = patch.creating !== undefined && patch.creating.trim() !== providerId;
    const newTarget =
      renamed ||
      (patch.kind !== undefined && hasInitialKey(patch.kind) !== hasInitialKey(kind)) ||
      (patch.routeModelId !== undefined && patch.routeModelId.trim() !== routeModelId.trim());
    if (renamed) {
      vaultCandidate.current = null;
      setInitialApiKey('');
    }
    setReview(
      headReviewPending ? 'required' : newTarget || !reviewed ? undefined : { sources: reviewed }
    );
    draft.edit({ ...patch, replacePresetConfirmed: false });
  }
  const [activation, setActivation] = useState<
    ConfigApplyResult | ConfigBundleApplyResult['results'][number]
  >();

  const providerIdValid = ProviderApiKeyProfileIdSchema.safeParse(id.trim()).success;
  const needsInitialKey = hasInitialKey(kind);
  const oauthSlots = accounts.flatMap((provider) =>
    provider.accounts.map((account) => ({
      id: `${provider.subscriptionProviderId}:${account.accountSlotId}`,
      label: `${provider.displayName} · ${account.accountSlotId}`,
      subscriptionProviderId: provider.subscriptionProviderId,
      accountSlotId: account.accountSlotId,
    }))
  );

  function buildProviderDocument(providerId: string): Record<string, unknown> {
    const modelList = models
      .split(/[,\n]/)
      .map((model) => model.trim())
      .filter(Boolean);
    const selectedDefault = defaultModel.trim();
    let credentialSource:
      | { kind: 'none' }
      | { kind: 'vault-key'; secretRef: string }
      | {
          kind: 'subscription';
          subscriptionProviderId: SubscriptionProviderId;
          accountSlotId: string;
        };
    const profile: Record<string, unknown> = {
      schemaVersion: 2,
      id: providerId,
      displayName: displayName.trim(),
      kind,
      models: modelList,
      defaultModel: selectedDefault,
    };
    if (kind === 'oauth') {
      const selected = oauthSlots.find((slot) => slot.id === oauthAccountKey);
      if (!selected) {
        throw new Error('Select an existing subscription account slot.');
      }
      profile.vendor = OAUTH_VENDORS[selected.subscriptionProviderId];
      credentialSource = {
        kind: 'subscription',
        subscriptionProviderId: selected.subscriptionProviderId,
        accountSlotId: selected.accountSlotId,
      };
    } else {
      if (vendor.trim()) profile.vendor = vendor.trim();
      if (baseUrl.trim()) profile.baseUrl = baseUrl.trim();
      if (needsInitialKey) {
        if (vaultCandidate.current?.providerId !== providerId)
          vaultCandidate.current = { providerId, referenceId: allocateEntityId('vault') };
        credentialSource = {
          kind: 'vault-key',
          secretRef: `vault://${vaultCandidate.current.referenceId}`,
        };
      } else {
        credentialSource = { kind: 'none' };
      }
    }
    profile.credentialSource = credentialSource;
    return profile;
  }

  function created() {
    vaultCandidate.current = null;
    setReview(undefined);
    setInitialApiKey('');
    setLocalError(null);
    onCreated();
  }
  useChangeResult(changes, draft.key, 'config.apply', created);
  useChangeResult(changes, draft.key, 'config.bundle-apply', created);

  const isRefused = changeState?.phase === 'refused';
  const isUnknown = changeState?.phase === 'unknown' || changeState?.phase === 'checking';
  const bundledModelId = needsInitialKey ? '' : routeModelId.trim();
  const gatewayKey = serverConfigKey('gateway');
  const neededKeys = bundledModelId ? [providerKey, gatewayKey] : [providerKey];
  const reviewedHeadInfo = reviewed
    ? describeReviewedHead(reviewed, providerId, bundledModelId)
    : null;
  const formBusy = preparing || reviewingHead || disconnected || draft.locked;
  async function reviewRefusedHead() {
    setReviewingHead(true);
    try {
      const sources = await readConfigSources(client, neededKeys);
      if (recipient().aborted) return;
      setReview({ sources });
      draft.edit({ replacePresetConfirmed: false });
    } catch {
      setLocalError(new Error());
    } finally {
      setReviewingHead(false);
    }
  }
  async function submitCreate() {
    if (formBusy || isUnknown || headReviewPending || !providerIdValid) return;
    const material = needsInitialKey ? initialApiKey.trim() : undefined;
    if (needsInitialKey && !material) return;
    setInitialApiKey('');
    setPreparing(true);
    setLocalError(null);
    try {
      const sources = reviewed ?? (await readConfigSources(client, neededKeys));
      if (recipient().aborted) return;
      const provider = sources[0]!;
      if (provider.exists) {
        setReview({ sources });
        return;
      }
      const profile = {
        key: providerKey,
        remove: false,
        text: formatConfigDocument(buildProviderDocument(providerId)),
        source: provider,
      };
      let write: ConfigWrite = {
        entries: [profile],
        reason: `Create provider profile ${providerId}`,
      };
      let preset: Preset | undefined;
      if (bundledModelId) {
        const gateway = sources[1]!;
        if (gateway.targetGeneration !== provider.targetGeneration) throw new Error();
        const plan = buildBundledGatewayPlan(
          gateway,
          providerId,
          defaultModel.trim(),
          bundledModelId,
          routeDisplayName.trim()
        );
        if (plan.kind === 'unsupported-routes-shape')
          throw new UnsupportedRoutesShapeError(bundledModelId);
        write = {
          entries: [
            profile,
            {
              key: gatewayKey,
              remove: false,
              text: plan.kind === 'preset-confirmation-needed' ? plan.replacementText : plan.text,
              source: gateway,
            },
          ],
          reason: `Create provider ${providerId} with model route ${bundledModelId}`,
        };
        if (plan.kind === 'preset-confirmation-needed') {
          preset = { modelId: bundledModelId, gatewayRevisionId: gateway.currentRevisionId };
          if (!presetPrompt || !replacePresetConfirmed) {
            setReview({ sources, preset });
            draft.edit({ replacePresetConfirmed: false });
            return;
          }
        }
      }
      if (!draft.send) return;
      setReview({ sources, preset });
      const press = { write, preset };
      const signal = recipient();
      if (write.entries.length === 1) {
        await changes.forms
          .bind(create, press, base, cache)
          .send?.(material, { signal, confirmed: setActivation });
      } else {
        await changes.forms
          .bind(bundle, press, base, cache)
          .send?.(undefined, { signal, confirmed: (result) => setActivation(result.results[0]) });
      }
    } catch (error) {
      setLocalError(error instanceof UnsupportedRoutesShapeError ? error : new Error());
    } finally {
      setPreparing(false);
    }
  }
  const disclosure = useRef<HTMLDetailsElement>(null);
  const reveal =
    draft.dirty ||
    isRefused ||
    isUnknown ||
    !!localError ||
    headReviewPending ||
    !!reviewed ||
    !!activation;
  useEffect(() => {
    if (visible && reveal && disclosure.current) disclosure.current.open = true;
  }, [reveal, visible]);
  const denied = isRefused && (changeState.status === 401 || changeState.status === 403);
  if (!visible)
    return denied ? (
      <InlineAlert message="Access denied. The Provider profile was not created." />
    ) : null;
  const form = (
    <Card className="flex flex-col gap-3" aria-label="New provider profile">
      <h3 className="text-sm font-bold text-fg-strong">New provider profile</h3>
      <TextField
        label="Provider id"
        value={id}
        onChange={(creating) => edit({ creating })}
        isDisabled={formBusy}
        isInvalid={id.length > 0 && !providerIdValid}
        description="Use 1–119 letters, numbers, underscores, or hyphens; secret-shaped prefixes are not allowed."
      />
      <TextField
        label="Provider display name"
        value={displayName}
        onChange={(value) => {
          edit({ displayName: value });
        }}
        isDisabled={formBusy}
      />
      <Picker
        label="Provider kind"
        items={PROVIDER_KINDS.map((item) => ({ id: item, label: item }))}
        selectedKey={kind}
        onSelectionChange={(key) => {
          if (
            typeof key === 'string' &&
            PROVIDER_KINDS.includes(key as (typeof PROVIDER_KINDS)[number])
          ) {
            const nextKind = key as (typeof PROVIDER_KINDS)[number];
            edit({ kind: nextKind });
            setInitialApiKey('');
          }
        }}
        isDisabled={formBusy}
      />
      {kind === 'oauth' ? (
        <Picker
          label="Subscription account"
          items={oauthSlots.map((slot) => ({ id: slot.id, label: slot.label }))}
          selectedKey={oauthAccountKey}
          onSelectionChange={(key) => {
            if (typeof key === 'string') {
              edit({ oauthAccountKey: key });
            }
          }}
          isDisabled={formBusy || oauthSlots.length === 0}
        />
      ) : (
        <>
          <TextField
            label="Vendor"
            value={vendor}
            onChange={(value) => {
              edit({ vendor: value });
            }}
            isDisabled={formBusy}
          />
          <TextField
            label="Base URL"
            value={baseUrl}
            onChange={(value) => {
              edit({ baseUrl: value });
            }}
            isDisabled={formBusy}
          />
        </>
      )}
      <TextField
        label="Provider models"
        value={models}
        onChange={(value) => {
          edit({ models: value });
        }}
        isDisabled={formBusy}
      />
      <TextField
        label="Default model"
        value={defaultModel}
        onChange={(value) => {
          edit({ defaultModel: value });
        }}
        isDisabled={formBusy}
      />
      {needsInitialKey ? (
        <TextField
          label="Initial API key"
          type="password"
          autoComplete="off"
          value={initialApiKey}
          onChange={setInitialApiKey}
          isDisabled={formBusy}
          description="Stored in Vault with the provider in one save; never written into configuration text."
        />
      ) : null}
      {!needsInitialKey ? (
        <>
          <TextField
            label="Add to model setup id (optional)"
            value={routeModelId}
            onChange={(value) => {
              edit({ routeModelId: value });
            }}
            isDisabled={formBusy}
            description="When set, saves this provider and its model route together in one change."
          />
          {routeModelId.trim() ? (
            <TextField
              label="Model setup display name (optional)"
              value={routeDisplayName}
              onChange={(value) => {
                edit({ routeDisplayName: value });
              }}
              isDisabled={formBusy}
            />
          ) : null}
          {shownPreset && !headReviewPending ? (
            <>
              <InlineAlert
                variant="notice"
                message={
                  new PresetReplacementRequiredError(
                    shownPreset.modelId,
                    shownPreset.gatewayRevisionId
                  ).message
                }
              />
              <Switch
                isSelected={replacePresetConfirmed}
                onChange={(value) => draft.edit({ replacePresetConfirmed: value })}
                isDisabled={formBusy}
              >
                Replace preset routes for {shownPreset.modelId} with this single provider
              </Switch>
            </>
          ) : null}
        </>
      ) : null}

      {localError ? (
        <InlineAlert
          message={
            localError instanceof UnsupportedRoutesShapeError
              ? localError.message
              : "Couldn't create that provider profile."
          }
        />
      ) : null}
      <BlockedBy change={draft.by} />
      {reviewedHeadInfo ? <p>Current state reviewed. {reviewedHeadInfo.summary}</p> : null}
      {isRefused || headReviewPending ? (
        <InlineAlert
          message={
            denied
              ? 'Access denied. The Provider profile was not created.'
              : headReviewPending
                ? 'Settings changed before this save finished. Review the current state before submitting again.'
                : (changeState?.reason ?? "Couldn't create that provider profile.")
          }
        />
      ) : null}
      {headReviewPending ? (
        <Button
          size="sm"
          variant="secondary"
          isDisabled={formBusy}
          onPress={() => void reviewRefusedHead()}
        >
          Review current state
        </Button>
      ) : null}
      {activation && !id.trim() ? (
        <>
          <p role="status">Provider saved · revision {activation.revisionId}.</p>
          <ActivationNotices horizons={activation.horizons} warnings={activation.warnings} />
        </>
      ) : null}
      <div className="flex justify-end">
        <Button
          size="sm"
          isDisabled={
            formBusy ||
            !draft.send ||
            isUnknown ||
            headReviewPending ||
            Boolean(reviewedHeadInfo?.blocked) ||
            (!!presetPrompt && !replacePresetConfirmed) ||
            !providerIdValid ||
            !displayName.trim() ||
            !models.trim() ||
            !defaultModel.trim() ||
            (needsInitialKey && !initialApiKey.trim()) ||
            (kind === 'oauth' && !oauthAccountKey)
          }
          onPress={() => void submitCreate()}
        >
          Create provider profile
        </Button>
      </div>
    </Card>
  );
  return (
    <details ref={disclosure}>
      <summary className="cursor-pointer text-sm text-fg">Add a Provider profile manually</summary>
      {form}
    </details>
  );
}

/** Keeps quota cache identity exact before any card consumes the typed observation. */
async function readAccountQuota(
  client: CoreClient,
  providerId: SubscriptionProviderId,
  slot: string
) {
  const result = await client.operations['provider-subscription.account-quota']({
    subscriptionProviderId: providerId,
    accountSlotId: slot,
  });
  if (result.subscriptionProviderId !== providerId || result.accountSlotId !== slot)
    throw new Error('Provider subscription projection failed.');
  return result;
}
