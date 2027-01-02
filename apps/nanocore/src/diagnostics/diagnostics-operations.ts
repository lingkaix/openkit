import type {
  AppDiagnosticsResponse,
  BootReadinessSnapshot,
  DIAGNOSTICS_OPERATION_DEFINITIONS,
  ReleaseBuildIdentity,
} from '@openkit/app-api-schemas';
import type { ObservedGatewaySupply } from '../composition/gateway.js';
import type { CoreMode } from '../config/mode.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { CORE_CAPABILITIES } from '../entry/service-routes.js';
import type { GatewayUsageTracker } from '../llm/gateway-usage.js';
import {
  hasSelectableAvailableLeaf,
  isResolvedLogicalModelConcreteRoute,
  logicalModelRefusal,
  type ResolvedLogicalModel,
  resolveLogicalModelCatalog,
  resolveTranscriptionRoute,
} from '../llm/logical-models.js';
import type { FamilyImplementations } from '../operation-contract.js';
import { createMissingModelContextDiagnostics } from '../providers/diagnostics.js';
import { createProcessDiagnosticsSample } from './process-sample.js';
import { type OperationalReadinessPorts, observeOperationalReadiness } from './readiness.js';
import type { ReleaseWorkerImageResolution } from './release-worker-image.js';
import {
  observeSecurityPosture,
  type SecurityPostureObservationPorts,
} from './security-posture.js';
import { createSetupDiagnostics } from './setup.js';

/** Live owners required to project redacted application and setup diagnostics. */
export interface DiagnosticsOperationServices {
  readonly dataRoot: string | null;
  readonly mode: CoreMode;
  readonly releaseIdentity: ReleaseBuildIdentity;
  readonly releaseWorkerImage: ReleaseWorkerImageResolution;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'status'>;
  readonly getBootReadiness: () => BootReadinessSnapshot;
  readonly gatewayUsageTracker: Pick<GatewayUsageTracker, 'snapshot'>;
  /** Live off-Main Gateway supply observation shared by boot, model, transcription, and setup projections. */
  readonly observeSupply: (config: RuntimeConfigSnapshot) => Promise<ObservedGatewaySupply>;
  readonly supportedRequiredFeatures?: (() => readonly string[]) | undefined;
  readonly readinessPorts: () => OperationalReadinessPorts;
  readonly securityPosturePorts: () => SecurityPostureObservationPorts;
}

/** Samples existing diagnostics owners only after common deployment-administrator admission. */
export function createDiagnosticsOperationImplementations(services: DiagnosticsOperationServices) {
  return {
    'diagnostics.app': async (_input, context) => {
      const config = services.runtimeConfig();
      const supply = await services.observeSupply(config);
      const boot = services.getBootReadiness();
      let models: ResolvedLogicalModel[] = [];
      let catalogFailed = false;
      try {
        models = resolveLogicalModelCatalog(
          config.gatewayConfig,
          config.providerRegistry,
          supply.subscriptionAccounts,
          supply.providerCredentialConfigured,
          config.modelPresets
        );
      } catch {
        catalogFailed = true;
      }
      const defaultId = config.gatewayConfig.defaultLogicalModelId ?? null;
      const defaultModel = models.find((model) => model.id === defaultId);
      const available = models.filter((model) => hasSelectableAvailableLeaf(model));
      const defaultMissingPreset = defaultModel?.preset?.missingPreset === true;
      const anyMissingPreset = models.some((model) => model.preset?.missingPreset);
      const refusal = logicalModelRefusal(
        config.gatewayConfig,
        defaultId,
        'all',
        available.some((model) => model.id === defaultId),
        { catalogFailed, model: defaultModel }
      );
      const modelNotice =
        refusal === null
          ? null
          : refusal.code === 'model_catalog_unreadable' || refusal.code === 'model_away'
            ? refusal.message
            : defaultMissingPreset
              ? 'Configure model presets in Models and providers or author explicit Gateway routes.'
              : available.length === 0 && !catalogFailed
                ? anyMissingPreset
                  ? 'Configure model presets in Models and providers or author explicit Gateway routes.'
                  : 'No model has a usable provider now. Connect a provider. To use one of your own, choose it in the route of a model.'
                : (refusal.summary ?? refusal.message);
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
          status: config.gatewayConfig.enabled ? 'ok' : 'disabled',
          endpoints: ['/health', '/v1/models', '/v1/chat/completions', '/v1/responses'],
          defaultModelId: defaultId,
          modelNotice,
          titleModelId: config.gatewayConfig.titleLogicalModelId ?? null,
          models: models.map(
            ({
              id,
              displayName,
              capabilities,
              modelFamilyId,
              routing,
              routes,
              preset,
              contract,
              reasoningEffortLevels,
              contextManagement,
            }) => ({
              id,
              displayName,
              capabilities: [...capabilities],
              modelFamilyId,
              routing: {
                strategy: routing.strategy,
                ...(routing.pick === undefined ? {} : { pick: routing.pick }),
              },
              routes: routes.map((route) => {
                type RouteDiagnostic = NonNullable<
                  AppDiagnosticsResponse['gateway']['models'][number]['routes']
                >[number];
                // The shared output validator enforces the closed supply-reason vocabulary.
                return isResolvedLogicalModelConcreteRoute(route)
                  ? {
                      id: route.id,
                      providerProfileId: route.providerProfileId,
                      providerModel: route.providerModel,
                      available: route.available,
                      unavailableReason: route.unavailableReason as Extract<
                        RouteDiagnostic,
                        { providerProfileId: string }
                      >['unavailableReason'],
                    }
                  : {
                      id: route.id,
                      logicalModelId: route.logicalModelId,
                      available: route.available,
                      unavailableReason: route.unavailableReason as Extract<
                        RouteDiagnostic,
                        { logicalModelId: string }
                      >['unavailableReason'],
                    };
              }),
              ...(preset
                ? {
                    presetEntries: preset.presetEntries.map((entry) => ({
                      provider: entry.provider,
                      model: entry.model,
                      status: entry.status,
                      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
                    })),
                  }
                : {}),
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
                      AppDiagnosticsResponse['gateway']['transcription']
                    >['routes'][number]['unavailableReason'],
                  })),
                },
              }
            : {}),
        },
        providers: {
          diagnostics: [
            ...config.providerDiagnostics.summaries,
            ...createMissingModelContextDiagnostics(config.providerRegistry, config.gatewayConfig),
          ],
          registry: config.providerRegistry.summarize(),
        },
        capabilities: [...CORE_CAPABILITIES],
        runtimeConfig: services.runtimeConfigManager.status(),
      };
    },

    'diagnostics.setup': async () => {
      const config = services.runtimeConfig();
      const supply = await services.observeSupply(config);
      return createSetupDiagnostics({
        supportedRequiredFeatures: services.supportedRequiredFeatures?.() ?? [],
        releaseWorkerImage: services.releaseWorkerImage,
        dataRoot: services.dataRoot,
        gatewayConfig: config.gatewayConfig,
        modelPresets: config.modelPresets,
        mode: services.mode,
        openKitConfig: config.openKitConfig,
        providerRegistry: config.providerRegistry,
        providerCredentialConfigured: supply.providerCredentialConfigured,
        subscriptionAccounts: supply.subscriptionAccounts,
        agentManifests: config.agentManifests,
        runtimeConfig: services.runtimeConfigManager.status(),
      });
    },

    'diagnostics.security-posture': async (_input, context) =>
      observeSecurityPosture(services.securityPosturePorts(), {
        signal: context.signal,
      }),
  } satisfies FamilyImplementations<typeof DIAGNOSTICS_OPERATION_DEFINITIONS>;
}
