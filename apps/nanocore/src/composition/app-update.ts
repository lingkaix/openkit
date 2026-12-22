import type { AppUpdatePreflightResponse } from '@openkit/app-api-schemas';
import { createAppUpdateOperationImplementations } from '../app-update/app-update-operations.js';
import { observeAppUpdatePreflight } from '../app-update/app-update-storage.js';
import {
  type AppUpdateHostTransport,
  createAppUpdateReceiptTransport,
  createSshAppUpdateHostTransport,
} from '../app-update/host-transport.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Live App-update ports shared with Diagnostics readiness observation. */
export interface AppUpdateModule extends CoreModule {
  readonly transport: AppUpdateHostTransport;
  readonly observePreflight: (options?: {
    readonly caller?: StorageCaller | undefined;
    readonly now?: (() => number) | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<AppUpdatePreflightResponse>;
}

/** App update: off-Main maintenance preflight and host helper receipt transport. */
export function createAppUpdateModule(services: CoreServices): AppUpdateModule {
  const { dataRoot, readInFlightCommandCount, runtimeConfig } = services;
  const transport = createAppUpdateReceiptTransport(
    () => runtimeConfig.current().openKitConfig.appUpdate,
    (config) => createSshAppUpdateHostTransport(config, dataRoot)
  );
  const observePreflight: AppUpdateModule['observePreflight'] = (options = {}) =>
    observeAppUpdatePreflight({
      dataRoot,
      caller: options.caller,
      inFlightCommands: readInFlightCommandCount,
      now: options.now,
      signal: options.signal,
    });

  return {
    owner: 'AppUpdate',
    transport,
    observePreflight,
    operations: createAppUpdateOperationImplementations({
      dataRoot,
      transport,
      observePreflight: ({ caller, signal }) => observePreflight({ caller, signal }),
    }),
  };
}
