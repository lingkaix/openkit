import {
  type CatalogTargetKey,
  CatalogTargetKeySchema,
  type CatalogTargetKind,
  type ResourceCatalogDocument,
} from '@openkit/config-schema';
import type { ResourceCatalogOwner } from '@openkit/config-schema/action-declaration';
import {
  type ActorRef,
  ActorRefSchema,
  type SupplyPublicationEvidenceV1,
  SupplyPublicationEvidenceV1Schema,
  type SupplyPublicationTargetEvidenceV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type CatalogTargetRef,
  catalogTargetKey,
  computeCatalogTargetDigest,
  prepareCatalogDigestView,
} from './resource-catalog.js';

/** Raw SQLite row projected for Supply publication completion Audit lineage. */
export interface SupplyPublicationAuditRow {
  readonly auditEventId: string;
  readonly resource: string | null;
  readonly revision: number | null;
  readonly action: string;
  readonly requestId: string | null;
  readonly actorJson: string | null;
  readonly outcome: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly supplyPublicationJson: string | null;
}

/** One validated per-target completion node in a Supply target's linear history. */
export interface TargetCompletionNode {
  readonly auditEventId: string;
  readonly admissionAuditEventId: string;
  readonly commandInputDigest: string;
  readonly baseRevision: number;
  readonly publishedRevision: number;
  readonly createdAt: string;
  readonly resource: string | null;
  readonly action: string;
  readonly requestId: string | null;
  readonly actorJson: string | null;
  readonly target: SupplyPublicationTargetEvidenceV1;
  readonly evidence: SupplyPublicationEvidenceV1;
}

/** Verified unbroken, un-forked linear completion chain for one Supply target. */
export interface TargetCompletionChain {
  readonly head: TargetCompletionNode | null;
  readonly byAuditEventId: ReadonlyMap<string, TargetCompletionNode>;
}

function recoveryRequired(
  check: string,
  stage: 'load' | 'handler' | 'project',
  cause?: unknown
): never {
  throw new StorageOperationRefusalError(
    'recovery_required',
    { owner: 'Supply', check, stage },
    cause === undefined ? undefined : { cause }
  );
}

/** Compares a stored Audit `actor_json` column against an exact protocol ActorRef. */
export function supplyAuditActorMatches(actorJson: string | null, expected: ActorRef): boolean {
  if (!actorJson) return false;
  try {
    const parsed = ActorRefSchema.safeParse(JSON.parse(actorJson));
    if (!parsed.success) return false;
    return sha256CanonicalJson(parsed.data) === sha256CanonicalJson(expected);
  } catch {
    return false;
  }
}

/** Parses a validated `<targetKind>:<targetId>` key back into its structured target reference. */
export function parseCatalogTargetKey(key: string): CatalogTargetRef {
  const validated = CatalogTargetKeySchema.parse(key);
  const separator = validated.indexOf(':');
  return {
    targetKind: validated.slice(0, separator) as CatalogTargetKind,
    targetId: validated.slice(separator + 1),
  };
}

function scopeMatchesOwner(
  scope: SupplyPublicationEvidenceV1['scope'],
  owner: ResourceCatalogOwner
): boolean {
  if (owner.kind === 'server') {
    return scope.kind === 'server';
  }
  return scope.kind === 'workspace' && scope.workspaceId === owner.workspaceId;
}

function parseSupplyPublicationJsonStrict(
  raw: string,
  owner: ResourceCatalogOwner,
  revision: number | null,
  check: string,
  stage: 'load' | 'handler' | 'project'
): SupplyPublicationEvidenceV1 {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    recoveryRequired(`${check}-evidence-json`, stage, error);
  }
  const parsed = SupplyPublicationEvidenceV1Schema.safeParse(decoded);
  if (!parsed.success) {
    recoveryRequired(`${check}-evidence-schema`, stage, parsed.error);
  }
  if (!scopeMatchesOwner(parsed.data.scope, owner)) {
    recoveryRequired(`${check}-evidence-scope`, stage);
  }
  if (revision !== parsed.data.publishedRevision) {
    recoveryRequired(`${check}-evidence-revision`, stage);
  }
  return parsed.data;
}

/** Returns true when at least one v1 Supply completion Audit exists for the scope. */
export function hasAnyScopePublicationAudit(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner
): boolean {
  const row =
    owner.kind === 'server'
      ? tx.get<{ readonly found: number }>(
          `SELECT 1 AS found
           FROM audit_events
           WHERE workspace_id IS NULL AND supply_publication_json IS NOT NULL
           LIMIT 1`
        )
      : tx.get<{ readonly found: number }>(
          `SELECT 1 AS found
           FROM audit_events
           WHERE workspace_id = ? AND supply_publication_json IS NOT NULL
           LIMIT 1`,
          owner.workspaceId
        );
  return row !== undefined;
}

interface ScopePublicationAuditFilter {
  readonly targetKeys?: ReadonlySet<CatalogTargetKey> | undefined;
  readonly targetKinds?: ReadonlySet<CatalogTargetKind> | undefined;
}

function loadScopePublicationAudits(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner,
  check: string,
  stage: 'load' | 'handler' | 'project',
  filter?: ScopePublicationAuditFilter
): {
  readonly rows: readonly SupplyPublicationAuditRow[];
  readonly byTargetKey: ReadonlyMap<CatalogTargetKey, readonly TargetCompletionNode[]>;
} {
  const keyList = filter?.targetKeys ? [...filter.targetKeys] : null;
  const kindList = filter?.targetKinds ? [...filter.targetKinds] : null;
  if ((keyList !== null && keyList.length === 0) || (kindList !== null && kindList.length === 0)) {
    return { rows: [], byTargetKey: new Map() };
  }

  const whereParts: string[] = [
    owner.kind === 'server' ? 'workspace_id IS NULL' : 'workspace_id = ?',
    'supply_publication_json IS NOT NULL',
  ];
  const params: unknown[] = owner.kind === 'server' ? [] : [owner.workspaceId];

  if (keyList !== null) {
    const placeholders = keyList.map(() => '?').join(', ');
    whereParts.push(
      `EXISTS (
         SELECT 1
         FROM json_each(audit_events.supply_publication_json, '$.targets') AS t
         WHERE (json_extract(t.value, '$.targetKind') || ':' || json_extract(t.value, '$.targetId')) IN (${placeholders})
       )`
    );
    params.push(...keyList);
  } else if (kindList !== null) {
    const placeholders = kindList.map(() => '?').join(', ');
    whereParts.push(
      `EXISTS (
         SELECT 1
         FROM json_each(audit_events.supply_publication_json, '$.targets') AS t
         WHERE json_extract(t.value, '$.targetKind') IN (${placeholders})
       )`
    );
    params.push(...kindList);
  }

  let rows: SupplyPublicationAuditRow[];
  try {
    rows = tx.all<SupplyPublicationAuditRow>(
      `SELECT audit_event_id AS auditEventId, resource, resource_revision AS revision, action,
              request_id AS requestId, actor_json AS actorJson, outcome, summary,
              created_at AS createdAt, supply_publication_json AS supplyPublicationJson
       FROM audit_events
       WHERE ${whereParts.join(' AND ')}
       ORDER BY resource_revision ASC, audit_event_id ASC`,
      ...params
    );
  } catch (error) {
    recoveryRequired(`${check}-audit-query`, stage, error);
  }

  const byTargetKey = new Map<CatalogTargetKey, TargetCompletionNode[]>();
  for (const row of rows) {
    if (row.outcome !== 'succeeded' || row.supplyPublicationJson === null) {
      recoveryRequired(`${check}-audit-outcome`, stage);
    }
    const evidence = parseSupplyPublicationJsonStrict(
      row.supplyPublicationJson,
      owner,
      row.revision,
      check,
      stage
    );
    for (const target of evidence.targets) {
      let key: CatalogTargetKey;
      try {
        key = catalogTargetKey(target);
      } catch (error) {
        recoveryRequired(`${check}-target-key`, stage, error);
      }
      if (filter?.targetKeys && !filter.targetKeys.has(key)) {
        continue;
      }
      if (filter?.targetKinds && !filter.targetKinds.has(target.targetKind)) {
        continue;
      }
      const list = byTargetKey.get(key) ?? [];
      list.push({
        auditEventId: row.auditEventId,
        admissionAuditEventId: evidence.admissionAuditEventId,
        commandInputDigest: evidence.commandInputDigest,
        baseRevision: evidence.baseRevision,
        publishedRevision: evidence.publishedRevision,
        createdAt: row.createdAt,
        resource: row.resource,
        action: row.action,
        requestId: row.requestId,
        actorJson: row.actorJson,
        target,
        evidence,
      });
      byTargetKey.set(key, list);
    }
  }
  return { rows, byTargetKey };
}

/**
 * Verifies that every Supply completion row touching one target forms a single unbroken,
 * acyclic, un-forked linear chain with strictly increasing published revisions and returns its
 * unique latest head.
 */
export function buildTargetCompletionChain(
  nodes: readonly TargetCompletionNode[],
  check: string,
  stage: 'load' | 'handler' | 'project'
): TargetCompletionChain {
  if (nodes.length === 0) {
    return { head: null, byAuditEventId: new Map() };
  }
  const byAuditEventId = new Map<string, TargetCompletionNode>();
  for (const node of nodes) {
    if (byAuditEventId.has(node.auditEventId)) {
      recoveryRequired(`${check}-duplicate-node`, stage);
    }
    byAuditEventId.set(node.auditEventId, node);
  }

  const roots: TargetCompletionNode[] = [];
  const childByPrevious = new Map<string, TargetCompletionNode>();
  for (const node of nodes) {
    const previousId = node.target.previousCompletionAuditEventId;
    if (previousId === null) {
      roots.push(node);
      continue;
    }
    const previous = byAuditEventId.get(previousId);
    if (!previous) {
      recoveryRequired(`${check}-missing-predecessor`, stage);
    }
    if (node.publishedRevision <= previous.publishedRevision) {
      recoveryRequired(`${check}-nonmonotonic-revision`, stage);
    }
    if (childByPrevious.has(previousId)) {
      recoveryRequired(`${check}-forked-chain`, stage);
    }
    childByPrevious.set(previousId, node);
  }

  if (roots.length !== 1) {
    recoveryRequired(`${check}-invalid-roots`, stage);
  }

  let current = roots[0]!;
  let visited = 1;
  while (childByPrevious.has(current.auditEventId)) {
    current = childByPrevious.get(current.auditEventId)!;
    visited += 1;
    if (visited > nodes.length) {
      recoveryRequired(`${check}-cycle`, stage);
    }
  }
  if (visited !== nodes.length) {
    recoveryRequired(`${check}-disconnected-chain`, stage);
  }
  return { head: current, byAuditEventId };
}

function requireCommittedAdmissionAudit(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner,
  admissionAuditEventId: string,
  check: string,
  stage: 'load' | 'handler' | 'project',
  expected?: {
    readonly action: string;
    readonly requestId: string;
    readonly actor?: ActorRef | undefined;
  }
): void {
  const row =
    owner.kind === 'server'
      ? tx.get<{
          readonly action: string;
          readonly requestId: string | null;
          readonly actorJson: string | null;
          readonly outcome: string;
        }>(
          `SELECT action, request_id AS requestId, actor_json AS actorJson, outcome
           FROM audit_events
           WHERE workspace_id IS NULL AND audit_event_id = ?
           LIMIT 1`,
          admissionAuditEventId
        )
      : tx.get<{
          readonly action: string;
          readonly requestId: string | null;
          readonly actorJson: string | null;
          readonly outcome: string;
        }>(
          `SELECT action, request_id AS requestId, actor_json AS actorJson, outcome
           FROM audit_events
           WHERE workspace_id = ? AND audit_event_id = ?
           LIMIT 1`,
          owner.workspaceId,
          admissionAuditEventId
        );
  if (!row || row.outcome !== 'succeeded' || !row.action.endsWith('.admit')) {
    recoveryRequired(`${check}-admission-missing`, stage);
  }
  if (expected) {
    if (row.action !== expected.action || row.requestId !== expected.requestId) {
      recoveryRequired(`${check}-admission-mismatch`, stage);
    }
    if (expected.actor && !supplyAuditActorMatches(row.actorJson, expected.actor)) {
      recoveryRequired(`${check}-admission-actor-mismatch`, stage);
    }
  }
}

function readMaxCommittedCatalogRevision(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner
): number | null {
  const row =
    owner.kind === 'server'
      ? tx.get<{ readonly maxRevision: number | null }>(
          `SELECT MAX(resource_revision) AS maxRevision
           FROM audit_events
           WHERE workspace_id IS NULL
             AND outcome = 'succeeded'
             AND (supply_publication_json IS NOT NULL OR action LIKE 'catalog.light-app-%')`
        )
      : tx.get<{ readonly maxRevision: number | null }>(
          `SELECT MAX(resource_revision) AS maxRevision
           FROM audit_events
           WHERE workspace_id = ?
             AND outcome = 'succeeded'
             AND (supply_publication_json IS NOT NULL OR action LIKE 'catalog.light-app-%')`,
          owner.workspaceId
        );
  return row?.maxRevision ?? null;
}

function assertCatalogRevisionNotForged(
  tx: StorageReadTx,
  owner: ResourceCatalogOwner,
  catalog: ResourceCatalogDocument,
  check: string,
  stage: 'load' | 'handler' | 'project'
): void {
  const maxCommittedRevision = readMaxCommittedCatalogRevision(tx, owner);
  if (maxCommittedRevision === null || catalog.revision <= maxCommittedRevision) {
    return;
  }
  // Allow only revisions attributable to committed `.admit` markers currently visible on other
  // unconfirmed targets in `catalog.json`; reject any forged revision above committed history.
  const refAdmissions = [...new Set(Object.values(catalog.publicationAuditRefs ?? {}))];
  const unconfirmedAdmissions = new Set<string>();
  for (const admissionId of refAdmissions) {
    const confirmedRow =
      owner.kind === 'server'
        ? tx.get<{ readonly found: number }>(
            `SELECT 1 AS found
             FROM audit_events
             WHERE workspace_id IS NULL
               AND supply_publication_json IS NOT NULL
               AND json_extract(supply_publication_json, '$.admissionAuditEventId') = ?
             LIMIT 1`,
            admissionId
          )
        : tx.get<{ readonly found: number }>(
            `SELECT 1 AS found
             FROM audit_events
             WHERE workspace_id = ?
               AND supply_publication_json IS NOT NULL
               AND json_extract(supply_publication_json, '$.admissionAuditEventId') = ?
             LIMIT 1`,
            owner.workspaceId,
            admissionId
          );
    if (confirmedRow) {
      continue;
    }
    const admitRow =
      owner.kind === 'server'
        ? tx.get<{ readonly auditEventId: string }>(
            `SELECT audit_event_id AS auditEventId
             FROM audit_events
             WHERE workspace_id IS NULL AND audit_event_id = ? AND outcome = 'succeeded' AND action LIKE '%.admit'
             LIMIT 1`,
            admissionId
          )
        : tx.get<{ readonly auditEventId: string }>(
            `SELECT audit_event_id AS auditEventId
             FROM audit_events
             WHERE workspace_id = ? AND audit_event_id = ? AND outcome = 'succeeded' AND action LIKE '%.admit'
             LIMIT 1`,
            owner.workspaceId,
            admissionId
          );
    if (admitRow) {
      unconfirmedAdmissions.add(admissionId);
    }
  }
  if (catalog.revision > maxCommittedRevision + unconfirmedAdmissions.size) {
    recoveryRequired(`${check}-catalog-revision-forged`, stage);
  }
}

/**
 * Guards stopped conversion and legacy predecessor inspection against adopting targets whose
 * `publicationAuditRefs` marker on legacy `catalog.json` is not confirmed by a committed completion
 * Audit row, or whose file state contradicts its confirmed completion chain.
 */
export function assertCatalogTargetsConfirmed(
  tx: StorageReadTx,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly catalog: ResourceCatalogDocument;
    readonly catalogExists?: boolean | undefined;
    readonly targetKinds?: ReadonlySet<CatalogTargetKind> | undefined;
    readonly targetKeys?: ReadonlySet<CatalogTargetKey> | undefined;
    readonly check: string;
  }
): void {
  if (input.catalogExists === false) {
    if (hasAnyScopePublicationAudit(tx, input.owner)) {
      recoveryRequired(`${input.check}-catalog-missing`, 'load');
    }
    return;
  }
  assertCatalogRevisionNotForged(tx, input.owner, input.catalog, input.check, 'load');
  const scopeAudits = loadScopePublicationAudits(tx, input.owner, input.check, 'load', {
    ...(input.targetKeys ? { targetKeys: input.targetKeys } : {}),
    ...(input.targetKinds ? { targetKinds: input.targetKinds } : {}),
  });
  const keys = new Set<CatalogTargetKey>();
  const matchesFilter = (key: CatalogTargetKey, kind: CatalogTargetKind): boolean => {
    if (input.targetKeys && !input.targetKeys.has(key)) return false;
    if (input.targetKinds && !input.targetKinds.has(kind)) return false;
    return true;
  };
  for (const rawKey of Object.keys(input.catalog.publicationAuditRefs ?? {})) {
    const parsedKey = CatalogTargetKeySchema.safeParse(rawKey);
    if (!parsedKey.success) {
      recoveryRequired(`${input.check}-invalid-file-target-key`, 'load', parsedKey.error);
    }
    const target = parseCatalogTargetKey(parsedKey.data);
    if (matchesFilter(parsedKey.data, target.targetKind)) {
      keys.add(parsedKey.data);
    }
  }
  for (const key of scopeAudits.byTargetKey.keys()) {
    const target = parseCatalogTargetKey(key);
    if (matchesFilter(key, target.targetKind)) {
      keys.add(key);
    }
  }
  if (keys.size === 0) {
    return;
  }
  const catalogView = prepareCatalogDigestView(input.catalog);
  for (const key of keys) {
    const target = parseCatalogTargetKey(key);
    const chain = buildTargetCompletionChain(
      scopeAudits.byTargetKey.get(key) ?? [],
      `${input.check}-${key}`,
      'load'
    );
    const fileRef = input.catalog.publicationAuditRefs?.[key];
    if (!chain.head) {
      // File carries an unconfirmed admission marker before Commit 2 committed its completion Audit.
      recoveryRequired(`${input.check}-unconfirmed-target`, 'load');
    }
    requireCommittedAdmissionAudit(
      tx,
      input.owner,
      chain.head.admissionAuditEventId,
      `${input.check}-head`,
      'load'
    );
    if (input.catalog.revision < chain.head.publishedRevision) {
      recoveryRequired(`${input.check}-target-rolled-back`, 'load');
    }
    if (fileRef !== chain.head.admissionAuditEventId) {
      recoveryRequired(`${input.check}-target-marker-unconfirmed`, 'load');
    }
    if (
      computeCatalogTargetDigest(input.catalog, input.owner, target, catalogView) !==
      chain.head.target.postPublicationDigest
    ) {
      recoveryRequired(`${input.check}-target-digest-mismatch`, 'load');
    }
  }
}

/**
 * Alias for stopped a1 conversion (`a1-root-converter.ts`) verifying legacy `catalog.json`
 * publication markers against historical Audit lineage before projecting into SQLite.
 */
export const verifyLegacyCatalogPublicationMarkersInTx = assertCatalogTargetsConfirmed;

/** Reads the command digest only from the validated publication evidence. */
export function extractSupplyAuditInputHash(
  row: {
    readonly supplyPublicationJson: string | null;
    readonly revision: number | null;
  },
  owner: ResourceCatalogOwner,
  check: string
): string | null {
  if (row.supplyPublicationJson !== null) {
    const evidence = parseSupplyPublicationJsonStrict(
      row.supplyPublicationJson,
      owner,
      row.revision,
      check,
      'load'
    );
    return evidence.commandInputDigest.slice('sha256:'.length);
  }
  return null;
}
