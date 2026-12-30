import {
  type ConfigReadSet,
  type OperationInput,
  selectReviewedWriteReadSet,
} from '@openkit/app-api-schemas';
import { formatSubscriptionInstanceId, type SubscriptionProviderId } from '@openkit/config-schema';
import type { CoreClient } from '@openkit/core-client';
import type { BootProcessEnv } from '../config/boot-config.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import {
  createRuntimeConfigManager,
  loadStartupBootAndConfig,
  type RuntimeConfigManager,
  selectAdmittedTurnConfigRefs,
} from '../config/runtime-config.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { coreTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';

type ManagerOptions = Omit<
  Parameters<typeof createRuntimeConfigManager>[0],
  'dataRoot' | 'initialSnapshot'
>;
type StartupMode = ReturnType<typeof loadStartupBootAndConfig>['mode'];

/** Test-only secret matching `test-support/core-process.ts` for server-mode roots without explicit `env`. */
const FIXTURE_AUTH_SECRET = 'core-process-fixture-only-secret-at-least-32-characters';

export interface OpenRuntimeConfigOptions extends ManagerOptions {
  readonly dataRoot: string;
  readonly env?: BootProcessEnv | undefined;
  readonly mode?: StartupMode | undefined;
  /** Hydrate committed S2 SQLite standing configuration revisions after opening (default: true). */
  readonly hydrate?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Opens the runtime configuration of a Data Root the way NanoCore starts: loads Boot and its
 * initial snapshot, creates the manager with S2 active, and hydrates committed S2 storage
 * revisions. Does not close storage on the caller's behalf.
 */
export async function openRuntimeConfig(
  options: OpenRuntimeConfigOptions
): Promise<RuntimeConfigManager> {
  const { dataRoot, env, mode, hydrate = true, signal, ...managerOptions } = options;
  const resolvedEnv: BootProcessEnv =
    env !== undefined
      ? mode !== undefined
        ? { ...env, OPENKIT_CORE_MODE: env.OPENKIT_CORE_MODE ?? mode }
        : env
      : {
          ...process.env,
          BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? FIXTURE_AUTH_SECRET,
          ...(mode !== undefined ? { OPENKIT_CORE_MODE: mode } : {}),
        };
  const startup = loadStartupBootAndConfig({
    dataRoot,
    env: resolvedEnv,
  });
  const runtimeConfig = createRuntimeConfigManager({
    ...managerOptions,
    dataRoot,
    initialSnapshot: startup.initialSnapshot,
    s2ConfigActive: managerOptions.s2ConfigActive ?? startup.s2ConfigActive,
  });
  if (hydrate) {
    await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig, signal);
  }
  return runtimeConfig;
}

/**
 * Selects the committed S2 configuration references for one admitted Turn on a current-shape
 * runtime configuration snapshot.
 */
export function selectPinnedTurnConfigRefs(
  runtimeConfig: RuntimeConfigManager,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly agentId: string;
  }
) {
  const snapshot = runtimeConfig.current();
  const providerIds = snapshot.providerRegistry.list().map((profile) => profile.id);
  const usesModelPresets = snapshot.gatewayConfig.logicalModels.some(
    (model) => model.routes === 'preset'
  );
  const catalogProviderKeys = new Set(Object.keys(snapshot.modelCatalog.providers));
  const usesModelCatalog =
    catalogProviderKeys.size > 0 &&
    providerIds.some((providerId) => {
      const profile = snapshot.providerRegistry.get(providerId);
      return (
        catalogProviderKeys.has(providerId) ||
        (profile?.vendor !== undefined && catalogProviderKeys.has(profile.vendor))
      );
    });
  const usesWorkspaceDataSources = snapshot.workspaceDataSourceCatalogs.some(
    (entry) => entry.workspaceId === input.workspaceId && entry.catalog.sources.length > 0
  );
  return selectAdmittedTurnConfigRefs(snapshot, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    agentId: input.agentId,
    providerIds,
    usesModelPresets,
    usesModelCatalog,
    usesSupplyCatalog: false,
    usesWorkspaceDataSources,
  });
}

/** Read the actual base for a new or previously removed slot through the Server configuration owner. */
export async function readSubscriptionBase(
  dataRoot: string,
  pair: { subscriptionProviderId: SubscriptionProviderId; accountSlotId: string }
) {
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'subscription' as const,
    instanceId: formatSubscriptionInstanceId(pair.subscriptionProviderId, pair.accountSlotId),
  };
  const { readSet } = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
    { key }
  );
  return readSet;
}

export async function reviewConfigSet(
  operations: CoreClient['operations'],
  {
    key,
    text,
    remove,
    expectedReadSet,
  }: Pick<OperationInput<'config.apply'>, 'key' | 'text' | 'remove' | 'expectedReadSet'>
): Promise<ConfigReadSet> {
  const checked = await operations['config.validate']({
    key,
    text,
    remove,
    expectedRevisionId: expectedReadSet.expectedRevision,
  });
  return selectReviewedWriteReadSet(expectedReadSet, checked);
}

export async function reviewConfigWrite(
  operations: CoreClient['operations'],
  input: OperationInput<'config.apply'>
) {
  return { ...input, expectedReadSet: await reviewConfigSet(operations, input) };
}
