import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CONFIG_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigScopeKind,
  type WorkspaceDataSourcesConfigV2,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { projectCommittedSupplyMcpSnapshot } from '../catalog/supply-catalog-sql.js';
import type { CoreServices } from '../composition/core-module.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../policy/operation-authorizer.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { coreDbPath, userDbPath } from '../storage/fs-layout.js';
import {
  coreTarget,
  userTarget,
  workspaceTarget,
  workspaceTargetOperations,
} from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { assertS2ConfigWriteAdmitted, classifyDataRootConfigAuthority } from './boot-config.js';
import type { ConfigStoredRevision } from './config-spine-contract.js';
import type { RawRevisionRow } from './config-spine-sql.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from './runtime-config.js';

function toRevisionSummary(record: ConfigStoredRevision<unknown>) {
  return {
    key: record.key,
    revisionId: record.revisionId,
    predecessorId: record.predecessorId,
    documentDigest: record.documentDigest,
    documentVersion: record.documentVersion,
    schemaVersion: record.schemaVersion,
    origin: record.origin,
    removed: record.removed,
    publishedAt: record.publishedAt,
    decisionId: record.decisionId,
    auditEventId: record.auditEventId,
    reason: record.reason,
  };
}

function rowToRevisionSummary(row: RawRevisionRow) {
  return {
    key: ConfigEntityKeySchema.parse({
      scopeKind: row.scope_kind,
      ownerId: row.owner_id,
      kind: row.kind,
      instanceId: row.instance_id,
    }),
    revisionId: row.revision_id,
    predecessorId: row.predecessor_id,
    documentDigest: row.document_digest,
    documentVersion: row.document_version,
    schemaVersion: row.schema_version,
    origin: row.origin,
    removed: row.removed === 1,
    publishedAt: row.published_at,
    decisionId: row.decision_id,
    auditEventId: row.audit_event_id,
    reason: row.reason,
  };
}

/**
 * Authorizes a real public `config.*` operation against PRE-CHANGE Policy Kernel authority
 * per `(scopeKind, ownerId, mutating)` (ENG-NO-CEILING-FILE-1228, S2 §4.8).
 */
async function authorizeConfigScope(
  services: CoreServices,
  actor: Actor,
  scopeKind: ConfigScopeKind,
  ownerId: string,
  mutating: boolean
): Promise<{ readonly allowChannelRefusalRemoval: boolean }> {
  const owner = { dataRoot: services.dataRoot };
  const actorInput = authorityActorFromActor(actor);

  if (scopeKind === 'server') {
    const allowed = await withWorkerWorkspaceMembership(
      owner,
      { mode: 'none', actor: actorInput },
      () => isCurrentDeploymentAdministrator(owner, actor)
    );
    if (!allowed) {
      throw new OperationError(
        'forbidden',
        'Deployment administrator authority is required for server configuration.',
        403
      );
    }
    return { allowChannelRefusalRemoval: true };
  }

  if (scopeKind === 'workspace') {
    return await withWorkerWorkspaceMembership(
      owner,
      { mode: 'workspace', workspaceId: ownerId, actor: actorInput },
      () => {
        const allowed = authorizeWorkspace(services.admission, actor, ownerId, {
          mutating,
          policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
        });
        if (!allowed) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const allowChannelRefusalRemoval = Boolean(
          authorizeWorkspace(services.admission, actor, ownerId, {
            mutating: true,
            policyOperation: 'workspace.configure',
          })
        );
        return { allowChannelRefusalRemoval };
      }
    );
  }

  // User scope: only the owning user (or deployment admin for read-only inspection).
  if (actor.userId !== ownerId) {
    if (!mutating) {
      const isAdmin = await withWorkerWorkspaceMembership(
        owner,
        { mode: 'none', actor: actorInput },
        () => isCurrentDeploymentAdministrator(owner, actor)
      );
      if (isAdmin) return { allowChannelRefusalRemoval: false };
    }
    throw new OperationError(
      'forbidden',
      'User preferences may only be accessed by their owning user.',
      403
    );
  }
  return { allowChannelRefusalRemoval: false };
}

async function resolveScopeTarget(
  dataRoot: string,
  scopeKind: ConfigScopeKind,
  ownerId: string,
  access: 'read' | 'write',
  signal?: AbortSignal
): Promise<StorageDbTarget<'core' | 'workspace' | 'user'>> {
  if (scopeKind === 'server') return coreTarget(dataRoot);
  if (scopeKind === 'user') return userTarget(dataRoot, ownerId);
  return await workspaceTarget(dataRoot, ownerId, { access, signal });
}

/**
 * Composes all 9 real S2 configuration and listener TLS renewal operations onto NanoCore's
 * off-Main Storage Worker and live `RuntimeConfigManager` projection (S2-completion.md).
 */
export function createConfigOperationImplementations(
  services: CoreServices
): FamilyImplementations<typeof CONFIG_OPERATION_DEFINITIONS> {
  const { dataRoot, runtimeConfig } = services;

  return {
    'config.read': async (input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, input.key.scopeKind, input.key.ownerId, false);
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'read',
        context.signal
      );
      const result = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.readHeadOrRevision,
        {
          key: input.key,
          ...(input.revisionId ? { revisionId: input.revisionId } : {}),
        },
        { signal: context.signal }
      );
      return {
        key: input.key,
        currentRevisionId: result.currentRevisionId,
        selectedRevision: result.selected ? toRevisionSummary(result.selected) : null,
        document:
          result.selected && !result.selected.removed && result.selected.document
            ? (result.selected.document as Record<string, unknown>)
            : null,
      };
    },

    'config.list': async (input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, input.scopeKind, input.ownerId, false);
      const target = await resolveScopeTarget(
        dataRoot,
        input.scopeKind,
        input.ownerId,
        'read',
        context.signal
      );
      const rows = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.listHeads,
        {
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          ...(input.kind ? { kind: input.kind } : {}),
          includeRemoved: input.includeRemoved,
        },
        { signal: context.signal }
      );
      return { items: rows.map(rowToRevisionSummary) };
    },

    'config.list-revisions': async (input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, input.key.scopeKind, input.key.ownerId, false);
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'read',
        context.signal
      );
      const page = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.listRevisions,
        {
          key: input.key,
          ...(input.afterPublishedAt ? { afterPublishedAt: input.afterPublishedAt } : {}),
          ...(input.afterRevisionId ? { afterRevisionId: input.afterRevisionId } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        },
        { signal: context.signal }
      );
      return {
        key: input.key,
        currentRevisionId: page.currentRevisionId,
        revisions: page.items.map(toRevisionSummary),
        more: page.more,
      };
    },

    'config.export': async (input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, input.key.scopeKind, input.key.ownerId, false);
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'read',
        context.signal
      );
      const exported = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.exportText,
        {
          key: input.key,
          ...(input.revisionId ? { revisionId: input.revisionId } : {}),
        },
        { signal: context.signal }
      );
      return {
        key: input.key,
        currentRevisionId: exported.currentRevisionId,
        revisionId: exported.revisionId,
        documentDigest: exported.documentDigest,
        documentVersion: exported.documentVersion,
        text: exported.text,
      };
    },

    'config.validate': async (input, context) => {
      const actor = publicOperationActor(context);
      const { allowChannelRefusalRemoval } = await authorizeConfigScope(
        services,
        actor,
        input.key.scopeKind,
        input.key.ownerId,
        false
      );
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'read',
        context.signal
      );
      const validated = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.validateText,
        {
          key: input.key,
          expectedRevisionId: input.expectedRevisionId,
          text: input.text,
          remove: input.remove,
          allowChannelRefusalRemoval,
        },
        { signal: context.signal }
      );
      return {
        valid: validated.valid,
        key: validated.key,
        documentDigest: validated.documentDigest,
        warnings: [...validated.warnings],
        horizons: [...validated.horizons],
        unavailableDependents: [...validated.unavailableDependents],
        widening: validated.widening,
        nonLockoutOk: validated.nonLockoutOk,
        errors: [...validated.errors],
      };
    },

    'config.apply': async (input, context) => {
      const actor = publicOperationActor(context);
      const { allowChannelRefusalRemoval } = await authorizeConfigScope(
        services,
        actor,
        input.key.scopeKind,
        input.key.ownerId,
        true
      );
      assertS2ConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'write',
        context.signal
      );
      const decisionId = allocateEntityId('pd');
      const auditEventId = allocateEntityId('aud');
      const requestKey = `config.apply:${input.key.scopeKind}:${input.key.ownerId}:${input.key.kind}:${input.key.instanceId}:${input.requestId}`;
      const writeResult = await getCoreStorageClient(dataRoot).write(
        target,
        configStorageOperations.ops.applyText,
        {
          key: input.key,
          expectedRevisionId: input.expectedRevisionId,
          text: input.text,
          remove: input.remove,
          proposer: context.actorRef,
          reason: input.reason,
          requestKey,
          decisionId,
          auditEventId,
          targetGeneration: input.targetGeneration,
          rollbackSourceRevisionId: input.rollbackSourceRevisionId ?? null,
          allowChannelRefusalRemoval,
        },
        { signal: context.signal }
      );
      const applied = writeResult.value;

      // Immediately project the committed SQLite revision into the live runtime snapshot at its
      // exact activation horizon without writing any configuration file or calling runtime.reload.
      runtimeConfig.publishCommittedConfigRevision(
        input.key,
        applied.revision.document,
        applied.revision.removed,
        {
          revisionId: applied.revision.revisionId,
          documentDigest: applied.revision.documentDigest,
        }
      );

      return {
        outcome: 'active',
        key: input.key,
        revisionId: applied.revision.revisionId,
        predecessorId: applied.revision.predecessorId,
        documentDigest: applied.revision.documentDigest,
        removed: applied.revision.removed,
        decisionId: applied.revision.decisionId ?? decisionId,
        auditEventId: applied.revision.auditEventId,
        publishedAt: applied.revision.publishedAt,
        horizons: [...applied.horizons],
        warnings: [...applied.warnings],
        replayed: applied.replayed,
      };
    },

    'config.bundle-export': async (input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, input.scopeKind, input.ownerId, false);
      const target = await resolveScopeTarget(
        dataRoot,
        input.scopeKind,
        input.ownerId,
        'read',
        context.signal
      );
      const exported = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.bundleExport,
        {
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          ...(input.keys ? { keys: input.keys } : {}),
        },
        { signal: context.signal }
      );
      return {
        manifest: exported.manifest,
        files: { ...exported.files },
        unboundCredentials: [...exported.unboundCredentials],
      };
    },

    'config.bundle-apply': async (input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, input.scopeKind, input.ownerId, !input.dryRun);
      assertS2ConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
      const target = await resolveScopeTarget(
        dataRoot,
        input.scopeKind,
        input.ownerId,
        input.dryRun ? 'read' : 'write',
        context.signal
      );
      const decisionIdPrefix = allocateEntityId('pd');
      const auditEventIdPrefix = allocateEntityId('aud');
      const payload = {
        scopeKind: input.scopeKind,
        ownerId: input.ownerId,
        targetGeneration: input.targetGeneration,
        expectedRevisions: input.expectedRevisions,
        manifest: input.manifest,
        files: input.files,
        bindings: input.bindings,
        dryRun: input.dryRun,
        proposer: context.actorRef,
        reason: input.reason,
        requestId: input.requestId,
        decisionIdPrefix,
        auditEventIdPrefix,
      };
      const applied = input.dryRun
        ? await getCoreStorageClient(dataRoot).read(
            target,
            configStorageOperations.ops.bundleApplyDryRun,
            payload,
            { signal: context.signal }
          )
        : (
            await getCoreStorageClient(dataRoot).write(
              target,
              configStorageOperations.ops.bundleApply,
              payload,
              { signal: context.signal }
            )
          ).value;

      if (!input.dryRun && applied.missingBindings.length === 0) {
        // Re-read each applied member from SQLite and install into the live runtime view.
        for (const member of applied.results) {
          const read = await getCoreStorageClient(dataRoot).read(
            target,
            configStorageOperations.ops.readHeadOrRevision,
            { key: member.key },
            { signal: context.signal }
          );
          if (read.selected) {
            runtimeConfig.publishCommittedConfigRevision(
              member.key as ConfigEntityKey,
              read.selected.document,
              read.selected.removed,
              {
                revisionId: read.selected.revisionId,
                documentDigest: read.selected.documentDigest,
              }
            );
          }
        }
      }

      return {
        dryRun: applied.dryRun,
        scopeKind: applied.scopeKind,
        ownerId: applied.ownerId,
        missingBindings: [...applied.missingBindings],
        results: applied.results.map((r) => ({
          key: r.key,
          revisionId: r.revisionId,
          documentDigest: r.documentDigest,
          horizons: [...r.horizons],
          warnings: [...r.warnings],
        })),
      };
    },

    'runtime.tls-renew': async (_input, context) => {
      const actor = publicOperationActor(context);
      await authorizeConfigScope(services, actor, 'server', 'server', true);
      if (!services.renewListenerTls) {
        throw new OperationError(
          'listener_tls_unavailable',
          'No TLS listener is configured on this server.',
          409
        );
      }
      const outcome = await services.renewListenerTls();
      return {
        status: outcome.status,
        certificateNotAfter: outcome.certificateNotAfter,
        auditEventId: allocateEntityId('aud'),
      };
    },
  };
}

/**
 * Checks ALREADY-EXISTING scope databases (`core`, active `workspace`s, existing `user`s) off-Main
 * through the Storage Worker for any persisted S2 `config_heads` row. Never creates a database.
 */
export async function hasPersistedS2ConfigHeadsInExistingDbs(
  dataRoot: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (!existsSync(coreDbPath(dataRoot))) return false;
  const client = getCoreStorageClient(dataRoot);

  let coreUpToDate = true;
  try {
    const coreHeads = await client.read(
      coreTarget(dataRoot),
      configStorageOperations.ops.listHeads,
      { scopeKind: 'server', ownerId: 'server', includeRemoved: true },
      { signal }
    );
    // `supply.catalog` is SQLite-only across all roots (retired catalog.json) and never competes
    // with legacy config/server.jsonc; any other persisted S2 config head proves active S2 config.
    if (coreHeads.some((head) => head.kind !== 'supply.catalog')) return true;
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'owner-unsupported') {
      // Pre-S2 Core schema awaiting boot migrations cannot hold Core config_heads yet; still
      // inspect any already-migrated User DBs below before returning.
      coreUpToDate = false;
    } else {
      throw error;
    }
  }

  if (coreUpToDate) {
    const activeWorkspaces = await client.read(
      coreTarget(dataRoot),
      workspaceTargetOperations.ops.activeSelections,
      {},
      { signal }
    );
    for (const ws of activeWorkspaces) {
      const wsTarget = await workspaceTarget(dataRoot, ws.workspaceId, {
        access: 'read',
        signal,
      });
      if (!existsSync(wsTarget.dbPath)) continue;
      const wsHeads = await client.read(
        wsTarget,
        configStorageOperations.ops.listHeads,
        { scopeKind: 'workspace', ownerId: ws.workspaceId, includeRemoved: true },
        { signal }
      );
      if (wsHeads.some((head) => head.kind !== 'supply.catalog')) return true;
    }
  }

  const usersDir = join(dataRoot, 'users');
  if (existsSync(usersDir)) {
    for (const userId of readdirSync(usersDir)
      .filter((entry) => entry.startsWith('usr_'))
      .sort()) {
      if (!existsSync(userDbPath(dataRoot, userId))) continue;
      const userHeads = await client.read(
        userTarget(dataRoot, userId),
        configStorageOperations.ops.listHeads,
        { scopeKind: 'user', ownerId: userId, includeRemoved: true },
        { signal }
      );
      if (userHeads.length > 0) return true;
    }
  }

  return false;
}

/**
 * Hydrates all active S2 SQLite standing configuration heads (`core`, active `workspace`s, and
 * `user`s) off-Main through the Storage Worker into `runtimeConfig` during startup recovery so
 * committed fresh and converted S2 configuration values survive restart without configuration files.
 *
 * Also enforces S2 §5.4 mixed-root exclusion on restart: if legacy `config/server.jsonc` is
 * present alongside persisted S2 SQLite `config_heads` (even on a fileless local root with no
 * `config/boot.jsonc`), latches S2 presence and fails closed with `unconverted_mixed_root` (409)
 * instead of reverting to file authority or skipping hydration.
 */
export async function hydrateRuntimeConfigFromS2Storage(
  dataRoot: string,
  runtimeConfig: RuntimeConfigManager,
  signal?: AbortSignal
): Promise<{ readonly hydratedCount: number }> {
  const authority = classifyDataRootConfigAuthority(dataRoot, {
    hasActiveS2Config: runtimeConfig.hasActiveS2Config(),
  });
  if (authority === 'unconverted-mixed') {
    throw new OperationError(
      'unconverted_mixed_root',
      'Refusing startup recovery: legacy config/server.jsonc coexists with S2 Boot or SQLite configuration authority.',
      409
    );
  }
  if (authority === 'unconverted-legacy') {
    if (await hasPersistedS2ConfigHeadsInExistingDbs(dataRoot, signal)) {
      runtimeConfig.markS2ConfigActive();
      throw new OperationError(
        'unconverted_mixed_root',
        'Refusing startup recovery: persisted S2 SQLite configuration heads coexist with legacy config/server.jsonc. Remove legacy config/server.jsonc before restarting.',
        409
      );
    }
    if (!existsSync(coreDbPath(dataRoot))) {
      return { hydratedCount: 0 };
    }
    // Even on an unconverted-legacy root, Supply catalogs live exclusively in SQLite
    // `supply.catalog/default`; hydrate them off-Main without latching S2 config authority.
    const legacyClient = getCoreStorageClient(dataRoot);
    let supplyHydrated = 0;
    const hydrateSupplyOnly = async (
      target: StorageDbTarget<'core' | 'workspace'>,
      scopeKind: 'server' | 'workspace',
      ownerId: string
    ) => {
      const key: ConfigEntityKey = {
        scopeKind,
        ownerId,
        kind: 'supply.catalog',
        instanceId: 'default',
      };
      const read = await legacyClient.read(
        target,
        configStorageOperations.ops.readHeadOrRevision,
        { key },
        { signal }
      );
      if (read.selected && !read.selected.removed && read.selected.document !== null) {
        runtimeConfig.publishCommittedConfigRevision(key, read.selected.document, false, {
          revisionId: read.selected.revisionId,
          documentDigest: read.selected.documentDigest,
        });
        supplyHydrated += 1;
      }
    };
    await hydrateSupplyOnly(coreTarget(dataRoot), 'server', 'server');
    const activeWorkspaces = await legacyClient.read(
      coreTarget(dataRoot),
      workspaceTargetOperations.ops.activeSelections,
      {},
      { signal }
    );
    for (const ws of activeWorkspaces) {
      const wsTarget = await workspaceTarget(dataRoot, ws.workspaceId, {
        access: 'read',
        signal,
      });
      if (!existsSync(wsTarget.dbPath)) continue;
      await hydrateSupplyOnly(wsTarget, 'workspace', ws.workspaceId);
    }
    return { hydratedCount: supplyHydrated };
  }
  if (!existsSync(coreDbPath(dataRoot))) {
    return { hydratedCount: 0 };
  }

  const client = getCoreStorageClient(dataRoot);
  let hydratedCount = 0;

  const hydrateScope = async (
    target: StorageDbTarget<'core' | 'workspace' | 'user'>,
    scopeKind: ConfigScopeKind,
    ownerId: string
  ): Promise<void> => {
    const heads = await client.read(
      target,
      configStorageOperations.ops.listHeads,
      { scopeKind, ownerId, includeRemoved: false },
      { signal }
    );
    for (const head of heads) {
      const key = rowToRevisionSummary(head).key;
      const read = await client.read(
        target,
        configStorageOperations.ops.readHeadOrRevision,
        { key },
        { signal }
      );
      if (read.selected && !read.selected.removed && read.selected.document !== null) {
        runtimeConfig.publishCommittedConfigRevision(key, read.selected.document, false, {
          revisionId: read.selected.revisionId,
          documentDigest: read.selected.documentDigest,
        });
        hydratedCount += 1;
      }
    }
  };

  await hydrateScope(coreTarget(dataRoot), 'server', 'server');

  const activeWorkspaces = await client.read(
    coreTarget(dataRoot),
    workspaceTargetOperations.ops.activeSelections,
    {},
    { signal }
  );
  for (const ws of activeWorkspaces) {
    const wsTarget = await workspaceTarget(dataRoot, ws.workspaceId, {
      access: 'read',
      signal,
    });
    await hydrateScope(wsTarget, 'workspace', ws.workspaceId);
  }

  const usersDir = join(dataRoot, 'users');
  if (existsSync(usersDir)) {
    for (const userId of readdirSync(usersDir)
      .filter((entry) => entry.startsWith('usr_'))
      .sort()) {
      if (!existsSync(userDbPath(dataRoot, userId))) continue;
      await hydrateScope(userTarget(dataRoot, userId), 'user', userId);
    }
  }

  return { hydratedCount };
}

/**
 * Refreshes one Workspace's committed `supply.catalog/default` projection off-Main from its active
 * Workspace SQLite generation into `runtimeConfig`, with zero legacy `catalog.json` reads or file
 * fallback (S2 §4.8, d762defc).
 */
export async function refreshWorkspaceSupplyCatalogFromS2Storage(
  dataRoot: string,
  workspaceId: string,
  runtimeConfig: Pick<RuntimeConfigManager, 'publishCommittedConfigRevision'>,
  options?: {
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly revisionId: string | null;
  readonly documentDigest: string | null;
}> {
  const client = getCoreStorageClient(dataRoot);
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: options?.signal,
  });
  const supplyKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const read = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: supplyKey },
    { signal: options?.signal }
  );
  if (!read.selected || read.selected.removed || read.selected.document === null) {
    runtimeConfig.publishCommittedConfigRevision(supplyKey, null, true);
    return { revisionId: null, documentDigest: null };
  }
  runtimeConfig.publishCommittedConfigRevision(supplyKey, read.selected.document, false, {
    revisionId: read.selected.revisionId,
    documentDigest: read.selected.documentDigest,
  });
  return {
    revisionId: read.selected.revisionId,
    documentDigest: read.selected.documentDigest,
  };
}

/**
 * Refreshes one Workspace's live standing-configuration snapshot off-Main from its currently active
 * (post-swap) SQLite generation without reading any legacy file on disk (S2 §§4.6–4.8, A-STO-124).
 */
export async function refreshRestoredWorkspaceConfigFromS2Storage(
  dataRoot: string,
  workspaceId: string,
  runtimeConfig: RuntimeConfigManager,
  options?: {
    readonly assertCurrent?: () => void;
    readonly signal?: AbortSignal;
  }
): Promise<RuntimeConfigSnapshot> {
  const client = getCoreStorageClient(dataRoot);
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: options?.signal,
  });

  const settingsKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const settingsRead = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: settingsKey },
    { signal: options?.signal }
  );
  if (
    !settingsRead.selected ||
    settingsRead.selected.removed ||
    settingsRead.selected.document === null
  ) {
    throw new OperationError(
      'recovery_required',
      `Restored Workspace ${workspaceId} is missing an active SQLite workspace.settings/default head.`,
      503
    );
  }

  const dataSourcesKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const dataSourcesRead = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: dataSourcesKey },
    { signal: options?.signal }
  );
  const workspaceDataSources =
    dataSourcesRead.selected &&
    !dataSourcesRead.selected.removed &&
    dataSourcesRead.selected.document !== null
      ? {
          revisionId: dataSourcesRead.selected.revisionId,
          documentDigest: dataSourcesRead.selected.documentDigest,
          document: dataSourcesRead.selected.document as WorkspaceDataSourcesConfigV2,
        }
      : null;

  const supplyKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const supplyRead = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: supplyKey },
    { signal: options?.signal }
  );
  const workspaceMcpCatalog =
    supplyRead.selected && !supplyRead.selected.removed && supplyRead.selected.document !== null
      ? (() => {
          const projected = projectCommittedSupplyMcpSnapshot({
            key: supplyKey,
            revisionId: supplyRead.selected.revisionId,
            documentDigest: supplyRead.selected.documentDigest,
            document: supplyRead.selected.document,
          });
          return {
            revisionId: projected.revisionId,
            documentDigest: projected.documentDigest,
            catalog: projected.catalog,
            entryIdentities: projected.entryIdentities,
          };
        })()
      : null;

  return runtimeConfig.reloadRecoveredWorkspaceFromSql(
    workspaceId,
    {
      workspaceSettings: {
        revisionId: settingsRead.selected.revisionId,
        documentDigest: settingsRead.selected.documentDigest,
        document: settingsRead.selected.document as WorkspaceSettingsConfigV2,
      },
      workspaceDataSources,
      workspaceMcpCatalog,
    },
    options?.assertCurrent
  );
}
