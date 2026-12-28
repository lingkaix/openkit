import { join } from 'node:path';
import {
  type CatalogTargetKey,
  digestOpenKitTree,
  type ResourceCatalogDocument,
} from '@openkit/config-schema';
import {
  isGeneralConnectorConnection,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import type { ActorRef } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import {
  AGENT_RESOURCE_CATALOG_EXPORT_PATH,
  projectCatalogExportInTx,
  WORKSPACE_EXPORT_CATALOG_FEATURE,
} from './catalog-portability.js';
import {
  type CatalogTargetRef,
  catalogTargetKey,
  computeCatalogTargetDigest,
  prepareCatalogDigestView,
  verifySkillSnapshotAt,
} from './resource-catalog.js';
import {
  convertLegacyCatalogDocumentToSupplyV2,
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  reconcileRestoredSupplyCatalog,
} from './supply-catalog-sql.js';

/** The tools and connectors of a catalog that a Worker or person may use, including disabled MCP bindings with open personActions. */
function enabledTargets({ mcp, connectors }: ResourceCatalogDocument): CatalogTargetRef[] {
  return [
    ...mcp.bindings
      .filter((binding) => binding.enabled || binding.personActions !== undefined)
      .map(({ entryId }) => ({ targetKind: 'mcp' as const, targetId: entryId })),
    ...(connectors?.entries ?? [])
      .filter(({ binding }) => binding?.enabled)
      .map(({ id }) => ({ targetKind: 'connector' as const, targetId: id })),
  ];
}

/** One enabled tool or connector target evaluated for restore reset projection (`M3 -> M1`). */
export interface CatalogToolResetTargetProjection {
  readonly targetKind: 'mcp' | 'connector';
  readonly targetId: string;
  readonly targetKey: CatalogTargetKey;
  readonly digest: string;
  readonly audiences: {
    readonly workers: boolean;
    readonly people: boolean;
  };
  readonly action: 'disable' | 'keep';
}

/**
 * Pure read-only tool reset projection for restore inspection and activation (`M3 -> M1`).
 * Uses the same enabled targets as `disableSupplyToolsOnRestoreInTx`: local equality cannot prove an outside destination is unchanged.
 */
export interface CatalogToolResetProjection {
  readonly available: boolean;
  readonly reason: 'confirmed' | 'catalog-missing' | 'proof-unverified';
  readonly catalogRevision: number | null;
  readonly enabledTargets: readonly CatalogToolResetTargetProjection[];
  readonly disabledTargets: readonly CatalogToolResetTargetProjection[];
  readonly keptTargets: readonly CatalogToolResetTargetProjection[];
}

function audiencesOfTarget(
  catalog: ResourceCatalogDocument,
  target: CatalogTargetRef
): { readonly workers: boolean; readonly people: boolean } {
  if (target.targetKind === 'mcp') {
    const binding = catalog.mcp.bindings.find((b) => b.entryId === target.targetId);
    return {
      workers: binding?.enabled === true,
      people: binding?.personActions !== undefined && binding.personActions.tools.length > 0,
    };
  }
  const entry = catalog.connectors?.entries.find((e) => e.id === target.targetId);
  const conn = entry?.binding?.connection;
  if (!entry?.binding?.enabled || !conn) return { workers: false, people: false };
  if (isGeneralConnectorConnection(conn)) {
    return { workers: conn.audiences.workers, people: conn.audiences.people };
  }
  return { workers: false, people: conn.shopIds !== undefined };
}

/**
 * Projects the exact tool and connector reset effect of restoring a SQLite Supply catalog without
 * mutating it or reading `catalog.json`. Shared by M1 restore inspection and activation.
 */
export function projectSupplyToolResetInTx(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner
): CatalogToolResetProjection {
  let catalog: ResourceCatalogDocument;
  try {
    catalog = readSupplyCatalogDocumentInTx(tx, owner);
  } catch {
    return {
      available: false,
      reason: 'proof-unverified',
      catalogRevision: null,
      enabledTargets: [],
      disabledTargets: [],
      keptTargets: [],
    };
  }
  const allEnabled = enabledTargets(catalog);
  const view = prepareCatalogDigestView(catalog);
  const projected: CatalogToolResetTargetProjection[] = allEnabled.map((target) => {
    const key = catalogTargetKey(target);
    return {
      targetKind: target.targetKind as 'mcp' | 'connector',
      targetId: target.targetId,
      targetKey: key,
      digest: computeCatalogTargetDigest(catalog, owner, target, view),
      audiences: audiencesOfTarget(catalog, target),
      action: 'disable',
    };
  });
  return {
    available: true,
    reason: 'confirmed',
    catalogRevision: catalog.revision,
    enabledTargets: projected,
    disabledTargets: projected,
    keptTargets: [],
  };
}

/**
 * Backwards-compatible wrapper for M1 callers passing a legacy `catalogPath`; delegates directly
 * to SQLite `projectSupplyToolResetInTx` with zero `catalog.json` reads.
 */
export function projectCatalogToolResetInTx(
  tx: StorageReadTx,
  _catalogPath: string,
  owner: ResourceCatalogOwner
): CatalogToolResetProjection {
  return projectSupplyToolResetInTx(tx, owner);
}

/**
 * Switches off every enabled tool and connector (and clears MCP `personActions` even on an
 * already-disabled MCP binding) in ONE SQLite transaction on `supply.catalog/default` (`A-FLT-71`,
 * S2 §5.4). Never reads or writes `catalog.json`.
 */
export function disableSupplyToolsOnRestoreInTx(input: {
  readonly tx: StorageWriteTx;
  readonly owner: ResourceCatalogOwner;
  readonly now: string;
  readonly actor: ActorRef;
  readonly requestId: string;
  readonly actionPrefix?:
    | 'workspace.restore.supply-deactivate'
    | 'backup.restore.supply-deactivate'
    | undefined;
}): readonly CatalogTargetRef[] {
  const { tx, owner, now, actor, requestId } = input;
  const current = readSupplyCatalogDocumentInTx(tx, owner);
  const targets = enabledTargets(current);
  if (targets.length === 0) return [];

  const actionPrefix = input.actionPrefix ?? 'workspace.restore.supply-deactivate';
  const reconciledV2 = reconcileRestoredSupplyCatalog(
    convertLegacyCatalogDocumentToSupplyV2(current)
  );
  const nextDocument: ResourceCatalogDocument = {
    ...current,
    mcp: reconciledV2.mcp,
    ...(reconciledV2.connectors.entries.length > 0 || reconciledV2.connectors.versions.length > 0
      ? { connectors: reconciledV2.connectors }
      : {}),
  };
  const completion = prepareAuditEvent({
    workspaceId: owner.kind === 'workspace' ? owner.workspaceId : null,
    actor,
    requestId,
    category: 'command',
    action: actionPrefix,
    resource: owner.kind === 'workspace' ? `workspace:${owner.workspaceId}` : 'server:catalog',
    resourceRevision: current.revision + 1,
    outcome: 'succeeded',
    summary: 'The restore switched off the tools and connectors of the backup.',
    now: new Date(now),
  });
  publishSupplyCatalogDocumentInTx(tx, {
    owner,
    expectedRevision: current.revision,
    document: nextDocument,
    proposer: actor,
    reason: 'Restore deactivated Supply tools, connectors, and personActions.',
    decisionId: completion.id,
    auditEventId: completion.id,
    publishedAt: now,
    targetGeneration: '0',
    requestKey: `${actionPrefix}:${requestId}`,
    inputHash: sha256CanonicalJson({ owner, actor, requestId, targets }),
  });
  appendAuditEvent(tx, completion);
  return targets;
}

/**
 * Backwards-compatible wrapper for M1 callers passing a legacy `catalogPath`; delegates directly
 * to SQLite `disableSupplyToolsOnRestoreInTx` with zero `catalog.json` reads or writes.
 */
export function disableCatalogToolsOnRestore(input: {
  readonly tx: StorageWriteTx;
  readonly catalogPath: string;
  readonly owner: ResourceCatalogOwner;
  readonly now: string;
  readonly actor: ActorRef;
  readonly requestId: string;
  readonly actionPrefix?:
    | 'workspace.restore.supply-deactivate'
    | 'backup.restore.supply-deactivate'
    | undefined;
}): readonly CatalogTargetRef[] {
  return disableSupplyToolsOnRestoreInTx(input);
}

/**
 * Switches off every tool and connector that the backup had on. Somebody may have taken one away
 * since, so a person authorizes each again.
 */
function disableTools({ copy, now, restoredBy }: WorkspaceRestore): void {
  disableSupplyToolsOnRestoreInTx({
    tx: copy.tx,
    owner: { kind: 'workspace', workspaceId: copy.workspaceId },
    now,
    actor: { kind: 'user', id: restoredBy.userId },
    requestId: restoredBy.requestId,
    actionPrefix: 'workspace.restore.supply-deactivate',
  });
}

/** The tools, Skills, plugins and connectors that a Workspace offers, and who switched them on. */
const catalog: WorkspaceRecords = {
  name: 'catalog',
  tables: [],
  paths: ['catalog'],
  restore: disableTools,
  verify: (copy) => {
    const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
    const root = join(copy.root, 'catalog');
    const document = readSupplyCatalogDocumentInTx(copy.tx, owner);
    if (copy.restored && enabledTargets(document).length > 0)
      throw new Error('A tool or connector of the backup is still on.');
    for (const version of document.skills.versions)
      if (version.contentState === 'retained') verifySkillSnapshotAt(root, version, true);
    for (const { entryId, digest } of document.plugins.versions) {
      if (!digest) continue;
      const directory = join(root, 'plugin-snapshots', entryId, digest.slice('sha256:'.length));
      if (digestOpenKitTree(directory, PLUGIN_LIMITS).digest !== digest)
        throw new Error('A plugin does not hold the files of its record.');
    }
  },
  exports: {
    written: ['catalog'],
    write: async (copy, out) => {
      const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
      const { catalog: portable, payloads } = projectCatalogExportInTx(
        copy.tx,
        join(copy.root, 'catalog'),
        owner
      );
      await out.json(AGENT_RESOURCE_CATALOG_EXPORT_PATH, portable);
      for (const { path, payload } of payloads) await out.json(path, payload);
      out.requires(WORKSPACE_EXPORT_CATALOG_FEATURE);
    },
  },
};

const PLUGIN_LIMITS = { maxBytes: 64 * 1024 * 1024, maxEntries: 4096 } as const;

export const supplyCopy: readonly WorkspaceRecords[] = [catalog];
