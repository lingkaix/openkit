import type {
  AppDiagnosticsResponse,
  BootReadinessSnapshot,
  DIAGNOSTICS_OPERATION_DEFINITIONS,
  ReleaseBuildIdentity,
} from '@openkit/app-api-schemas';
import type { ObservedGatewaySupply } from '../composition/gateway.js';
import type { CoreMode } from '../config/mode.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from '../config/runtime-config.js';
import type { GatewayUsageTracker } from '../llm/gateway-usage.js';
import { resolveLogicalModelCatalog, resolveTranscriptionRoute } from '../llm/logical-models.js';
import type { FamilyImplementations } from '../operation-contract.js';
import type { RuntimeCapabilities } from '../runtime/types.js';
import { mapRuntimeCapabilitiesToFlags } from '../service-routes.js';
import { createProcessDiagnosticsSample } from './process-sample.js';
import { type OperationalReadinessPorts, observeOperationalReadiness } from './readiness.js';
import { createSetupDiagnostics } from './setup.js';

/** Default protocol-visible Core capabilities mirrored into App Diagnostics. */
export const CORE_DIAGNOSTICS_CAPABILITIES: RuntimeCapabilities = Object.freeze({
  approvals: true,
  interrupts: true,
  artifacts: true,
  workspaceConfig: true,
  workspaceKnowledgeEditing: true,
  questions: true,
});

/** Live owners required to project redacted application and setup diagnostics. */
export interface DiagnosticsOperationServices {
  readonly dataRoot: string | null;
  readonly mode: CoreMode;
  readonly releaseIdentity: ReleaseBuildIdentity;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'status'>;
  readonly getBootReadiness: () => BootReadinessSnapshot;
  readonly gatewayUsageTracker: Pick<GatewayUsageTracker, 'snapshot'>;
  /** Live off-Main Gateway supply observation shared by boot, model, transcription, and setup projections. */
  readonly observeSupply: (config: RuntimeConfigSnapshot) => Promise<ObservedGatewaySupply>;
  readonly capabilities?: RuntimeCapabilities | undefined;
  readonly supportedRequiredFeatures?: (() => readonly string[]) | undefined;
  readonly readinessPorts: () => OperationalReadinessPorts;
}

/** Samples existing diagnostics owners only after common deployment-administrator admission. */
export function createDiagnosticsOperationImplementations(services: DiagnosticsOperationServices) {
  return {
    'diagnostics.app': async (_input, context) => {
      const config = services.runtimeConfig();
      const supply = await services.observeSupply(config);
      const boot = services.getBootReadiness();
      const transcription = resolveTranscriptionRoute(
        config.gatewayConfig,
        config.providerRegistry,
        supply.subscriptionAccounts,
        supply.providerCredentialConfigured
      );
      return {
        service: 'nanocore',
        boot,
        readiness: await observeOperationalReadiness(services.readinessPorts(), boot, {
          caller: context.caller,
          signal: context.signal,
        }),
        process: createProcessDiagnosticsSample(),
        build: services.releaseIdentity,
        gateway: {
          status: 'ok',
          endpoints: ['/health', '/v1/models', '/v1/chat/completions', '/v1/responses'],
          defaultModelId: config.gatewayConfig.defaultLogicalModelId ?? null,
          titleModelId: config.gatewayConfig.titleLogicalModelId ?? null,
          models: resolveLogicalModelCatalog(
            config.gatewayConfig,
            config.providerRegistry,
            supply.subscriptionAccounts,
            supply.providerCredentialConfigured
          ).map(
            ({
              id,
              displayName,
              capabilities,
              modelFamilyId,
              autoFailover,
              routes,
              contract,
              reasoningEffortLevels,
              contextManagement,
            }) => ({
              id,
              displayName,
              capabilities: [...capabilities],
              modelFamilyId,
              autoFailover,
              routes: routes.map((route) => ({
                ...route,
                // The shared output validator enforces the closed supply-reason vocabulary.
                unavailableReason: route.unavailableReason as NonNullable<
                  AppDiagnosticsResponse['gateway']['models'][number]['routes']
                >[number]['unavailableReason'],
              })),
              contract: contract
                ? {
                    ...contract,
                    inputModalities: contract.inputModalities
                      ? [...contract.inputModalities]
                      : null,
                    modelFamilyId,
                  }
                : undefined,
              reasoningEffortLevels: reasoningEffortLevels ? [...reasoningEffortLevels] : undefined,
              contextManagement,
            })
          ),
          usage: services.gatewayUsageTracker.snapshot(),
          ...(transcription.configured
            ? {
                transcription: {
                  autoFailover: transcription.autoFailover,
                  routes: transcription.routes.map((route) => ({
                    id: route.id,
                    providerProfileId: route.providerProfileId,
                    providerModel: route.providerModel,
                    available: route.available,
                    unavailableReason: route.unavailableReason as NonNullable<
                      AppDiagnosticsResponse['gateway']['models'][number]['routes']
                    >[number]['unavailableReason'],
                  })),
                },
              }
            : {}),
        },
        providers: {
          diagnostics: config.providerDiagnostics.summaries,
          registry: config.providerRegistry.summarize(),
        },
        capabilities: mapRuntimeCapabilitiesToFlags(
          services.capabilities ?? CORE_DIAGNOSTICS_CAPABILITIES
        ),
        runtimeConfig: services.runtimeConfigManager.status(),
      };
    },

    'diagnostics.setup': async () => {
      const config = services.runtimeConfig();
      const supply = await services.observeSupply(config);
      return createSetupDiagnostics({
        supportedRequiredFeatures: services.supportedRequiredFeatures?.() ?? [],
        dataRoot: services.dataRoot,
        gatewayConfig: config.gatewayConfig,
        mode: services.mode,
        openKitConfig: config.openKitConfig,
        providerRegistry: config.providerRegistry,
        providerCredentialConfigured: supply.providerCredentialConfigured,
        subscriptionAccounts: supply.subscriptionAccounts,
        agentManifests: config.agentManifests,
        runtimeConfig: services.runtimeConfigManager.status(),
      });
    },
  } satisfies FamilyImplementations<typeof DIAGNOSTICS_OPERATION_DEFINITIONS>;
}
