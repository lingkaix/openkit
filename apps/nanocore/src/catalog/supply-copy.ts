import { dirname, join } from 'node:path';
import {
  type CatalogTargetKey,
  digestOpenKitTree,
  type ResourceCatalogDocument,
  ResourceCatalogDocumentSchema,
  type SupplyCatalogConfigV2,
} from '@openkit/config-schema';
import {
  isGeneralConnectorConnection,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import type { ActorRef } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  type AutomaticRestoreSystemActor,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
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
  publishAutomaticRestoreSupplyDeactivationInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  reconcileRestoredSupplyCatalog,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from './supply-catalog-sql.js';

/** System actor owning mandatory restore-time Supply deactivation (`SUP-RESTORE-DECISION-VIA-AUDIT-1228`). */
export const SUPPLY_RESTORE_SYSTEM_ACTOR: AutomaticRestoreSystemActor = {
  kind: 'system',
  id: 'supply-restore',
  responsibleUserId: null,
} as const;

/** The tools and connectors of a catalog that a Worker or person may use, including disabled MCP bindings with open personActions. */
function enabledTargets(
  catalog: Pick<ResourceCatalogDocument, 'mcp' | 'connectors'>
): CatalogTargetRef[] {
  const { mcp, connectors } = catalog;
  return [
    ...mcp.bindings
      .filter((binding) => binding.enabled || binding.personActions !== undefined)
      .map(({ entryId }) => ({ targetKind: 'mcp' as const, targetId: entryId })),
    ...(connectors?.entries ?? [])
      .filter(({ binding }) => binding?.enabled)
      .map(({ id }) => ({ targetKind: 'connector' as const, targetId: id })),
  ];
}

/** Projects a verified standing `SupplyCatalogConfigV2` head into a target-digest view for restore reset projection. */
function catalogDocumentForResetProjection(
  doc: SupplyCatalogConfigV2,
  revision: number
): ResourceCatalogDocument {
  const hasConnectors = doc.connectors.entries.length > 0 || doc.connectors.versions.length > 0;
  return ResourceCatalogDocumentSchema.parse({
    schemaVersion: 1,
    scope: doc.scope,
    revision,
    skills: {
      entries: doc.skills.entries,
      versions: doc.skills.versions.map((v) => ({ ...v, contentState: 'retained' as const })),
      pins: doc.skills.pins,
      candidates: [],
    },
    mcp: doc.mcp,
    plugins: doc.plugins,
    ...(hasConnectors ? { connectors: doc.connectors } : {}),
    lightApps: doc.lightApps,
  });
}

function requireRestoreTargetGeneration(
  owner: ResourceCatalogOwner,
  targetGeneration: string
): string {
  const trimmed = typeof targetGeneration === 'string' ? targetGeneration.trim() : '';
  if (!trimmed) {
    throw new OperationError(
      'recovery_required',
      `Missing owner targetGeneration for ${owner.kind} Supply restore deactivation.`,
      409
    );
  }
  if (owner.kind === 'workspace') {
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new OperationError(
        'recovery_required',
        `Invalid Workspace targetGeneration "${trimmed}" for Supply restore deactivation; expected positive integer generation.`,
        409
      );
    }
  } else if (trimmed === '0') {
    throw new OperationError(
      'recovery_required',
      'Invalid Server targetGeneration "0" for Supply restore deactivation; expected verified deploymentId.',
      409
    );
  }
  return trimmed;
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
  readonly catalogDigest: string | null;
  readonly enabledTargets: readonly CatalogToolResetTargetProjection[];
  readonly disabledTargets: readonly CatalogToolResetTargetProjection[];
  readonly keptTargets: readonly CatalogToolResetTargetProjection[];
}

const PROOF_UNVERIFIED_PROJECTION: CatalogToolResetProjection = {
  available: false,
  reason: 'proof-unverified',
  catalogRevision: null,
  catalogDigest: null,
  enabledTargets: [],
  disabledTargets: [],
  keptTargets: [],
};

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
 * Projects the exact tool and connector reset effect and verified head digest of restoring a
 * SQLite Supply catalog in one transaction without mutating it or reading `catalog.json`.
 * Shared by M1 restore inspection and activation.
 *
 * - Valid published head -> `{ available: true, reason: 'confirmed', catalogRevision: N, catalogDigest: 'sha256:...' }`
 * - Genuinely new, never-published catalog (verified ownership, 0 revisions, 0 orphan Supply rows)
 *   -> `{ available: true, reason: 'catalog-missing', catalogRevision: 0, catalogDigest: null }`
 * - Missing head with retained history/orphans, digest mismatch, malformed data, or unverifiable
 *   ownership -> `{ available: false, reason: 'proof-unverified', catalogRevision: null, catalogDigest: null }`
 */
export function projectSupplyToolResetInTx(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner
): CatalogToolResetProjection {
  let headState: ReturnType<typeof readSupplyCatalogHeadStateInTx>;
  try {
    headState = readSupplyCatalogHeadStateInTx(tx, owner);
  } catch {
    return PROOF_UNVERIFIED_PROJECTION;
  }
  if (headState.document === null) {
    return {
      available: true,
      reason: 'catalog-missing',
      catalogRevision: 0,
      catalogDigest: null,
      enabledTargets: [],
      disabledTargets: [],
      keptTargets: [],
    };
  }
  try {
    const catalog = catalogDocumentForResetProjection(headState.document, headState.revisionCount);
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
      catalogRevision: headState.revisionCount,
      catalogDigest: headState.documentDigest,
      enabledTargets: projected,
      disabledTargets: projected,
      keptTargets: [],
    };
  } catch {
    return PROOF_UNVERIFIED_PROJECTION;
  }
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
 * `SUP-RESTORE-DECISION-VIA-AUDIT-1228`, decision logs 8999/9003, S2 §5.4).
 *
 * Always stores `config_revisions.decision_id = NULL`, records the same-transaction system Audit
 * BEFORE publication (preserving any real initiating person via `delegatedBy` and any genuine
 * initiating restore Policy decision ONLY via `audit_events.permission_decision_id`), binds the
 * real owner `targetGeneration`, verifies the resulting staged revision, and never reads or writes
 * `catalog.json`.
 */
export function disableSupplyToolsOnRestoreInTx(input: {
  readonly tx: StorageWriteTx;
  readonly owner: ResourceCatalogOwner;
  readonly now: string;
  readonly actor: ActorRef;
  readonly requestId: string;
  readonly targetGeneration: string;
  readonly initiatingDecisionId?: string | null | undefined;
  readonly actionPrefix?:
    | 'workspace.restore.supply-deactivate'
    | 'backup.restore.supply-deactivate'
    | undefined;
}): readonly CatalogTargetRef[] {
  const { tx, owner, now, actor, requestId } = input;
  const targetGeneration = requireRestoreTargetGeneration(owner, input.targetGeneration);
  const initiatingDecisionId = input.initiatingDecisionId ?? null;
  const headState = readSupplyCatalogHeadStateInTx(tx, owner);
  if (headState.document === null) return [];

  const current = readSupplyCatalogDocumentInTx(tx, owner);
  const targets = enabledTargets(current);
  if (targets.length === 0) return [];

  const actionPrefix = input.actionPrefix ?? 'workspace.restore.supply-deactivate';
  const systemActor: AutomaticRestoreSystemActor =
    actor.kind === 'system'
      ? { kind: 'system', id: actor.id, responsibleUserId: null }
      : SUPPLY_RESTORE_SYSTEM_ACTOR;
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
    actor: systemActor,
    ...(actor.kind !== 'system' ? { delegatedBy: [actor] } : {}),
    ...(initiatingDecisionId !== null ? { permissionDecisionId: initiatingDecisionId } : {}),
    requestId,
    category: 'command',
    action: actionPrefix,
    resource: owner.kind === 'workspace' ? `workspace:${owner.workspaceId}` : 'server:catalog',
    resourceRevision: current.revision + 1,
    outcome: 'succeeded',
    summary: 'The restore switched off the tools and connectors of the backup.',
    now: new Date(now),
  });
  // Record the same-transaction system Audit BEFORE automatic narrowing publication (9003).
  appendAuditEvent(tx, completion);
  const published = publishAutomaticRestoreSupplyDeactivationInTx(tx, {
    owner,
    expectedRevision: current.revision,
    document: nextDocument,
    systemActor,
    restoreCause:
      actor.kind !== 'system'
        ? `Automatic restore deactivated Supply tools, connectors, and personActions (A-FLT-71, requested by ${actor.kind}:${actor.id}, request ${requestId}).`
        : `Automatic restore deactivated Supply tools, connectors, and personActions (A-FLT-71, request ${requestId}).`,
    restoreRequestId: requestId,
    initiatingDecisionId,
    auditEventId: completion.id,
    publishedAt: now,
    targetGeneration,
    requestKey: `${actionPrefix}:${requestId}`,
    inputHash: sha256CanonicalJson({
      owner,
      systemActor,
      initiator: actor,
      requestId,
      targetGeneration,
      targets,
    }),
  });

  // Verify the resulting staged revision, NULL decision_id, bound Audit, owner generation, and
  // cleared targets in SQLite.
  const verifiedHead = readConfigHeadInTx(
    tx as ConfigSqlHandle,
    supplyCatalogKindDescriptor,
    supplyCatalogConfigKey(owner)
  );
  const verifiedState = readSupplyCatalogHeadStateInTx(tx, owner);
  if (
    verifiedHead === null ||
    verifiedHead.revisionId !== published.revisionId ||
    verifiedHead.decisionId !== null ||
    verifiedHead.auditEventId !== completion.id ||
    verifiedHead.targetGeneration !== targetGeneration ||
    verifiedState.revisionCount !== current.revision + 1 ||
    verifiedHead.document === null ||
    enabledTargets(verifiedHead.document).length > 0
  ) {
    throw new OperationError(
      'recovery_required',
      'Staged Supply restore deactivation failed post-publish verification.',
      409
    );
  }
  return targets;
}

/**
 * Temporary backwards-compatible wrapper for M1 callers passing a legacy `catalogPath` prior to
 * caller cutover; resolves the real owner generation (never `'0'`) and delegates directly to
 * SQLite `disableSupplyToolsOnRestoreInTx` with zero `catalog.json` reads or writes.
 */
export function disableCatalogToolsOnRestore(input: {
  readonly tx: StorageWriteTx;
  readonly catalogPath: string;
  readonly owner: ResourceCatalogOwner;
  readonly now: string;
  readonly actor: ActorRef;
  readonly requestId: string;
  readonly targetGeneration?: string | undefined;
  readonly actionPrefix?:
    | 'workspace.restore.supply-deactivate'
    | 'backup.restore.supply-deactivate'
    | undefined;
}): readonly CatalogTargetRef[] {
  let targetGeneration = input.targetGeneration;
  if (targetGeneration === undefined) {
    if (input.owner.kind === 'server') {
      const stagingRoot = dirname(dirname(dirname(input.catalogPath)));
      targetGeneration = readDataRootLayoutMarker(stagingRoot).deploymentId;
    } else {
      const headState = readSupplyCatalogHeadStateInTx(input.tx, input.owner);
      if (headState.document === null || enabledTargets(headState.document).length === 0) {
        return [];
      }
      throw new OperationError(
        'recovery_required',
        'Missing Workspace targetGeneration for Supply restore deactivation.',
        409
      );
    }
  }
  return disableSupplyToolsOnRestoreInTx({ ...input, targetGeneration });
}

/**
 * Switches off every tool and connector that the backup had on. Somebody may have taken one away
 * since, so a person authorizes each again.
 */
function disableTools(restore: WorkspaceRestore): void {
  const { copy, now, restoredBy, targetGeneration } = restore;
  const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
  disableSupplyToolsOnRestoreInTx({
    tx: copy.tx,
    owner,
    now,
    actor: { kind: 'user', id: restoredBy.userId },
    requestId: restoredBy.requestId,
    targetGeneration,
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
