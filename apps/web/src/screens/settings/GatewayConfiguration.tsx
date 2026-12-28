import {
  ProviderApiKeyProfileIdSchema,
  type ProviderRegistryEntry,
  type RuntimeConfigFileDiagnostic,
  type RuntimeConfigFileWriteResponse,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  applyEdits,
  getNodeValue,
  type Node as JsoncNode,
  modify,
  type ParseError,
  parse,
  parseTree,
} from 'jsonc-parser';
import {
  createContext,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { TextField as AriaTextField, Label, TextArea } from 'react-aria-components';
import { useSearchParams } from 'react-router-dom';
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
  TextField,
  useObservedQuery,
} from '../../primitives';
import type { ConnectedAppProviderRow } from './data';
import { settingsKeys } from './data';
import { useFileDraft } from './file-draft';
import { projectSafeValue, redactSecretShapedText } from './secret-safe';

const PROVIDER_READINESS_STALE_AFTER_MS = 5 * 60_000;
type ClientAppDiagnostics = Awaited<ReturnType<CoreClient['operations']['diagnostics.app']>>;
type Gateway = ClientAppDiagnostics['gateway'];
type FileRead = Awaited<ReturnType<CoreClient['operations']['runtime.file-read']>>;

/** Announce each save message once. A warning takes precedence over the same advice. */
export function SaveDiagnostics({
  diagnostics = [],
}: {
  diagnostics?: RuntimeConfigFileDiagnostic[];
}) {
  const messages = new Map<string, 'warning' | 'info'>();
  for (const { severity, message } of diagnostics) {
    if (severity !== 'warning' && severity !== 'info') continue;
    const text = redactSecretShapedText(message);
    if (severity === 'warning' || !messages.has(text)) messages.set(text, severity);
  }
  return Array.from(messages, ([text, severity]) =>
    severity === 'warning' ? (
      <InlineAlert key={text} variant="notice" message={text} />
    ) : (
      <p key={text} role="status" className="text-xs text-fg-muted">
        {text}
      </p>
    )
  );
}

type GatewayRouteMember = NonNullable<GatewayModel['routes']>[number];
type GatewayRoutingStrategy = 'order' | 'manual' | 'rotate' | 'smart';

function isConcreteGatewayRoute(
  route: GatewayRouteMember
): route is Extract<GatewayRouteMember, { providerProfileId: string }> {
  return 'providerProfileId' in route && typeof route.providerProfileId === 'string';
}

/** Computes disclosure from active ordered routes, without changing their eligibility or order. */
export function affectedLogicalModels(gateway: Gateway | null, providerIds: string[]): string[] {
  return (
    gateway?.models
      .filter((model) =>
        model.routes?.some(
          (route) => isConcreteGatewayRoute(route) && providerIds.includes(route.providerProfileId)
        )
      )
      .map((model) => model.displayName) ?? []
  );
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
  message:
    | 'The API key was not saved. Access denied.'
    | 'The Provider was not removed. Access denied.';
}

export const ProviderWriteFeedback = createContext<{
  refusals: ProviderWriteRefusal[];
  setRefusal: (providerId: string, message: ProviderWriteRefusal['message'] | null) => void;
} | null>(null);

function accessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && [401, 403].includes(error.status);
}

/** Maps failures to fixed copy; private transport messages and credential values never enter the DOM. */
function failureMessage(error: unknown, action: string): string {
  if (accessDenied(error))
    return `Access denied: ${action}. Retry with deployment-admin authority.`;
  if (error instanceof ApiCallError) {
    if (error.code === 'provider_api_key_update_active')
      return 'The provider key is being updated or removed. Reload the provider before saving the key.';
    if (error.code === 'provider_not_found')
      return 'The provider no longer exists. Reload Models and providers.';
    if (error.code === 'config_revision_conflict' || (error.status === 409 && error.code === null))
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
  if (accessDenied(error)) return 'The Provider was not removed. Access denied.';
  if (error instanceof ApiCallError) {
    switch (error.code) {
      case 'config_revision_conflict':
        return 'The provider settings changed. Reload the provider before removing it.';
      case 'provider_api_key_update_active':
        return 'The provider key is being updated. Wait for the update to finish before removing the provider.';
      case 'vault_mutation_failed':
        return 'Core could not verify or remove the provider key. Check the Vault before trying again.';
      case 'recovery_required':
        return 'Core could not confirm whether the provider key was removed. Check the Vault before trying again.';
      case 'vault_backend_not_available':
      case 'vault_storage_unavailable':
        return 'The Vault is unavailable. Check the Vault before removing the provider.';
      case 'config_file_delete_failed':
        return 'Core could not confirm file removal. Check the provider file and the Vault before trying again.';
      case 'config_file_not_found':
        return 'The provider file was not found. Reload Models and providers.';
    }
  }
  return 'Core could not confirm provider removal. Check the provider settings and the Vault before trying again.';
}

/** Removes the exact authored profile through the contained CAS owner; account slots remain separate. */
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
  const remove = useMutation({
    onMutate: () => feedback?.setRefusal(profile.id, null),
    onError: (error) => {
      if (accessDenied(error))
        feedback?.setRefusal(profile.id, 'The Provider was not removed. Access denied.');
    },
    mutationFn: async () => {
      // File names need not equal the profile ID; read the catalog and match the actual authored identity.
      const listed = await client.operations['runtime.file-list']({});
      const candidates = listed.files.filter((file) => file.kind === 'provider');
      let selected: FileRead | undefined;
      for (const candidate of candidates) {
        const source = await client.operations['runtime.file-read']({ id: candidate.id });
        if (parseObject(source.content).id === profile.id) {
          selected = source;
          break;
        }
      }
      if (!selected?.file.revision) throw new Error('Provider source unavailable.');
      await client.operations['runtime.file-delete']({
        id: selected.file.id,
        kind: 'provider',
        expectedRevision: selected.file.revision,
      });
      onChanged();
    },
  });
  return (
    <div className="flex flex-col gap-2">
      {refusal ? (
        <InlineAlert message={refusal.message} />
      ) : remove.isError ? (
        <InlineAlert message={removalFailure(remove.error)} />
      ) : null}
      {remove.isSuccess ? (
        <p role="status" className="text-xs text-fg-muted">
          Profile removed from persisted configuration; restart required. Active registry retained
          until restart.
        </p>
      ) : null}
      <div>
        <Button
          variant="negative"
          fillStyle="outline"
          size="sm"
          isDisabled={disconnected || remove.isPending}
          onPress={() => {
            if (
              window.confirm(
                `Remove Provider ${profile.displayName}? Its model routes will stay authored. Subscription slots are retained. Any API key saved for this provider in OpenKit will be withdrawn. Restoring the provider file cannot bring that key back.`
              )
            )
              remove.mutate();
          }}
        >
          Remove Provider
        </Button>
      </div>
    </div>
  );
}

type ProviderSource = {
  fileId: string;
  revision: string;
  content: string;
  secretRef: string | null;
};

// One read per provider across all cards. The file name need not match the profile ID.
async function readProviderSources(client: CoreClient) {
  const { files } = await client.operations['runtime.file-list']({});
  const sources = new Map<string, ProviderSource>();
  // An unreadable file leaves its own card unavailable. Other providers remain editable.
  await Promise.allSettled(
    files
      .filter((file) => file.kind === 'provider')
      .map(async ({ id }) => {
        const { file, content } = await client.operations['runtime.file-read']({ id });
        const profile = parseObject(content);
        if (typeof profile.id !== 'string' || !file.revision) return;
        sources.set(profile.id, {
          fileId: id,
          revision: file.revision,
          content,
          secretRef: typeof profile.secretRef === 'string' ? profile.secretRef : null,
        });
      })
  );
  return sources;
}

type RemovedKeyRecoveryState =
  | ({ phase: 'ready' } & ProviderSource)
  | {
      phase: 'key-save-pending';
      fileId: string;
      newRef: string;
      message: string;
    }
  | {
      phase: 'binding-changed';
      message: string;
    }
  | {
      phase: 'reload-pending';
      fileId: string;
      newRef: string;
      message: string;
    };

function isRemovedProviderKeyError(error: unknown): boolean {
  return error instanceof ApiCallError && error.code === 'provider_api_key_reference_removed';
}

/** Submit-only API-key replacement, with its typed response as the sole success proof. */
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
  const [key, setKey] = useState('');
  const [recovery, setRecovery] = useState<RemovedKeyRecoveryState | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const feedback = useContext(ProviderWriteFeedback);
  const queryClient = useQueryClient();
  const mutationKey = ['settings', 'provider-api-key-set', profile.id];

  const acceptsKey = ['direct', 'llm-gateway', 'custom'].includes(profile.kind);
  const sources = useQuery({
    queryKey: [...settingsKeys.aiInterface, 'provider-sources'],
    queryFn: () => readProviderSources(client),
    enabled: acceptsKey && !disconnected,
    staleTime: Infinity,
    refetchOnMount: 'always',
    gcTime: 0,
    retry: false,
  });
  const current = sources.data?.get(profile.id);
  const [draft, setDraft] = useState<ProviderSource | null>(null);
  function bindingChanged(error: unknown) {
    if (!(error instanceof ApiCallError && error.code === 'provider_api_key_reference_changed'))
      return false;
    setRecovery({ phase: 'binding-changed', message: error.message });
    return true;
  }

  const save = useMutation({
    mutationKey,
    retry: false,
    onMutate: () => {
      setSavedNotice(null);
    },
    onError: (error) => {
      setKey('');
      if (accessDenied(error)) {
        feedback?.setRefusal(profile.id, 'The API key was not saved. Access denied.');
        return;
      }
      if (bindingChanged(error)) return;
      if (isRemovedProviderKeyError(error) && draft) setRecovery({ phase: 'ready', ...draft });
    },
    mutationFn: () => {
      if (!draft) throw new Error('Provider source unavailable.');
      return client.operations['vault.provider-api-key-set']({
        providerId: profile.id,
        expectedSecretRef: draft.secretRef,
        apiKey: key,
      });
    },
    onSuccess: () => {
      setKey('');
      setRecovery(null);
      setDraft(null);
      setSavedNotice('API key saved.');
      void sources.refetch();
      onChanged();
    },
  });

  const saveAsNewKey = useMutation({
    mutationKey: ['settings', 'provider-api-key-new-ref', profile.id],
    retry: false,
    onMutate: () => {
      setSavedNotice(null);
    },
    mutationFn: async () => {
      const state = recovery;
      if (
        !state ||
        (state.phase !== 'ready' &&
          state.phase !== 'key-save-pending' &&
          state.phase !== 'reload-pending')
      ) {
        throw new Error('Provider recovery state is not ready.');
      }
      const submittedKey = key;
      const fileId = state.fileId;
      let newRef: string;
      if (state.phase === 'ready') {
        newRef = `vault://${allocateEntityId('vault')}`;
        const updatedContent = applyEdits(
          state.content,
          modify(state.content, ['secretRef'], newRef, {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          })
        );
        await client.operations['runtime.file-update']({
          id: state.fileId,
          kind: 'provider',
          expectedRevision: state.revision,
          content: updatedContent,
        });
      } else {
        newRef = state.newRef;
      }

      if (state.phase !== 'reload-pending') {
        try {
          await client.operations['vault.provider-api-key-set']({
            providerId: profile.id,
            expectedSecretRef: newRef,
            apiKey: submittedKey,
          });
        } catch (error) {
          setKey('');
          if (bindingChanged(error)) return { completed: false as const };
          setRecovery({
            phase: 'key-save-pending',
            fileId,
            newRef,
            message: accessDenied(error)
              ? `Updated ${fileId} to new Vault reference ${newRef}, but saving the API key was denied. Sign in with Vault authority and choose Save as a new key without creating another reference.`
              : `Updated ${fileId} to new Vault reference ${newRef}, but saving the API key did not finish or its outcome is unknown. Enter the API key again and choose Save as a new key to finish storing it without creating another reference.`,
          });
          return { completed: false as const };
        }
      }

      try {
        const reloaded = await client.operations['runtime.reload']({ mode: 'safe' });
        if (reloaded.status === 'failed' || reloaded.status === 'rejected') {
          throw new Error('Configuration reload did not apply.');
        }
        const heldProviders = reloaded.plan?.requiresRestart?.find(
          (entry) => entry.path === 'providers'
        );
        if (heldProviders) {
          setKey('');
          setRecovery({
            phase: 'reload-pending',
            fileId,
            newRef,
            message: `Updated ${fileId} to ${newRef} and stored the API key, but the provider registry change is held (${heldProviders.summary}). Resolve the held provider or restart NanoCore, then choose Reload configuration without creating another reference.`,
          });
          return { completed: false as const };
        }
      } catch {
        setKey('');
        setRecovery({
          phase: 'reload-pending',
          fileId,
          newRef,
          message: `Updated ${fileId} to ${newRef} and stored the API key, but reloading configuration did not finish. Reload configuration to activate the new key without creating another reference.`,
        });
        return { completed: false as const };
      }

      return { completed: true as const };
    },
    onError: (error) => {
      setKey('');
      if (accessDenied(error)) {
        setRecovery(null);
        feedback?.setRefusal(profile.id, 'The API key was not saved. Access denied.');
      } else if (error instanceof ApiCallError && error.code === 'config_revision_conflict') {
        setRecovery({
          phase: 'binding-changed',
          message: `Provider "${profile.id}" changed. Reload the provider before saving the API key.`,
        });
      }
    },
    onSuccess: (result) => {
      if (!result.completed) return;
      setKey('');
      setRecovery(null);
      save.reset();
      setDraft(null);
      void sources.refetch();
      setSavedNotice('API key saved under a new Vault reference and configuration reloaded.');
      onChanged();
    },
  });

  const busy = save.isPending || saveAsNewKey.isPending;
  const inNewKeyFlow =
    recovery?.phase === 'ready' ||
    recovery?.phase === 'key-save-pending' ||
    recovery?.phase === 'reload-pending';

  return (
    <Card>
      <section aria-label={profile.displayName} className="flex min-w-0 flex-col gap-3">
        <ProviderHeader profile={profile} retained={retained} />
        <p className="text-sm text-fg">Used by: {affected.join(', ') || 'None'}</p>
        {acceptsKey && !current && !draft ? (
          sources.isPending ? (
            <Skeleton />
          ) : (
            <InlineAlert
              message="Could not read the provider file. Reload the provider before saving an API key."
              onRetry={() => void sources.refetch()}
            />
          )
        ) : acceptsKey ? (
          <>
            <TextField
              label="Provider API key"
              type="password"
              autoComplete="off"
              value={key}
              onChange={(value) => {
                if (!draft && current) setDraft(current);
                setKey(value);
                feedback?.setRefusal(profile.id, null);
                setSavedNotice(null);
                save.reset();
                saveAsNewKey.reset();
              }}
              isDisabled={
                disconnected ||
                busy ||
                recovery?.phase === 'reload-pending' ||
                recovery?.phase === 'binding-changed'
              }
            />
            {save.isError &&
            !isRemovedProviderKeyError(save.error) &&
            recovery?.phase !== 'binding-changed' &&
            !(feedback && accessDenied(save.error)) ? (
              <InlineAlert message={failureMessage(save.error, 'API-key replacement')} />
            ) : null}
            {saveAsNewKey.isError &&
            recovery?.phase !== 'binding-changed' &&
            !(feedback && accessDenied(saveAsNewKey.error)) ? (
              <InlineAlert message={failureMessage(saveAsNewKey.error, 'Save as a new key')} />
            ) : null}
            {recovery?.phase === 'ready' ? (
              <InlineAlert
                message={`This provider API-key Vault reference was removed and cannot be reused. Enter a new API key and choose Save as a new key to update ${recovery.fileId} with a fresh reference and store the key.`}
              />
            ) : null}
            {recovery?.phase === 'key-save-pending' ||
            recovery?.phase === 'reload-pending' ||
            recovery?.phase === 'binding-changed' ? (
              <InlineAlert message={recovery.message} />
            ) : null}
            {savedNotice ? (
              <p role="status" className="text-xs text-positive-fg">
                {savedNotice}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {recovery?.phase === 'binding-changed' ? (
                <Button
                  size="sm"
                  isDisabled={disconnected || sources.isFetching}
                  onPress={async () => {
                    const result = await sources.refetch();
                    if (result.isError) return;
                    setDraft(null);
                    setRecovery(null);
                    save.reset();
                    saveAsNewKey.reset();
                  }}
                >
                  Reload provider
                </Button>
              ) : recovery?.phase === 'reload-pending' ? (
                <Button
                  size="sm"
                  isDisabled={disconnected || busy}
                  onPress={() => {
                    if (
                      !queryClient.isMutating({
                        mutationKey: ['settings', 'provider-api-key-new-ref', profile.id],
                      })
                    )
                      saveAsNewKey.mutate();
                  }}
                >
                  Reload configuration
                </Button>
              ) : inNewKeyFlow ? (
                <Button
                  size="sm"
                  isDisabled={disconnected || busy || !key.trim()}
                  onPress={() => {
                    if (
                      !queryClient.isMutating({
                        mutationKey: ['settings', 'provider-api-key-new-ref', profile.id],
                      })
                    )
                      saveAsNewKey.mutate();
                  }}
                >
                  Save as a new key
                </Button>
              ) : (
                <Button
                  size="sm"
                  isDisabled={disconnected || busy || !key.trim()}
                  onPress={() => {
                    if (!queryClient.isMutating({ mutationKey })) save.mutate();
                  }}
                >
                  Save or Replace API key
                </Button>
              )}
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
  provider: keyof typeof VENDORS;
  id: string;
  slot: string;
  models: string[];
  existing: boolean;
};
const STEP_NAMES = [
  'Slot creation',
  'Profile creation',
  'Device login',
  'Login observation',
] as const;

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
  const [provider, setProvider] = useState<keyof typeof VENDORS>('openai-codex');
  const [id, setId] = useState('');
  const [slot, setSlot] = useState('');
  const [models, setModels] = useState('');
  const [existing, setExisting] = useState(false);
  const [request, setRequest] = useState<SetupRequest | null>(null);
  const [completed, setCompleted] = useState(0);
  const [failedStep, setFailedStep] = useState<number | null>(null);
  const [profile, setProfile] = useState<RuntimeConfigFileWriteResponse | null>(null);
  const queryClient = useQueryClient();
  const [loginSubject, setLoginSubject] = useState<{
    provider: keyof typeof VENDORS;
    slot: string;
  } | null>(null);
  const loginStatusKey = loginSubject
    ? [...settingsKeys.aiInterface, 'status', loginSubject.provider, loginSubject.slot]
    : [...settingsKeys.aiInterface, 'status', 'guided-setup', 'none'];
  const nextStep = useRef(0);
  const setup = useMutation({
    mutationFn: async (input: SetupRequest) => {
      for (let step = nextStep.current; step < STEP_NAMES.length; step++) {
        setFailedStep(step);
        if (step === 0 && !input.existing)
          await client.operations['provider-subscription.account-create']({
            subscriptionProviderId: input.provider,
            accountSlotId: input.slot,
          });
        if (step === 1) {
          const result = await client.operations['runtime.file-create']({
            id: `providers/${input.id}.provider.jsonc`,
            kind: 'provider',
            content: `${JSON.stringify(
              writeRetainedV1({
                id: input.id,
                displayName: input.id,
                kind: 'oauth',
                vendor: VENDORS[input.provider],
                models: input.models,
                defaultModel: input.models[0],
                extensions: {
                  openkit: { subscriptionAccount: { accountSlotId: input.slot } },
                },
              }),
              null,
              2
            )}\n`,
          });
          setProfile(result);
        }
        if (step === 2) {
          const result = await client.operations['provider-subscription.login-start']({
            subscriptionProviderId: input.provider,
            accountSlotId: input.slot,
            mode: 'device_code',
          });
          queryClient.setQueryData(
            [...settingsKeys.aiInterface, 'status', input.provider, input.slot],
            result
          );
        }
        if (step === 3) {
          const result = await client.operations['provider-subscription.account-status']({
            subscriptionProviderId: input.provider,
            accountSlotId: input.slot,
          });
          queryClient.setQueryData(
            [...settingsKeys.aiInterface, 'status', input.provider, input.slot],
            result
          );
        }
        nextStep.current = step + 1;
        setCompleted(step + 1);
        setFailedStep(null);
        onChanged();
      }
    },
  });
  const loginObservation = useObservedQuery(
    {
      queryKey: loginStatusKey,
      queryFn: () =>
        client.operations['provider-subscription.account-status']({
          subscriptionProviderId: loginSubject?.provider as keyof typeof VENDORS,
          accountSlotId: loginSubject?.slot as string,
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
  const login = loginObservation.kind === 'observed' ? loginObservation.data : null;
  const frozen = request !== null;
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
            if (key === 'xai' || key === 'openai-codex') setProvider(key);
          }}
          isDisabled={frozen || disconnected}
        />
        <TextField
          label="Setup Provider id"
          value={id}
          onChange={setId}
          isDisabled={frozen || disconnected}
        />
        <Switch isSelected={existing} onChange={setExisting} isDisabled={frozen || disconnected}>
          Use a retained account slot
        </Switch>
        {existing ? (
          <Picker
            label="Setup retained slot"
            items={(
              accounts.find((row) => row.subscriptionProviderId === provider)?.accounts ?? []
            ).map((row) => ({ id: row.accountSlotId, label: row.displayName }))}
            selectedKey={slot}
            onSelectionChange={(key) => {
              if (typeof key === 'string') setSlot(key);
            }}
            isDisabled={frozen || disconnected}
          />
        ) : (
          <TextField
            label="Setup account slot"
            value={slot}
            onChange={setSlot}
            isDisabled={frozen || disconnected}
          />
        )}
        <TextField
          label="Setup models"
          value={models}
          onChange={setModels}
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
                  : failedStep === index && setup.isError
                    ? failureMessage(setup.error, name.toLowerCase())
                    : failedStep === index
                      ? 'pending'
                      : 'not started'}
              </p>
            ))}
          </div>
        ) : null}
        {profile?.file.revision ? (
          <>
            <p className="text-xs text-fg">Profile persisted revision: {profile.file.revision}</p>
            <SaveDiagnostics diagnostics={profile.diagnostics} />
            <p className="text-xs text-fg-muted">
              Provider activation: reload configuration after device login completes (or restart
              required if the provider registry is held). Device login alone does not activate the
              profile.
            </p>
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
        {setup.isError && failedStep !== null && request ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={disconnected}
            onPress={() => setup.mutate(request)}
          >
            Retry {STEP_NAMES[failedStep]!.toLowerCase()}
          </Button>
        ) : null}
        {!request ? (
          <Button
            size="sm"
            isDisabled={
              disconnected ||
              !ProviderApiKeyProfileIdSchema.safeParse(id.trim()).success ||
              !slot.trim() ||
              !models.trim()
            }
            onPress={() => {
              const input = {
                provider,
                id: id.trim(),
                slot: slot.trim(),
                models: models
                  .split(',')
                  .map((model) => model.trim())
                  .filter(Boolean),
                existing,
              };
              setRequest(input);
              setLoginSubject({ provider: input.provider, slot: input.slot });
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
              setRequest(null);
              setCompleted(0);
              setFailedStep(null);
              setProfile(null);
              nextStep.current = 0;
              setup.reset();
              setLoginSubject(null);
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

/** Accessible technical draft editor, using the existing token and React Aria grammar. */
function JsonDraft({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return (
    <AriaTextField
      value={value}
      onChange={onChange}
      isDisabled={disabled}
      className="flex min-w-0 flex-col gap-1"
    >
      <Label className="ok-field-label text-fg-muted">{label}</Label>
      <TextArea
        spellCheck={false}
        className="min-h-32 w-full rounded-ok border border-border bg-sunken p-3 font-mono text-xs text-fg outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
      />
    </AriaTextField>
  );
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
  readonly key: string;
  readonly rawProvider: string;
  readonly rawModel: string;
  readonly displayProvider: string;
  readonly displayModel: string;
  readonly opaqueProvider: boolean;
  readonly opaqueModel: boolean;
}

function assertNoDuplicateJsoncKeys(node: JsoncNode, onlyKeys?: ReadonlySet<string>): void {
  if (node.type !== 'object' || !node.children) throw new Error('Expected JSONC object.');
  const seen = new Set<string>();
  for (const prop of node.children) {
    if (prop.type !== 'property' || !prop.children || prop.children.length < 1) continue;
    const key = prop.children[0]?.value;
    if (typeof key !== 'string') continue;
    if (onlyKeys && !onlyKeys.has(key)) continue;
    if (seen.has(key)) throw new Error(`Duplicate key ${key}.`);
    seen.add(key);
  }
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
    const rawProvider = value.provider;
    const rawModel = value.model;
    const displayProvider = String(projectSafeValue(rawProvider));
    const displayModel = String(projectSafeValue(rawModel));
    rows.push({
      key: crypto.randomUUID(),
      rawProvider,
      rawModel,
      displayProvider,
      displayModel,
      opaqueProvider: displayProvider !== rawProvider,
      opaqueModel: displayModel !== rawModel,
    });
  }
  return rows;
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
        const update = (field: 'provider' | 'model', value: string) => {
          const next = rows.slice();
          const current = next[index]!;
          const displayValue = String(projectSafeValue(value));
          next[index] =
            field === 'provider'
              ? {
                  ...current,
                  rawProvider: value,
                  displayProvider: displayValue,
                  opaqueProvider: displayValue !== value,
                }
              : {
                  ...current,
                  rawModel: value,
                  displayModel: displayValue,
                  opaqueModel: displayValue !== value,
                };
          onChange(next);
        };
        return (
          <li key={entry.key} className="flex flex-col gap-2">
            <p className="text-base text-fg">
              {index + 1} {place}
            </p>
            <TextField
              label={`Provider, ${place}`}
              value={entry.displayProvider}
              onChange={(value) => {
                if (!entry.opaqueProvider) update('provider', value);
              }}
              isReadOnly={entry.opaqueProvider}
              description={
                entry.opaqueProvider
                  ? 'Preserved verbatim on reorder; edit this value in Configuration.'
                  : undefined
              }
              isDisabled={disabled}
            />
            <TextField
              label={`Model, ${place}`}
              value={entry.displayModel}
              onChange={(value) => {
                if (!entry.opaqueModel) update('model', value);
              }}
              isReadOnly={entry.opaqueModel}
              description={
                entry.opaqueModel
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
          onPress={() =>
            onChange([
              ...rows,
              {
                key: crypto.randomUUID(),
                rawProvider: '',
                rawModel: '',
                displayProvider: '',
                displayModel: '',
                opaqueProvider: false,
                opaqueModel: false,
              },
            ])
          }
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
  const rowKeys = useRef<string[]>([]);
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
    while (keys.length < count) keys.push(crypto.randomUUID());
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
            keysFor(routes.length).push(crypto.randomUUID());
            commit([...routes, { id: '', providerProfileId: '', providerModel: '' }]);
          }}
        >
          Add member
        </Button>
      </div>
    </ol>
  );
}

/** An exact catalog-entry or ordered-route editor over the existing file validation, CAS and reload owners. */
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
  const id =
    target.type === 'metadata'
      ? 'model-catalog.jsonc'
      : target.type === 'preset'
        ? 'model-presets.jsonc'
        : 'gateway.jsonc';
  const kind =
    target.type === 'metadata'
      ? 'model-catalog'
      : target.type === 'preset'
        ? 'model-preset'
        : 'gateway';
  const decode = useCallback(
    (content: string) => {
      const fields = {
        draft: '',
        masked: false,
        presetRows: [] as StructuredPresetRow[],
        strategy: 'order' as GatewayRoutingStrategy,
        pick: '',
        autoFailover: true,
      };
      if (target.type === 'preset') {
        fields.presetRows = parseStrictPresetTier(content, target.tier);
        return fields;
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
      fields.draft = JSON.stringify(projectSafeValue(value), null, 2);
      fields.masked = fields.draft !== JSON.stringify(value, null, 2);
      return fields;
    },
    [target]
  );
  const reload = useMutation({
    mutationFn: async () => {
      const result = await client.operations['runtime.reload']({ mode: 'safe' });
      onChanged();
      return projectSafeValue(result) as typeof result;
    },
  });
  type Fields = ReturnType<typeof decode>;
  function encode(
    content: string,
    { presetRows, draft, masked, strategy, pick, autoFailover }: Fields
  ) {
    const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
    if (target.type === 'preset') {
      const serializedEntries = presetRows.map((row) => ({
        provider: row.rawProvider,
        model: row.rawModel,
      }));
      content = applyEdits(
        content,
        modify(content, ['tiers', target.tier], serializedEntries, options)
      );
    } else {
      const source = parseObject(content);
      const errors: ParseError[] = [];
      const value: unknown = parse(draft, errors, { allowTrailingComma: true });
      if (errors.length) throw new Error('Invalid JSON.');
      if (target.type === 'metadata') {
        if (masked || !value || typeof value !== 'object' || Array.isArray(value))
          throw new Error('An editable metadata object is required.');
        content = applyEdits(
          content,
          modify(content, ['providers', target.key, 'models', target.model], value, options)
        );
      } else if (target.type === 'routing') {
        if (value !== 'preset' && !Array.isArray(value))
          throw new Error('Routes must be "preset" or a list of route members.');
        const index = (source.logicalModels as { id: string }[]).findIndex(
          (model) => model.id === target.id
        );
        if (index < 0) throw new Error('Model route no longer authored.');
        // A display projection cannot replace the authored routes, even on a strategy-only save.
        if (!masked) {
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
        if (!Array.isArray(value)) throw new Error('Routes must be an ordered array.');
        if (masked) {
          return applyEdits(
            content,
            modify(content, ['transcription', 'routing', 'autoFailover'], autoFailover, options)
          );
        }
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
  const editor = useFileDraft(
    client,
    id,
    [...settingsKeys.aiInterface, 'source', id],
    decode,
    encode
  );
  const { current, read, save, invalid } = editor;
  const fields = current?.value;
  function edit(change: Partial<Fields>) {
    if (fields) editor.edit({ ...fields, ...change });
  }
  const cannotSave =
    disconnected || editor.blocked || (target.type === 'metadata' && fields?.masked === true);
  function submit() {
    if (cannotSave) return;
    editor.submit(() => {
      void read.refetch();
      onChanged();
    });
  }
  const create = useMutation({
    mutationFn: () => client.operations['runtime.file-create']({ id, kind }),
    onSuccess: () => {
      void read.refetch();
    },
  });
  if (!visible) {
    return save.isError || create.isError ? (
      <InlineAlert message={failureMessage(save.error ?? create.error, 'Configuration save')} />
    ) : (
      <Skeleton lines={3} />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {read.isLoading ? (
        <Skeleton lines={3} />
      ) : read.isError && !invalid ? (
        <>
          <InlineAlert message={failureMessage(read.error, 'Source read')} onRetry={editor.check} />
          {!current &&
          read.error instanceof ApiCallError &&
          read.error.status === 404 &&
          (target.type === 'metadata' || target.type === 'preset') ? (
            <Button
              size="sm"
              isDisabled={disconnected || create.isPending}
              onPress={() => create.mutate()}
            >
              {target.type === 'preset'
                ? 'Create default model preset'
                : 'Create extension catalog'}
            </Button>
          ) : null}
        </>
      ) : null}
      {create.isError ? (
        <InlineAlert
          message={failureMessage(create.error, 'Catalog creation')}
          onRetry={() => create.mutate()}
        />
      ) : null}
      {invalid ? (
        <InlineAlert
          message={
            target.type === 'preset'
              ? 'model-presets.jsonc contains invalid structure, duplicate keys, or unsupported fields and cannot be edited here. Inspect model-presets.jsonc in Configuration and retry.'
              : 'Authored source is invalid or the selected model route is missing. Inspect Configuration and retry.'
          }
          onRetry={editor.check}
        />
      ) : null}
      {editor.notice((latest) =>
        target.type === 'preset'
          ? latest.presetRows
              .map((row) => `${row.displayProvider} / ${row.displayModel}`)
              .join('\n') || 'No entries'
          : [
              latest.draft,
              target.type === 'routing'
                ? `${latest.strategy} ${latest.pick}`
                : target.type === 'transcription'
                  ? `Automatic failover: ${latest.autoFailover}`
                  : '',
            ].join('\n')
      )}
      {current && fields ? (
        <>
          <p role="status" className="text-sm text-fg-muted">
            Read revision: {current.base.file.revision}
          </p>
          {target.type === 'preset' ? (
            <PresetTierEditor
              rows={fields.presetRows}
              onChange={(presetRows) => edit({ presetRows })}
              disabled={disconnected || save.isPending}
            />
          ) : null}
          {fields.masked ? (
            <p className="text-sm text-fg-muted">
              Some values are hidden. Edit the source in Configuration.
            </p>
          ) : null}
          {target.type === 'routing' || target.type === 'transcription' ? (
            <RouteChainEditor
              draft={fields.draft}
              onChange={(draft) => edit({ draft })}
              disabled={fields.masked || disconnected || save.isPending}
            />
          ) : null}
          {target.type !== 'preset' ? (
            <details {...(target.type === 'metadata' ? { open: true } : {})}>
              <summary className="cursor-pointer text-sm text-fg">
                {target.type === 'metadata' ? 'Extension source' : 'Route source'}
              </summary>
              <JsonDraft
                label={
                  target.type === 'metadata' ? 'Extension metadata JSON' : 'Ordered routes JSON'
                }
                value={fields.draft}
                onChange={(draft) => edit({ draft })}
                disabled={fields.masked || disconnected || save.isPending}
              />
            </details>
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
                isDisabled={disconnected || save.isPending}
              />
              {fields.strategy === 'manual' && !isPresetRoutesDraft(fields.draft) ? (
                <TextField
                  label="Pinned direct member id (optional)"
                  value={fields.pick}
                  onChange={(pick) => edit({ pick })}
                  isDisabled={disconnected || save.isPending}
                />
              ) : null}
            </div>
          ) : target.type === 'transcription' ? (
            <Switch
              isSelected={fields.autoFailover}
              onChange={(autoFailover) => edit({ autoFailover })}
              isDisabled={disconnected || save.isPending}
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
              message={failureMessage(save.error, 'Configuration save')}
              onRetry={cannotSave ? undefined : submit}
            />
          ) : null}
          {save.data?.revision ? (
            <>
              <p role="status" className="text-xs text-fg">
                Persisted revision: {save.data.revision}
              </p>
              <SaveDiagnostics diagnostics={save.data.diagnostics} />
            </>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {!invalid ? (
              <Button size="sm" isDisabled={cannotSave} onPress={submit}>
                {target.type === 'metadata'
                  ? 'Save extension'
                  : target.type === 'preset'
                    ? 'Save preset'
                    : target.type === 'transcription'
                      ? 'Save transcription chain'
                      : 'Save routes'}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              isDisabled={read.isFetching || save.isPending}
              onPress={editor.check}
            >
              Reload source revision
            </Button>
            {target.type === 'routing' ||
            target.type === 'preset' ||
            target.type === 'transcription' ? (
              <Button
                variant="secondary"
                isDisabled={disconnected || reload.isPending}
                onPress={() => reload.mutate()}
              >
                Reload configuration
              </Button>
            ) : null}
          </div>
          <p className="text-sm text-fg-muted">
            {target.type === 'metadata'
              ? 'Activation requires restart; the active values above remain authoritative.'
              : target.type === 'preset'
                ? 'Saving the preset does not apply it. Use Reload configuration to apply it.'
                : 'Persisting routes does not apply them. Use Reload configuration to apply them.'}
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
  const [accepted, setAccepted] = useState(false);
  const [modelId, setModelId] = useState<string>(LLM_MODELS[0].id);
  const refresh = () => {
    onChanged();
    void status.refetch();
  };
  const enable = useMutation({
    mutationFn: () =>
      client.operations['local-ai.enable']({
        backendId: 'llama-cpp',
        acceptLicense: true,
        modelId,
      }),
    onSuccess: refresh,
  });
  const disable = useMutation({
    mutationFn: () => client.operations['local-ai.disable']({ backendId: 'llama-cpp' }),
    onSuccess: refresh,
  });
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
  const busy = enable.isPending || disable.isPending;
  const retryStatus = () => {
    enable.reset();
    disable.reset();
    void status.refetch();
  };
  return (
    <Card className="flex min-w-0 flex-col gap-2">
      <h3 className="text-base font-bold text-fg-strong">Local Small LLM</h3>
      {status.kind === 'loading' ? <Skeleton lines={2} /> : null}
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
              onPress={() => disable.mutate()}
            >
              Disable local LLM
            </Button>
          ) : (
            <>
              <Picker
                label="Local LLM model"
                items={LLM_MODELS.map((model) => ({ id: model.id, label: model.label }))}
                selectedKey={modelId}
                onSelectionChange={(key) => {
                  if (key === LLM_MODELS[0].id || key === LLM_MODELS[1].id) setModelId(key);
                }}
                isDisabled={disconnected || busy}
              />
              <Switch
                isSelected={accepted}
                onChange={setAccepted}
                isDisabled={disconnected || busy}
              >
                I accept the model license
              </Switch>
              <Button
                className="w-fit"
                isDisabled={disconnected || busy || !accepted}
                onPress={() => enable.mutate()}
              >
                Enable local LLM
              </Button>
            </>
          )}
        </>
      ) : null}
      {enable.isError ? (
        <InlineAlert
          message={failureMessage(enable.error, 'Enable local LLM')}
          onRetry={() => enable.mutate()}
        />
      ) : null}
      {disable.isError ? (
        <InlineAlert
          message={failureMessage(disable.error, 'Disable local LLM')}
          onRetry={() => disable.mutate()}
        />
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

/** Binds fresh thread titles to one logical model through the existing Gateway save and reload. */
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
  const editor = useFileDraft(
    client,
    diagnostics ? 'gateway.jsonc' : null,
    [...settingsKeys.aiInterface, 'source', 'gateway.jsonc'],
    titleChoice,
    (content, selected) =>
      applyEdits(
        content,
        modify(content, ['titleLogicalModelId'], selected ?? undefined, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      )
  );
  const { current, read, save } = editor;
  const selected = current?.value;
  const persisted = current && titleChoice(current.base.content);
  const reload = useMutation({
    mutationFn: async () => {
      try {
        const result = await client.operations['runtime.reload']({ mode: 'safe' });
        return result.status === 'applied'
          ? null
          : 'Title model saved but not yet active. Reload failed.';
      } catch (error) {
        return accessDenied(error)
          ? 'Title model saved but not yet active. Access denied when reloading.'
          : 'Title model saved. Could not confirm that the configuration reloaded.';
      }
    },
    onSuccess: (message) => {
      if (message === null) onChanged();
    },
  });
  const pending = save.isPending || reload.isPending;
  const blocked = disconnected || editor.blocked || pending || selected === persisted;
  function submit() {
    if (blocked) return;
    reload.reset();
    editor.submit(() => reload.mutate());
  }
  const showReload = !diagnostics || (save.data?.revision && selected === persisted);
  const feedback = reload.isPending ? (
    <p role="status">Title model saved. Reloading configuration…</p>
  ) : showReload && reload.data ? (
    <InlineAlert
      message={reload.data}
      onRetry={
        diagnostics && !disconnected && !pending && !editor.blocked
          ? () => reload.mutate()
          : undefined
      }
    />
  ) : (save.isError || save.data?.checked.valid === false) && !editor.issue ? (
    <InlineAlert
      message={failureMessage(save.error, 'Save title model')}
      onRetry={diagnostics && !blocked ? submit : undefined}
    />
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
  const [accepted, setAccepted] = useState(false);
  const refresh = () => {
    onChanged();
    void status.refetch();
  };
  const enable = useMutation({
    mutationFn: () =>
      client.operations['local-ai.enable']({
        backendId: 'sherpa-onnx-asr',
        acceptLicense: true,
      }),
    onSuccess: refresh,
  });
  const disable = useMutation({
    mutationFn: () => client.operations['local-ai.disable']({ backendId: 'sherpa-onnx-asr' }),
    onSuccess: refresh,
  });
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
  const busy = enable.isPending || disable.isPending;
  const retryStatus = () => {
    enable.reset();
    disable.reset();
    void status.refetch();
  };
  return (
    <Card className="flex min-w-0 flex-col gap-2">
      <h3 className="text-base font-bold text-fg-strong">Local speech</h3>
      {status.kind === 'loading' ? <Skeleton lines={2} /> : null}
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
              onPress={() => disable.mutate()}
            >
              Disable local speech
            </Button>
          ) : (
            <>
              <Switch
                isSelected={accepted}
                onChange={setAccepted}
                isDisabled={disconnected || busy}
              >
                I accept the model license
              </Switch>
              <Button
                className="w-fit"
                isDisabled={disconnected || busy || !accepted}
                onPress={() => enable.mutate()}
              >
                Enable local speech
              </Button>
            </>
          )}
        </>
      ) : null}
      {enable.isError ? (
        <InlineAlert
          message={failureMessage(enable.error, 'Enable local speech')}
          onRetry={() => enable.mutate()}
        />
      ) : null}
      {disable.isError ? (
        <InlineAlert
          message={failureMessage(disable.error, 'Disable local speech')}
          onRetry={() => disable.mutate()}
        />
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

/** Applies a saved Gateway file through runtime.reload. Restart stays a reported status. */
export function GatewayActivation({
  client,
  disconnected,
  diagnostics,
  onChanged,
}: {
  client: CoreClient;
  disconnected: boolean;
  diagnostics: ClientAppDiagnostics;
  onChanged: () => void;
}) {
  const reload = useMutation({
    mutationFn: async () => {
      const result = await client.operations['runtime.reload']({ mode: 'safe' });
      onChanged();
      return projectSafeValue(result) as typeof result;
    },
  });
  const runtime = diagnostics.runtimeConfig;
  return (
    <section aria-label="Gateway configuration activation">
      <Card className="flex min-w-0 flex-col gap-2">
        <p className="text-sm text-fg">Active runtime version: {runtime.currentVersion}</p>
        <p className="text-sm text-fg">
          Pending restart (last diagnostics read):{' '}
          {runtime.pendingRestart.map((entry) => entry.path).join(', ') || 'None reported'}
        </p>
        {reload.data ? (
          <div role="status" className="flex flex-col gap-1 text-sm text-fg">
            <p>
              Reload application: {reload.data.status} · runtime version{' '}
              {reload.data.runtimeConfig.currentVersion}
            </p>
            <p>
              Applied: {reload.data.plan.applied.map((change) => change.path).join(', ') || 'None'}
            </p>
            <p>
              Deferred:{' '}
              {reload.data.plan.deferred.map((change) => change.path).join(', ') || 'None'}
            </p>
            <p>
              Restart-required activation:{' '}
              {reload.data.plan.requiresRestart.map((change) => change.path).join(', ') ||
                'None reported'}
            </p>
            <p>
              Rejected:{' '}
              {reload.data.plan.rejected.map((change) => change.path).join(', ') || 'None'}
            </p>
            {reload.data.plan.warnings.map((warning) => (
              <p key={warning.code}>
                {warning.code}: {warning.message}
              </p>
            ))}
          </div>
        ) : null}
        {reload.isError ? (
          <InlineAlert
            message={failureMessage(reload.error, 'Gateway reload')}
            onRetry={() => reload.mutate()}
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            isDisabled={disconnected || reload.isPending}
            onPress={() => reload.mutate()}
          >
            Reload configuration
          </Button>
          <a className="text-sm text-accent underline" href="/settings/configuration">
            Edit Provider and server-default JSONC in Configuration
          </a>
        </div>
      </Card>
    </section>
  );
}
