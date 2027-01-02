import {
  type ConfigReadSet,
  type OperationInput,
  selectReviewedWriteReadSet,
} from '@openkit/app-api-schemas';
import { formatSubscriptionInstanceId, type SubscriptionProviderId } from '@openkit/config-schema';
import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import type { BootProcessEnv } from '../config/boot-config.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import {
  configEntityRefKey,
  deriveConfigInitialRevisionId,
} from '../config/config-spine-contract.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import {
  loadStartupBootAndConfig,
  type RuntimeConfigManager,
  type StartupConfigResolution,
  selectAdmittedTurnConfigRefs,
} from '../config/runtime-config.js';
import {
  projectWorkspaceSettings,
  type WorkspaceSettingsView,
  workspaceSettingsKey,
} from '../config/workspace-config-lookup.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { coreTarget } from '../storage/workspace-target.js';

/** Test-only secret matching `test-support/core-process.ts` for server-mode roots without explicit `env`. */
const FIXTURE_AUTH_SECRET = 'core-process-fixture-only-secret-at-least-32-characters';

/** Isolated runtime views use the same typed settings and reference as an initial publication. No storage or grants. */
export function workspaceSettingsFixture(
  workspaceId: string,
  name: string,
  fields: Record<string, unknown> = {}
): WorkspaceSettingsView {
  const key = workspaceSettingsKey(workspaceId);
  const descriptor = workspaceSettingsKindDescriptor;
  const { document } = descriptor.parseDocument({ schemaVersion: 2, ...fields }, key);
  const documentDigest = descriptor.computeDocumentDigest(document);
  const revisionId = deriveConfigInitialRevisionId({
    key,
    documentDigest,
    documentVersion: descriptor.documentVersion,
    targetGeneration: '1',
    origin: 'admitted-import',
    auditEventId: allocateEntityId('aud'),
  });
  const ref = { key, documentDigest, revisionId };
  return {
    committedConfigRefs: new Map([[configEntityRefKey(key), ref]]),
    workspaceConfigs: [projectWorkspaceSettings(ref, name, document)],
  };
}

export interface OpenRuntimeConfigOptions {
  readonly dataRoot: string;
  readonly env?: BootProcessEnv | undefined;
  readonly mode?: StartupConfigResolution['mode'] | undefined;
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
  const { dataRoot, env, mode, hydrate = true, signal } = options;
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
  const { runtimeConfig } = loadStartupBootAndConfig({ dataRoot, env: resolvedEnv });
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
