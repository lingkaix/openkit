import { AGENT_CONNECTORS_FEATURE } from '@openkit/config-schema';
import { createDailySecurityPostureReport } from '../diagnostics/daily-posture-report.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import type { SecurityPostureObservationPorts } from '../diagnostics/security-posture.js';
import type { AppUpdateModule } from './app-update.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';
import { configuredHost, type HostsCoreModule } from './hosts.js';

/** Diagnostics: redacted application runtime, setup, and security-posture observations for deployment administrators. */
export function createDiagnosticsModule(
  services: CoreServices,
  gateway: GatewayModule,
  hosts: HostsCoreModule,
  appUpdate: AppUpdateModule
): CoreModule {
  const { dataRoot, deploymentId, mode, readiness, releaseIdentity, runtimeConfig, vault } =
    services;
  const securityPosturePorts: SecurityPostureObservationPorts = {
    dataRoot,
    deploymentId,
    mode,
    releaseIdentity,
    openKitConfig: () => runtimeConfig.current().openKitConfig,
    runtimeConfigStatus: () => runtimeConfig.status(),
    bootLaunchView: () => runtimeConfig.bootLaunchView(),
    appUpdateConfigured: () =>
      Boolean(appUpdate.transport && appUpdate.transport.configured !== false),
    listenerPosture: services.listenerPosture,
    vault,
  };
  const dailyPosture = createDailySecurityPostureReport({
    ports: securityPosturePorts,
    shutdown: services.shutdown,
  });
  return {
    owner: 'Diagnostics',
    start: dailyPosture.start,
    stop: dailyPosture.stop,
    operations: createDiagnosticsOperationImplementations({
      dataRoot,
      mode,
      releaseIdentity,
      releaseWorkerImage: services.releaseWorkerImage,
      runtimeConfig: () => runtimeConfig.current(),
      runtimeConfigManager: runtimeConfig,
      getBootReadiness: readiness,
      gatewayUsageTracker: gateway.gatewayUsageTracker,
      observeSupply: gateway.observeSupply,
      // Advertise worker.harness-login.v1 only once the native harness lifecycle binder is installed.
      supportedRequiredFeatures: () => [AGENT_CONNECTORS_FEATURE],
      readinessPorts: () => ({
        mode,
        nanoHostConfig: configuredHost(services),
        readNanoHostTargetAsync: hosts.readNanoHostTargetAsync,
        appUpdateTransport: appUpdate.transport,
        observeAppUpdatePreflight: appUpdate.observePreflight,
      }),
      securityPosturePorts: () => securityPosturePorts,
    }),
  };
}
