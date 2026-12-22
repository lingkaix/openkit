import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import type { AppUpdateModule } from './app-update.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';
import type { HostsCoreModule } from './hosts.js';

/** Diagnostics: redacted application runtime and setup observations for deployment administrators. */
export function createDiagnosticsModule(
  services: CoreServices,
  gateway: GatewayModule,
  hosts: HostsCoreModule,
  appUpdate: AppUpdateModule
): CoreModule {
  const { dataRoot, mode, readiness, releaseIdentity, runtimeConfig } = services;
  return {
    owner: 'Diagnostics',
    operations: createDiagnosticsOperationImplementations({
      dataRoot,
      mode,
      releaseIdentity,
      runtimeConfig: () => runtimeConfig.current(),
      runtimeConfigManager: runtimeConfig,
      getBootReadiness: readiness,
      gatewayUsageTracker: gateway.gatewayUsageTracker,
      providerCredentialConfigured: gateway.providerCredentialConfigured,
      providerSubscriptionAccountManager: gateway.providerSubscriptionAccountManager,
      // Advertise worker.harness-login.v1 only once the native harness lifecycle binder is installed.
      supportedRequiredFeatures: () => [],
      readinessPorts: () => ({
        mode,
        nanoHostConfig: runtimeConfig.current().openKitConfig.nanohost,
        readNanoHostTargetAsync: hosts.readNanoHostTargetAsync,
        appUpdateTransport: appUpdate.transport,
        observeAppUpdatePreflight: appUpdate.observePreflight,
      }),
    }),
  };
}
