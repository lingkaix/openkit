import {
  ProviderApiKeyProfileIdSchema,
  type ProviderRegistryEntry,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { applyEdits, getNodeValue, modify, type ParseError, parse, parseTree } from 'jsonc-parser';
import {
  createContext,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { BlockedBy } from '../../app/DraftConflictNotice';
import { type ChangeSnapshot, held, useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  EmptyState,
  InlineAlert,
  Modal,
  ObservedState,
  Picker,
  Skeleton,
  StatusLight,
  Switch,
  TextAreaField,
  TextField,
  useObservedQuery,
} from '../../primitives';
import {
  ActivationNotices,
  type ConfigApplyResult,
  type ConfigProviderKeyBinding,
  type ConfigReadSet,
  type ConfigSource,
  configKeyId,
  formatConfigDocument,
  formatProviderKeyBinding,
  prepareDocument,
  readConfigSources,
  serverConfigKey,
  subscriptionKey,
  subscriptionTargets,
  useConfigDraft,
  useConfigFields,
  useSubscriptionCreationBase,
} from './config-draft';
import type { ConnectedAppProviderRow } from './data';
import { settingsKeys } from './data';
import { assertNoDuplicateJsoncKeys } from './jsonc-keys';
import { projectSafeValue, redactSecretShapedText } from './secret-safe';
import { useRecipient } from './setting-forms';

const PROVIDER_READINESS_STALE_AFTER_MS = 5 * 60_000;
type ClientAppDiagnostics = Awaited<ReturnType<CoreClient['operations']['diagnostics.app']>>;
type Gateway = ClientAppDiagnostics['gateway'];

const DEFAULT_MODEL_CATALOG_TEXT = `${JSON.stringify({ schemaVersion: 1, providers: {} }, null, 2)}\n`;
const DEFAULT_MODEL_PRESETS_TEXT = `${JSON.stringify(
  { schemaVersion: 1, tiers: { pro: [], core: [], flash: [], lite: [] } },
  null,
  2
)}\n`;

type GatewayRouteMember = NonNullable<GatewayModel['routes']>[number];
type GatewayRoutingStrategy = 'order' | 'manual' | 'rotate' | 'smart';

function isConcreteGatewayRoute(
  route: GatewayRouteMember
): route is Extract<GatewayRouteMember, { providerProfileId: string }> {
  return 'providerProfileId' in route && typeof route.providerProfileId === 'string';
}

type GatewayModel = NonNullable<Gateway>['models'][number];

/** Closed admin reason classes. Unknown or inconsistent payloads stay unknown. */
const ROUTE_REASON_CLASS: Record<string, string> = {
  provider_profile_absent: 'profile missing',
  provider_model_delisted: 'model not listed',
  provider_not_dispatchable: 'profile not dispatchable',
  provider_api_key_missing: 'missing key',
  subscription_vault_unavailable: 'slot/Vault check',
  subscription_account_absent: 'account slot missing',
  subscription_account_logged_out: 'slot not signed in',
  subscription_account_integrity_unavailable: 'slot/Vault check',
  logical_model_unavailable: 'nested model unavailable',
  gateway_disabled: 'Gateway disabled',
  provider_base_url_missing: 'missing base URL',
  local_backend_disabled: 'local backend disabled',
  local_model_not_downloaded: 'local model not downloaded',
  local_backend_starting: 'local backend starting',
  local_backend_unhealthy: 'local backend unhealthy',
};

/** Closed admin reason classes for unused preset entries; unknown future reasons render as "not used". */
const PRESET_UNUSED_REASON_LABEL: Record<string, string> = {
  provider_not_connected: 'not used: provider not connected',
  provider_temporarily_unavailable: 'not used: temporarily unavailable',
  provider_non_official_endpoint: 'not used: not at official address',
  model_not_listed: 'not used: model not listed by provider',
  model_context_unknown: 'not used: context size unknown',
  model_context_too_small: 'not used: context too small',
};

/** User-facing status for one authored preset entry from diagnostics.app. */
export function presetEntryStatusText(entry: {
  status: 'active' | 'unused';
  reason?: string | undefined;
}): string {
  if (entry.status === 'active') return 'active';
  if (entry.reason && Object.hasOwn(PRESET_UNUSED_REASON_LABEL, entry.reason)) {
    return PRESET_UNUSED_REASON_LABEL[entry.reason]!;
  }
  return 'not used';
}

/** User-facing member availability from the admin resolver projection. */
export function routeAvailabilityText(
  route: {
    available?: boolean;
    unavailableReason?: string | null;
  },
  options?: { readonly contextUnknown?: boolean | undefined }
): string {
  if (typeof route.available !== 'boolean') return 'status unknown';
  if (route.available) return route.unavailableReason == null ? 'available' : 'status unknown';
  if (route.unavailableReason == null) return 'status unknown';
  if (route.unavailableReason === 'provider_not_dispatchable' && options?.contextUnknown) {
    return 'unavailable: context limit (limit.context) unknown';
  }
  const reason = ROUTE_REASON_CLASS[route.unavailableReason];
  return reason ? `unavailable: ${reason}` : 'status unknown';
}

/** Chain place. The first member is Primary; later members are Backup 1, Backup 2, and so on. */
export function memberPlace(index: number): string {
  return index === 0 ? 'Primary' : `Backup ${index}`;
}

/** Logical models and member positions that name one Provider profile. */
export function usedByLabels(gateway: Gateway | null, providerId: string): string[] {
  const labels: string[] = [];
  for (const model of gateway?.models ?? []) {
    model.routes?.forEach((route, index) => {
      if (isConcreteGatewayRoute(route) && route.providerProfileId === providerId)
        labels.push(`${model.displayName} (${memberPlace(index).toLowerCase()})`);
    });
  }
  return labels;
}

/** Routing strategy summary copy. An omitted strategy stays unknown. */
export function routingStrategyCopy(
  routing: { strategy?: GatewayRoutingStrategy; pick?: string } | undefined
): {
  state: string;
  sentence: string | null;
} {
  const strategy = routing?.strategy;
  if (strategy === 'order')
    return {
      state: 'Strategy: order',
      sentence: 'Members are tried in order. If one fails, the next available member is used.',
    };
  if (strategy === 'manual')
    return {
      state: routing?.pick ? `Strategy: manual (${routing.pick})` : 'Strategy: manual',
      sentence: 'Only the selected member is used. Other members at this layer stay dormant.',
    };
  if (strategy === 'rotate')
    return {
      state: 'Strategy: rotate',
      sentence: 'Cold requests rotate across ready members while warm Threads stay cached.',
    };
  if (strategy === 'smart')
    return {
      state: 'Strategy: smart',
      sentence: 'Subscription quota resets guide cold selection while warm Threads stay cached.',
    };
  return { state: 'Strategy: status unknown', sentence: null };
}

/** Label above the first of a same-model subscription group that differs only by slot. */
export function accountRotationLabel(
  routes: GatewayRouteMember[],
  profiles: ProviderRegistryEntry[],
  index: number
): string | null {
  const route = routes[index];
  if (!route || !isConcreteGatewayRoute(route)) return null;
  const slot = profiles.find((item) => item.id === route.providerProfileId)?.subscriptionAccount;
  if (!slot) return null;
  const group = routes.flatMap((candidate, candidateIndex) => {
    if (!isConcreteGatewayRoute(candidate)) return [];
    const other = profiles.find(
      (item) => item.id === candidate.providerProfileId
    )?.subscriptionAccount;
    if (!other) return [];
    if (candidate.providerModel !== route.providerModel) return [];
    if (other.subscriptionProviderId !== slot.subscriptionProviderId) return [];
    return [candidateIndex];
  });
  const slots = new Set(
    group.map((candidateIndex) => {
      const member = routes[candidateIndex];
      return member && isConcreteGatewayRoute(member)
        ? profiles.find((item) => item.id === member.providerProfileId)?.subscriptionAccount
            ?.accountSlotId
        : undefined;
    })
  );
  slots.delete(undefined);
  if (slots.size < 2 || Math.min(...group) !== index) return null;
  return `Account rotation: ${slots.size} accounts`;
}

function formatLimit(value: number | null | undefined): string {
  if (value == null) return 'unknown';
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}k`;
  return String(value);
}

function formatModalities(value: string[] | null | undefined): string {
  if (value == null) return 'unknown';
  if (value.length === 0) return 'none';
  return value.join('+');
}

function slotLabel(
  profile: ProviderRegistryEntry | undefined,
  slotNames: Readonly<Record<string, string>>
): string | null {
  const slot = profile?.subscriptionAccount;
  if (!slot) return null;
  const key = `${slot.subscriptionProviderId}/${slot.accountSlotId}`;
  return slotNames[key] || slot.accountSlotId;
}

/** Only the affected row and safe copy survive a provider inventory refresh. */
export interface ProviderWriteRefusal {
  providerId: string;
  message: string;
}

export const ProviderWriteFeedback = createContext<{
  removed: (name: string, result: ConfigApplyResult) => void;
  refusals: ProviderWriteRefusal[];
  setRefusal: (providerId: string, message: ProviderWriteRefusal['message'] | null) => void;
} | null>(null);

function accessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && [401, 403].includes(error.status);
}

/** Maps failures to fixed copy; private transport messages and credential values never enter the DOM. */
function failureMessage(error: unknown, action: string): string {
  const status = error && typeof error === 'object' && 'status' in error ? error.status : null;
  if (status === 401 || status === 403)
    return `Access denied: ${action}. Retry with deployment-admin authority.`;
  if (error instanceof ApiCallError) {
    if (
      error.code === 'config_revision_conflict' ||
      error.code === 'conflict' ||
      (error.status === 409 && error.code === null)
    )
      return `${action}: source revision changed. Reload the source explicitly; your draft is retained.`;
  }
  return `${action} failed. Inspect the owning configuration or account and retry explicitly.`;
}

/** Shared public header within each Provider card. */
export function ProviderHeader({
  profile,
  retained = false,
}: {
  profile: ProviderRegistryEntry;
  retained?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-bold text-fg-strong">{profile.displayName}</h3>
        <StatusLight tone={profile.readiness?.status === 'ready' ? 'positive' : 'notice'}>
          {profile.readiness?.status ?? 'unknown'}
        </StatusLight>
      </div>
      <p className="text-xs text-fg-muted">
        {profile.id} · {profile.kind}
        {profile.subscriptionAccount
          ? ` · ${profile.subscriptionAccount.subscriptionProviderId} / ${profile.subscriptionAccount.accountSlotId}`
          : ''}
      </p>
      {profile.readiness ? (
        <ObservedState
          observedAt={profile.readiness.checkedAt ?? null}
          retained={retained}
          staleAfterMs={PROVIDER_READINESS_STALE_AFTER_MS}
        />
      ) : null}
      <p className="text-xs text-fg-muted">Authored models</p>
      <ul className="flex flex-wrap gap-2 text-xs text-fg">
        {profile.models.map((model) => (
          <li key={model}>{model}</li>
        ))}
      </ul>
    </div>
  );
}

function removalFailure(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    if ('status' in error && (error.status === 401 || error.status === 403))
      return 'The Provider was not removed. Access denied.';
    switch (error.code) {
      case 'config_revision_conflict':
      case 'conflict':
        return 'The provider settings changed or its key is being updated. Reload the provider before removing it.';
      case 'vault_backend_not_available':
      case 'vault_storage_unavailable':
        return 'The Vault is unavailable. Check the Vault before removing the provider.';
      case 'not_found':
        return 'The provider configuration was not found. Reload Models and providers.';
    }
  }
  return 'The provider was not removed. Check the provider settings and the Vault before trying again.';
}

function formatProviderRemovalConfirmation(
  displayName: string,
  providerId: string,
  revisionId: string,
  binding?: ConfigProviderKeyBinding
): string {
  const bindingLine = binding
    ? ` Saved API key binding: ${formatProviderKeyBinding(binding)}.`
    : '';
  return `Remove Provider ${displayName}? Provider id: ${providerId}. Revision: ${revisionId}.${bindingLine} Its model routes will stay authored. Subscription slots are retained. Any API key saved for this provider in OpenKit will be withdrawn. Restoring the provider later cannot bring that key back.`;
}

const providerThing = (id: string) => [configKeyId(serverConfigKey('provider', id))];
const removeProvider = defineForm<
  { id: string; name: string; source?: ConfigSource },
  Record<never, never>,
  null
>()({
  result: [...settingsKeys.aiInterface, 'diagnostics'],
  id: 'provider.remove',
  operation: 'config.apply',
  home: () => 'gateway',
  labels: {},
  identity: (t) => [t.id],
  words: (t) => `the provider ${t.name} was removed`,
  verb: () => 'remove-provider',
  things: (t) => [providerThing(t.id)],
  context: (t) => ({ removing: t.name, keys: [serverConfigKey('provider', t.id)] }),
  input: ({ id, source }, _v, _b, _i, _p, validate) => {
    if (!source) throw new Error('Review this provider before removing it.');
    return prepareDocument(
      {
        source,
        key: source.key,
        remove: true,
        text: null,
        expectedProviderKey: source.providerKeyBinding,
      },
      `Remove provider ${id}`,
      validate
    );
  },
});
/** Removal uses the exact revision and key binding shown at confirmation. */
export function ProfileRemoval({
  client,
  profile,
  disconnected,
  onChanged,
}: {
  client: CoreClient;
  profile: ProviderRegistryEntry;
  disconnected: boolean;
  onChanged: () => void;
}) {
  const feedback = useContext(ProviderWriteFeedback);
  const refusal = feedback?.refusals.find((row) => row.providerId === profile.id);
  const cache = useQueryClient();
  const recipient = useRecipient(profile.id);
  const changes = useSentChanges(client);
  const removal = changes.forms.bind(
    removeProvider,
    { id: profile.id, name: profile.displayName },
    { values: {}, revision: null },
    cache
  );
  const changeState = removal.state;
  const key = serverConfigKey('provider', profile.id);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<unknown>(null);

  async function requestRemoval() {
    if (reading || removal.locked) return;
    feedback?.setRefusal(profile.id, null);
    setReadError(null);
    setReading(true);
    try {
      const [selected] = await readConfigSources(client, [key]);
      if (
        !selected ||
        !selected.currentRevisionId ||
        !selected.selectedRevision ||
        selected.selectedRevision.removed
      ) {
        setReadError(
          new ApiCallError(404, 'Provider configuration was not found.', {
            code: 'not_found',
          })
        );
        return;
      }
      const reviewedName =
        typeof selected.document?.displayName === 'string' &&
        selected.document.displayName.trim().length > 0
          ? selected.document.displayName.trim()
          : profile.displayName;
      const confirmed = window.confirm(
        formatProviderRemovalConfirmation(
          reviewedName,
          profile.id,
          selected.currentRevisionId,
          selected.providerKeyBinding
        )
      );
      if (!confirmed) return;
      await changes.forms
        .bind(
          removeProvider,
          { id: profile.id, name: reviewedName, source: selected },
          { values: {}, revision: null },
          cache
        )
        .send?.(undefined, {
          signal: recipient(),
          confirmed: (result) => {
            feedback?.removed(reviewedName, result);
            onChanged();
          },
          refused: (error) => {
            if (accessDenied(error))
              feedback?.setRefusal(profile.id, 'The Provider was not removed. Access denied.');
            else setReadError(error);
          },
        });
    } catch (error) {
      if (accessDenied(error)) {
        feedback?.setRefusal(profile.id, 'The Provider was not removed. Access denied.');
      } else {
        setReadError(error);
      }
    } finally {
      setReading(false);
    }
  }

  const busy = reading || removal.locked;
  return (
    <div className="flex flex-col gap-2">
      {refusal ? (
        <InlineAlert message={refusal.message} />
      ) : readError || changeState?.phase === 'refused' ? (
        <InlineAlert message={removalFailure(readError ?? changeState)} />
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="negative"
          fillStyle="outline"
          size="sm"
          isDisabled={disconnected || busy}
          onPress={() => void requestRemoval()}
        >
          Remove Provider
        </Button>
      </div>
    </div>
  );
}

const API_KEY_PROVIDER_KINDS = new Set(['direct', 'llm-gateway', 'custom']);

type ProviderKeyMode =
  | { readonly kind: 'vault-key'; readonly secretRef: string }
  | { readonly kind: 'keyless-api-key' }
  | { readonly kind: 'unsupported' };

function inspectProviderKeyMode(document: Record<string, unknown> | null): ProviderKeyMode {
  if (!document) return { kind: 'unsupported' };
  const source = document.credentialSource;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { kind: 'unsupported' };
  }
  const record = source as Record<string, unknown>;
  if (record.kind === 'vault-key' && typeof record.secretRef === 'string') {
    return { kind: 'vault-key', secretRef: record.secretRef };
  }
  if (
    record.kind === 'none' &&
    typeof document.kind === 'string' &&
    API_KEY_PROVIDER_KINDS.has(document.kind)
  ) {
    return { kind: 'keyless-api-key' };
  }
  return { kind: 'unsupported' };
}

async function readProviderConfigSource(
  client: CoreClient,
  providerId: string
): Promise<ConfigSource | null> {
  const [source] = await readConfigSources(client, [serverConfigKey('provider', providerId)]);
  return source ?? null;
}

function providerKeyReferenceValue(source: ConfigSource | null): string | null {
  if (!source || !source.exists || !source.document) return null;
  const mode = inspectProviderKeyMode(source.document);
  if (mode.kind === 'keyless-api-key') return 'none';
  if (mode.kind === 'vault-key') return mode.secretRef;
  return null;
}

/** Submit-only API-key save (first key via `config.apply` or rotation via `vault.provider-api-key-set`). */
export function KeyProviderCard({
  client,
  profile,
  affected,
  disconnected,
  onChanged,
  retained = false,
}: {
  client: CoreClient;
  profile: ProviderRegistryEntry;
  affected: string[];
  disconnected: boolean;
  onChanged: () => void;
  retained?: boolean;
}) {
  const queryClient = useQueryClient();
  const [key, setKey] = useState('');
  const [refChangeNotice, setRefChangeNotice] = useState<string | null>(null);
  const feedback = useContext(ProviderWriteFeedback);
  const recipient = useRecipient(profile.id);
  const changes = useSentChanges(client);
  const targetId = configKeyId(serverConfigKey('provider', profile.id));
  const sourceQueryKey = [...settingsKeys.aiInterface, 'provider-source', profile.id] as const;
  const common = {
    home: () => 'gateway',
    labels: {},
    identity: () => [profile.id],
    result: {
      queryKey: sourceQueryKey,
      queryFn: (_signal: AbortSignal, core: CoreClient) =>
        readProviderConfigSource(core, profile.id),
    },
    things: () => [[targetId]],
    words: `the API key for ${profile.displayName} was saved`,
  };
  const add = defineForm<null, Record<never, never>, ConfigSource>()({
    ...common,
    id: 'provider.key.add',
    operation: 'config.apply',
    context: () => ({ keys: [serverConfigKey('provider', profile.id)] }),
    input: (_, __, { revision: source }, _id, _preview, validate) => {
      const text = formatConfigDocument({
        ...source.document,
        credentialSource: { kind: 'vault-key', secretRef: `vault://${allocateEntityId('vault')}` },
      });
      return prepareDocument(
        { key: source.key, remove: false, text, source },
        `Add initial API key for provider ${profile.id}`,
        validate
      );
    },
  });
  const replace = defineForm<string, Record<never, never>, ConfigSource>()({
    ...common,
    id: 'provider.key.replace',
    risk: 'replace',
    operation: 'vault.provider-api-key-set',
    context: (_, __, { revision: t }) => ({
      keys: [t.key],
      priorBinding: t.providerKeyBinding ? formatProviderKeyBinding(t.providerKeyBinding) : 'None',
    }),
    input: (expectedSecretRef) => ({ providerId: profile.id, expectedSecretRef }),
  });
  const addKey = JSON.stringify([add.id, profile.id]);
  const replaceKey = JSON.stringify([replace.id, profile.id]);
  const changeState = changes.read().findLast((s) => s.key === addKey || s.key === replaceKey);
  const commitCount = changes.commitCount(addKey) + changes.commitCount(replaceKey);
  const isRefused = changeState?.phase === 'refused';
  const referenceRemoved = isRefused && changeState.code === 'provider_api_key_reference_removed';
  const conflictNeedsReload = isRefused && !referenceRemoved && changeState.status === 409;
  const bindingChanged =
    conflictNeedsReload && changeState.code === 'provider_api_key_reference_changed';

  const acceptsKey = API_KEY_PROVIDER_KINDS.has(profile.kind);
  const sourceQuery = useQuery({
    queryKey: sourceQueryKey,
    queryFn: () => readProviderConfigSource(client, profile.id),
    enabled: acceptsKey && !disconnected,
    staleTime: Infinity,
    refetchOnMount: 'always',
    gcTime: 0,
    retry: false,
  });
  const current = sourceQuery.data ?? null;
  const keyMode = inspectProviderKeyMode(current?.document ?? null);
  const read = current ? { values: {}, revision: current } : undefined;
  const keyForm =
    keyMode.kind === 'vault-key'
      ? changes.forms.bind(replace, keyMode.secretRef, read, queryClient)
      : changes.forms.bind(add, null, read, queryClient);
  const busy = keyForm.locked || sourceQuery.isError;
  const binding = providerKeyReferenceValue(current);
  const previousBinding = useRef(binding);
  useEffect(() => {
    if (previousBinding.current !== binding && key) {
      setKey('');
      setRefChangeNotice(
        'This provider’s API-key reference changed. The typed key was cleared; enter a key for the current provider to save.'
      );
    }
    previousBinding.current = binding;
  }, [binding, key]);
  const awaitingPostCommitRead =
    commitCount > 0 && (current === null || (changeState?.phase === 'confirmed' && keyForm.locked));
  const postCommitLoading =
    awaitingPostCommitRead && (sourceQuery.isPending || sourceQuery.isFetching);

  useEffect(() => {
    if (commitCount === 0) return;
    setKey('');
    setRefChangeNotice(null);
  }, [commitCount]);

  async function submitKeyReplacement() {
    if (busy || conflictNeedsReload || referenceRemoved || awaitingPostCommitRead) return;
    const submittedKey = key;
    if (!submittedKey.trim()) return;
    if (
      !current?.document ||
      !keyForm.send ||
      keyMode.kind === 'unsupported' ||
      previousBinding.current !== binding
    )
      return;
    setKey('');
    feedback?.setRefusal(profile.id, null);

    const refused = (error: unknown) => {
      if (accessDenied(error))
        feedback?.setRefusal(profile.id, 'The API key was not saved. Access denied.');
    };
    await keyForm.send(keyMode.kind === 'keyless-api-key' ? submittedKey.trim() : submittedKey, {
      signal: recipient(),
      confirmed: onChanged,
      refused,
    });
  }
  async function reloadProvider() {
    const result = await sourceQuery.refetch();
    if (result.isError) return;
    keyForm.discard();
    if (changeState) changes.dismiss(changeState);
    onChanged();
  }

  return (
    <Card>
      <section aria-label={profile.displayName} className="flex min-w-0 flex-col gap-3">
        <ProviderHeader profile={profile} retained={retained} />
        <p className="text-sm text-fg">Used by: {affected.join(', ') || 'None'}</p>
        {acceptsKey && awaitingPostCommitRead ? (
          <>
            {postCommitLoading ? (
              <p role="status" className="text-xs text-fg-muted">
                Loading updated provider configuration...
              </p>
            ) : (
              <InlineAlert message="Could not read the updated provider configuration. Reload the provider before saving another API key." />
            )}
            <Button
              size="sm"
              variant="secondary"
              isDisabled={disconnected}
              onPress={() => void sourceQuery.refetch()}
            >
              Reload provider
            </Button>
          </>
        ) : acceptsKey && !current ? (
          sourceQuery.isPending ? (
            <Skeleton />
          ) : (
            <InlineAlert
              message="Could not read the provider configuration. Reload the provider before saving an API key."
              onRetry={() => void sourceQuery.refetch()}
            />
          )
        ) : acceptsKey && current && !current.exists ? (
          <InlineAlert variant="notice" message={`Provider ${profile.id} was removed.`} />
        ) : acceptsKey && keyMode.kind === 'unsupported' ? (
          <InlineAlert
            variant="notice"
            message="This provider configuration does not accept an API key here. Reload the provider or inspect its credentialSource in Configuration."
            onRetry={() => void sourceQuery.refetch()}
          />
        ) : acceptsKey ? (
          <>
            <TextField
              label="Provider API key"
              type="password"
              autoComplete="off"
              value={key}
              description={
                keyMode.kind === 'keyless-api-key'
                  ? 'This provider has no API key yet. Saving assigns a new Vault reference and stores the key together without changing models or routes.'
                  : undefined
              }
              onChange={(value) => {
                setKey(value);
                setRefChangeNotice(null);
                feedback?.setRefusal(profile.id, null);
                if (changeState) changes.dismiss(changeState);
              }}
              isDisabled={disconnected || busy || conflictNeedsReload || referenceRemoved}
            />
            {refChangeNotice ? <InlineAlert variant="notice" message={refChangeNotice} /> : null}
            {bindingChanged ? (
              <InlineAlert
                message={
                  changeState.reason ??
                  `The secret reference for provider "${profile.id}" changed. Reload the provider before saving the API key.`
                }
              />
            ) : referenceRemoved ? (
              <InlineAlert
                message={`The API-key Vault reference for provider ${profile.id} was removed and cannot be reused. Remove this provider and create a new provider with an API key.`}
              />
            ) : isRefused && changeState.status !== 403 && changeState.status !== 401 ? (
              <InlineAlert
                message={
                  changeState.code === 'provider_api_key_update_active'
                    ? 'The provider key is being updated or removed. Reload the provider before saving the key.'
                    : changeState.code === 'provider_not_found'
                      ? 'The provider no longer exists. Reload Models and providers.'
                      : (changeState.reason ?? "Couldn't save this API key.")
                }
              />
            ) : null}
            {changeState?.phase === 'confirmed' ? (
              <p role="status" className="text-xs text-positive-fg">
                API key saved.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {conflictNeedsReload ? (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={disconnected || sourceQuery.isFetching}
                  onPress={() => void reloadProvider()}
                >
                  Reload provider
                </Button>
              ) : null}
              {!referenceRemoved && !conflictNeedsReload ? (
                <Button
                  size="sm"
                  isDisabled={disconnected || busy || !keyForm.send || !key.trim()}
                  onPress={() => void submitKeyReplacement()}
                >
                  Save or Replace API key
                </Button>
              ) : null}
            </div>
          </>
        ) : null}
        <ProfileRemoval
          client={client}
          profile={profile}
          disconnected={disconnected}
          onChanged={onChanged}
        />
      </section>
    </Card>
  );
}

const VENDORS = { 'openai-codex': 'openai_codex', xai: 'xai' } as const;
type SetupRequest = {
  slotBase?: ConfigReadSet;
  provider: keyof typeof VENDORS;
  id: string;
  slot: string;
  models: string[];
  existing: boolean;
};
const ACCOUNT_GUIDANCE = 'Check the account card and sign in if needed.';
const STEP_NAMES = [
  'Slot creation',
  'Profile creation',
  'Device login',
  'Login observation',
] as const;

// Only a settled refusal carries a public reason. A failed read still uses
// the step's own fallback, never the exception text.
class SetupRefusal extends Error {
  constructor(state: ChangeSnapshot, step: number) {
    super(
      state.reason ??
        (state.status === 401 || state.status === 403
          ? 'Access denied.'
          : step === 1
            ? 'Profile creation was refused.'
            : failureMessage(state, STEP_NAMES[step]!.toLowerCase()))
    );
  }
}

function buildSubscriptionProviderDocument(input: SetupRequest): Record<string, unknown> {
  return {
    schemaVersion: 2,
    id: input.id,
    displayName: input.id,
    kind: 'oauth',
    vendor: VENDORS[input.provider],
    models: input.models,
    defaultModel: input.models[0],
    credentialSource: {
      kind: 'subscription',
      subscriptionProviderId: input.provider,
      accountSlotId: input.slot,
    },
  };
}

/** Guides independent owner operations, retaining each completed step and retrying only the observed failed dependency. */
export function GuidedSubscriptionSetup({
  client,
  disconnected,
  accounts,
  onChanged,
}: {
  client: CoreClient;
  disconnected: boolean;
  accounts: ConnectedAppProviderRow[];
  onChanged: () => void;
}) {
  const changes = useSentChanges(client);
  const queryClient = useQueryClient();
  const initial = {
    provider: 'openai-codex' as keyof typeof VENDORS,
    id: '',
    slot: '',
    models: '',
    existing: false,
  };
  const createSlot = defineForm<SetupRequest['slotBase'], typeof initial, null>()({
    result: (_, v) => [...settingsKeys.aiInterface, 'accounts', v.provider],
    risk: 'duplicate',
    id: 'guided.slot',
    dependsOn: { slot: ['provider', 'existing'] } as const,
    editableTarget: true,
    operation: 'provider-subscription.account-create',
    home: () => 'subscription-accounts',
    words: (_, v) => `the account slot ${v.slot.trim()} was created`,
    identity: () => [],
    things: (_, v) => [
      providerThing(v.id.trim()),
      ...subscriptionTargets(v.provider, v.slot.trim()),
    ],
    labels: {
      provider: 'Subscription provider',
      id: 'Provider id',
      slot: 'Account slot',
      models: 'Models',
      existing: 'Use a retained account slot',
    },
    input: (review, v) => {
      if (!review) throw new Error('Check the current account slot.');
      return {
        expectedReadSet: review,
        subscriptionProviderId: v.provider,
        accountSlotId: v.slot.trim(),
      };
    },
  });
  const baseFields = { values: initial, revision: null };
  const slotForm = changes.forms.bind(createSlot, undefined, baseFields, queryClient);
  const recipient = useRecipient(client);
  const [reviewedRefusalSource, setReviewedSource] = useState<ConfigSource>();
  const [completed, setCompleted] = useState(0);
  const [failedStep, setFailedStep] = useState<number | null>(null);
  const [endedAtUnknown, setEndedAtUnknown] = useState(false);
  const [savedProfileOnly, setSavedProfileOnly] = useState(false);
  const [profile, setProfile] = useState<ConfigApplyResult | null>(null);
  const [reviewingConflict, setReviewingConflict] = useState(false);
  const reviewedProfileBaseRef = useRef<ConfigSource | null>(null);
  const profileOnlyAfterRefusalRef = useRef(false);
  const setupScope = {
    identity: (t: SetupRequest) => [t.id, t.provider, t.slot],
    things: (t: SetupRequest) => [providerThing(t.id), ...subscriptionTargets(t.provider, t.slot)],
    labels: {},
  };
  const setupProfile = defineForm<SetupRequest, Record<never, never>, ConfigSource>()({
    ...setupScope,
    result: [...settingsKeys.aiInterface, 'diagnostics'],
    id: 'guided.profile',
    operation: 'config.apply',
    verb: () => 'guided-profile',
    home: () => 'gateway',
    identity: (t) => [t.id],
    words: (t) => `the provider ${t.id} was created`,
    overwrites: true,
    context: (t) => ({ keys: [serverConfigKey('provider', t.id)] }),
    input: (t, _, base, _id, _preview, validate) =>
      prepareDocument(
        {
          key: base.revision.key,
          source: base.revision,
          text: formatConfigDocument(buildSubscriptionProviderDocument(t)),
          remove: false,
        },
        `Create subscription provider ${t.id}`,
        validate
      ),
  });
  const guidedLogin = defineForm<SetupRequest, Record<never, never>, null>()({
    ...setupScope,
    result: (t) => ({
      queryKey: [...settingsKeys.aiInterface, 'status', t.provider, t.slot],
      queryFn: (_, core) =>
        core.operations['provider-subscription.account-status']({
          subscriptionProviderId: t.provider,
          accountSlotId: t.slot,
        }),
    }),
    id: 'guided.login',
    operation: 'provider-subscription.login-start',
    home: () => 'subscription-accounts',
    things: (t) => [[subscriptionKey(t.provider, t.slot)]],
    words: (t) => `sign-in for ${t.slot} started`,
    input: (t) => ({
      subscriptionProviderId: t.provider,
      accountSlotId: t.slot,
      mode: 'device_code',
    }),
  });
  // Use the same bounded fetch lifecycle for initial review and conflict review.
  function readProvider(id: string) {
    return queryClient.fetchQuery({
      queryKey: ['settings', 'guided-provider-source', id],
      queryFn: ({ signal }) => readConfigSources(client, [serverConfigKey('provider', id)], signal),
      gcTime: 0,
      retry: false,
      staleTime: 0,
    });
  }
  const setup = useMutation({
    mutationFn: async (input: SetupRequest) => {
      const signal = recipient();
      async function requireRead(state: ChangeSnapshot) {
        const latest = () => changes.read().find((s) => s.id === state.id);
        const current = latest();
        if (current?.awaitingRead) await changes.readAgain(current);
        signal.throwIfAborted();
        const observed = latest();
        if (observed?.denied) throw new ApiCallError(403, 'Access denied.');
        if (!observed || observed.awaitingRead) throw new Error('Could not read the latest state.');
      }
      for (let step = nextStep.current; step < STEP_NAMES.length; step++) {
        signal.throwIfAborted();
        setFailedStep(step);
        if (step === 0) {
          if (!input.existing) {
            const result = await changes.forms
              .bind(createSlot, input.slotBase, baseFields, queryClient)
              .send?.();
            if (result?.phase === 'refused') throw new SetupRefusal(result, step);
            if (result?.phase !== 'confirmed') {
              setEndedAtUnknown(true);
              return;
            }
            // Saving the slot consumes this press even when reading the account list fails.
            nextStep.current = 1;
            setCompleted(1);
            setFailedStep(1);
            await requireRead(result);
          }
        }
        if (step === 1) {
          // Reuse the reviewed base across retries so an intervening create/removal is never
          // adopted silently without explicit review of the current server state.
          let base = reviewedProfileBaseRef.current;
          if (!base) {
            const [initialSource] = await readProvider(input.id);
            signal.throwIfAborted();
            if (!initialSource) throw new Error('Provider configuration source unavailable.');
            base = initialSource;
            reviewedProfileBaseRef.current = base;
          }
          if (base.exists) {
            throw new ApiCallError(409, `Provider "${input.id}" already exists.`, {
              code: 'config_revision_conflict',
            });
          }
          const form = changes.forms.bind(
            setupProfile,
            input,
            { values: {}, revision: base },
            queryClient
          );
          if (form.phase === 'check' && reviewedRefusalSource) form.discard();
          const result = await changes.forms
            .bind(setupProfile, input, { values: {}, revision: base }, queryClient)
            .send?.(undefined, { signal, confirmed: setProfile });
          signal.throwIfAborted();
          if (!result) return;
          if (result.phase === 'confirmed') {
            nextStep.current = 2;
            setCompleted(2);
            setFailedStep(2);
            await requireRead(result);
            if (profileOnlyAfterRefusalRef.current) {
              // Guided setup continues to device login only when the profile save answers directly
              // in the original run; a reviewed retry after refusal saves only the profile.
              nextStep.current = 2;
              setCompleted(2);
              setFailedStep(null);
              setSavedProfileOnly(true);
              onChanged();
              return;
            }
          } else if (result.phase === 'refused') {
            profileOnlyAfterRefusalRef.current = true;
            setReviewedSource(undefined);
            throw new SetupRefusal(result, step);
          } else if (result.phase === 'unknown') {
            // Guided setup continues to device login only when the save answers directly in this run.
            setEndedAtUnknown(true);
            return;
          } else {
            return;
          }
        }
        if (step === 2) {
          const prior = changes.get(JSON.stringify(['guided.profile', input.id]));
          if (prior?.awaitingRead) await requireRead(prior);
          // A diagnostics retry cannot turn a profile-only press into a login.
          if (profileOnlyAfterRefusalRef.current) {
            setSavedProfileOnly(true);
            setFailedStep(null);
            return;
          }
          const result = await changes.forms
            .bind(guidedLogin, input, { values: {}, revision: null }, queryClient)
            .send?.();
          if (result?.phase === 'refused') throw new SetupRefusal(result, step);
          if (result?.phase !== 'confirmed') {
            setEndedAtUnknown(true);
            return;
          }
        }
        if (step === 3) {
          const login = changes.forms.bind(
            guidedLogin,
            input,
            { values: {}, revision: null },
            queryClient
          ).state;
          if (!login || login.phase !== 'confirmed')
            throw new Error('Could not check account status.');
          await requireRead(login);
        }
        nextStep.current = step + 1;
        setCompleted(step + 1);
        setFailedStep(null);
        if (step === 0 || step === 3) onChanged();
      }
    },
  });

  // While showing the steps, render the actual submission. Only the form owns editable fields.
  const request = setup.variables ?? null;
  const { provider, id, slot, models, existing } = request
    ? { ...request, models: request.models.join(', ') }
    : slotForm.values;
  const slotReview = useSubscriptionCreationBase(
    client,
    provider,
    slot.trim(),
    !request && !existing && !disconnected
  );
  const profileChangeId = request ? JSON.stringify(['guided.profile', request.id]) : null;
  const profileChangeState = profileChangeId ? changes.get(profileChangeId) : undefined;
  const loginStatusKey = request
    ? [...settingsKeys.aiInterface, 'status', request.provider, request.slot]
    : [...settingsKeys.aiInterface, 'status', 'guided-setup', 'none'];
  const nextStep = useRef(0);
  async function reviewProfileRefusal() {
    if (reviewingConflict || !profileChangeId || profileChangeState?.phase !== 'refused') return;
    setReviewingConflict(true);
    try {
      if (request) setReviewedSource((await readProvider(request.id))[0]);
    } catch {
      setReviewedSource(undefined);
    } finally {
      setReviewingConflict(false);
    }
  }

  const profileConflict =
    !endedAtUnknown &&
    failedStep === 1 &&
    profileChangeState?.phase === 'refused' &&
    profileChangeState.status === 409;
  const loginObservation = useObservedQuery(
    {
      queryKey: loginStatusKey,
      queryFn: () =>
        client.operations['provider-subscription.account-status']({
          subscriptionProviderId: request?.provider as keyof typeof VENDORS,
          accountSlotId: request?.slot as string,
        }),
      enabled: false,
      gcTime: 0,
      retry: false,
    },
    {
      scope: { kind: 'server' },
      staleAfterMs: PROVIDER_READINESS_STALE_AFTER_MS,
    }
  );
  // The automatic status read after a refusal does not start a login observation.
  const login =
    completed >= 3 && loginObservation.kind === 'observed' ? loginObservation.data : null;
  const loginFailed = login?.status === 'error';
  const frozen = request !== null || slotForm.locked;
  const retainedSlots =
    accounts.find((row) => row.subscriptionProviderId === provider)?.accounts ?? [];
  const validSlot = existing
    ? retainedSlots.some((row) => row.accountSlotId === slot)
    : !!slot.trim();
  return (
    <div id="guided-subscription-setup" tabIndex={-1} className="outline-none">
      <Card className="flex min-w-0 flex-col gap-3" aria-label="Guided subscription setup">
        <h3 className="text-sm font-bold text-fg-strong">Add subscription Provider</h3>
        <Picker
          label="Setup subscription provider"
          items={Object.keys(VENDORS).map((key) => ({
            id: key,
            label: key === 'xai' ? 'xAI' : 'OpenAI Codex',
          }))}
          selectedKey={provider}
          onSelectionChange={(key) => {
            if (key === 'xai' || key === 'openai-codex')
              slotForm.edit({ provider: key, ...(existing ? { slot: '' } : {}) });
          }}
          isDisabled={frozen || disconnected}
        />
        <TextField
          label="Setup Provider id"
          value={id}
          onChange={(id) => slotForm.edit({ id })}
          isDisabled={frozen || disconnected}
        />
        <Switch
          isSelected={existing}
          onChange={(existing) => slotForm.edit({ existing, slot: '' })}
          isDisabled={frozen || disconnected}
        >
          Use a retained account slot
        </Switch>
        {existing ? (
          <Picker
            label="Setup retained slot"
            items={retainedSlots.map((row) => ({ id: row.accountSlotId, label: row.displayName }))}
            selectedKey={slot}
            onSelectionChange={(key) => {
              if (typeof key === 'string') slotForm.edit({ slot: key });
            }}
            isDisabled={frozen || disconnected}
          />
        ) : (
          <TextField
            label="Setup account slot"
            value={slot}
            onChange={(slot) => slotForm.edit({ slot })}
            isDisabled={frozen || disconnected}
          />
        )}
        <TextField
          label="Setup models"
          value={models}
          onChange={(models) => slotForm.edit({ models })}
          isDisabled={frozen || disconnected}
          description={
            provider === 'openai-codex'
              ? 'Exact native IDs, separated by commas (for example: openai-codex/gpt-6.3-astra, openai-codex/gpt-6.2-sol, openai-codex/gpt-6.1-terra, openai-codex/gpt-6-luna). Include a model for the Assistant’s default tier (core).'
              : 'Exact native IDs, separated by commas (for example: grok-4.7). Include a model for the Assistant’s default tier (core).'
          }
        />
        {request ? (
          <div role="status" className="flex flex-col gap-1 text-xs text-fg-muted">
            {STEP_NAMES.map((name, index) => (
              <p key={name}>
                {name}:{' '}
                {completed > index
                  ? index === 0 && request.existing
                    ? 'retained slot selected'
                    : 'completed'
                  : failedStep === index && endedAtUnknown
                    ? 'outcome unknown — guided setup stopped here. Use the pending change notice above to retry this change or leave it unresolved. Once the provider is saved, check the account card and sign in if needed.'
                    : failedStep === index && setup.isError
                      ? setup.error instanceof SetupRefusal
                        ? setup.error.message
                        : failureMessage(setup.error, name.toLowerCase())
                      : failedStep === index
                        ? 'pending'
                        : 'not started'}
              </p>
            ))}
          </div>
        ) : null}
        {profileConflict && reviewedRefusalSource ? (
          <InlineAlert
            variant="notice"
            message={
              reviewedRefusalSource.exists
                ? `Provider "${request?.id}" already exists at revision ${reviewedRefusalSource.currentRevisionId}. Start another setup with a different id.`
                : reviewedRefusalSource.currentRevisionId
                  ? `Provider "${request?.id}" was previously removed at revision ${reviewedRefusalSource.currentRevisionId}. Retrying saves only the provider profile. ${ACCOUNT_GUIDANCE}`
                  : `Provider "${request?.id}" is not created yet. Retrying saves only the provider profile. ${ACCOUNT_GUIDANCE}`
            }
          />
        ) : null}
        {profile?.revisionId ? (
          <>
            <p className="text-xs text-fg">Profile saved revision: {profile.revisionId}</p>
            <ActivationNotices horizons={profile.horizons} warnings={profile.warnings} />
            {loginFailed ? (
              <InlineAlert
                message={login.message ?? 'Check the account before starting another login.'}
              />
            ) : (
              <p className="text-xs text-fg-muted">
                {savedProfileOnly
                  ? ACCOUNT_GUIDANCE
                  : 'Complete device login to connect the account slot. The provider profile activates as reported above once saved and signed in.'}
              </p>
            )}
          </>
        ) : null}
        {login?.status === 'pending' ? (
          <p className="text-xs text-fg">
            Open{' '}
            <a
              className="text-accent underline"
              href={projectSafeValue(login.interaction.verificationUrl) as string}
              target="_blank"
              rel="noreferrer"
            >
              {projectSafeValue(login.interaction.verificationUrl) as string}
            </a>{' '}
            and enter <code>{projectSafeValue(login.interaction.userCode) as string}</code>
          </p>
        ) : null}
        {endedAtUnknown ? null : profileConflict && !reviewedRefusalSource && request ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={disconnected || reviewingConflict}
            onPress={() => void reviewProfileRefusal()}
          >
            Review current state
          </Button>
        ) : profileConflict && reviewedRefusalSource && !reviewedRefusalSource.exists && request ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={disconnected || setup.isPending}
            onPress={() => {
              profileOnlyAfterRefusalRef.current = true;
              reviewedProfileBaseRef.current = reviewedRefusalSource;
              if (profileChangeState) changes.dismiss(profileChangeState);
              setup.mutate(request);
            }}
          >
            Retry profile creation on reviewed revision
          </Button>
        ) : setup.isError && failedStep !== null && !profileConflict && request ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={
              disconnected ||
              setup.isPending ||
              (failedStep === 1 && !request.existing && slotForm.state?.awaitingRead)
            }
            onPress={() => setup.mutate(request)}
          >
            Retry {STEP_NAMES[failedStep]!.toLowerCase()}
          </Button>
        ) : null}
        {!request ? <BlockedBy change={slotForm.by} /> : null}
        {!request && !existing && slotReview.isError ? (
          <InlineAlert
            message="Could not confirm an available account slot."
            onRetry={() => void slotReview.refetch()}
          />
        ) : null}
        {!request ? (
          <Button
            size="sm"
            isDisabled={
              disconnected ||
              !slotForm.send ||
              !ProviderApiKeyProfileIdSchema.safeParse(id.trim()).success ||
              !validSlot ||
              (!existing && (!slotReview.isSuccess || slotReview.isFetching)) ||
              !models.trim()
            }
            onPress={() => {
              if (!validSlot) return;
              const input = {
                provider,
                id: id.trim(),
                slot: slot.trim(),
                models: models
                  .split(',')
                  .map((model) => model.trim())
                  .filter(Boolean),
                existing,
                ...(!existing && slotReview.data ? { slotBase: slotReview.data } : {}),
              };
              profileOnlyAfterRefusalRef.current = false;
              setEndedAtUnknown(false);
              setSavedProfileOnly(false);
              setup.mutate(input);
            }}
          >
            Add subscription Provider
          </Button>
        ) : null}
        {request && !setup.isPending ? (
          <ActionButton
            isQuiet
            size="sm"
            onPress={() => {
              slotForm.discard();
              setReviewedSource(undefined);
              setCompleted(0);
              setFailedStep(null);
              setEndedAtUnknown(false);
              setSavedProfileOnly(false);
              setProfile(null);
              profileOnlyAfterRefusalRef.current = false;
              reviewedProfileBaseRef.current = null;
              nextStep.current = 0;
              setup.reset();
            }}
          >
            Start another setup
          </ActionButton>
        ) : null}
        <p className="text-xs text-fg-muted">
          Each step has its own owner. Completed steps are retained after failure; no automatic
          rollback occurs.
        </p>
      </Card>
    </div>
  );
}

/** Parses source locally for exact JSONC edits; the server still admits the complete candidate. */
function parseObject(content: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(content, errors, { allowTrailingComma: true });
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected JSONC object.');
  return value as Record<string, unknown>;
}

function tryParseRoutes(draft: string): Array<Record<string, unknown>> | null {
  const errors: ParseError[] = [];
  const value: unknown = parse(draft, errors, { allowTrailingComma: true });
  if (errors.length || !Array.isArray(value)) return null;
  if (value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) return null;
  return value as Array<Record<string, unknown>>;
}

function isPresetRoutesDraft(draft: string): boolean {
  const errors: ParseError[] = [];
  const value: unknown = parse(draft, errors, { allowTrailingComma: true });
  return !errors.length && value === 'preset';
}

const PRESET_ROOT_CONTROL_KEYS = new Set([
  'schemaVersion',
  'requiredFeatures',
  'tiers',
  'extensions',
]);

interface StructuredPresetRow {
  readonly provider: string;
  readonly model: string;
}

/**
 * Strictly parses one preset tier from raw JSONC AST without losing untouched values or accepting
 * duplicate control keys or unknown entry fields.
 */
function parseStrictPresetTier(content: string, tier: string): StructuredPresetRow[] {
  const errors: ParseError[] = [];
  const root = parseTree(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0 || !root || root.type !== 'object') {
    throw new Error('Preset source is not valid JSONC.');
  }
  assertNoDuplicateJsoncKeys(root, PRESET_ROOT_CONTROL_KEYS);
  const tiersProp = root.children?.find(
    (child) =>
      child.type === 'property' && child.children?.[0]?.value === 'tiers' && child.children[1]
  );
  const tiersNode = tiersProp?.children?.[1];
  if (!tiersNode || tiersNode.type !== 'object') {
    throw new Error('Preset tiers object is missing.');
  }
  assertNoDuplicateJsoncKeys(tiersNode);
  const tierProp = tiersNode.children?.find(
    (child) => child.type === 'property' && child.children?.[0]?.value === tier && child.children[1]
  );
  const tierNode = tierProp?.children?.[1];
  if (!tierNode || tierNode.type !== 'array') {
    throw new Error(`Preset tier ${tier} not found.`);
  }
  const rows: StructuredPresetRow[] = [];
  for (const itemNode of tierNode.children ?? []) {
    if (itemNode.type !== 'object' || !itemNode.children) {
      throw new Error('Preset entry must be an object.');
    }
    assertNoDuplicateJsoncKeys(itemNode);
    const keys = itemNode.children
      .filter((prop) => prop.type === 'property' && prop.children?.[0])
      .map((prop) => String(prop.children![0]!.value));
    if (keys.length !== 2 || !keys.includes('provider') || !keys.includes('model')) {
      throw new Error('Preset entry contains unsupported or missing fields.');
    }
    const value = getNodeValue(itemNode) as Record<string, unknown>;
    if (typeof value.provider !== 'string' || typeof value.model !== 'string') {
      throw new Error('Preset entry provider and model must be strings.');
    }
    rows.push({ provider: value.provider, model: value.model });
  }
  return rows;
}

function displayPreset(rows: readonly StructuredPresetRow[]) {
  return rows
    .map(({ provider, model }) => `${projectSafeValue(provider)} / ${projectSafeValue(model)}`)
    .join('\n');
}

/** Minimal ordered preset-tier editor (see, reorder, add, remove; raw editing stays in Configuration). */
function PresetTierEditor({
  rows,
  onChange,
  disabled,
}: {
  rows: readonly StructuredPresetRow[];
  onChange: (value: StructuredPresetRow[]) => void;
  disabled: boolean;
}) {
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= rows.length) return;
    const next = rows.slice();
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    onChange(next);
  };
  return (
    <ol aria-label="Preset models" className="flex flex-col gap-3">
      {rows.map((entry, index) => {
        const place = memberPlace(index);
        const displayProvider = String(projectSafeValue(entry.provider));
        const displayModel = String(projectSafeValue(entry.model));
        const opaqueProvider = displayProvider !== entry.provider;
        const opaqueModel = displayModel !== entry.model;
        const update = (field: 'provider' | 'model', value: string) => {
          const next = rows.slice();
          next[index] = { ...entry, [field]: value };
          onChange(next);
        };
        return (
          <li key={place} className="flex flex-col gap-2">
            <p className="text-base text-fg">
              {index + 1} {place}
            </p>
            <TextField
              label={`Provider, ${place}`}
              value={displayProvider}
              onChange={(value) => {
                if (!opaqueProvider) update('provider', value);
              }}
              isReadOnly={opaqueProvider}
              description={
                opaqueProvider
                  ? 'Preserved verbatim on reorder; edit this value in Configuration.'
                  : undefined
              }
              isDisabled={disabled}
            />
            <TextField
              label={`Model, ${place}`}
              value={displayModel}
              onChange={(value) => {
                if (!opaqueModel) update('model', value);
              }}
              isReadOnly={opaqueModel}
              description={
                opaqueModel
                  ? 'Preserved verbatim on reorder; edit this value in Configuration.'
                  : undefined
              }
              isDisabled={disabled}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                isDisabled={disabled || index === 0}
                aria-label={`Move up ${place}`}
                onPress={() => move(index, -1)}
              >
                Move up
              </Button>
              <Button
                variant="secondary"
                isDisabled={disabled || index === rows.length - 1}
                aria-label={`Move down ${place}`}
                onPress={() => move(index, 1)}
              >
                Move down
              </Button>
              <Button
                variant="negative"
                fillStyle="outline"
                isDisabled={disabled}
                aria-label={`Remove ${place}`}
                onPress={() => onChange(rows.filter((_, item) => item !== index))}
              >
                Remove
              </Button>
            </div>
          </li>
        );
      })}
      <div>
        <Button
          variant="secondary"
          isDisabled={disabled}
          onPress={() => onChange([...rows, { provider: '', model: '' }])}
        >
          Add model
        </Button>
      </div>
    </ol>
  );
}

/** Ordered member chain. Move controls rewrite the same routes draft the JSONC save writes. */
function RouteChainEditor({
  draft,
  onChange,
  disabled,
}: {
  draft: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const rowKeys = useRef<number[]>([]);
  const nextRow = useRef(0);
  if (isPresetRoutesDraft(draft)) {
    return (
      <p className="text-sm text-fg-muted">
        OpenKit chooses the models for this name from the default model preset and the providers you
        connected. To choose them yourself, replace the route source with a list.
      </p>
    );
  }
  const routes = tryParseRoutes(draft);
  if (!routes) {
    return (
      <p className="text-sm text-fg-muted">
        Route list is not an ordered array. Correct the route source, then the member chain can
        move.
      </p>
    );
  }
  const commit = (next: Array<Record<string, unknown>>) => onChange(JSON.stringify(next, null, 2));
  // Draft rows can have an empty id, and that id is edited in place. The key stays on the row,
  // moves with it, and is not written into the route JSON.
  const keysFor = (count: number) => {
    const keys = rowKeys.current;
    while (keys.length < count) keys.push(nextRow.current++);
    if (keys.length > count) keys.splice(count);
    return keys;
  };
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= routes.length) return;
    const next = routes.slice();
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    const keys = keysFor(routes.length);
    const [rowKey] = keys.splice(index, 1);
    keys.splice(target, 0, rowKey!);
    commit(next);
  };
  const keys = keysFor(routes.length);
  return (
    <ol aria-label="Route members" className="flex flex-col gap-3">
      {routes.map((route, index) => {
        const place = memberPlace(index);
        const rowKey = keys[index]!;
        const update = (key: string, value: string) => {
          const next = routes.slice();
          next[index] = { ...route, [key]: value };
          commit(next);
        };
        const isNested = typeof route.logicalModelId === 'string';
        return (
          <li key={rowKey} className="flex flex-col gap-2">
            <p className="text-base text-fg">
              {index + 1} {place}
            </p>
            {isNested ? (
              <TextField
                label={`Nested model, ${place}`}
                value={typeof route.logicalModelId === 'string' ? route.logicalModelId : ''}
                onChange={(value) => update('logicalModelId', value)}
                isDisabled={disabled}
              />
            ) : (
              <>
                <TextField
                  label={`Provider profile, ${place}`}
                  value={typeof route.providerProfileId === 'string' ? route.providerProfileId : ''}
                  onChange={(value) => update('providerProfileId', value)}
                  isDisabled={disabled}
                />
                <TextField
                  label={`Provider-native model, ${place}`}
                  value={typeof route.providerModel === 'string' ? route.providerModel : ''}
                  onChange={(value) => update('providerModel', value)}
                  isDisabled={disabled}
                />
              </>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                isDisabled={disabled || index === 0}
                aria-label={`Move up ${place}`}
                onPress={() => move(index, -1)}
              >
                Move up
              </Button>
              <Button
                variant="secondary"
                isDisabled={disabled || index === routes.length - 1}
                aria-label={`Move down ${place}`}
                onPress={() => move(index, 1)}
              >
                Move down
              </Button>
              <Button
                variant="negative"
                fillStyle="outline"
                isDisabled={disabled || routes.length < 2}
                aria-label={`Remove ${place}`}
                onPress={() => {
                  keysFor(routes.length).splice(index, 1);
                  commit(routes.filter((_, item) => item !== index));
                }}
              >
                Remove
              </Button>
            </div>
            <details>
              <summary className="cursor-pointer text-sm text-fg">Member id</summary>
              <TextField
                label={`Route id, ${place}`}
                value={typeof route.id === 'string' ? route.id : ''}
                onChange={(value) => update('id', value)}
                isDisabled={disabled}
              />
            </details>
          </li>
        );
      })}
      <div>
        <Button
          variant="secondary"
          isDisabled={disabled}
          onPress={() => {
            keysFor(routes.length).push(nextRow.current++);
            commit([...routes, { id: '', providerProfileId: '', providerModel: '' }]);
          }}
        >
          Add member
        </Button>
      </div>
    </ol>
  );
}

/** An exact catalog-entry, preset, or ordered-route editor over S2 config operations. */
function GatewayEditor({
  client,
  disconnected,
  target,
  visible,
  onChanged,
}: {
  client: CoreClient;
  disconnected: boolean;
  visible: boolean;
  target:
    | { type: 'metadata'; key: string; model: string }
    | { type: 'preset'; tier: string }
    | { type: 'routing'; id: string }
    | { type: 'transcription' };
  onChanged: () => void;
}) {
  const configKey =
    target.type === 'metadata'
      ? serverConfigKey('model-catalog')
      : target.type === 'preset'
        ? serverConfigKey('model-presets')
        : serverConfigKey('gateway');
  const defaultContent =
    target.type === 'metadata'
      ? DEFAULT_MODEL_CATALOG_TEXT
      : target.type === 'preset'
        ? DEFAULT_MODEL_PRESETS_TEXT
        : undefined;
  const readFields = useCallback(
    (content: string) => {
      const fields = {
        draft: undefined as string | undefined,
        presetRows: [] as StructuredPresetRow[],
        strategy: 'order' as GatewayRoutingStrategy,
        pick: '',
        autoFailover: true,
      };
      if (target.type === 'preset') {
        fields.presetRows = parseStrictPresetTier(content, target.tier);
        return { fields };
      }
      const source = parseObject(content);
      let value: unknown;
      if (target.type === 'metadata') {
        const providers = source.providers as
          | Record<string, { models?: Record<string, unknown> }>
          | undefined;
        value = providers?.[target.key]?.models?.[target.model] ?? {};
      } else if (target.type === 'routing') {
        const model = (
          source.logicalModels as {
            id: string;
            routes: 'preset' | unknown[];
            routing?: { strategy?: GatewayRoutingStrategy; pick?: string };
          }[]
        ).find((model) => model.id === target.id);
        if (!model || (model.routes !== 'preset' && !Array.isArray(model.routes))) {
          throw new Error('Expected a preset or an ordered list of routes.');
        }
        value = model.routes;
        fields.strategy = model.routing?.strategy ?? 'order';
        fields.pick = model.routing?.pick ?? '';
      } else {
        const authored = source.transcription as
          | { routes?: unknown; routing?: { autoFailover?: boolean } }
          | null
          | undefined;
        value = authored === undefined ? [] : authored?.routes;
        if (!Array.isArray(value)) throw new Error('Expected transcription.routes to be an array.');
        fields.autoFailover = authored?.routing?.autoFailover ?? true;
      }
      // Keep projections outside the editable source, including when a pin captures its routes.
      const text = JSON.stringify(value, null, 2);
      const projection = JSON.stringify(projectSafeValue(value), null, 2);
      if (projection !== text) return { fields, projection };
      fields.draft = text;
      return { fields };
    },
    [target]
  );
  const decode = useCallback((content: string) => readFields(content).fields, [readFields]);
  type Fields = ReturnType<typeof decode>;
  function encode(content: string, { presetRows, draft, strategy, pick, autoFailover }: Fields) {
    const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
    if (target.type === 'preset') {
      content = applyEdits(content, modify(content, ['tiers', target.tier], presetRows, options));
    } else {
      const source = parseObject(content);
      const errors: ParseError[] = [];
      const value: unknown =
        draft === undefined ? undefined : parse(draft, errors, { allowTrailingComma: true });
      if (errors.length) throw new Error('Invalid JSON.');
      if (target.type === 'metadata') {
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error('An editable metadata object is required.');
        content = applyEdits(
          content,
          modify(content, ['providers', target.key, 'models', target.model], value, options)
        );
      } else if (target.type === 'routing') {
        if (draft !== undefined && value !== 'preset' && !Array.isArray(value))
          throw new Error('Routes must be "preset" or a list of route members.');
        const index = (source.logicalModels as { id: string }[]).findIndex(
          (model) => model.id === target.id
        );
        if (index < 0) throw new Error('Model route no longer authored.');
        // A display projection cannot replace the authored routes, even on a strategy-only save.
        if (draft !== undefined) {
          content = applyEdits(
            content,
            modify(content, ['logicalModels', index, 'routes'], value, options)
          );
        }
        const trimmedPick = pick.trim();
        // Setting the strategy first creates a missing routing block; a removal inside one would throw.
        content = applyEdits(
          content,
          modify(content, ['logicalModels', index, 'routing', 'strategy'], strategy, options)
        );
        content = applyEdits(
          content,
          modify(content, ['logicalModels', index, 'routing', 'autoFailover'], undefined, options)
        );
        content = applyEdits(
          content,
          modify(
            content,
            ['logicalModels', index, 'routing', 'pick'],
            value !== 'preset' && strategy === 'manual' && trimmedPick ? trimmedPick : undefined,
            options
          )
        );
      } else {
        if (draft === undefined) {
          return applyEdits(
            content,
            modify(content, ['transcription', 'routing', 'autoFailover'], autoFailover, options)
          );
        }
        if (!Array.isArray(value)) throw new Error('Routes must be an ordered array.');
        content = applyEdits(
          content,
          modify(
            content,
            ['transcription'],
            value.length === 0 ? undefined : { routes: value, routing: { autoFailover } },
            options
          )
        );
      }
    }
    return content;
  }
  const editor = useConfigFields(
    client,
    configKey,
    [...settingsKeys.aiInterface, 'source', configKey.kind],
    decode,
    encode,
    {
      draft: 'Configuration',
      presetRows: 'Presets',
      strategy: 'Strategy',
      pick: 'Manual choice',
      autoFailover: 'Automatic failover',
    },
    {
      dependsOn: (latest) => ({
        pick: latest?.draft === undefined ? ['strategy'] : ['strategy', 'draft'],
      }),
      display: (field, values) => {
        if (field === 'presetRows') return displayPreset(values.presetRows);
        if (field === 'draft' && values.draft === undefined) return 'Some values are hidden.';
        return undefined;
      },
      allowAbsent: target.type === 'metadata' || target.type === 'preset',
      ...(defaultContent ? { defaultContent } : {}),
      noticeScope: 'gateway',
      changeSlot: JSON.stringify(['gateway-editor', target]),
      reason:
        target.type === 'metadata'
          ? `Update model catalog entry ${target.key}/${target.model}`
          : target.type === 'preset'
            ? `Update model preset tier ${target.tier}`
            : target.type === 'transcription'
              ? 'Update transcription route chain'
              : `Update routes for model ${target.id}`,
    }
  );
  const { current, read, save, invalid } = editor;
  const fields = current?.value;
  function edit(change: Partial<Fields>) {
    if (fields) editor.edit(change);
  }
  const hidden = target.type !== 'preset' && fields?.draft === undefined;
  const sourceText =
    fields?.draft ??
    (hidden && read.data ? readFields(read.data.base.content).projection : undefined) ??
    '';
  const preset = target.type === 'routing' && isPresetRoutesDraft(sourceText);
  const unresolvedPin =
    preset &&
    fields?.strategy === 'manual' &&
    !!fields.pick.trim() &&
    editor.written.includes('pick');
  const unresolvedFailover =
    target.type === 'transcription' &&
    editor.written.includes('autoFailover') &&
    tryParseRoutes(sourceText)?.length === 0;
  const cannotSave =
    disconnected ||
    editor.blocked ||
    unresolvedPin ||
    unresolvedFailover ||
    (target.type === 'metadata' && hidden);
  function submit() {
    if (cannotSave) return;
    editor.submit(() => {
      onChanged();
    });
  }
  if (!visible) {
    if (target.type === 'metadata' && save.data?.revisionId)
      return <p role="status">Model metadata was saved.</p>;
    return save.isError ? (
      <InlineAlert message={failureMessage(save.error, 'Configuration save')} />
    ) : (
      <Skeleton lines={3} />
    );
  }
  const saveButton = (
    <Button size="sm" isDisabled={cannotSave} onPress={submit}>
      {target.type === 'metadata'
        ? 'Save extension'
        : target.type === 'preset'
          ? 'Save preset'
          : target.type === 'transcription'
            ? 'Save transcription chain'
            : 'Save routes'}
    </Button>
  );
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {target.type === 'metadata' && save.data?.revisionId ? (
        <p role="status">Model metadata was saved.</p>
      ) : null}
      {read.isLoading ? (
        <Skeleton lines={3} />
      ) : read.isError && !invalid ? (
        <InlineAlert message={failureMessage(read.error, 'Source read')} onRetry={editor.check} />
      ) : null}
      {invalid ? (
        <InlineAlert
          message={
            target.type === 'preset'
              ? 'Model presets contain invalid structure, duplicate keys, or unsupported fields and cannot be edited here. Inspect Model presets in Configuration and retry.'
              : 'Authored source is invalid or the selected model route is missing. Inspect Configuration and retry.'
          }
          onRetry={editor.check}
        />
      ) : null}
      {editor.notice((latest) =>
        target.type === 'preset'
          ? displayPreset(latest.presetRows) || 'No entries'
          : [
              latest.draft ?? 'Some values are hidden.',
              target.type === 'routing'
                ? `${latest.strategy} ${latest.pick}`
                : target.type === 'transcription'
                  ? `Automatic failover: ${latest.autoFailover}`
                  : '',
            ].join('\n')
      )}
      {!current && target.type === 'metadata' && save.data?.revisionId ? saveButton : null}
      {current && fields ? (
        <>
          <p role="status" className="text-sm text-fg-muted">
            Read revision: {current.base.currentRevisionId ?? 'Not created yet'}
          </p>
          {target.type === 'preset' ? (
            <PresetTierEditor
              rows={fields.presetRows}
              onChange={(presetRows) => edit({ presetRows })}
              disabled={disconnected || editor.locked}
            />
          ) : null}
          {hidden ? (
            <p className="text-sm text-fg-muted">
              Some values are hidden. Edit the source in Configuration.
            </p>
          ) : null}
          {target.type === 'routing' || target.type === 'transcription' ? (
            <RouteChainEditor
              draft={sourceText}
              onChange={(draft) => edit({ draft })}
              disabled={hidden || disconnected || editor.locked}
            />
          ) : null}
          {target.type !== 'preset' ? (
            <details {...(target.type === 'metadata' ? { open: true } : {})}>
              <summary className="cursor-pointer text-sm text-fg">
                {target.type === 'metadata' ? 'Extension source' : 'Route source'}
              </summary>
              <TextAreaField
                spellCheck="false"
                label={
                  target.type === 'metadata' ? 'Extension metadata JSON' : 'Ordered routes JSON'
                }
                value={sourceText}
                onChange={(draft) => edit({ draft })}
                isDisabled={hidden || disconnected || editor.locked}
                monospace
              />
            </details>
          ) : null}
          {unresolvedFailover ? (
            <p role="alert">
              Automatic failover needs a transcription route. Add a route or undo the switch change
              before saving.
            </p>
          ) : null}
          {target.type === 'routing' ? (
            <div className="flex flex-col gap-2">
              <Picker
                label="Routing strategy"
                items={[
                  { id: 'order', label: 'Order' },
                  { id: 'manual', label: 'Manual' },
                  { id: 'rotate', label: 'Rotate' },
                  { id: 'smart', label: 'Smart' },
                ]}
                selectedKey={fields.strategy}
                onSelectionChange={(key) => {
                  if (key === 'order' || key === 'manual' || key === 'rotate' || key === 'smart') {
                    edit({ strategy: key });
                  }
                }}
                isDisabled={disconnected || editor.locked}
              />
              {unresolvedPin ? (
                <p role="alert">
                  A preset cannot use a pinned member. Clear the pin or enter a list of routes
                  before saving.
                </p>
              ) : null}
              {fields.strategy === 'manual' && (!preset || unresolvedPin) ? (
                <TextField
                  label="Pinned direct member id (optional)"
                  value={fields.pick}
                  onChange={(pick) => edit({ pick })}
                  isDisabled={disconnected || editor.locked}
                />
              ) : null}
            </div>
          ) : target.type === 'transcription' ? (
            <Switch
              isSelected={fields.autoFailover}
              onChange={(autoFailover) => edit({ autoFailover })}
              isDisabled={disconnected || editor.locked}
            >
              Automatic failover
            </Switch>
          ) : target.type === 'metadata' ? (
            <p className="text-xs text-fg-muted">
              Exact key {target.key} / {target.model}. Omitted leaves inherit; explicit false, zero
              and empty arrays are preserved. Profile overrides still win. Removing a leaf restores
              inheritance.
            </p>
          ) : null}
          {(save.isError || save.data?.checked.valid === false) && !editor.issue ? (
            <InlineAlert
              message={
                save.data?.checked.valid === false && save.data.checked.errors.length > 0
                  ? save.data.checked.errors.map(redactSecretShapedText).join(' ')
                  : failureMessage(save.error, 'Configuration save')
              }
              onRetry={cannotSave ? undefined : submit}
            />
          ) : null}
          {save.data?.revisionId ? (
            <>
              <p role="status" className="text-xs text-fg">
                Saved revision: {save.data.revisionId}
              </p>
              <ActivationNotices horizons={save.data.horizons} warnings={save.data.warnings} />
            </>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {!invalid ? saveButton : null}
            <Button
              size="sm"
              variant="secondary"
              isDisabled={read.isFetching || save.isPending}
              onPress={editor.check}
            >
              Reload source revision
            </Button>
          </div>
          <p className="text-sm text-fg-muted">
            Saving commits and activates according to the server-reported activation horizon.
          </p>
        </>
      ) : null}
    </div>
  );
}

/** Displays each typed metadata leaf directly, preserving false, zero, empty arrays and unknown source. */
function MetadataValue({
  label,
  leaf,
}: {
  label: string;
  leaf: { value: unknown; source: string | null };
}) {
  return (
    <p className="text-sm text-fg">
      {label}:{' '}
      {leaf.value === null
        ? 'Unknown'
        : Array.isArray(leaf.value)
          ? leaf.value.length
            ? leaf.value.join(', ')
            : '[]'
          : String(leaf.value)}{' '}
      · {leaf.source?.replaceAll('-', ' ') ?? 'not reported'}
    </p>
  );
}

/**
 * Published logical-model family.
 * A missing field stays unknown. Null means the members do not share one family.
 */
function familyLabel(model: GatewayModel): string {
  const contract = model.contract;
  const published =
    contract && Object.hasOwn(contract, 'modelFamilyId')
      ? contract.modelFamilyId
      : Object.hasOwn(model, 'modelFamilyId')
        ? model.modelFamilyId
        : undefined;
  if (published === undefined) return 'Family unknown';
  if (published === null) return 'mixed';
  return `Family ${published}`;
}

/** Compact contract line. The family is the separate published field. */
function contractSummary(model: GatewayModel): string {
  const contract = model.contract;
  const reasoning = contract?.reasoning == null ? 'unknown' : contract.reasoning ? 'on' : 'off';
  const effort = model.reasoningEffortLevels?.length
    ? model.reasoningEffortLevels.join(', ')
    : 'unknown';
  const capabilities = model.capabilities.length ? model.capabilities.join(', ') : 'none';
  return [
    `${formatLimit(contract?.context)} context`,
    `${formatLimit(contract?.output)} output`,
    formatModalities(contract?.inputModalities),
    capabilities,
    `reasoning ${reasoning}`,
    effort,
  ].join(' · ');
}

/** Context, price, and modalities for one set of profiles, collapsed off the route chain. */
function ModelMetadata({
  profiles,
  onEdit,
}: {
  profiles: ProviderRegistryEntry[];
  onEdit: (target: { type: 'metadata'; key: string; model: string }) => void;
}) {
  const rows = profiles.flatMap((profile) =>
    (profile.modelDetails ?? []).map((model) => ({ profile, model }))
  );
  if (rows.length === 0) return null;
  return (
    <details>
      <summary className="cursor-pointer text-sm text-fg">Model details</summary>
      <div className="mt-2 flex flex-col gap-3">
        {rows.map(({ profile, model }) => (
          <div key={`${profile.id}:${model.id}`} className="flex flex-col gap-1">
            <h4 className="text-sm font-bold text-fg-strong">
              {profile.displayName} / {model.id}
            </h4>
            <MetadataValue label="Context" leaf={model.context} />
            <MetadataValue label="Output" leaf={model.output} />
            <MetadataValue label="Input modalities" leaf={model.inputModalities} />
            <MetadataValue label="Output modalities" leaf={model.outputModalities} />
            <MetadataValue label="Reasoning" leaf={model.reasoning} />
            <MetadataValue label="Reasoning levels" leaf={model.reasoningEffortLevels} />
            <details>
              <summary className="cursor-pointer text-sm text-fg">
                Model pricing (USD per million tokens)
              </summary>
              <MetadataValue label="Input price" leaf={model.cost.input} />
              <MetadataValue label="Output price" leaf={model.cost.output} />
              <MetadataValue label="Cache read price" leaf={model.cost.cache_read} />
              <MetadataValue label="Cache write price" leaf={model.cost.cache_write} />
            </details>
            <div>
              <Button
                variant="secondary"
                onPress={() => {
                  if (profile.metadataKey)
                    onEdit({ type: 'metadata', key: profile.metadataKey, model: model.id });
                }}
              >
                Edit metadata {profile.metadataKey} / {model.id}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

/** Contract disclosure. The line stays hidden until the control is opened. */
function ContractDisclosure({ model }: { model: GatewayModel }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <ActionButton isQuiet aria-expanded={open} onPress={() => setOpen((value) => !value)}>
        Contract
      </ActionButton>
      {open ? (
        <p className="mt-2 text-sm text-fg">
          {contractSummary(model)} · <span>{familyLabel(model)}</span>
        </p>
      ) : null}
    </div>
  );
}

/** One Logical model as an ordered route. The editor stays on the same card. */
function LogicalModelCard({
  model,
  registry,
  slotNames,
  metadataProfiles,
  anchorRef,
  onEditRoute,
  onEditPreset,
  onEditMetadata,
}: {
  model: GatewayModel;
  registry: ProviderRegistryEntry[];
  slotNames: Readonly<Record<string, string>>;
  metadataProfiles: ProviderRegistryEntry[];
  anchorRef?: Ref<HTMLElement>;
  onEditRoute: () => void;
  onEditPreset?: () => void;
  onEditMetadata: (target: { type: 'metadata'; key: string; model: string }) => void;
}) {
  const routes = model.routes ?? [];
  const strategyCopy = routingStrategyCopy(model.routing);
  return (
    <Card>
      <section
        id={`gateway-model-${model.id}`}
        ref={anchorRef}
        tabIndex={anchorRef ? -1 : undefined}
        aria-label={model.displayName}
        className="flex min-w-0 flex-col gap-3 outline-none"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-lg font-heading text-fg-strong">{model.displayName}</h3>
        </div>
        {routes.length > 0 ? (
          <div className="flex flex-col gap-3">
            {routes.map((route, index) => {
              const concrete = isConcreteGatewayRoute(route);
              const profile = concrete
                ? registry.find((item) => item.id === route.providerProfileId)
                : undefined;
              const modelDetail = concrete
                ? profile?.modelDetails?.find((item) => item.id === route.providerModel)
                : undefined;
              const slot = slotLabel(profile, slotNames);
              const rotation = accountRotationLabel(routes, registry, index);
              return (
                <div key={route.id} className="flex flex-col gap-1">
                  {rotation ? <p className="text-sm text-fg">{rotation}</p> : null}
                  <ol className="flex flex-col gap-1" start={index + 1}>
                    <li className="flex flex-col gap-1">
                      <p className="text-base text-fg">
                        {index + 1} {memberPlace(index)}
                      </p>
                      <p className="text-base text-fg">
                        {concrete ? (
                          <>
                            {profile?.displayName ?? route.providerProfileId} ·{' '}
                            {route.providerModel}
                            {slot ? ` · ${slot}` : ''}
                          </>
                        ) : (
                          <>Nested model · {route.logicalModelId}</>
                        )}
                      </p>
                      <p className="text-sm text-fg">
                        {routeAvailabilityText(route, {
                          contextUnknown: modelDetail?.context.value === null,
                        })}
                      </p>
                    </li>
                  </ol>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-fg-muted">
            {model.routes ? 'No routes yet.' : 'status unknown'}
          </p>
        )}
        <div className="flex flex-col gap-1">
          <p className="text-base text-fg">{strategyCopy.state}</p>
          {strategyCopy.sentence ? (
            <p className="text-base text-fg">{strategyCopy.sentence}</p>
          ) : null}
        </div>
        <ContractDisclosure model={model} />
        {routes.length > 0 ? (
          <details>
            <summary className="cursor-pointer text-sm text-fg">Member ids</summary>
            <ul className="mt-2 flex flex-col gap-1">
              {routes.map((route, index) => (
                <li key={route.id} className="text-sm text-fg">
                  {memberPlace(index)}: {route.id}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {model.presetEntries !== undefined ? (
          <div className="flex flex-col gap-1">
            <p className="text-sm font-bold text-fg-strong">Default model preset</p>
            {model.presetEntries.length > 0 ? (
              <ol className="flex flex-col gap-1">
                {model.presetEntries.map((entry, index) => (
                  <li key={`${entry.provider}:${entry.model}`} className="text-sm text-fg">
                    {index + 1}. {entry.provider} · {entry.model} — {presetEntryStatusText(entry)}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-sm text-fg-muted">No preset entries configured.</p>
            )}
          </div>
        ) : null}
        <ModelMetadata profiles={metadataProfiles} onEdit={onEditMetadata} />
        <div className="flex flex-wrap gap-2">
          {onEditPreset ? (
            <Button variant="secondary" onPress={onEditPreset}>
              Edit preset
            </Button>
          ) : null}
          <Button variant="secondary" onPress={onEditRoute}>
            Edit route
          </Button>
        </div>
      </section>
    </Card>
  );
}

type GatewayEdit = Parameters<typeof GatewayEditor>[0]['target'];

const LLM_MODELS = [
  { id: 'qwen3-0.6b-q4_k_m', label: 'Qwen3 0.6B' },
  { id: 'qwen3-1.7b-q4_k_m', label: 'Qwen3 1.7B' },
] as const;

function useLocalAIChange(
  client: CoreClient,
  backendId: 'llama-cpp' | 'sherpa-onnx-asr',
  refresh: () => void
) {
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const recipient = useRecipient(backendId);
  const name = backendId === 'llama-cpp' ? 'Local Small LLM' : 'Local speech';
  const common = {
    labels: {},
    identity: () => [backendId],
    things: () => [['local-ai', backendId]],
    result: [...settingsKeys.aiInterface, 'local-ai'] as const,
    home: () => 'local-ai',
    reference: () => backendId,
  };
  const start = defineForm<null, { modelId: string; accepted: boolean }, null>()({
    ...common,
    labels: { modelId: 'Local LLM model', accepted: 'Model license' },
    id: 'local-ai.enable',
    operation: 'local-ai.enable',
    words: `${name} was enabled`,
    input: (_, { modelId, accepted }) => {
      if (!accepted) throw new Error('Accept the model license.');
      return { backendId, acceptLicense: true, ...(modelId ? { modelId } : {}) };
    },
  });
  const disable = defineForm<null, Record<never, never>, null>()({
    ...common,
    id: 'local-ai.disable',
    operation: 'local-ai.disable',
    words: `${name} was disabled`,
    input: () => ({ backendId }),
  });
  const state = changes.read().findLast((s) => s.home === 'local-ai' && s.reference === backendId);
  const form = changes.forms.bind(
    start,
    null,
    {
      values: { modelId: backendId === 'llama-cpp' ? LLM_MODELS[0].id : '', accepted: false },
      revision: null,
    },
    cache
  );
  return {
    form,
    busy: held(state) || form.locked,
    state,
    changes,
    enable: () => void form.send?.(undefined, { signal: recipient(), confirmed: refresh }),
    disable: () =>
      void changes.forms
        .bind(disable, null, { values: {}, revision: null }, cache)
        .send?.(undefined, { signal: recipient(), confirmed: refresh }),
  };
}

/** Small-LLM enable stays on the Gateway page. The default model is Qwen3 0.6B. */
export function LocalSmallLlmCard({
  client,
  disconnected,
  onChanged,
}: {
  client: CoreClient;
  disconnected: boolean;
  onChanged: () => void;
}) {
  const status = useObservedQuery(
    {
      queryKey: [...settingsKeys.aiInterface, 'local-ai'],
      queryFn: () => client.operations['local-ai.status']({}),
      retry: false,
    },
    {
      scope: { kind: 'server' },
      staleAfterMs: PROVIDER_READINESS_STALE_AFTER_MS,
    }
  );
  const refresh = () => {
    onChanged();
  };
  const llm =
    status.kind === 'observed'
      ? status.data.backends.find((backend) => backend.backendId === 'llama-cpp')
      : undefined;
  const statusError =
    status.kind === 'denied' || status.kind === 'failed'
      ? status.error
      : status.kind === 'observed'
        ? status.refreshError
        : null;
  const { changes, state, busy, form, enable, disable } = useLocalAIChange(
    client,
    'llama-cpp',
    refresh
  );
  const retryStatus = () => {
    if (state) changes.dismiss(state);
    void status.refetch();
  };
  return (
    <Card className="flex min-w-0 flex-col gap-2">
      <h3 className="text-base font-bold text-fg-strong">Local Small LLM</h3>
      {status.kind === 'loading' ? <Skeleton lines={2} /> : null}
      <ChangeStatus changes={changes} state={state} sources="reference" />
      {statusError ? (
        <InlineAlert
          message={failureMessage(statusError, 'Local Small LLM status')}
          onRetry={retryStatus}
        />
      ) : null}
      {llm ? (
        <>
          {status.kind === 'observed' ? (
            <ObservedState
              observedAt={status.observedAt}
              retained={status.retained}
              staleAfterMs={PROVIDER_READINESS_STALE_AFTER_MS}
              label="Local LLM observed"
            />
          ) : null}
          <p className="text-sm text-fg">
            {llm.phase}
            {llm.selectedModelId ? ` · ${llm.selectedModelId}` : ''}
          </p>
          {llm.license ? <p className="text-sm text-fg-muted">{llm.license}</p> : null}
          {llm.downloadBytes !== undefined ? (
            <p className="text-sm text-fg-muted">
              Download size: {llm.downloadBytes.toLocaleString('en-US')} bytes
            </p>
          ) : null}
          {llm.phase === 'downloading' && llm.bytesTotal ? (
            <p className="text-sm text-fg-muted">
              {llm.bytesReceived.toLocaleString('en-US')} / {llm.bytesTotal.toLocaleString('en-US')}{' '}
              bytes
            </p>
          ) : null}
          {llm.message ? <p className="text-sm text-fg-muted">{llm.message}</p> : null}
          {llm.enabled ? (
            <Button
              className="w-fit"
              variant="secondary"
              isDisabled={disconnected || busy}
              onPress={disable}
            >
              Disable local LLM
            </Button>
          ) : (
            <>
              <Picker
                label="Local LLM model"
                items={LLM_MODELS.map((model) => ({ id: model.id, label: model.label }))}
                selectedKey={form.values.modelId}
                onSelectionChange={(key) => {
                  if (key === LLM_MODELS[0].id || key === LLM_MODELS[1].id)
                    form.edit({ modelId: key });
                }}
                isDisabled={disconnected || busy}
              />
              <Switch
                isSelected={form.values.accepted}
                onChange={(accepted) => form.edit({ accepted })}
                isDisabled={disconnected || busy}
              >
                I accept the model license
              </Switch>
              <Button
                className="w-fit"
                isDisabled={disconnected || busy || !form.send || !form.values.accepted}
                onPress={enable}
              >
                Enable local LLM
              </Button>
            </>
          )}
        </>
      ) : null}
    </Card>
  );
}

function titleChoice(content: string): string | null {
  const id = parseObject(content).titleLogicalModelId;
  if (id === undefined) return null;
  if (typeof id !== 'string' || !id) throw new Error('Invalid title model.');
  return id;
}

/** Binds fresh thread titles to one model through S2 `config.apply`. */
export function TitleModelBinding({
  client,
  disconnected,
  diagnostics,
  onChanged,
}: {
  client: CoreClient;
  disconnected: boolean;
  diagnostics: ClientAppDiagnostics | undefined;
  onChanged: () => void;
}) {
  const active = diagnostics?.gateway.titleModelId ?? null;
  const editor = useConfigDraft(
    client,
    diagnostics ? serverConfigKey('gateway') : null,
    [...settingsKeys.aiInterface, 'source', 'gateway'],
    titleChoice,
    (content, selected) =>
      applyEdits(
        content,
        modify(content, ['titleLogicalModelId'], selected ?? undefined, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      ),
    {
      reason: 'Update title model in Models and providers',
      noticeScope: 'gateway',
      changeSlot: 'title-model',
    }
  );
  const { current, read, save } = editor;
  const selected = current?.value;
  const persisted = current && titleChoice(current.base.content);
  const pending = save.isPending;
  const blocked = disconnected || editor.blocked || pending || selected === persisted;
  function submit() {
    if (blocked) return;
    editor.submit(() => {
      onChanged();
    });
  }
  const feedback =
    (save.isError || save.data?.checked.valid === false) && !editor.issue ? (
      <InlineAlert
        message={
          save.data?.checked.valid === false && save.data.checked.errors.length > 0
            ? save.data.checked.errors.map(redactSecretShapedText).join(' ')
            : failureMessage(save.error, 'Save title model')
        }
        onRetry={diagnostics && !blocked ? submit : undefined}
      />
    ) : save.data?.revisionId ? (
      <ActivationNotices horizons={save.data.horizons} warnings={save.data.warnings} />
    ) : null;
  if (!diagnostics) return feedback;
  const items = [
    { id: 'none', model: null, label: 'Off' },
    ...diagnostics.gateway.models.map(({ id, displayName }) => ({
      id: `model:${id}`,
      model: id,
      label: displayName,
    })),
  ];
  if (selected && !items.some((item) => item.model === selected))
    items.push({ id: `model:${selected}`, model: selected, label: selected });
  const label = (id: string | null) => items.find((item) => item.model === id)?.label ?? id;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p>Active title model: {label(active)}</p>
      {read.isLoading ? (
        <Skeleton lines={2} />
      ) : read.isError ? (
        <InlineAlert
          message={failureMessage(read.error, 'Title model read')}
          onRetry={editor.check}
        />
      ) : null}
      {editor.notice(label)}
      {selected !== undefined ? (
        <>
          <Picker
            label="Title model"
            items={items}
            selectedKey={selected === null ? 'none' : `model:${selected}`}
            onSelectionChange={(key) => {
              const choice = items.find((item) => item.id === key);
              if (choice) editor.edit(choice.model);
            }}
            isDisabled={disconnected || pending}
          />
          <Button className="w-fit" variant="secondary" isDisabled={blocked} onPress={submit}>
            Save title model
          </Button>
          {editor.issue === 'changed' && !read.isError ? (
            <Button variant="secondary" isDisabled={read.isFetching} onPress={editor.check}>
              Reload source revision
            </Button>
          ) : null}
        </>
      ) : null}
      {feedback}
    </div>
  );
}

/** Speech enable stays on the Gateway page. */
export function LocalSpeechCard({
  client,
  disconnected,
  onChanged,
}: {
  client: CoreClient;
  disconnected: boolean;
  onChanged: () => void;
}) {
  const status = useObservedQuery(
    {
      queryKey: [...settingsKeys.aiInterface, 'local-ai'],
      queryFn: () => client.operations['local-ai.status']({}),
      retry: false,
    },
    {
      scope: { kind: 'server' },
      staleAfterMs: PROVIDER_READINESS_STALE_AFTER_MS,
    }
  );
  const refresh = () => {
    onChanged();
  };
  const speech =
    status.kind === 'observed'
      ? status.data.backends.find((backend) => backend.backendId === 'sherpa-onnx-asr')
      : undefined;
  const statusError =
    status.kind === 'denied' || status.kind === 'failed'
      ? status.error
      : status.kind === 'observed'
        ? status.refreshError
        : null;
  const { changes, state, busy, form, enable, disable } = useLocalAIChange(
    client,
    'sherpa-onnx-asr',
    refresh
  );
  const retryStatus = () => {
    if (state) changes.dismiss(state);
    void status.refetch();
  };
  return (
    <Card className="flex min-w-0 flex-col gap-2">
      <h3 className="text-base font-bold text-fg-strong">Local speech</h3>
      {status.kind === 'loading' ? <Skeleton lines={2} /> : null}
      <ChangeStatus changes={changes} state={state} sources="reference" />
      {statusError ? (
        <InlineAlert
          message={failureMessage(statusError, 'Local speech status')}
          onRetry={retryStatus}
        />
      ) : null}
      {speech ? (
        <>
          {status.kind === 'observed' ? (
            <ObservedState
              observedAt={status.observedAt}
              retained={status.retained}
              staleAfterMs={PROVIDER_READINESS_STALE_AFTER_MS}
              label="Local speech observed"
            />
          ) : null}
          <p className="text-sm text-fg">
            {speech.phase}
            {speech.selectedModelId ? ` · ${speech.selectedModelId}` : ''}
          </p>
          {speech.license ? <p className="text-sm text-fg-muted">{speech.license}</p> : null}
          {speech.downloadBytes !== undefined ? (
            <p className="text-sm text-fg-muted">
              Download size: {speech.downloadBytes.toLocaleString('en-US')} bytes
            </p>
          ) : null}
          {speech.phase === 'downloading' && speech.bytesTotal ? (
            <p className="text-sm text-fg-muted">
              {speech.bytesReceived.toLocaleString('en-US')} /{' '}
              {speech.bytesTotal.toLocaleString('en-US')} bytes
            </p>
          ) : null}
          {speech.message ? <p className="text-sm text-fg-muted">{speech.message}</p> : null}
          {speech.enabled ? (
            <Button
              className="w-fit"
              variant="secondary"
              isDisabled={disconnected || busy}
              onPress={disable}
            >
              Disable local speech
            </Button>
          ) : (
            <>
              <Switch
                isSelected={form.values.accepted}
                onChange={(accepted) => form.edit({ accepted })}
                isDisabled={disconnected || busy}
              >
                I accept the model license
              </Switch>
              <Button
                className="w-fit"
                isDisabled={disconnected || busy || !form.send || !form.values.accepted}
                onPress={enable}
              >
                Enable local speech
              </Button>
            </>
          )}
        </>
      ) : null}
    </Card>
  );
}

/** Logical-model route cards. Saving a route does not reload the runtime. */
export function GatewayConfiguration({
  client,
  disconnected,
  diagnostics,
  onChanged,
  slotNames = {},
}: {
  client: CoreClient;
  disconnected: boolean;
  diagnostics: ClientAppDiagnostics | undefined;
  onChanged: () => void;
  /** Display names keyed by `subscriptionProviderId/accountSlotId`. */
  slotNames?: Readonly<Record<string, string>>;
}) {
  const [searchParams] = useSearchParams();
  const requestedModel = searchParams.get('model')?.trim() ?? '';
  const listed =
    requestedModel.length > 0 &&
    diagnostics?.gateway.models.some((model) => model.id === requestedModel);
  const anchorRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (
      !requestedModel ||
      !diagnostics?.gateway.models.some((model) => model.id === requestedModel)
    )
      return;
    const node = anchorRef.current;
    if (!node) return;
    node.scrollIntoView?.({ block: 'nearest' });
    node.focus({ preventScroll: true });
  }, [requestedModel, diagnostics?.gateway.models]);
  const [editing, setEditing] = useState<GatewayEdit | null>(null);
  const registry = diagnostics?.providers.registry ?? [];
  const shownMetadata = new Set<string>();
  const cards = (diagnostics?.gateway.models ?? []).map((model) => {
    const metadataProfiles = registry.filter((profile) => {
      const named =
        model.routes?.some(
          (route) => isConcreteGatewayRoute(route) && route.providerProfileId === profile.id
        ) ?? false;
      if (!named || shownMetadata.has(profile.id) || !profile.modelDetails?.length) return false;
      shownMetadata.add(profile.id);
      return true;
    });
    return { model, metadataProfiles };
  });
  const unreferenced = registry.filter(
    (profile) => Boolean(profile.modelDetails?.length) && !shownMetadata.has(profile.id)
  );
  const editingModel =
    editing?.type === 'routing'
      ? diagnostics?.gateway.models.find((model) => model.id === editing.id)
      : editing?.type === 'preset'
        ? diagnostics?.gateway.models.find((model) => model.id === editing.tier)
        : undefined;
  const editorTitle =
    editing?.type === 'metadata'
      ? `Edit metadata ${editing.key} / ${editing.model}`
      : editing?.type === 'preset'
        ? 'Edit preset'
        : editing?.type === 'transcription'
          ? 'Edit transcription chain'
          : 'Edit route';
  const gatewayModelNotice = diagnostics?.gateway.modelNotice;
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-labelledby={diagnostics ? 'gateway-in-use' : undefined}
    >
      {diagnostics ? (
        <>
          <h2 id="gateway-in-use" className="text-lg font-heading text-fg-strong">
            In use
          </h2>
          <p className="text-sm text-fg-muted">
            Default: {diagnostics.gateway.defaultModelId ?? 'Not configured'}
          </p>
        </>
      ) : null}
      <TitleModelBinding
        client={client}
        disconnected={disconnected}
        diagnostics={diagnostics}
        onChanged={onChanged}
      />
      {diagnostics ? (
        <>
          <Card className="flex min-w-0 flex-col gap-2">
            <h3 className="text-base font-bold text-fg-strong">Voice transcription</h3>
            {diagnostics.gateway.transcription ? (
              <>
                <p className="text-sm text-fg-muted">
                  Automatic failover:{' '}
                  {diagnostics.gateway.transcription.autoFailover ? 'on' : 'off'}
                </p>
                <ol className="flex flex-col gap-2">
                  {diagnostics.gateway.transcription.routes.map((route, index) => (
                    <li key={route.id} className="text-sm text-fg">
                      {memberPlace(index)}: {route.providerProfileId} / {route.providerModel}
                      <span className="text-fg-muted"> — {routeAvailabilityText(route)}</span>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="text-sm text-fg-muted">No transcription route.</p>
            )}
            <Button
              className="w-fit"
              variant="secondary"
              isDisabled={disconnected}
              onPress={() => setEditing({ type: 'transcription' })}
            >
              Edit transcription chain
            </Button>
          </Card>
          <LocalSpeechCard client={client} disconnected={disconnected} onChanged={onChanged} />
          <LocalSmallLlmCard client={client} disconnected={disconnected} onChanged={onChanged} />
          {gatewayModelNotice ? (
            <InlineAlert variant="notice" message={gatewayModelNotice} />
          ) : null}
          {requestedModel && !listed ? (
            <p role="status" className="text-sm text-fg">
              That model is not listed.
            </p>
          ) : null}
          {cards.length === 0 ? (
            <EmptyState
              icon="connect"
              title="No model routes yet"
              hint="Model routes appear here when the Gateway catalog reports them."
            />
          ) : (
            cards.map(({ model, metadataProfiles }) => (
              <LogicalModelCard
                key={model.id}
                model={model}
                registry={registry}
                slotNames={slotNames}
                metadataProfiles={metadataProfiles}
                anchorRef={model.id === requestedModel ? anchorRef : undefined}
                onEditRoute={() => setEditing({ type: 'routing', id: model.id })}
                {...(model.presetEntries !== undefined
                  ? { onEditPreset: () => setEditing({ type: 'preset', tier: model.id }) }
                  : {})}
                onEditMetadata={setEditing}
              />
            ))
          )}
          {unreferenced.length > 0 ? (
            <ModelMetadata profiles={unreferenced} onEdit={setEditing} />
          ) : null}
        </>
      ) : null}
      {editing ? (
        <Modal
          isOpen
          size="L"
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        >
          <Dialog title={diagnostics ? editorTitle : 'Edit configuration'} closeLabel="Close">
            {editingModel ? <p className="text-fg-muted">{editingModel.displayName}</p> : null}
            <GatewayEditor
              key={JSON.stringify(editing)}
              client={client}
              disconnected={disconnected}
              target={editing}
              visible={Boolean(diagnostics)}
              onChanged={onChanged}
            />
          </Dialog>
        </Modal>
      ) : null}
    </section>
  );
}

/** Displays active Gateway runtime status and any restart-required items from diagnostics. */
export function GatewayActivation({ diagnostics }: { diagnostics: ClientAppDiagnostics }) {
  const runtime = diagnostics.runtimeConfig;
  return (
    <section aria-label="Gateway configuration activation">
      <Card className="flex min-w-0 flex-col gap-2">
        <p className="text-sm text-fg">Active runtime version: {runtime.currentVersion}</p>
        <p className="text-sm text-fg">
          Pending restart (last diagnostics read):{' '}
          {runtime.pendingRestart.map((entry) => entry.path).join(', ') || 'None reported'}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <a className="text-sm text-accent underline" href="/settings/configuration">
            Edit standing settings in Configuration
          </a>
        </div>
      </Card>
    </section>
  );
}
