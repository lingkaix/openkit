import { TimelineEvidenceFilterSchema } from '@openkit/app-api-schemas';
import { resolveProviderSubscriptionFamily } from '@openkit/config-schema';
import type {
  ProviderSubscriptionAccountSlotId,
  SubscriptionProviderId,
} from '@openkit/config-schema/provider-subscription';
import {
  type CapabilityCall,
  CapabilityCallIdSchema,
  compareCodeUnits,
  type UsageRecord,
  UsageRecordIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { createServerMcpOperationImplementations } from '../administration/server-mcp-operations.js';
import {
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  recoverRunningCapabilityCallsOffMain,
} from '../capability/gateway-storage.js';
import { loadResourceCatalog } from '../catalog/resource-catalog.js';
import { createComposerOperationImplementations } from '../composer-transcribe-operations.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { registerLlmGatewayRoutes } from '../llm/gateway-routes.js';
import { GatewayUsageTracker } from '../llm/gateway-usage.js';
import { resolveLogicalModelCatalog } from '../llm/logical-models.js';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import { PiAiGatewayClient } from '../llm/pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { createProviderSubscriptionOperationImplementations } from '../llm/provider-subscription-operation-implementations.js';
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
} from '../providers/vault-credential-resolver.js';
import {
  createDefaultWorkerMcpGateway,
  type WorkerMcpGateway,
} from '../runtime/worker-mcp-gateway.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import type { CoreModule, CoreServices } from './core-module.js';

type RouteLineageEntry = NonNullable<
  NonNullable<CapabilityCall['extensions']>['openkit.gateway/routeLineage']
>['entries'][number];

type TimelineEvidenceFilter = z.infer<typeof TimelineEvidenceFilterSchema>;

const usageReadCursorSchema = z
  .tuple([
    z.literal('usage.read'),
    WorkspaceIdSchema,
    TimelineEvidenceFilterSchema,
    z.tuple([z.union([z.string().datetime(), z.literal('')]), CapabilityCallIdSchema]).nullable(),
    z.tuple([z.string().datetime(), UsageRecordIdSchema]).nullable(),
  ])
  .refine((value) => value[3] !== null || value[4] !== null);

/** Live Gateway objects shared with later modules (Vault, Supply, Execution). */
export interface GatewayModule extends CoreModule {
  readonly dispatcher: LLMGatewayProviderDispatcher;
  readonly providerSubscriptionAccountManager: ProviderSubscriptionAccountManager;
  readonly workerMcpGateway: WorkerMcpGateway;
  readonly providerCredentialConfigured: ProviderCredentialConfigured;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly closeMcpCredentialGrants: (grantIds: readonly string[]) => Promise<void>;
  readonly closeServerMcpSessions: (workspaceId?: string, serverId?: string) => Promise<void>;
  readonly hasServerConnectorVersion: (entryId: string, versionDigest: string) => boolean;
}

/** Gateway: LLM routing, usage/capability ledger, Server MCP, provider subscriptions, local AI, and transcription. */
export function createGatewayModule(services: CoreServices): GatewayModule {
  const { dataRoot, runtimeConfig, vault } = services;
  const localAiSupervisor = createLocalAiSupervisor({ dataRoot });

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
  const hasServerConnectorVersion = (entryId: string, versionDigest: string): boolean => {
    const catalog = loadResourceCatalog(dataRoot, { kind: 'server' }).connectors;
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
        { referenceId }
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

  const modelsAvailable = (): boolean => {
    try {
      const snapshot = runtimeConfig.current();
      const models = resolveLogicalModelCatalog(
        snapshot.gatewayConfig,
        snapshot.providerRegistry,
        providerSubscriptionAccountManager,
        providerCredentialConfigured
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

  return {
    owner: 'Gateway',
    dispatcher,
    providerSubscriptionAccountManager,
    workerMcpGateway,
    providerCredentialConfigured,
    resolveGatewayProvider,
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
          const position = decodeUsageReadCursor(input.cursor, workspaceId);
          const filters = selectTimelineEvidenceFilter(input, position?.filters);
          const owner = { scope: 'workspace' as const, dataRoot, workspaceId };
          const [calls, usage] = await Promise.all([
            listCapabilityCallsOffMain(owner, {
              caller: context.caller,
              filterVisibleThreads: true,
            }),
            listUsageRecordsOffMain(owner, {
              caller: context.caller,
              filterVisibleThreads: true,
            }),
          ]);
          const visibleCalls = calls
            .filter((call) => matchesTimelineEvidence(call, filters, call.id))
            .map((call) => {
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
          const visibleUsage = (usage as UsageRecord[]).filter((record) =>
            matchesTimelineEvidence(record, filters)
          );
          const remainingCalls = !position
            ? visibleCalls
            : position.call === null
              ? []
              : visibleCalls.filter(
                  (call) =>
                    (compareCodeUnits(call.startedAt ?? '', position.call![0]) ||
                      compareCodeUnits(call.id, position.call![1])) > 0
                );
          const remainingUsage = !position
            ? visibleUsage
            : position.usage === null
              ? []
              : visibleUsage.filter(
                  (record) =>
                    (compareCodeUnits(record.recordedAt, position.usage![0]) ||
                      compareCodeUnits(record.id, position.usage![1])) > 0
                );
          const capabilityCalls =
            input.limit === undefined ? remainingCalls : remainingCalls.slice(0, input.limit);
          const usageRecords =
            input.limit === undefined ? remainingUsage : remainingUsage.slice(0, input.limit);
          const hasMoreCalls = capabilityCalls.length < remainingCalls.length;
          const hasMoreUsage = usageRecords.length < remainingUsage.length;
          return {
            workspaceId,
            capabilityCalls,
            usageRecords,
            nextCursor:
              hasMoreCalls || hasMoreUsage
                ? Buffer.from(
                    JSON.stringify([
                      'usage.read',
                      workspaceId,
                      filters,
                      hasMoreCalls
                        ? [capabilityCalls.at(-1)!.startedAt ?? '', capabilityCalls.at(-1)!.id]
                        : null,
                      hasMoreUsage
                        ? [usageRecords.at(-1)!.recordedAt, usageRecords.at(-1)!.id]
                        : null,
                    ])
                  ).toString('base64url')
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
      await recoverRunningCapabilityCallsOffMain({ scope: 'core', dataRoot });
    },
    stop: async () => {
      await workerMcpGateway.close();
      await localAiSupervisor.close();
    },
  };
}

function selectTimelineEvidenceFilter(
  input: TimelineEvidenceFilter,
  retained?: TimelineEvidenceFilter
): TimelineEvidenceFilter {
  const supplied = TimelineEvidenceFilterSchema.parse({
    turnId: input.turnId,
    capabilityCallId: input.capabilityCallId,
    itemId: input.itemId,
  });
  if (!retained) return supplied;
  for (const key of ['turnId', 'capabilityCallId', 'itemId'] as const) {
    if (supplied[key] !== undefined && supplied[key] !== retained[key]) {
      throw new OperationError(
        'invalid_request',
        'An evidence continuation cannot change its selectors.',
        400
      );
    }
  }
  return retained;
}

function matchesTimelineEvidence(
  row: { turnId?: string | null; itemId?: string | null; capabilityCallId?: string | null },
  filter: TimelineEvidenceFilter,
  callId = row.capabilityCallId
): boolean {
  return (
    (!filter.turnId || row.turnId === filter.turnId) &&
    (!filter.itemId || row.itemId === filter.itemId) &&
    (!filter.capabilityCallId || callId === filter.capabilityCallId)
  );
}

function decodeUsageReadCursor(cursor: string | undefined, workspaceId: string) {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    const position = usageReadCursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (bytes.toString('base64url') !== cursor || position[1] !== workspaceId) {
      throw new Error('Invalid usage continuation.');
    }
    return { filters: position[2], call: position[3], usage: position[4] };
  } catch (cause) {
    throw new OperationError('invalid_request', 'Invalid usage continuation.', 400, { cause });
  }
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
