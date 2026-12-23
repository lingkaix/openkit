import { TimelineEvidenceFilterSchema } from '@openkit/app-api-schemas';
import { resolveProviderSubscriptionFamily } from '@openkit/config-schema';
import type {
  ProviderSubscriptionAccountSlotId,
  SubscriptionProviderId,
} from '@openkit/config-schema/provider-subscription';
import {
  type CapabilityCall,
  CapabilityCallIdSchema,
  UsageRecordIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { createServerMcpOperationImplementations } from '../administration/server-mcp-operations.js';
import {
  readUsagePageOffMain,
  recoverRunningCapabilityCallsOffMain,
} from '../capability/gateway-storage.js';
import { catalogTargetKey } from '../catalog/resource-catalog.js';
import { readServerCatalogOffMain } from '../catalog/supply-storage.js';
import { createComposerOperationImplementations } from '../composer-transcribe-operations.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { decodeContinuation, encodeContinuation, evidenceFilter } from '../evidence-paging.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { registerLlmGatewayRoutes } from '../llm/gateway-routes.js';
import { GatewayUsageTracker } from '../llm/gateway-usage.js';
import { resolveLogicalModelCatalog } from '../llm/logical-models.js';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import { PiAiGatewayClient } from '../llm/pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { createProviderSubscriptionOperationImplementations } from '../llm/provider-subscription-operation-implementations.js';
import { createThreadNames, type NameNewThread } from '../llm/title-generation.js';
import { createLocalAiOperationImplementations } from '../local-ai/operations.js';
import { createLocalAiSupervisor } from '../local-ai/supervisor.js';
import { OperationError } from '../operation-error.js';
import {
  type RegistryGatewayProviderResolver,
  resolveProviderProfileToLLMConfig,
} from '../providers/llm-config.js';
import { isProviderProfileDispatchable } from '../providers/profile-capabilities.js';
import {
  type ProviderCredentialConfigured,
  type ProviderCredentialUseContext,
  type ProviderRegistry,
  resolveEnvSecretRef,
} from '../providers/registry.js';
import {
  createProviderCredentialConfigured,
  createVaultProviderCredentialResolver,
  readVaultReferenceId,
} from '../providers/vault-credential-resolver.js';
import {
  createDefaultWorkerMcpGateway,
  type WorkerMcpGateway,
} from '../runtime/worker-mcp-gateway.js';
import { fileWorkerObserveGatewaySupply } from '../storage/file-worker-client.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import type { CoreModule, CoreServices } from './core-module.js';

type RouteLineageEntry = NonNullable<
  NonNullable<CapabilityCall['extensions']>['openkit.gateway/routeLineage']
>['entries'][number];

const UsageReadContinuation = z
  .tuple([
    z.literal('usage.read'),
    WorkspaceIdSchema,
    TimelineEvidenceFilterSchema,
    z.tuple([z.union([z.string().datetime(), z.literal('')]), CapabilityCallIdSchema]).nullable(),
    z.tuple([z.string().datetime(), UsageRecordIdSchema]).nullable(),
  ])
  .refine((value) => value[3] !== null || value[4] !== null);

/** Pure in-memory supply snapshot produced asynchronously off Main for Gateway and Diagnostics. */
export interface ObservedGatewaySupply {
  readonly providerCredentialConfigured: ProviderCredentialConfigured;
  readonly subscriptionAccounts: Pick<
    ProviderSubscriptionAccountManager,
    'gatewayUnavailableReason'
  >;
  readonly modelsAvailable: boolean;
}

/** Live Gateway objects shared with later modules (Vault, Supply, Execution). */
export interface GatewayModule extends CoreModule {
  readonly dispatcher: LLMGatewayProviderDispatcher;
  readonly gatewayUsageTracker: GatewayUsageTracker;
  readonly providerSubscriptionAccountManager: ProviderSubscriptionAccountManager;
  readonly workerMcpGateway: WorkerMcpGateway;
  readonly providerCredentialConfigured: ProviderCredentialConfigured;
  readonly observeSupply: (snapshot?: RuntimeConfigSnapshot) => Promise<ObservedGatewaySupply>;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly nameNewThread: NameNewThread;
  readonly closeMcpCredentialGrants: (grantIds: readonly string[]) => Promise<void>;
  readonly closeServerMcpSessions: (workspaceId?: string, serverId?: string) => Promise<void>;
  readonly hasServerConnectorVersion: (
    entryId: string,
    versionDigest: string,
    caller: StorageCaller,
    signal?: AbortSignal
  ) => Promise<boolean>;
}

const CODEX_RESET_CHECK_MS = 5 * 60_000;
/** How long a stop waits for work on accounts. It lies inside the time of the whole stop. */
const ACCOUNT_WORK_DRAIN_MS = 1_500;

/** Gateway: LLM routing, usage/capability ledger, Server MCP, provider subscriptions, local AI, and transcription. */
export function createGatewayModule(services: CoreServices): GatewayModule {
  const { dataRoot, runtimeConfig, vault } = services;
  const localAiSupervisor = createLocalAiSupervisor({ dataRoot });
  let codexResetTimer: NodeJS.Timeout | undefined;

  const providerCredentialConfigured = createProviderCredentialConfigured({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    fallback: (secretRef) =>
      secretRef.startsWith('vault://') ? null : resolveEnvSecretRef(secretRef),
  });
  const providerCredentialResolver = createVaultProviderCredentialResolver({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    fallback: (secretRef) => resolveEnvSecretRef(secretRef),
  });

  const workerMcpGateway = createDefaultWorkerMcpGateway({ dataRoot });
  const closeMcpCredentialGrants = async (grantIds: readonly string[]): Promise<void> => {
    if (!workerMcpGateway.closeCredentialGrants) {
      throw new Error('MCP credential cleanup is unavailable.');
    }
    await workerMcpGateway.closeCredentialGrants(grantIds);
  };
  const closeServerMcpSessions = async (workspaceId?: string, serverId?: string): Promise<void> => {
    await workerMcpGateway.closeServerScope?.(workspaceId, serverId);
  };
  const hasServerConnectorVersion = async (
    entryId: string,
    versionDigest: string,
    caller: StorageCaller,
    signal?: AbortSignal
  ): Promise<boolean> => {
    const catalog = (
      await readServerCatalogOffMain(dataRoot, caller, signal, {
        confirmedTargetKeys: [catalogTargetKey({ targetKind: 'connector', targetId: entryId })],
      })
    ).connectors;
    return Boolean(
      catalog?.entries.some((entry) => entry.id === entryId && !entry.removed) &&
        catalog.versions.some(
          (version) => version.entryId === entryId && version.digest === versionDigest
        )
    );
  };

  const gatewayUsageTracker = new GatewayUsageTracker();
  const providerSubscriptionAccountManager = new ProviderSubscriptionAccountManager({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    onReferenceRevoked: async (referenceId) => {
      await closeRevokedCredentialBindings(
        { coreDb: { dataRoot }, dataRoot, closeMcpCredentialGrants },
        { referenceId, owner: { ownerScope: 'server' } }
      );
    },
  });

  const dispatcher = new LLMGatewayProviderDispatcher({
    piAiClient: new PiAiGatewayClient(),
    providerSubscriptionAccountManager,
    usageTracker: gatewayUsageTracker,
  });

  const resolveGatewayProvider: RegistryGatewayProviderResolver = (
    providerId: string,
    model: string,
    context: ProviderCredentialUseContext | undefined,
    registry: ProviderRegistry
  ) => {
    const profile = registry.get(providerId);
    if (!profile) {
      throw new OpenAICompatibleProviderError({
        code: 'provider_not_configured',
        message: 'Configured provider is unavailable.',
        status: 400,
        type: 'provider_error',
      });
    }
    if (!isProviderProfileDispatchable(profile)) {
      throw new OpenAICompatibleProviderError({
        code: 'provider_not_dispatchable',
        message: 'Configured provider is not dispatchable.',
        status: 503,
        type: 'provider_error',
      });
    }
    if (!profile.models.includes(model)) {
      throw new OpenAICompatibleProviderError({
        code: 'model_not_configured',
        message: 'Requested model is not configured for this provider.',
        status: 400,
        type: 'invalid_request_error',
      });
    }
    return resolveProviderProfileToLLMConfig(
      profile,
      (secretRef) => providerCredentialResolver(secretRef, context),
      model
    );
  };

  const boundProviderIdsForSubscriptionAccount = (pair: {
    subscriptionProviderId: SubscriptionProviderId;
    accountSlotId: ProviderSubscriptionAccountSlotId;
  }): string[] =>
    runtimeConfig
      .current()
      .providerRegistry.list()
      .filter((profile) => {
        const extension = profile.extensions?.openkit?.subscriptionAccount;
        return (
          extension?.accountSlotId === pair.accountSlotId &&
          resolveProviderSubscriptionFamily(profile) === pair.subscriptionProviderId
        );
      })
      .map((profile) => profile.id);

  const fallbackSecretRef = (secretRef: string): string | null =>
    secretRef.startsWith('vault://') ? null : resolveEnvSecretRef(secretRef);

  const computeModelsAvailableFromSupply = (
    snapshot: RuntimeConfigSnapshot,
    subscriptionAccounts: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
    credentialConfigured: ProviderCredentialConfigured
  ): boolean => {
    try {
      const models = resolveLogicalModelCatalog(
        snapshot.gatewayConfig,
        snapshot.providerRegistry,
        subscriptionAccounts,
        credentialConfigured
      );
      return (
        snapshot.gatewayConfig.enabled &&
        models.length > 0 &&
        models.every(
          (model) =>
            model.routes.length > 0 &&
            model.routes.every(
              (route) =>
                route.available &&
                snapshot.providerRegistry.get(route.providerProfileId)?.readiness?.status !==
                  'degraded'
            )
        )
      );
    } catch {
      return false;
    }
  };

  let lastObservedModelsAvailable = false;

  const observeSupply = async (
    snapshot: RuntimeConfigSnapshot = runtimeConfig.current()
  ): Promise<ObservedGatewaySupply> => {
    const profiles = snapshot.providerRegistry.list();
    const vaultReferenceIds = new Set<string>();
    const subscriptionPairs: Array<{
      readonly subscriptionProviderId: SubscriptionProviderId;
      readonly accountSlotId: ProviderSubscriptionAccountSlotId;
    }> = [];
    for (const profile of profiles) {
      if (profile.secretRef && fallbackSecretRef(profile.secretRef) == null) {
        const referenceId = readVaultReferenceId(profile.secretRef);
        if (referenceId) vaultReferenceIds.add(referenceId);
      }
      if (profile.kind !== 'oauth') continue;
      const accountSlotId = profile.extensions?.openkit?.subscriptionAccount?.accountSlotId;
      if (!accountSlotId) continue;
      let family: ReturnType<typeof resolveProviderSubscriptionFamily> = null;
      try {
        family = resolveProviderSubscriptionFamily(profile);
      } catch {
        family = null;
      }
      if (family) {
        subscriptionPairs.push({ subscriptionProviderId: family, accountSlotId });
      }
    }

    let providerCredentials: Readonly<Record<string, { readonly hasCurrentVersion: boolean }>> = {};
    let subscriptionUnavailableReasons: Readonly<Record<string, string | null>> = {};

    const lockedReasons = () => {
      const reasons: Record<string, string | null> = {};
      for (const pair of subscriptionPairs) {
        reasons[`${pair.subscriptionProviderId}:${pair.accountSlotId}`] =
          'subscription_vault_unavailable';
      }
      return reasons;
    };

    const descriptor = vault.observeOffMainDescriptor();
    if (!descriptor) {
      subscriptionUnavailableReasons = lockedReasons();
    } else if (vaultReferenceIds.size === 0 && subscriptionPairs.length === 0) {
      descriptor.masterKey.fill(0);
    } else {
      try {
        const observed = await fileWorkerObserveGatewaySupply({
          dataRoot,
          vaultStoreDir: descriptor.storeDir,
          vaultMasterKey: descriptor.masterKey,
          vaultReferenceIds: [...vaultReferenceIds],
          subscriptionPairs,
          ...(descriptor.nowIso ? { nowIso: descriptor.nowIso } : {}),
        });
        if (vault.backend().health().state === 'available') {
          providerCredentials = observed.providerCredentials;
          subscriptionUnavailableReasons = observed.subscriptionUnavailableReasons;
        } else {
          subscriptionUnavailableReasons = lockedReasons();
        }
      } catch {
        subscriptionUnavailableReasons = lockedReasons();
      } finally {
        if (descriptor.masterKey.byteLength > 0) {
          descriptor.masterKey.fill(0);
        }
      }
    }

    const credentialConfigured: ProviderCredentialConfigured = (secretRef, purpose) => {
      if (!secretRef) return false;
      const fallbackValue = fallbackSecretRef(secretRef);
      if (fallbackValue != null) return Boolean(fallbackValue);
      const referenceId = readVaultReferenceId(secretRef);
      if (!referenceId) return false;
      const observed = providerCredentials[referenceId];
      if (!observed) return false;
      return purpose === 'handover' ? observed.hasCurrentVersion : true;
    };
    const subscriptionAccounts: Pick<
      ProviderSubscriptionAccountManager,
      'gatewayUnavailableReason'
    > = {
      gatewayUnavailableReason: (pair) => {
        const key = `${pair.subscriptionProviderId}:${pair.accountSlotId}`;
        return key in subscriptionUnavailableReasons
          ? (subscriptionUnavailableReasons[key] ?? null)
          : 'subscription_account_integrity_unavailable';
      },
    };

    const available = computeModelsAvailableFromSupply(
      snapshot,
      subscriptionAccounts,
      credentialConfigured
    );
    lastObservedModelsAvailable = available;
    return {
      providerCredentialConfigured: credentialConfigured,
      subscriptionAccounts,
      modelsAvailable: available,
    };
  };

  const modelsAvailable = (): boolean => lastObservedModelsAvailable;

  return {
    owner: 'Gateway',
    dispatcher,
    gatewayUsageTracker,
    providerSubscriptionAccountManager,
    workerMcpGateway,
    providerCredentialConfigured,
    observeSupply,
    resolveGatewayProvider,
    nameNewThread: createThreadNames(services, {
      dispatcher,
      providerCredentialConfigured,
      providerSubscriptionAccountManager,
      resolveGatewayProvider,
    }),
    closeMcpCredentialGrants,
    closeServerMcpSessions,
    hasServerConnectorVersion,
    facts: {
      providerCredentialConfigured,
      subscriptionAccounts: providerSubscriptionAccountManager,
      modelsAvailable,
    },
    operations: {
      'usage.read': async (input, context) => {
        try {
          const workspaceId = input.workspaceId;
          const position = decodeContinuation(
            input.cursor,
            UsageReadContinuation,
            ([, scope]) => scope === workspaceId
          );
          const filter = evidenceFilter(input, position?.[2]);
          const page = await readUsagePageOffMain(dataRoot, workspaceId, context.caller, {
            filter,
            ...(position
              ? {
                  callsAfter: position[3]
                    ? { startedAt: position[3][0], id: position[3][1] }
                    : null,
                  usageAfter: position[4]
                    ? { recordedAt: position[4][0], id: position[4][1] }
                    : null,
                }
              : {}),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          });
          const capabilityCalls = page.capabilityCalls.map((call) => {
            const { extensions, ...projection } = call;
            const lineage = extensions?.['openkit.gateway/routeLineage'];
            return {
              ...projection,
              ...(lineage
                ? {
                    routeLineage: {
                      logicalModelId: lineage.logicalModelId,
                      entries: (lineage.entries as readonly RouteLineageEntry[]).map((entry) => {
                        const common = {
                          routeMemberId: entry.routeMemberId,
                          selectionReason: entry.selectionReason,
                          ...(entry.failureKind ? { failureKind: entry.failureKind } : {}),
                        };
                        return entry.kind === 'attempt'
                          ? {
                              ...common,
                              kind: entry.kind,
                              attemptOrder: entry.attemptOrder,
                              retryIndex: entry.retryIndex,
                              outputBegan: entry.outputBegan,
                              terminalResult: entry.terminalResult,
                              released: entry.outputBegan,
                            }
                          : { ...common, kind: entry.kind };
                      }),
                    },
                  }
                : {}),
            };
          });
          const usageRecords = [...page.usageRecords];
          const lastCall = capabilityCalls.at(-1);
          const lastUsage = usageRecords.at(-1);
          const nextCallPos =
            page.moreCalls && lastCall ? ([lastCall.startedAt ?? '', lastCall.id] as const) : null;
          const nextUsagePos =
            page.moreUsage && lastUsage ? ([lastUsage.recordedAt, lastUsage.id] as const) : null;
          return {
            workspaceId,
            capabilityCalls,
            usageRecords,
            nextCursor:
              nextCallPos || nextUsagePos
                ? encodeContinuation(['usage.read', workspaceId, filter, nextCallPos, nextUsagePos])
                : null,
          };
        } catch (error) {
          usageReadFailure(error);
        }
      },
      ...createServerMcpOperationImplementations({
        dataRoot,
        coreDb: { dataRoot },
        vaultUnlockState: vault,
        closeServerMcpSessions,
      }),
      ...createProviderSubscriptionOperationImplementations({
        accountManager: providerSubscriptionAccountManager,
        boundProviderIds: boundProviderIdsForSubscriptionAccount,
      }),
      ...createLocalAiOperationImplementations(),
      ...createComposerOperationImplementations({
        dataRoot,
        resolveGatewayProvider,
        runtimeConfigManager: runtimeConfig,
        providerCredentialConfigured,
        providerSubscriptionAccountManager,
      }),
    },
    routes: (app) => {
      registerLlmGatewayRoutes({
        app,
        coreDb: { dataRoot },
        serverWork: { dataRoot },
        providerCredentialConfigured,
        llmGatewayDispatcher: dispatcher,
        providerSubscriptionAccountManager,
        resolveGatewayProvider,
        runtimeConfig: () => runtimeConfig.current(),
      });
    },
    recover: async () => {
      await providerSubscriptionAccountManager.load();
      await observeSupply().catch(() => {
        lastObservedModelsAvailable = false;
      });
      await recoverRunningCapabilityCallsOffMain({ scope: 'core', dataRoot });
      for (const target of await activeWorkspaceTargets(dataRoot)) {
        const workspaceId = target.dbKey.slice('workspace:'.length);
        try {
          await recoverRunningCapabilityCallsOffMain({
            scope: 'workspace',
            dataRoot,
            workspaceId,
          });
        } catch (error) {
          console.warn(
            `Gateway startup recovery skipped Workspace ${workspaceId}:`,
            error instanceof Error ? error.message : String(error)
          );
        }
      }
    },
    start: () => {
      // Uses a limit reset of a Codex account before it expires, when the account allows it.
      codexResetTimer = setInterval(() => {
        void providerSubscriptionAccountManager
          .checkExpiringCodexResets(services.shutdown)
          .catch(() => console.warn('Codex reset maintenance requires inspection.'));
      }, CODEX_RESET_CHECK_MS);
      codexResetTimer.unref();
    },
    stop: async () => {
      clearInterval(codexResetTimer);
      await providerSubscriptionAccountManager.settle(ACCOUNT_WORK_DRAIN_MS);
      await workerMcpGateway.close();
      await localAiSupervisor.close();
    },
  };
}

function usageReadFailure(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    throw new OperationError('not_found', 'The retained record could not be read.', 404, {
      cause: error,
    });
  }
  if (error instanceof StoreRecordNotFoundError) {
    throw new OperationError('not_found', error.message, 404, { cause: error });
  }
  throw error;
}
