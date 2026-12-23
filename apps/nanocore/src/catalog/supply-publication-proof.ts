import { existsSync } from 'node:fs';
import {
  type CatalogTargetKey,
  CatalogTargetKeySchema,
  type CatalogTargetKind,
  EMPTY_RESOURCE_CATALOG,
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
  loadResourceCatalog,
  prepareCatalogDigestView,
  readResourceCatalogAt,
  resourceCatalogDocumentPath,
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

function dedupeTargets(targets: readonly CatalogTargetRef[]): CatalogTargetRef[] {
  const seen = new Set<CatalogTargetKey>();
  const unique: CatalogTargetRef[] = [];
  for (const target of targets) {
    const key = catalogTargetKey(target);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(target);
    }
  }
  return unique;
}

/**
 * Verifies every touched target's unbroken DB lineage against the current `catalog.json` BEFORE
 * any Commit 1 admission or Commit 2 file publication runs, preventing writes from continuing on
 * a rolled-back, hand-edited, or unconfirmed target.
 */
export function prepareTargetsForPublication(
  tx: StorageReadTx,
  input: TargetsForPublication & { readonly dataRoot: string }
): PreparedTargets {
  return prepareTargetsAt(tx, resourceCatalogDocumentPath(input.dataRoot, input.owner), input);
}

interface TargetsForPublication {
  readonly owner: ResourceCatalogOwner;
  readonly targets: readonly CatalogTargetRef[];
  readonly check: string;
  readonly stage?: 'load' | 'handler';
}

interface PreparedTargets {
  readonly currentCatalog: ResourceCatalogDocument;
  readonly previousCompletionByTargetKey: ReadonlyMap<CatalogTargetKey, string | null>;
}

/** Does the same for the file that holds a catalog. A restore uses it for its private copy. */
export function prepareTargetsAt(
  tx: StorageReadTx,
  catalogPath: string,
  input: TargetsForPublication
): PreparedTargets {
  const stage = input.stage ?? 'handler';
  const targets = dedupeTargets(input.targets);
  const targetKeys = new Set(targets.map((target) => catalogTargetKey(target)));

  let currentCatalog: ResourceCatalogDocument;
  if (!existsSync(catalogPath)) {
    if (hasAnyScopePublicationAudit(tx, input.owner)) {
      recoveryRequired(`${input.check}-catalog-missing`, stage);
    }
    currentCatalog = { ...EMPTY_RESOURCE_CATALOG, scope: input.owner.kind };
  } else {
    try {
      currentCatalog = prepareCatalogDigestView(readResourceCatalogAt(catalogPath, input.owner));
    } catch (error) {
      recoveryRequired(`${input.check}-catalog-corrupt`, stage, error);
    }
    assertCatalogRevisionNotForged(tx, input.owner, currentCatalog, input.check, stage);
  }

  const scopeAudits = loadScopePublicationAudits(tx, input.owner, input.check, stage, {
    targetKeys,
  });
  const currentCatalogView = prepareCatalogDigestView(currentCatalog);

  const previousCompletionByTargetKey = new Map<CatalogTargetKey, string | null>();
  for (const target of targets) {
    const key = catalogTargetKey(target);
    const chain = buildTargetCompletionChain(
      scopeAudits.byTargetKey.get(key) ?? [],
      `${input.check}-${key}`,
      stage
    );
    const fileRef = currentCatalog.publicationAuditRefs?.[key];
    if (!chain.head) {
      if (fileRef !== undefined) {
        recoveryRequired(`${input.check}-unconfirmed-file-target`, stage);
      }
      previousCompletionByTargetKey.set(key, null);
      continue;
    }
    requireCommittedAdmissionAudit(
      tx,
      input.owner,
      chain.head.admissionAuditEventId,
      `${input.check}-head`,
      stage
    );
    if (currentCatalog.revision < chain.head.publishedRevision) {
      recoveryRequired(`${input.check}-target-rolled-back`, stage);
    }
    if (fileRef !== chain.head.admissionAuditEventId) {
      recoveryRequired(`${input.check}-target-marker-mismatch`, stage);
    }
    const currentDigest = computeCatalogTargetDigest(
      currentCatalog,
      input.owner,
      target,
      currentCatalogView
    );
    if (currentDigest !== chain.head.target.postPublicationDigest) {
      recoveryRequired(`${input.check}-target-digest-mismatch`, stage);
    }
    previousCompletionByTargetKey.set(key, chain.head.auditEventId);
  }

  return { currentCatalog, previousCompletionByTargetKey };
}

/**
 * Builds the versioned per-target `SupplyPublicationEvidenceV1` payload attached to the Commit 2
 * completion Audit row immediately after `catalog.json` publication and read-back verification.
 */
export function buildSupplyPublicationEvidence(input: {
  readonly owner: ResourceCatalogOwner;
  readonly admissionAuditEventId: string;
  readonly expectedInputHash: string;
  readonly baseRevision: number;
  readonly publishedCatalog: ResourceCatalogDocument;
  readonly targets: readonly CatalogTargetRef[];
  readonly previousCompletionByTargetKey: ReadonlyMap<CatalogTargetKey, string | null>;
  readonly check: string;
}): SupplyPublicationEvidenceV1 {
  const targets = dedupeTargets(input.targets);
  if (input.publishedCatalog.revision !== input.baseRevision + 1) {
    recoveryRequired(`${input.check}-published-revision`, 'handler');
  }
  const publishedView = prepareCatalogDigestView(input.publishedCatalog);
  const targetEvidence: SupplyPublicationTargetEvidenceV1[] = targets.map((target) => {
    const key = catalogTargetKey(target);
    if (!input.previousCompletionByTargetKey.has(key)) {
      recoveryRequired(`${input.check}-unprepared-target`, 'handler');
    }
    if (input.publishedCatalog.publicationAuditRefs?.[key] !== input.admissionAuditEventId) {
      recoveryRequired(`${input.check}-missing-published-marker`, 'handler');
    }
    return {
      targetKind: target.targetKind,
      targetId: target.targetId,
      previousCompletionAuditEventId: input.previousCompletionByTargetKey.get(key) ?? null,
      postPublicationDigest: computeCatalogTargetDigest(
        input.publishedCatalog,
        input.owner,
        target,
        publishedView
      ),
    };
  });

  return SupplyPublicationEvidenceV1Schema.parse({
    version: 1,
    scope:
      input.owner.kind === 'server'
        ? { kind: 'server' }
        : { kind: 'workspace', workspaceId: input.owner.workspaceId },
    admissionAuditEventId: input.admissionAuditEventId,
    commandInputDigest: `sha256:${input.expectedInputHash}`,
    baseRevision: input.baseRevision,
    publishedRevision: input.publishedCatalog.revision,
    targets: targetEvidence,
  });
}

/**
 * Single owner proof shared by first answer, live receipt hits, and expired-receipt `repeats`
 * across every Supply command. Verifies:
 * 1. Exactly one succeeded completion Audit row with valid v1 `supplyPublication` evidence matching
 *    command input digest, base/published revision, actor, resource, and committed `.admit` row.
 * 2. Strict presence and validity of `catalog.json` (never falling back to an empty catalog).
 * 3. For every published target, an unbroken linear completion chain walking back from its unique
 *    head to this original completion Audit row, with `catalog.json` revision, target marker, and
 *    recomputed canonical target digest all matching the latest head.
 */
export function verifySupplyPublicationReplay(
  tx: StorageReadTx,
  input: {
    readonly dataRoot: string;
    readonly owner: ResourceCatalogOwner;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly commandName: string;
    readonly expectedBaseRevision: number;
    readonly expectedInputHash: string;
    readonly expectedResource?: string | undefined;
    readonly expectedTargetKeys?: readonly CatalogTargetKey[] | undefined;
    readonly check: string;
  }
): {
  readonly audit: SupplyPublicationAuditRow;
  readonly evidence: SupplyPublicationEvidenceV1;
  readonly catalog: ResourceCatalogDocument;
  readonly revision: number;
} {
  const candidates =
    input.owner.kind === 'server'
      ? tx
          .all<SupplyPublicationAuditRow>(
            `SELECT audit_event_id AS auditEventId, resource, resource_revision AS revision, action,
                    request_id AS requestId, actor_json AS actorJson, outcome, summary,
                    created_at AS createdAt, supply_publication_json AS supplyPublicationJson
             FROM audit_events
             WHERE workspace_id IS NULL AND request_id = ? AND action = ?
             ORDER BY created_at DESC, audit_event_id DESC`,
            input.requestId,
            input.commandName
          )
          .filter((row) => supplyAuditActorMatches(row.actorJson, input.actor))
      : tx.all<SupplyPublicationAuditRow>(
          `SELECT audit_event_id AS auditEventId, resource, resource_revision AS revision, action,
                  request_id AS requestId, actor_json AS actorJson, outcome, summary,
                  created_at AS createdAt, supply_publication_json AS supplyPublicationJson
           FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND action = ?
           ORDER BY created_at DESC, audit_event_id DESC`,
          input.owner.workspaceId,
          input.requestId,
          input.commandName
        );

  if (candidates.length !== 1) {
    recoveryRequired(`${input.check}-completion-count`, 'project');
  }
  const audit = candidates[0]!;
  if (audit.outcome !== 'succeeded') {
    recoveryRequired(`${input.check}-completion-outcome`, 'project');
  }
  if (!supplyAuditActorMatches(audit.actorJson, input.actor)) {
    recoveryRequired(`${input.check}-completion-actor`, 'project');
  }
  if (input.expectedResource !== undefined && audit.resource !== input.expectedResource) {
    recoveryRequired(`${input.check}-completion-resource`, 'project');
  }
  if (audit.supplyPublicationJson === null) {
    // Old pre-CR completion rows without versioned per-target proof cannot prove continuity.
    recoveryRequired(`${input.check}-missing-v1-evidence`, 'project');
  }

  const evidence = parseSupplyPublicationJsonStrict(
    audit.supplyPublicationJson,
    input.owner,
    audit.revision,
    input.check,
    'project'
  );
  if (
    evidence.commandInputDigest !== `sha256:${input.expectedInputHash}` ||
    evidence.baseRevision !== input.expectedBaseRevision ||
    evidence.publishedRevision !== input.expectedBaseRevision + 1
  ) {
    recoveryRequired(`${input.check}-evidence-mismatch`, 'project');
  }
  requireCommittedAdmissionAudit(
    tx,
    input.owner,
    evidence.admissionAuditEventId,
    input.check,
    'project',
    {
      action: `${input.commandName}.admit`,
      requestId: input.requestId,
      actor: input.actor,
    }
  );
  if (input.expectedTargetKeys) {
    const presentKeys = new Set(evidence.targets.map((target) => catalogTargetKey(target)));
    for (const expectedKey of input.expectedTargetKeys) {
      if (!presentKeys.has(expectedKey)) {
        recoveryRequired(`${input.check}-missing-expected-target`, 'project');
      }
    }
  }

  const catalogPath = resourceCatalogDocumentPath(input.dataRoot, input.owner);
  if (!existsSync(catalogPath)) {
    recoveryRequired(`${input.check}-catalog-missing`, 'project');
  }
  let catalog: ResourceCatalogDocument;
  try {
    catalog = loadResourceCatalog(input.dataRoot, input.owner);
  } catch (error) {
    recoveryRequired(`${input.check}-catalog-corrupt`, 'project', error);
  }
  if (catalog.revision < evidence.publishedRevision) {
    recoveryRequired(`${input.check}-catalog-revision-rolled-back`, 'project');
  }

  assertCatalogRevisionNotForged(tx, input.owner, catalog, input.check, 'project');
  const targetKeys = new Set(evidence.targets.map((target) => catalogTargetKey(target)));
  const scopeAudits = loadScopePublicationAudits(tx, input.owner, input.check, 'project', {
    targetKeys,
  });
  const catalogView = prepareCatalogDigestView(catalog);
  for (const origTarget of evidence.targets) {
    const key = catalogTargetKey(origTarget);
    const chain = buildTargetCompletionChain(
      scopeAudits.byTargetKey.get(key) ?? [],
      `${input.check}-${key}`,
      'project'
    );
    if (!chain.head) {
      recoveryRequired(`${input.check}-chain-empty`, 'project');
    }
    // Walk backward from the unique latest head and confirm continuous lineage to this original row.
    let cursor: TargetCompletionNode | undefined = chain.head;
    let reachedOriginal = false;
    while (cursor) {
      if (cursor.auditEventId === audit.auditEventId) {
        reachedOriginal = true;
        break;
      }
      const prevId: string | null = cursor.target.previousCompletionAuditEventId;
      cursor = prevId === null ? undefined : chain.byAuditEventId.get(prevId);
    }
    if (!reachedOriginal) {
      recoveryRequired(`${input.check}-original-not-on-chain`, 'project');
    }
    requireCommittedAdmissionAudit(
      tx,
      input.owner,
      chain.head.admissionAuditEventId,
      `${input.check}-head`,
      'project'
    );
    if (catalog.revision < chain.head.publishedRevision) {
      recoveryRequired(`${input.check}-head-revision-rolled-back`, 'project');
    }
    if (catalog.publicationAuditRefs?.[key] !== chain.head.admissionAuditEventId) {
      recoveryRequired(`${input.check}-head-marker-mismatch`, 'project');
    }
    const actualDigest = computeCatalogTargetDigest(catalog, input.owner, origTarget, catalogView);
    if (actualDigest !== chain.head.target.postPublicationDigest) {
      recoveryRequired(`${input.check}-head-digest-mismatch`, 'project');
    }
  }

  return {
    audit,
    evidence,
    catalog,
    revision: evidence.publishedRevision,
  };
}

/**
 * Guards dependent execution consumers against using targets whose `publicationAuditRefs` marker
 * on `catalog.json` is not confirmed by a committed completion Audit row, or whose file state
 * contradicts its confirmed completion chain.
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
 * Extracts the stored canonical command input hash (64 lowercase hex chars) from either v1
 * `supply_publication_json` or the legacy summary `[input=...]` marker when present.
 */
export function extractSupplyAuditInputHash(
  row: {
    readonly supplyPublicationJson: string | null;
    readonly summary: string;
    readonly revision: number | null;
  },
  owner: ResourceCatalogOwner,
  parseLegacySummaryHash: (summary: string) => string | null,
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
  return parseLegacySummaryHash(row.summary);
}
