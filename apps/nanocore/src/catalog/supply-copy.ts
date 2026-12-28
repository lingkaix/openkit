import { existsSync } from 'node:fs';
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
  projectCatalogExport,
  WORKSPACE_EXPORT_CATALOG_FEATURE,
} from './catalog-portability.js';
import {
  type CatalogTargetRef,
  catalogTargetKey,
  computeCatalogTargetDigest,
  prepareCatalogDigestView,
  publishResourceCatalogAt,
  readResourceCatalogAt,
  verifySkillSnapshotAt,
} from './resource-catalog.js';
import {
  assertCatalogTargetsConfirmed,
  buildSupplyPublicationEvidence,
  prepareTargetsAt,
} from './supply-publication-proof.js';

const CATALOG = 'catalog/catalog.json';

/** The tools and connectors of a catalog that a Worker or person may use. */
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

/** Switches a connector binding off. Its next revision says that it changed. */
const switchedOff = <T extends { readonly enabled: boolean; readonly revision: number }>(
  binding: T
): T =>
  binding.enabled ? { ...binding, enabled: false, revision: binding.revision + 1 } : binding;

/** Switches an MCP binding off and removes personActions so re-enabling for Workers never silently reopens tools to people. */
const switchedOffMcp = (
  binding: ResourceCatalogDocument['mcp']['bindings'][number]
): ResourceCatalogDocument['mcp']['bindings'][number] => {
  if (!binding.enabled && binding.personActions === undefined) return binding;
  const { personActions: _cleared, ...rest } = binding;
  return { ...rest, enabled: false, revision: binding.revision + 1 };
};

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
 * Uses the exact same `enabledTargets` and `keepTarget` decision as `disableCatalogToolsOnRestore`.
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
 * Projects the exact tool and connector reset effect of restoring a catalog without mutating it.
 * Shared by M1 restore inspection (five facts) and activation so both report identical targets.
 */
export function projectCatalogToolResetInTx(
  tx: StorageReadTx,
  catalogPath: string,
  owner: ResourceCatalogOwner,
  options?: {
    readonly keepTarget?:
      | ((target: CatalogTargetRef, currentCatalog: ResourceCatalogDocument) => boolean)
      | undefined;
  }
): CatalogToolResetProjection {
  if (!existsSync(catalogPath)) {
    return {
      available: false,
      reason: 'catalog-missing',
      catalogRevision: null,
      enabledTargets: [],
      disabledTargets: [],
      keptTargets: [],
    };
  }
  let catalog: ResourceCatalogDocument;
  try {
    catalog = readResourceCatalogAt(catalogPath, owner);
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
  if (allEnabled.length > 0) {
    try {
      assertCatalogTargetsConfirmed(tx, {
        owner,
        catalog,
        catalogExists: true,
        targetKeys: new Set(allEnabled.map((target) => catalogTargetKey(target))),
        check: 'restore-compare',
      });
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
  }
  const view = prepareCatalogDigestView(catalog);
  const projected: CatalogToolResetTargetProjection[] = allEnabled.map((target) => {
    const key = catalogTargetKey(target);
    const keep = options?.keepTarget ? options.keepTarget(target, catalog) : false;
    return {
      targetKind: target.targetKind as 'mcp' | 'connector',
      targetId: target.targetId,
      targetKey: key,
      digest: computeCatalogTargetDigest(catalog, owner, target, view),
      audiences: audiencesOfTarget(catalog, target),
      action: keep ? 'keep' : 'disable',
    };
  });
  return {
    available: true,
    reason: 'confirmed',
    catalogRevision: catalog.revision,
    enabledTargets: projected,
    disabledTargets: projected.filter((item) => item.action === 'disable'),
    keptTargets: projected.filter((item) => item.action === 'keep'),
  };
}

/**
 * Reads a replaced catalog together with its DB confirmation proof and returns the canonical
 * `computeCatalogTargetDigest` of every currently enabled tool or connector target, or `null` when
 * the catalog or its proof cannot be read or verified.
 */
export function inspectConfirmedEnabledSupplyDigestsInTx(
  tx: StorageReadTx,
  catalogPath: string,
  owner: ResourceCatalogOwner
): ReadonlyMap<CatalogTargetKey, string> | null {
  const projection = projectCatalogToolResetInTx(tx, catalogPath, owner);
  if (!projection.available) return null;
  const digests = new Map<CatalogTargetKey, string>();
  for (const target of projection.enabledTargets) {
    digests.set(target.targetKey, target.digest);
  }
  return digests;
}

/**
 * Switches off the enabled tools and connectors of a Workspace or Server catalog that a restore
 * must not keep on (`A-FLT-71`). Uses the same admission, revision bump, and confirmed completion
 * Audit lineage as every other Supply command, and returns the targets that were switched off.
 */
export function disableCatalogToolsOnRestore(input: {
  readonly tx: StorageWriteTx;
  readonly catalogPath: string;
  readonly owner: ResourceCatalogOwner;
  readonly now: string;
  readonly actor: ActorRef;
  readonly requestId: string;
  readonly keepTarget?:
    | ((target: CatalogTargetRef, currentCatalog: ResourceCatalogDocument) => boolean)
    | undefined;
  readonly actionPrefix?:
    | 'workspace.restore.supply-deactivate'
    | 'backup.restore.supply-deactivate'
    | undefined;
}): readonly CatalogTargetRef[] {
  const { tx, catalogPath, owner, now, actor, requestId } = input;
  if (!existsSync(catalogPath)) return [];
  const current = readResourceCatalogAt(catalogPath, owner);
  const allEnabled = enabledTargets(current);
  if (allEnabled.length === 0) return [];
  const targets = input.keepTarget
    ? allEnabled.filter((target) => !input.keepTarget!(target, current))
    : allEnabled;
  if (targets.length === 0) return [];

  const disableKeys = new Set(targets.map((target) => catalogTargetKey(target)));
  const actionPrefix = input.actionPrefix ?? 'workspace.restore.supply-deactivate';
  const { previousCompletionByTargetKey } = prepareTargetsAt(tx, catalogPath, {
    owner,
    targets,
    check: 'restore-deactivation',
  });
  const audit = {
    workspaceId: owner.kind === 'workspace' ? owner.workspaceId : null,
    actor,
    requestId,
    category: 'command' as const,
    resource: owner.kind === 'workspace' ? `workspace:${owner.workspaceId}` : 'server:catalog',
    resourceRevision: current.revision + 1,
    outcome: 'succeeded' as const,
    now: new Date(now),
  };
  const admission = prepareAuditEvent({
    ...audit,
    action: `${actionPrefix}.admit`,
    summary: 'The restore switches off the tools and connectors of the backup.',
  });
  appendAuditEvent(tx, admission);
  const published = publishResourceCatalogAt(catalogPath, {
    owner,
    expectedRevision: current.revision,
    catalog: {
      ...current,
      mcp: {
        ...current.mcp,
        bindings: current.mcp.bindings.map((binding) =>
          disableKeys.has(catalogTargetKey({ targetKind: 'mcp', targetId: binding.entryId }))
            ? switchedOffMcp(binding)
            : binding
        ),
      },
      ...(current.connectors
        ? {
            connectors: {
              ...current.connectors,
              entries: current.connectors.entries.map((entry) => ({
                ...entry,
                binding:
                  entry.binding &&
                  disableKeys.has(catalogTargetKey({ targetKind: 'connector', targetId: entry.id }))
                    ? switchedOff(entry.binding)
                    : entry.binding,
              })),
            },
          }
        : {}),
    },
    publicationAudit: { admissionAuditEventId: admission.id, targets },
  });
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      ...audit,
      action: actionPrefix,
      supplyPublication: buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admission.id,
        expectedInputHash: sha256CanonicalJson({ owner, actor, requestId, targets }),
        baseRevision: current.revision,
        publishedCatalog: published,
        targets,
        previousCompletionByTargetKey,
        check: 'restore-deactivation',
      }),
      summary: 'The restore switched off the tools and connectors of the backup.',
    })
  );
  return targets;
}

/**
 * Switches off every tool and connector that the backup had on. Somebody may have taken one away
 * since, so a person authorizes each again. The catalog changes as with any other command: an
 * admission, the next revision, and a completion that continues the history of each target.
 */
function disableTools({ copy, now, restoredBy }: WorkspaceRestore): void {
  disableCatalogToolsOnRestore({
    tx: copy.tx,
    catalogPath: join(copy.root, ...CATALOG.split('/')),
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
    const document = readResourceCatalogAt(join(root, 'catalog.json'), owner);
    if (copy.restored && enabledTargets(document).length > 0)
      throw new Error('A tool or connector of the backup is still on.');
    for (const version of document.skills.versions)
      if (version.contentState === 'retained') verifySkillSnapshotAt(root, version);
    for (const { entryId, digest } of document.plugins.versions) {
      if (!digest) continue;
      const directory = join(root, 'plugin-snapshots', entryId, digest.slice('sha256:'.length));
      if (digestOpenKitTree(directory, PLUGIN_LIMITS).digest !== digest)
        throw new Error('A plugin does not hold the files of its record.');
    }
    assertCatalogTargetsConfirmed(copy.tx, {
      owner,
      catalog: document,
      catalogExists: copy.files.has(CATALOG),
      check: 'workspace-copy',
    });
  },
  exports: {
    written: ['catalog'],
    write: async (copy, out) => {
      const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
      const { catalog: portable, payloads } = projectCatalogExport(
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
