import { TimelineEvidenceFilterSchema } from '@openkit/app-api-schemas';
import { resolveProviderSubscriptionFamily } from '@openkit/config-schema';
import { isGeneralConnectorDeclaration } from '@openkit/config-schema/action-declaration';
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
import {
  readUsagePageOffMain,
  recoverRunningCapabilityCallsOffMain,
} from '../capability/gateway-storage.js';
import { createServerMcpOperationImplementations } from '../capability/server-mcp-operations.js';
import {
  createDefaultWorkerMcpGateway,
  type WorkerMcpGateway,
} from '../capability/worker-mcp-gateway.js';
import { validateGeneralConnectorConnection } from '../catalog/connector-compiler.js';
import { catalogTargetKey } from '../catalog/resource-catalog.js';
import { readServerCatalogOffMain } from '../catalog/supply-storage.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { decodeContinuation, encodeContinuation, evidenceFilter } from '../evidence-paging.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { createComposerOperationImplementations } from '../llm/composer-transcribe-operations.js';
import { registerLlmGatewayRoutes } from '../llm/gateway-routes.js';
import { GatewayUsageTracker } from '../llm/gateway-usage.js';
import { summarizeGatewayModelSupply } from '../llm/logical-models.js';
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
  createProviderCredentialAuthorityChecker,
  createProviderCredentialConfigured,
  createVaultProviderCredentialResolver,
  type ProviderCredentialAuthorityChecker,
} from '../providers/vault-credential-resolver.js';
import { isRouteOn } from '../route-exposure.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import type { ServerConnectorTarget } from '../vault/server-mcp-authority.js';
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

/** The live supply answers, after Core has read the accounts and checked the secrets again. */
export interface ObservedGatewaySupply {
  readonly providerCredentialConfigured: ProviderCredentialConfigured;
  readonly subscriptionAccounts: Pick<
    ProviderSubscriptionAccountManager,
    'gatewayUnavailableReason'
  >;
  readonly modelsAvailable: boolean;
  readonly modelsUnavailableReason?: string | undefined;
}

/** Live Gateway objects shared with later modules (Vault, Supply, Execution). */
export interface GatewayModule extends CoreModule {
  readonly dispatcher: LLMGatewayProviderDispatcher;
  readonly gatewayUsageTracker: GatewayUsageTracker;
  readonly providerSubscriptionAccountManager: ProviderSubscriptionAccountManager;
  readonly workerMcpGateway: WorkerMcpGateway;
  readonly providerCredentialAuthority: ProviderCredentialAuthorityChecker;
  readonly providerCredentialConfigured: ProviderCredentialConfigured;
  readonly observeSupply: (snapshot?: RuntimeConfigSnapshot) => Promise<ObservedGatewaySupply>;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly nameNewThread: NameNewThread;
  readonly closeMcpCredentialGrants: (grantIds: readonly string[]) => Promise<void>;
  readonly closeServerMcpSessions: (workspaceId?: string, serverId?: string) => Promise<void>;
  readonly hasServerConnectorVersion: (
    target: ServerConnectorTarget,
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

  const providerCredentialAuthority = createProviderCredentialAuthorityChecker({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    fallback: (secretRef) => resolveEnvSecretRef(secretRef),
  });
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
  const hasServerConnectorVersion: GatewayModule['hasServerConnectorVersion'] = async (
    target,
    caller,
    signal
  ) => {
    const { entryId, versionDigest } = target;
    const catalog = (
      await readServerCatalogOffMain(dataRoot, caller, signal, {
        confirmedTargetKeys: [catalogTargetKey({ targetKind: 'connector', targetId: entryId })],
      })
    ).connectors;
    if (!catalog?.entries.some((entry) => entry.id === entryId && !entry.removed)) return false;
    const staged = catalog.versions.find(
      (version) => version.entryId === entryId && version.digest === versionDigest
    );
    if (!staged) return false;
    if (!isGeneralConnectorDeclaration(staged.declaration)) return target.slot !== 'secret';
    const auth = staged.declaration.authentication;
    if (
      target.slot !== 'secret' ||
      auth.kind !== 'header' ||
      auth.headerName.toLowerCase() !== target.authentication.headerName.toLowerCase() ||
      auth.scheme !== target.authentication.scheme
    )
      return false;
    // The binding enables audiences only after each grant has been issued.
    validateGeneralConnectorConnection(staged.declaration, {
      ...target.connection,
      audiences: { people: false, workers: false },
      grants: {},
    });
    return true;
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
      (secretRef, resolvedContext) =>
        providerCredentialResolver(secretRef, {
          ...context,
          ...(resolvedContext?.destination ? { destination: resolvedContext.destination } : {}),
        }),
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

  const evaluateModelSupply = (snapshot: RuntimeConfigSnapshot) =>
    summarizeGatewayModelSupply(
      snapshot,
      providerSubscriptionAccountManager,
      providerCredentialConfigured
    );

  let lastObservedModelsAvailable = false;
  let lastObservedModelsUnavailableReason: string | undefined;

  const observeSupply = async (
    snapshot: RuntimeConfigSnapshot = runtimeConfig.current()
  ): Promise<ObservedGatewaySupply> => {
    await providerSubscriptionAccountManager.load();
    await vault.backend().refreshKnownSecrets();
    const observed = evaluateModelSupply(snapshot);
    lastObservedModelsAvailable = observed.available;
    lastObservedModelsUnavailableReason = observed.unavailableReason;
    return {
      providerCredentialConfigured,
      subscriptionAccounts: providerSubscriptionAccountManager,
      modelsAvailable: lastObservedModelsAvailable,
      ...(lastObservedModelsUnavailableReason === undefined
        ? {}
        : { modelsUnavailableReason: lastObservedModelsUnavailableReason }),
    };
  };

  const modelsAvailable = (): boolean => lastObservedModelsAvailable;
  const modelsUnavailableReason = (): string | undefined => lastObservedModelsUnavailableReason;

  return {
    owner: 'Gateway',
    dispatcher,
    gatewayUsageTracker,
    providerSubscriptionAccountManager,
    workerMcpGateway,
    providerCredentialAuthority,
    providerCredentialConfigured,
    observeSupply,
    resolveGatewayProvider,
    nameNewThread: createThreadNames(services, {
      dispatcher,
      providerCredentialAuthority,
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
      modelsUnavailableReason,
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
        runtimeConfig,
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
        isOn: () => isRouteOn(services.admission, 'POST /v1/responses'),
        serverWork: { dataRoot },
        providerCredentialAuthority,
        providerCredentialConfigured,
        llmGatewayDispatcher: dispatcher,
        providerSubscriptionAccountManager,
        resolveGatewayProvider,
        runtimeConfig: () => runtimeConfig.current(),
      });
    },
    recover: async () => {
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
