import {
  type CodexSubscriptionSettings,
  ProviderApiKeyProfileIdSchema,
  type ProviderSubscriptionResetResponse,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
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
  type ConfigExtensionWarning,
  type ConfigFieldHorizon,
  type ConfigSource,
  commitReviewedWrite,
  formatConfigDocument,
  type InspectedWriteResult,
  inspectSubmittedWrite,
  isConfigConflictError,
  isConfigUnknownOutcome,
  type ReviewedConfigWrite,
  readConfigSources,
  serverConfigKey,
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
  externalErasureMessage,
  GatewayActivation,
  GatewayConfiguration,
  GuidedSubscriptionSetup,
  KeyProviderCard,
  LocalSmallLlmCard,
  LocalSpeechCard,
  ProfileRemoval,
  ProviderHeader,
  type ProviderRemovalNotice,
  ProviderWriteFeedback,
  type ProviderWriteRefusal,
  usedByLabels,
} from './GatewayConfiguration';
import { projectSafeValue, providerSubscriptionAccountStatusLabel } from './secret-safe';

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
  const [refusals, setRefusals] = useState<ProviderWriteRefusal[]>([]);
  const [removalNotices, setRemovalNotices] = useState<ProviderRemovalNotice[]>([]);
  function setRefusal(providerId: string, message: ProviderWriteRefusal['message'] | null) {
    setRefusals((current) => {
      const others = current.filter((row) => row.providerId !== providerId);
      if (message) return [...others, { providerId, message }];
      return others.length === current.length ? current : others;
    });
  }
  function recordRemoval(notice: ProviderRemovalNotice) {
    setRemovalNotices((current) => [
      ...current.filter((row) => row.providerId !== notice.providerId),
      notice,
    ]);
  }
  function dismissRemoval(providerId: string) {
    setRemovalNotices((current) => current.filter((row) => row.providerId !== providerId));
  }
  const registry = diagnostics?.providers.registry;
  return (
    <ProviderWriteFeedback.Provider value={{ refusals, setRefusal, recordRemoval }}>
      {refusals.map((row) =>
        registry?.some((profile) => profile.id === row.providerId) ? null : (
          <InlineAlert key={row.providerId} message={row.message} />
        )
      )}
      {removalNotices.map((notice) => {
        const erasure = notice.externalErasure
          ? externalErasureMessage(notice.externalErasure)
          : null;
        return (
          <Card key={notice.providerId} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <p role="status" className="text-xs text-fg-muted">
                  Provider removed ({notice.displayName}) · revision {notice.revisionId}.
                </p>
                <ActivationNotices horizons={notice.horizons} warnings={notice.warnings} />
              </div>
              <Button
                variant="secondary"
                size="sm"
                onPress={() => dismissRemoval(notice.providerId)}
              >
                Dismiss
              </Button>
            </div>
            {erasure?.variant === 'notice' ? (
              <InlineAlert variant="notice" message={erasure.text} />
            ) : erasure ? (
              <p role="status" className="text-xs text-fg-muted">
                {erasure.text}
              </p>
            ) : null}
          </Card>
        );
      })}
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
  const [slotId, setSlotId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const headingId = `provider-${provider.subscriptionProviderId}`;
  const create = useMutation({
    mutationFn: () =>
      client.operations['provider-subscription.account-create']({
        subscriptionProviderId: provider.subscriptionProviderId,
        accountSlotId: slotId.trim(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      }),
    onSuccess: () => {
      setSlotId('');
      setDisplayName('');
      onAccountsChanged();
    },
  });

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
      <details className="min-w-0 w-full">
        <summary className="cursor-pointer text-sm font-medium text-fg">Add account slot</summary>
        <div className="mt-3 flex min-w-0 w-full flex-col gap-3">
          <TextField
            className="min-w-0 w-full"
            label="Account slot id"
            value={slotId}
            onChange={setSlotId}
            isDisabled={disconnected || create.isPending}
          />
          <TextField
            className="min-w-0 w-full"
            label="Display name"
            value={displayName}
            onChange={setDisplayName}
            isDisabled={disconnected || create.isPending}
          />
          {create.isError ? (
            <InlineAlert
              message={dependencyMessage(create.error, "Couldn't create that account slot.")}
              onRetry={() => create.mutate()}
            />
          ) : null}
          <div className="flex min-w-0 w-full flex-wrap justify-end gap-2">
            <Button
              size="sm"
              isDisabled={disconnected || create.isPending || !slotId.trim()}
              onPress={() => create.mutate()}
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
  const [displayName, setDisplayName] = useState(account.displayName);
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
  const statusData = status.kind === 'observed' ? status.data : undefined;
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
    if (previousStatus.current === 'pending' && live.status !== 'pending') onAccountsChanged();
    previousStatus.current = live.status;
  }, [live.status, onAccountsChanged]);

  const rename = useMutation({
    mutationFn: () =>
      client.operations['provider-subscription.account-update']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
        displayName: displayName.trim(),
      }),
    onSuccess: onAccountsChanged,
  });
  const remove = useMutation({
    mutationFn: () =>
      client.operations['provider-subscription.account-delete']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
      }),
    onSuccess: onAccountsChanged,
  });
  const login = useMutation({
    onMutate: () => queryClient.getQueryCache().find({ queryKey: statusKey, exact: true }),
    mutationFn: () =>
      client.operations['provider-subscription.login-start']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
        mode: 'device_code',
      }),
    onSuccess: (next, _variables, origin) => {
      // Account transitions remove this query; late responses cannot populate its replacement.
      if (
        origin &&
        queryClient.getQueryCache().find({ queryKey: statusKey, exact: true }) === origin
      )
        queryClient.setQueryData(statusKey, next);
      onAccountsChanged();
    },
  });
  const cancel = useMutation({
    onMutate: () => queryClient.getQueryCache().find({ queryKey: statusKey, exact: true }),
    mutationFn: () =>
      client.operations['provider-subscription.login-cancel']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
        interactionId: live.interactionId as string,
      }),
    onSuccess: (next, _variables, origin) => {
      if (
        origin &&
        queryClient.getQueryCache().find({ queryKey: statusKey, exact: true }) === origin
      )
        queryClient.setQueryData(statusKey, next);
      onAccountsChanged();
    },
  });
  const logout = useMutation({
    onMutate: () => queryClient.getQueryCache().find({ queryKey: statusKey, exact: true }),
    mutationFn: () =>
      client.operations['provider-subscription.account-logout']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
      }),
    onSuccess: (next, _variables, origin) => {
      if (
        origin &&
        queryClient.getQueryCache().find({ queryKey: statusKey, exact: true }) === origin
      )
        queryClient.setQueryData(statusKey, next);
      queryClient.removeQueries({
        queryKey: [...settingsKeys.aiInterface, 'auto-topup', providerId, account.accountSlotId],
        exact: true,
      });
      queryClient.removeQueries({ queryKey: quotaKey, exact: true });
      onAccountsChanged();
    },
  });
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
                statusKey={statusKey}
                onAccountSnapshot={(next) => queryClient.setQueryData(statusKey, next)}
                onAccountsChanged={onAccountsChanged}
                onQuotaRefresh={() => quota.mutate()}
                onStatusRefresh={() => void status.refetch()}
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
            {login.isError ? (
              <InlineAlert
                message={dependencyMessage(login.error, "Couldn't start login.")}
                onRetry={() => login.mutate()}
              />
            ) : null}
            {cancel.isError ? (
              <InlineAlert
                message={dependencyMessage(cancel.error, "Couldn't cancel login.")}
                onRetry={() => cancel.mutate()}
              />
            ) : null}
            {quota.isError ? (
              <InlineAlert
                message={dependencyMessage(quota.error, "Couldn't refresh quota.")}
                onRetry={refresh}
              />
            ) : null}
            {status.kind === 'failed' || (status.kind === 'observed' && status.retained) ? (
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
                  isDisabled={disconnected || cancel.isPending || !live.interactionId}
                  onPress={() => cancel.mutate()}
                >
                  Cancel login
                </Button>
              ) : rejectedLogin ||
                live.status === 'logged_out' ||
                live.status === 'error' ||
                live.status === 'unavailable' ? (
                <Button
                  size="sm"
                  isDisabled={disconnected || login.isPending}
                  onPress={() => login.mutate()}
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
                <TextField
                  className="min-w-0 w-full"
                  label="Account display name"
                  value={displayName}
                  onChange={setDisplayName}
                  isDisabled={disconnected}
                />
                {rename.isError ? (
                  <InlineAlert
                    message={dependencyMessage(rename.error, "Couldn't rename this account.")}
                    onRetry={() => rename.mutate()}
                  />
                ) : null}
                {remove.isError ? (
                  <InlineAlert
                    message={dependencyMessage(remove.error, "Couldn't delete this account.")}
                    onRetry={() => remove.mutate()}
                  />
                ) : null}
                {logout.isError ? (
                  <InlineAlert
                    message={dependencyMessage(logout.error, "Couldn't log out this account.")}
                    onRetry={() => logout.mutate()}
                  />
                ) : null}
                <div className="flex min-w-0 w-full flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={disconnected || rename.isPending || !displayName.trim()}
                    onPress={() => rename.mutate()}
                  >
                    Rename account
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={disconnected || logout.isPending}
                    onPress={() => logout.mutate()}
                  >
                    Log out
                  </Button>
                  <Button
                    size="sm"
                    variant="negative"
                    fillStyle="outline"
                    isDisabled={disconnected || remove.isPending}
                    onPress={() => {
                      if (!window.confirm('Delete this account slot?')) return;
                      remove.mutate();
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
  statusKey,
  onAccountSnapshot,
  onAccountsChanged,
  onQuotaRefresh,
  onStatusRefresh,
}: {
  account: ConnectedAppRow;
  client: CoreClient;
  disconnected: boolean;
  providerId: 'openai-codex';
  statusKey: readonly string[];
  onAccountSnapshot: (next: ProviderSubscriptionAccount) => void;
  onAccountsChanged: () => void;
  onQuotaRefresh: () => void;
  onStatusRefresh: () => void;
}) {
  const queryClient = useQueryClient();
  const redeemRequestIdRef = useRef<string | null>(null);
  const [resetOutcome, setResetOutcome] = useState<ProviderSubscriptionResetResponse | null>(null);
  const settings = effectiveCodexSubscriptionSettings(account);
  const updateSettings = useMutation({
    mutationFn: (body: CodexSubscriptionSettings) =>
      client.operations['provider-subscription.codex-settings']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
        settings: body,
      }),
    onSuccess: (next) => {
      if (queryClient.getQueryCache().find({ queryKey: statusKey, exact: true })) {
        queryClient.setQueryData(statusKey, next);
      }
      onAccountSnapshot(next);
      // Account list refresh must not invalidate the status cache; a stale refetch would overwrite saved settings.
      void queryClient.invalidateQueries({
        queryKey: [...settingsKeys.aiInterface, 'accounts'],
      });
      void queryClient.invalidateQueries({
        queryKey: [...settingsKeys.aiInterface, 'diagnostics'],
      });
    },
  });
  const useReset = useMutation({
    mutationFn: async () => {
      if (!redeemRequestIdRef.current) {
        redeemRequestIdRef.current = crypto.randomUUID();
      }
      return client.operations['provider-subscription.account-use-reset']({
        subscriptionProviderId: providerId,
        accountSlotId: account.accountSlotId,
        redeemRequestId: redeemRequestIdRef.current,
      });
    },
    onSuccess: (result) => {
      setResetOutcome(result);
      if (result.outcome !== 'unknown') {
        redeemRequestIdRef.current = null;
      }
      onAccountsChanged();
      onQuotaRefresh();
      onStatusRefresh();
    },
  });
  const settingsBusy = disconnected || updateSettings.isPending;
  const resetBusy = disconnected || useReset.isPending;

  return (
    <div className="flex min-w-0 w-full flex-col gap-3 border-t border-border pt-3">
      <p className="text-wrap text-sm font-bold text-fg-strong">Codex reset and auto-use</p>
      <Switch
        isSelected={settings.codexAutoUseWeeklyReset}
        onChange={(selected) => updateSettings.mutate({ codexAutoUseWeeklyReset: selected })}
        isDisabled={settingsBusy}
      >
        Auto-use weekly reset
      </Switch>
      <Switch
        isSelected={settings.codexAutoUseExpiringReset}
        onChange={(selected) => updateSettings.mutate({ codexAutoUseExpiringReset: selected })}
        isDisabled={settingsBusy}
      >
        Auto-use expiring reset
      </Switch>
      <Switch
        isSelected={settings.codexUseCredits}
        onChange={(selected) => updateSettings.mutate({ codexUseCredits: selected })}
        isDisabled={settingsBusy}
      >
        Use credits
      </Switch>
      {updateSettings.isError ? (
        <InlineAlert
          message={dependencyMessage(updateSettings.error, "Couldn't update Codex settings.")}
          onRetry={() => updateSettings.mutate(updateSettings.variables ?? {})}
        />
      ) : null}
      <div className="flex min-w-0 w-full flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          isDisabled={resetBusy}
          onPress={() => useReset.mutate()}
        >
          Use reset
        </Button>
      </div>
      {useReset.isError ? (
        <InlineAlert
          message={dependencyMessage(useReset.error, "Couldn't use a Codex reset.")}
          onRetry={() => useReset.mutate()}
        />
      ) : null}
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

interface ReviewedFormPlan {
  readonly presetModelId: string | null;
  readonly gatewayRevisionId: string | null;
  readonly plan: ReviewedConfigWrite;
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
  const [id, setId] = useState('');
  const vaultCandidate = useRef<{ providerId: string; referenceId: string } | null>(null);
  const pendingKeyRef = useRef<string | null>(null);
  const lastSubmittedWriteRef = useRef<ReviewedConfigWrite | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [kind, setKind] = useState<(typeof PROVIDER_KINDS)[number]>('custom');
  const [vendor, setVendor] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [models, setModels] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [initialApiKey, setInitialApiKey] = useState('');
  const [oauthAccountKey, setOauthAccountKey] = useState<string | null>(null);
  const [routeModelId, setRouteModelId] = useState('');
  const [routeDisplayName, setRouteDisplayName] = useState('');
  const [reviewedPlan, setReviewedPlan] = useState<ReviewedFormPlan | null>(null);
  const [replacePresetConfirmed, setReplacePresetConfirmed] = useState(false);
  const [headChanged, setHeadChanged] = useState<{
    readonly message: string;
    readonly reviewedSummary: string | null;
    readonly blockedByExisting?: boolean;
  } | null>(null);
  const [reviewingHead, setReviewingHead] = useState(false);
  const [unknownWrite, setUnknownWrite] = useState<ReviewedConfigWrite | null>(null);
  const [inspectingUnknown, setInspectingUnknown] = useState(false);
  const [inspectionResult, setInspectionResult] = useState<{
    readonly note: string;
    readonly inspected?: InspectedWriteResult;
  } | null>(null);
  useEffect(
    () => () => {
      pendingKeyRef.current = null;
    },
    []
  );
  const providerIdValid = ProviderApiKeyProfileIdSchema.safeParse(id.trim()).success;
  const needsInitialKey = kind === 'direct' || kind === 'llm-gateway' || kind === 'custom';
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

  function clearFormState() {
    vaultCandidate.current = null;
    lastSubmittedWriteRef.current = null;
    setId('');
    setDisplayName('');
    setVendor('');
    setBaseUrl('');
    setModels('');
    setDefaultModel('');
    setInitialApiKey('');
    setOauthAccountKey(null);
    setRouteModelId('');
    setRouteDisplayName('');
    setReviewedPlan(null);
    setReplacePresetConfirmed(false);
    setHeadChanged(null);
    setUnknownWrite(null);
    setInspectionResult(null);
  }

  const create = useMutation({
    mutationFn: async (): Promise<{
      revisionId: string | null;
      horizons: readonly ConfigFieldHorizon[];
      warnings: readonly ConfigExtensionWarning[];
    }> => {
      const submittedKey = pendingKeyRef.current ?? '';
      pendingKeyRef.current = null;

      // When committing an already-reviewed single or bundled plan (after preset review or
      // Review current state), submit that exact pinned ReviewedConfigWrite without re-reading
      // heads so a concurrent change always fails closed.
      if (reviewedPlan !== null) {
        if (reviewedPlan.presetModelId !== null && !replacePresetConfirmed) {
          throw new PresetReplacementRequiredError(
            reviewedPlan.presetModelId,
            reviewedPlan.gatewayRevisionId
          );
        }
        if (needsInitialKey && !submittedKey) {
          throw new Error('Enter an initial API key for this provider.');
        }
        lastSubmittedWriteRef.current = reviewedPlan.plan;
        const committed = await commitReviewedWrite(
          client,
          reviewedPlan.plan,
          needsInitialKey ? { initialProviderApiKey: submittedKey } : undefined
        );
        if (committed.kind === 'bundle') {
          const providerMember = committed.applied.results.find(
            (item) => item.key.kind === 'provider'
          );
          return {
            revisionId: providerMember?.revisionId ?? null,
            horizons: committed.applied.results.flatMap((item) => item.horizons),
            warnings: committed.applied.results.flatMap((item) => item.warnings),
          };
        }
        return {
          revisionId: committed.applied.revisionId,
          horizons: committed.applied.horizons,
          warnings: committed.applied.warnings,
        };
      }

      const providerId = id.trim();
      if (needsInitialKey && !submittedKey) {
        throw new Error('Enter an initial API key for this provider.');
      }
      const providerText = formatConfigDocument(buildProviderDocument(providerId));
      const providerKey = serverConfigKey('provider', providerId);
      const bundledModelId = needsInitialKey ? '' : routeModelId.trim();
      const gatewayKey = serverConfigKey('gateway');
      const sources = await readConfigSources(
        client,
        bundledModelId ? [providerKey, gatewayKey] : [providerKey]
      );
      const existingProvider = sources[0]!;
      if (existingProvider.exists) {
        throw new ApiCallError(409, `Provider "${providerId}" already exists.`, {
          code: 'config_revision_conflict',
        });
      }
      if (needsInitialKey && existingProvider.currentRevisionId !== null) {
        throw new ApiCallError(
          409,
          `Provider "${providerId}" was previously removed. Choose a new provider id to create a key-backed provider.`,
          { code: 'config_revision_conflict' }
        );
      }
      if (bundledModelId) {
        const gatewaySource = sources[1]!;
        if (gatewaySource.targetGeneration !== existingProvider.targetGeneration) {
          throw new ApiCallError(
            409,
            'Configuration generation changed while reading target settings.',
            { code: 'config_revision_conflict' }
          );
        }
        const gatewayPlan = buildBundledGatewayPlan(
          gatewaySource,
          providerId,
          defaultModel.trim(),
          bundledModelId,
          routeDisplayName.trim()
        );
        if (gatewayPlan.kind === 'preset-confirmation-needed') {
          const plan: ReviewedConfigWrite = {
            scopeKind: 'server',
            ownerId: 'server',
            targetGeneration: gatewaySource.targetGeneration,
            entries: [
              {
                key: providerKey,
                expectedRevisionId: existingProvider.currentRevisionId,
                remove: false,
                text: providerText,
                source: existingProvider,
              },
              {
                key: gatewayKey,
                expectedRevisionId: gatewaySource.currentRevisionId,
                remove: false,
                text: gatewayPlan.replacementText,
                source: gatewaySource,
              },
            ],
            reason: `Create provider ${providerId} with model route ${bundledModelId}`,
          };
          setReviewedPlan({
            presetModelId: bundledModelId,
            gatewayRevisionId: gatewaySource.currentRevisionId,
            plan,
          });
          setReplacePresetConfirmed(false);
          throw new PresetReplacementRequiredError(bundledModelId, gatewaySource.currentRevisionId);
        }
        if (gatewayPlan.kind === 'unsupported-routes-shape') {
          throw new UnsupportedRoutesShapeError(bundledModelId);
        }
        const plan: ReviewedConfigWrite = {
          scopeKind: 'server',
          ownerId: 'server',
          targetGeneration: gatewaySource.targetGeneration,
          entries: [
            {
              key: providerKey,
              expectedRevisionId: existingProvider.currentRevisionId,
              remove: false,
              text: providerText,
              source: existingProvider,
            },
            {
              key: gatewayKey,
              expectedRevisionId: gatewaySource.currentRevisionId,
              remove: false,
              text: gatewayPlan.text,
              source: gatewaySource,
            },
          ],
          reason: `Create provider ${providerId} with model route ${bundledModelId}`,
        };
        lastSubmittedWriteRef.current = plan;
        const committed = await commitReviewedWrite(client, plan);
        if (committed.kind !== 'bundle') throw new Error('Unexpected single apply result.');
        const providerMember = committed.applied.results.find(
          (item) => item.key.kind === 'provider'
        );
        return {
          revisionId: providerMember?.revisionId ?? null,
          horizons: committed.applied.results.flatMap((item) => item.horizons),
          warnings: committed.applied.results.flatMap((item) => item.warnings),
        };
      }
      const plan: ReviewedConfigWrite = {
        scopeKind: 'server',
        ownerId: 'server',
        targetGeneration: existingProvider.targetGeneration,
        entries: [
          {
            key: providerKey,
            expectedRevisionId: existingProvider.currentRevisionId,
            remove: false,
            text: providerText,
            source: existingProvider,
          },
        ],
        reason: `Create provider profile ${providerId}`,
      };
      lastSubmittedWriteRef.current = plan;
      const committed = await commitReviewedWrite(
        client,
        plan,
        needsInitialKey ? { initialProviderApiKey: submittedKey } : undefined
      );
      if (committed.kind !== 'single') throw new Error('Unexpected bundle apply result.');
      return {
        revisionId: committed.applied.revisionId,
        horizons: committed.applied.horizons,
        warnings: committed.applied.warnings,
      };
    },
    onMutate: () => {
      setHeadChanged(null);
      setUnknownWrite(null);
      setInspectionResult(null);
    },
    onError: (error) => {
      pendingKeyRef.current = null;
      setInitialApiKey('');
      if (
        error instanceof PresetReplacementRequiredError ||
        error instanceof UnsupportedRoutesShapeError
      ) {
        return;
      }
      setReviewedPlan(null);
      setReplacePresetConfirmed(false);
      if (isConfigConflictError(error)) {
        setHeadChanged({
          message:
            'Settings changed before this save finished. Review the current state before submitting again.',
          reviewedSummary: null,
        });
        return;
      }
      if (isConfigUnknownOutcome(error) && lastSubmittedWriteRef.current) {
        setUnknownWrite(lastSubmittedWriteRef.current);
      }
    },
    onSuccess: () => {
      pendingKeyRef.current = null;
      clearFormState();
      onCreated();
    },
    onSettled: () => {
      pendingKeyRef.current = null;
    },
  });

  function clearReviewState() {
    setReviewedPlan(null);
    setReplacePresetConfirmed(false);
    setHeadChanged(null);
    setUnknownWrite(null);
    setInspectionResult(null);
    lastSubmittedWriteRef.current = null;
    create.reset();
  }

  async function reviewCurrentHead() {
    if (reviewingHead) return;
    const providerId = id.trim();
    if (!providerId) return;
    const bundledModelId = needsInitialKey ? '' : routeModelId.trim();
    setReviewingHead(true);
    try {
      const providerKey = serverConfigKey('provider', providerId);
      const gatewayKey = serverConfigKey('gateway');
      const sources = await readConfigSources(
        client,
        bundledModelId ? [providerKey, gatewayKey] : [providerKey]
      );
      const providerSource = sources[0]!;
      const parts: string[] = [];
      let blockedByExisting = false;
      if (providerSource.exists) {
        blockedByExisting = true;
        parts.push(
          `Provider "${providerId}" already exists at revision ${providerSource.currentRevisionId}. Choose a different provider id.`
        );
      } else if (needsInitialKey && providerSource.currentRevisionId !== null) {
        blockedByExisting = true;
        parts.push(
          `Provider "${providerId}" was previously removed at revision ${providerSource.currentRevisionId}. Choose a new provider id to create a key-backed provider.`
        );
      } else {
        parts.push(
          `Provider "${providerId}" is not active${providerSource.currentRevisionId ? ` (removed at revision ${providerSource.currentRevisionId})` : ''}.`
        );
      }
      let nextReviewedPlan: ReviewedFormPlan | null = null;
      if (bundledModelId) {
        const gatewaySource = sources[1]!;
        if (gatewaySource.targetGeneration !== providerSource.targetGeneration) {
          setReviewedPlan(null);
          setHeadChanged({
            message: 'Configuration generation changed while reading. Review again.',
            reviewedSummary: null,
          });
          return;
        }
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
        if (!blockedByExisting) {
          const gatewayPlan = buildBundledGatewayPlan(
            gatewaySource,
            providerId,
            defaultModel.trim(),
            bundledModelId,
            routeDisplayName.trim()
          );
          if (gatewayPlan.kind === 'unsupported-routes-shape') {
            blockedByExisting = true;
            parts.push(
              `Model setup "${bundledModelId}" has an unsupported routes configuration. Edit it directly in Configuration.`
            );
          } else {
            const providerText = formatConfigDocument(buildProviderDocument(providerId));
            nextReviewedPlan = {
              presetModelId:
                gatewayPlan.kind === 'preset-confirmation-needed' ? bundledModelId : null,
              gatewayRevisionId: gatewaySource.currentRevisionId,
              plan: {
                scopeKind: 'server',
                ownerId: 'server',
                targetGeneration: gatewaySource.targetGeneration,
                entries: [
                  {
                    key: providerKey,
                    expectedRevisionId: providerSource.currentRevisionId,
                    remove: false,
                    text: providerText,
                    source: providerSource,
                  },
                  {
                    key: gatewayKey,
                    expectedRevisionId: gatewaySource.currentRevisionId,
                    remove: false,
                    text:
                      gatewayPlan.kind === 'preset-confirmation-needed'
                        ? gatewayPlan.replacementText
                        : gatewayPlan.text,
                    source: gatewaySource,
                  },
                ],
                reason: `Create provider ${providerId} with model route ${bundledModelId}`,
              },
            };
          }
        }
      } else if (!blockedByExisting) {
        const providerText = formatConfigDocument(buildProviderDocument(providerId));
        nextReviewedPlan = {
          presetModelId: null,
          gatewayRevisionId: null,
          plan: {
            scopeKind: 'server',
            ownerId: 'server',
            targetGeneration: providerSource.targetGeneration,
            entries: [
              {
                key: providerKey,
                expectedRevisionId: providerSource.currentRevisionId,
                remove: false,
                text: providerText,
                source: providerSource,
              },
            ],
            reason: `Create provider profile ${providerId}`,
          },
        };
      }
      setReviewedPlan(nextReviewedPlan);
      setReplacePresetConfirmed(false);
      create.reset();
      setHeadChanged({
        message: blockedByExisting
          ? 'Current state reviewed.'
          : 'Current state reviewed. Submit again only if this matches your intent.',
        reviewedSummary: parts.join(' '),
        blockedByExisting,
      });
    } catch {
      setHeadChanged({
        message: 'Could not read the current state. Try reviewing again before submitting.',
        reviewedSummary: null,
      });
    } finally {
      setReviewingHead(false);
    }
  }

  async function inspectUnknownCreate() {
    if (!unknownWrite || inspectingUnknown) return;
    setInspectingUnknown(true);
    try {
      const inspected = await inspectSubmittedWrite(client, unknownWrite);
      if (inspected.outcome === 'completed') {
        const providerEntry = inspected.entries.find((entry) => entry.key.kind === 'provider');
        clearFormState();
        create.reset();
        setInspectionResult({
          note: `Observed current state: provider profile matches the submitted settings${providerEntry?.currentRevisionId ? ` at revision ${providerEntry.currentRevisionId}` : ''}.`,
        });
        onCreated();
      } else if (inspected.outcome === 'not-applied') {
        setUnknownWrite(null);
        create.reset();
        setInspectionResult({
          note: 'Observed current state: provider profile was not saved. You may submit again explicitly.',
        });
      } else {
        setInspectionResult({
          note: 'Current server settings differ from what was submitted. This creation remains unresolved.',
          inspected,
        });
      }
    } catch {
      setInspectionResult({
        note: 'Could not inspect current state. Try inspecting again before retrying.',
      });
    } finally {
      setInspectingUnknown(false);
    }
  }

  if (!visible) {
    return create.isError && isAdminDenied(create.error) ? (
      <InlineAlert message="Access denied. The Provider profile was not created." />
    ) : null;
  }
  const formBusy = disconnected || create.isPending || reviewingHead || inspectingUnknown;
  const presetError = create.error instanceof PresetReplacementRequiredError ? create.error : null;
  const routesShapeError =
    create.error instanceof UnsupportedRoutesShapeError ? create.error : null;
  const headReviewPending = headChanged !== null && headChanged.reviewedSummary === null;
  const blockedByExistingHead = Boolean(headChanged?.blockedByExisting);
  const showReplacePresetSwitch =
    !needsInitialKey &&
    reviewedPlan !== null &&
    reviewedPlan.presetModelId !== null &&
    reviewedPlan.presetModelId === routeModelId.trim();
  const form = (
    <Card className="flex flex-col gap-3" aria-label="New provider profile">
      <h3 className="text-sm font-bold text-fg-strong">New provider profile</h3>
      <TextField
        label="Provider id"
        value={id}
        onChange={(value) => {
          setId(value);
          clearReviewState();
        }}
        isDisabled={formBusy}
        isInvalid={id.length > 0 && !providerIdValid}
        description="Use 1–119 letters, numbers, underscores, or hyphens; secret-shaped prefixes are not allowed."
      />
      <TextField
        label="Provider display name"
        value={displayName}
        onChange={(value) => {
          setDisplayName(value);
          clearReviewState();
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
            setKind(key as (typeof PROVIDER_KINDS)[number]);
            setInitialApiKey('');
            clearReviewState();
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
              setOauthAccountKey(key);
              clearReviewState();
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
              setVendor(value);
              clearReviewState();
            }}
            isDisabled={formBusy}
          />
          <TextField
            label="Base URL"
            value={baseUrl}
            onChange={(value) => {
              setBaseUrl(value);
              clearReviewState();
            }}
            isDisabled={formBusy}
          />
        </>
      )}
      <TextField
        label="Provider models"
        value={models}
        onChange={(value) => {
          setModels(value);
          clearReviewState();
        }}
        isDisabled={formBusy}
      />
      <TextField
        label="Default model"
        value={defaultModel}
        onChange={(value) => {
          setDefaultModel(value);
          clearReviewState();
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
      ) : (
        <>
          <TextField
            label="Add to model setup id (optional)"
            value={routeModelId}
            onChange={(value) => {
              setRouteModelId(value);
              clearReviewState();
            }}
            isDisabled={formBusy}
            description="When set, saves this provider and its model route together in one change."
          />
          {routeModelId.trim() ? (
            <TextField
              label="Model setup display name (optional)"
              value={routeDisplayName}
              onChange={(value) => {
                setRouteDisplayName(value);
                clearReviewState();
              }}
              isDisabled={formBusy}
            />
          ) : null}
          {showReplacePresetSwitch ? (
            <Switch
              isSelected={replacePresetConfirmed}
              onChange={setReplacePresetConfirmed}
              isDisabled={formBusy}
            >
              Replace preset routes for {reviewedPlan.presetModelId} with this single provider
            </Switch>
          ) : null}
        </>
      )}
      {headChanged ? (
        <div className="flex flex-col gap-2">
          <InlineAlert
            variant="notice"
            message={
              headChanged.reviewedSummary
                ? `${headChanged.message} ${headChanged.reviewedSummary}`
                : headChanged.message
            }
          />
          {headReviewPending ? (
            <div>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={formBusy}
                onPress={() => void reviewCurrentHead()}
              >
                Review current state
              </Button>
            </div>
          ) : null}
        </div>
      ) : create.isError ? (
        <InlineAlert
          {...(presetError || isConfigUnknownOutcome(create.error)
            ? { variant: 'notice' as const }
            : {})}
          message={
            presetError
              ? presetError.message
              : routesShapeError
                ? routesShapeError.message
                : isConfigUnknownOutcome(create.error)
                  ? 'Could not confirm whether the provider profile was saved. Refresh before retrying.'
                  : dependencyMessage(create.error, "Couldn't create that provider profile.")
          }
          onRetry={
            needsInitialKey ||
            presetError ||
            routesShapeError ||
            isConfigConflictError(create.error) ||
            isConfigUnknownOutcome(create.error)
              ? undefined
              : () => create.mutate()
          }
        />
      ) : null}
      {unknownWrite ? (
        <div>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={formBusy}
            onPress={() => void inspectUnknownCreate()}
          >
            Inspect current state
          </Button>
        </div>
      ) : null}
      {inspectionResult ? (
        <div className="flex flex-col gap-2">
          <InlineAlert variant="notice" message={inspectionResult.note} />
          {inspectionResult.inspected?.entries.map((entry) => (
            <div
              key={`${entry.key.kind}/${entry.key.instanceId}`}
              className="flex flex-col gap-1 text-xs"
            >
              <p className="font-bold text-fg-strong">
                {entry.key.kind}/{entry.key.instanceId}
              </p>
              <p className="text-fg-muted">Submitted:</p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-ok bg-sunken p-2">
                {entry.submittedDocument
                  ? JSON.stringify(entry.submittedDocument, null, 2)
                  : 'None'}
              </pre>
              <p className="text-fg-muted">
                Current server state (revision {entry.currentRevisionId ?? 'Not present'}):
              </p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-ok bg-sunken p-2">
                {entry.currentDocument
                  ? JSON.stringify(entry.currentDocument, null, 2)
                  : 'Not present'}
              </pre>
            </div>
          ))}
        </div>
      ) : null}
      {create.isSuccess ? (
        <>
          <p role="status" className="text-xs text-fg-muted">
            Provider saved{create.data.revisionId ? ` · revision ${create.data.revisionId}` : ''}.
          </p>
          <ActivationNotices horizons={create.data.horizons} warnings={create.data.warnings} />
        </>
      ) : null}
      <div className="flex justify-end">
        <Button
          size="sm"
          isDisabled={
            formBusy ||
            headReviewPending ||
            blockedByExistingHead ||
            unknownWrite !== null ||
            (reviewedPlan !== null &&
              reviewedPlan.presetModelId !== null &&
              !replacePresetConfirmed) ||
            !providerIdValid ||
            !displayName.trim() ||
            !models.trim() ||
            !defaultModel.trim() ||
            (needsInitialKey && !initialApiKey.trim()) ||
            (kind === 'oauth' && !oauthAccountKey)
          }
          onPress={() => {
            if (create.isPending) return;
            if (needsInitialKey) {
              const trimmedKey = initialApiKey.trim();
              if (!trimmedKey) return;
              pendingKeyRef.current = trimmedKey;
              setInitialApiKey('');
            }
            create.mutate();
          }}
        >
          Create provider profile
        </Button>
      </div>
    </Card>
  );
  return (
    <details open={create.isError || Boolean(headChanged) || Boolean(unknownWrite) || undefined}>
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
