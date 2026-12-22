import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import {
  compareCodeUnits,
  DeploymentIdSchema,
  RequestIdSchema,
  TimestampSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { EvidenceBundleRecordSchema, WorkspaceBackupIdSchema } from '@openkit/protocol/retained';
import {
  assertCanonicalDirectory,
  copyRetainedEvidenceTree as copyRetainedEvidence,
  syncRetainedDirectory as fsyncDirectory,
  prepareRetainedPrivateDirectory as mkdirPrivate,
  writeRetainedPrivateFile as writePrivateText,
} from '@openkit/storage';
import { z } from 'zod';
import { auditEventFromRow, type PreparedAuditEvent, prepareAuditEvent } from './audit-events.js';
import { readPermissionDecisionRowV1 } from './policy/retained-records-v1.js';
import type { StorageReadTx } from './storage/control-store.js';
import type { CoreDb, WorkspaceDb } from './storage/db.js';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from './storage/evidence-bundle-records.js';
import { readDataRootLayoutMarker } from './storage/fs-layout.js';
import {
  exportRecurringPortableHistory,
  readRecurringPortableHistory,
} from './storage/recurring-portable-history.js';
import {
  mapVaultUseRow,
  type VaultUseRow,
  vaultUseSelectSql,
} from './storage/vault-native-codecs.js';

const DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const RECURRING_HISTORY_FEATURE = 'workspace.recurring-history.v1';
const RECURRING_HISTORY_PATH = 'records/recurring-history.jsonl';
const CLOSURE_RECORD_PATHS = [
  'records/core-workspace-registry.jsonl',
  'records/core-workspace-memberships.jsonl',
  'records/core-workspace-invitations.jsonl',
  'records/core-audit-events.jsonl',
  'records/workspace-audit-events.jsonl',
  'records/permission-decisions.jsonl',
  'records/vault-use.jsonl',
  'records/usage-aggregates.jsonl',
  'records/evidence-manifests.jsonl',
  RECURRING_HISTORY_PATH,
] as const;

/** Durable record families whose legal holds block Workspace deletion. */
export const WORKSPACE_DELETION_LEGAL_HOLD_OWNERS = [
  'evidence-bundle',
  'workspace-quarantine-record',
] as const;
const ClosureInventoryEntrySchema = z
  .object({
    path: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    digest: DigestSchema,
  })
  .strict();

/** Strict manifest for one immutable pre-terminal Workspace deletion closure. */
export const WorkspaceDeletionClosureSchema = z
  .object({
    schemaVersion: z.literal(1),
    recordType: z.literal('workspace-deletion-closure'),
    id: z.string().min(1),
    ownerScope: z.literal('server'),
    lineage: z.object({ workspaceId: WorkspaceIdSchema, requestId: RequestIdSchema }),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    contentDigest: DigestSchema,
    redactionLevel: z.literal('restricted'),
    sensitivity: z.literal('internal'),
    requiredFeatures: z.array(z.string().min(1)),
    extensions: z.record(z.string(), z.unknown()),
    closureVersion: z.literal(1),
    sourceDeploymentId: DeploymentIdSchema,
    sourceWorkspaceId: WorkspaceIdSchema,
    deletionRequestId: RequestIdSchema,
    originalOwnerUserId: UserIdSchema,
    sourceRegistryRevision: z.number().int().positive(),
    closureId: z.string().min(1),
    cutoffTimestamp: TimestampSchema,
    cutoff: z.literal('pre-terminal-deletion'),
    recoveryBackupId: WorkspaceBackupIdSchema,
    recoveryBackupManifestDigest: DigestSchema,
    contentInventory: z.array(ClosureInventoryEntrySchema),
  })
  .strip()
  .superRefine((manifest, context) => {
    if (
      manifest.requiredFeatures.some((feature) => feature !== RECURRING_HISTORY_FEATURE) ||
      new Set(manifest.requiredFeatures).size !== manifest.requiredFeatures.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Unsupported Workspace deletion closure required feature.',
      });
    }
    if (
      manifest.id !== manifest.closureId ||
      manifest.sourceWorkspaceId !== manifest.lineage.workspaceId ||
      manifest.deletionRequestId !== manifest.lineage.requestId ||
      manifest.createdAt !== manifest.updatedAt ||
      manifest.createdAt !== manifest.cutoffTimestamp ||
      manifest.contentDigest !== digestText(JSON.stringify(manifest.contentInventory))
    ) {
      context.addIssue({ code: 'custom', message: 'Closure envelope fields are contradictory.' });
    }
  });

/** Strict manifest for one immutable pre-terminal Workspace deletion closure. */
export type WorkspaceDeletionClosure = z.infer<typeof WorkspaceDeletionClosureSchema>;

/** Verified closure manifest plus the digest of its exact file bytes. */
export type VerifiedWorkspaceDeletionClosure = WorkspaceDeletionClosure & {
  readonly manifestDigest: string;
};

/** Reads legal-hold quarantine record IDs directly from `workspace_quarantine_records` (RG-A3). */
function listLegalHoldQuarantineRecordIds(workspaceDb: WorkspaceDb, workspaceId: string): string[] {
  const hasTable =
    workspaceDb.sqlite
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_quarantine_records'`
      )
      .get() !== undefined;
  if (!hasTable) return [];
  const rows = workspaceDb.sqlite
    .prepare(
      `SELECT quarantine_record_id AS id, payload_json AS payloadJson
       FROM workspace_quarantine_records
       WHERE workspace_id = ?
       ORDER BY quarantine_record_id`
    )
    .all(workspaceId) as Array<{ readonly id: string; readonly payloadJson: string }>;
  const holdIds: string[] = [];
  for (const row of rows) {
    const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
    if (parsed.retentionClass === 'legal-hold') {
      holdIds.push(row.id);
    }
  }
  return holdIds;
}

/** Returns product-safe legal-hold record ids from every current durable owner (RG-A3). */
export function listWorkspaceDeletionHoldRecordIds(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): string[] {
  const evidenceIds = (
    workspaceDb.sqlite
      .prepare(
        `SELECT evidence_bundle_id
         FROM evidence_bundles
         WHERE workspace_id = ? AND retention_class = 'legal-hold'
         ORDER BY evidence_bundle_id`
      )
      .all(workspaceId) as Array<{ evidence_bundle_id: string }>
  ).map(({ evidence_bundle_id }) => evidence_bundle_id);
  const quarantineIds = listLegalHoldQuarantineRecordIds(workspaceDb, workspaceId);
  const recordIds: Record<(typeof WORKSPACE_DELETION_LEGAL_HOLD_OWNERS)[number], string[]> = {
    'evidence-bundle': evidenceIds,
    'workspace-quarantine-record': quarantineIds,
  };
  return [
    ...new Set(WORKSPACE_DELETION_LEGAL_HOLD_OWNERS.flatMap((owner) => recordIds[owner])),
  ].sort();
}

/** Prepares the Core audit fact committed with the selected terminal deletion. */
export function prepareWorkspaceDeletionTerminalAudit(input: {
  coreDb: CoreDb;
  workspaceId: string;
  requestId: string;
  actorId: string;
  revision: number;
  rootLockId?: string;
}): PreparedAuditEvent {
  const { actorId, revision, rootLockId, workspaceId, requestId } = input;
  return prepareAuditEvent({
    workspaceId,
    requestId,
    actor: rootLockId
      ? { id: 'openkit-operator', kind: 'system', responsibleUserId: null }
      : { id: actorId, kind: 'user' },
    category: 'command',
    action: 'workspace.delete',
    resource: `workspace:${workspaceId}`,
    resourceRevision: revision,
    outcome: 'succeeded',
    summary: rootLockId
      ? `Offline MOVE retired under root lock ${rootLockId} with a verified operational backup and retention closure.`
      : 'Workspace deleted with a verified operational backup and retention closure.',
  });
}

function assertSafeWorkspacePathSegment(value: string, label: string): void {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`${label} must be a single safe path segment.`);
  }
}

function readClosureWorkspaceRecords(workspaceSqlite: WorkspaceDb['sqlite'], workspaceId: string) {
  const storedEvidence = (
    workspaceSqlite
      .prepare(
        `SELECT
          schema_version,
          evidence_bundle_id,
          workspace_id,
          thread_id,
          goal_id,
          turn_id,
          launch_id,
          backend_type,
          source_kind,
          summary,
          raw_evidence_refs_json,
          redacted_evidence_refs_json,
          content_digests_json,
          retention_class,
          sensitivity_class,
          import_status,
          required_features_json,
          created_at
        FROM evidence_bundles
        WHERE workspace_id = ?
        ORDER BY created_at, evidence_bundle_id`
      )
      .all(workspaceId) as EvidenceBundleRow[]
  ).map((row) => evidenceBundleFromRow(row));
  const usageRows = workspaceSqlite
    .prepare('SELECT category, unit, quantity FROM usage_records WHERE workspace_id = ?')
    .all(workspaceId) as Array<{
    readonly category: string;
    readonly unit: string;
    readonly quantity: number;
  }>;
  const memberRows = workspaceSqlite
    .prepare(
      `SELECT workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
       FROM workspace_members
       WHERE workspace_id = ?
       ORDER BY user_id ASC`
    )
    .all(workspaceId);
  const invitationRows = workspaceSqlite
    .prepare(
      `SELECT invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
              status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
       FROM workspace_invitations
       WHERE workspace_id = ?
       ORDER BY invitation_id ASC`
    )
    .all(workspaceId);
  const permissionDecisions = (
    workspaceSqlite
      .prepare(
        `SELECT
          decision_id,
          schema_version,
          owner_scope,
          workspace_id,
          policy_engine_version,
          policy_snapshot_id,
          subject_summary_json,
          action,
          resource_summary_json,
          context_summary_json,
          result,
          reason_code,
          enforcement_point,
          mediation_json,
          required_approval_kind,
          approval_id,
          audit_event_id,
          created_at
        FROM permission_decisions
        WHERE owner_scope = 'workspace' AND workspace_id = ?
        ORDER BY created_at ASC, decision_id ASC`
      )
      .all(workspaceId) as Parameters<typeof readPermissionDecisionRowV1>[0][]
  ).map((row) => {
    const decision = readPermissionDecisionRowV1(row);
    if (decision.ownerScope !== 'workspace' || !decision.workspaceId) {
      throw new Error('Exported permission decision row must be workspace-scoped.');
    }
    return { ...decision, ownerScope: 'workspace' as const, workspaceId: decision.workspaceId };
  });
  const vaultUseRecords = (
    workspaceSqlite
      .prepare(
        `${vaultUseSelectSql()} WHERE owner_scope = 'workspace' AND workspace_id = ? ORDER BY used_at ASC, use_id ASC`
      )
      .all(workspaceId) as VaultUseRow[]
  ).map(mapVaultUseRow);
  const workspaceAuditEvents = workspaceSqlite
    .prepare(
      'SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY created_at, audit_event_id'
    )
    .all(workspaceId)
    .map(auditEventFromRow);
  return {
    storedEvidence,
    usageAggregates: aggregateUsageRows(usageRows),
    memberRows,
    invitationRows,
    permissionDecisions,
    vaultUseRecords,
    workspaceAuditEvents,
  };
}

/** Creates, seals, and verifies one immutable Workspace deletion closure. */
export function createWorkspaceDeletionClosure(input: {
  coreDb: CoreDb;
  dataRoot: string;
  repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  workspaceId: string;
  requestId: string;
  originalOwnerUserId: string;
  sourceRegistryRevision: number;
  closureId: string;
  cutoffTimestamp: string;
  recoveryBackupId: string;
  recoveryBackupManifestDigest: string;
}): VerifiedWorkspaceDeletionClosure {
  const workspaceDb = input.repositoryWorkspaceDb(input.workspaceId);
  const coreTx: StorageReadTx = {
    get: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      input.coreDb.sqlite.prepare(sql).get(...params) as TRow | undefined,
    all: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      input.coreDb.sqlite.prepare(sql).all(...params) as TRow[],
  };
  try {
    return createWorkspaceDeletionClosureOffMain({
      coreTx,
      workspaceSqlite: workspaceDb.sqlite,
      dataRoot: input.dataRoot,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      originalOwnerUserId: input.originalOwnerUserId,
      sourceRegistryRevision: input.sourceRegistryRevision,
      closureId: input.closureId,
      cutoffTimestamp: input.cutoffTimestamp,
      recoveryBackupId: input.recoveryBackupId,
      recoveryBackupManifestDigest: input.recoveryBackupManifestDigest,
    });
  } finally {
    workspaceDb.sqlite.close();
  }
}

/**
 * Creates, seals, and verifies one immutable Workspace deletion closure off-Main inside the
 * storage worker using Core's read transaction and a strictly read-only Workspace generation handle.
 */
export function createWorkspaceDeletionClosureOffMain(input: {
  readonly coreTx: StorageReadTx;
  readonly workspaceSqlite: WorkspaceDb['sqlite'];
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly originalOwnerUserId: string;
  readonly sourceRegistryRevision: number;
  readonly closureId: string;
  readonly cutoffTimestamp: string;
  readonly recoveryBackupId: string;
  readonly recoveryBackupManifestDigest: string;
}): VerifiedWorkspaceDeletionClosure {
  const expectedDeploymentId = readDataRootLayoutMarker(input.dataRoot).deploymentId;
  const closureRoot = workspaceDeletionClosureRoot(
    input.dataRoot,
    input.workspaceId,
    input.closureId
  );
  // Refuse collisions BEFORE creating or deleting anything; never remove a pre-existing closure.
  if (lstatSync(closureRoot, { throwIfNoEntry: false })) {
    throw new Error(`Workspace deletion closure already exists: ${input.closureId}`);
  }
  const exportsRoot = join(input.dataRoot, 'server', 'exports');
  const closuresRoot = join(exportsRoot, 'workspace-closures');
  const workspaceClosuresRoot = join(closuresRoot, input.workspaceId);
  const stagingRoot = join(closuresRoot, '.staging');
  const workspaceStagingRoot = join(stagingRoot, input.workspaceId);
  const createdAncestors: string[] = [];
  for (const dir of [
    exportsRoot,
    closuresRoot,
    workspaceClosuresRoot,
    stagingRoot,
    workspaceStagingRoot,
  ]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      mkdirPrivate(dir);
      createdAncestors.push(dir);
    } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Workspace deletion closure parent is not a canonical directory: ${dir}`);
    } else {
      assertCanonicalDirectory(dir);
    }
  }
  const stageRoot = join(workspaceStagingRoot, `${input.closureId}-${randomUUID()}`);
  const workspaceRoot = join(input.dataRoot, 'workspaces', input.workspaceId);
  const recordsRoot = join(stageRoot, 'records');
  let published = false;

  try {
    mkdirSync(stageRoot, { mode: 0o700 });
    mkdirPrivate(recordsRoot);
    const {
      storedEvidence,
      usageAggregates,
      memberRows,
      invitationRows,
      permissionDecisions,
      vaultUseRecords,
      workspaceAuditEvents,
    } = readClosureWorkspaceRecords(input.workspaceSqlite, input.workspaceId);
    const records = new Map<string, readonly unknown[]>([
      [
        'records/core-workspace-registry.jsonl',
        input.coreTx.all(
          'SELECT * FROM workspace_registry WHERE workspace_id = ? ORDER BY workspace_id',
          input.workspaceId
        ),
      ],
      ['records/core-workspace-memberships.jsonl', memberRows],
      ['records/core-workspace-invitations.jsonl', invitationRows],
      [
        'records/core-audit-events.jsonl',
        input.coreTx
          .all(
            'SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY created_at, audit_event_id',
            input.workspaceId
          )
          .map(auditEventFromRow),
      ],
      ['records/workspace-audit-events.jsonl', workspaceAuditEvents],
      ['records/permission-decisions.jsonl', permissionDecisions],
      ['records/vault-use.jsonl', vaultUseRecords],
      ['records/usage-aggregates.jsonl', usageAggregates],
      ['records/evidence-manifests.jsonl', storedEvidence],
    ]);
    for (const [path, rows] of records) {
      writePrivateText(join(stageRoot, path), jsonLines(rows));
    }
    const copiedEvidenceDirs: string[] = [];
    for (const bundle of storedEvidence) {
      if (bundle.retentionClass !== 'restricted-raw' || bundle.importStatus === 'expired') {
        continue;
      }
      const destEvidenceDir = join(stageRoot, 'evidence', bundle.id);
      copyRetainedEvidence(join(workspaceRoot, 'evidence', 'backend', bundle.id), destEvidenceDir);
      copiedEvidenceDirs.push(destEvidenceDir);
    }
    const recurringHistory = JSON.stringify(
      exportRecurringPortableHistory(input.workspaceSqlite, input.workspaceId)
    );
    writePrivateText(join(stageRoot, RECURRING_HISTORY_PATH), `${recurringHistory.trimEnd()}\n`);
    const contentInventory = listRegularFiles(stageRoot)
      .map((path) => inventoryEntry(stageRoot, path))
      .sort((left, right) => compareCodeUnits(left.path, right.path));
    const manifest = WorkspaceDeletionClosureSchema.parse({
      schemaVersion: 1,
      recordType: 'workspace-deletion-closure',
      id: input.closureId,
      ownerScope: 'server',
      lineage: { workspaceId: input.workspaceId, requestId: input.requestId },
      createdAt: input.cutoffTimestamp,
      updatedAt: input.cutoffTimestamp,
      contentDigest: digestText(JSON.stringify(contentInventory)),
      redactionLevel: 'restricted',
      sensitivity: 'internal',
      requiredFeatures: [RECURRING_HISTORY_FEATURE],
      extensions: {},
      closureVersion: 1,
      sourceDeploymentId: expectedDeploymentId,
      sourceWorkspaceId: input.workspaceId,
      deletionRequestId: input.requestId,
      originalOwnerUserId: input.originalOwnerUserId,
      sourceRegistryRevision: input.sourceRegistryRevision,
      closureId: input.closureId,
      cutoffTimestamp: input.cutoffTimestamp,
      cutoff: 'pre-terminal-deletion',
      recoveryBackupId: input.recoveryBackupId,
      recoveryBackupManifestDigest: input.recoveryBackupManifestDigest,
      contentInventory,
    });
    writePrivateText(
      join(stageRoot, 'workspace-closure.json'),
      `${JSON.stringify(manifest, null, 2)}\n`
    );
    // Sync staged closure tree bottom-up and verify before exclusive publication rename.
    fsyncDirectory(recordsRoot);
    if (copiedEvidenceDirs.length > 0) {
      for (const dir of copiedEvidenceDirs) fsyncDirectory(dir);
      fsyncDirectory(join(stageRoot, 'evidence'));
    }
    fsyncDirectory(stageRoot);
    verifyWorkspaceDeletionClosure({
      closureRoot: stageRoot,
      expectedDeploymentId,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      originalOwnerUserId: input.originalOwnerUserId,
      sourceRegistryRevision: input.sourceRegistryRevision,
      closureId: input.closureId,
      recoveryBackupId: input.recoveryBackupId,
      recoveryBackupManifestDigest: input.recoveryBackupManifestDigest,
    });
    if (lstatSync(closureRoot, { throwIfNoEntry: false })) {
      throw new Error(`Workspace deletion closure collision at publication: ${input.closureId}`);
    }
    renameSync(stageRoot, closureRoot);
    published = true;
    fsyncDirectory(workspaceClosuresRoot);
    for (const dir of [...createdAncestors].reverse()) {
      fsyncDirectory(dirname(dir));
    }
    return verifyWorkspaceDeletionClosure({
      closureRoot,
      expectedDeploymentId,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      originalOwnerUserId: input.originalOwnerUserId,
      sourceRegistryRevision: input.sourceRegistryRevision,
      closureId: input.closureId,
      recoveryBackupId: input.recoveryBackupId,
      recoveryBackupManifestDigest: input.recoveryBackupManifestDigest,
    });
  } catch (error) {
    if (!published) {
      rmSync(stageRoot, { force: true, recursive: true });
    }
    throw error;
  }
}

/** Verifies one exact immutable Workspace deletion closure without repairing it. */
export function verifyWorkspaceDeletionClosure(input: {
  closureRoot: string;
  expectedDeploymentId?: string | undefined;
  workspaceId: string;
  requestId: string;
  originalOwnerUserId: string;
  sourceRegistryRevision: number;
  closureId: string;
  recoveryBackupId: string;
  recoveryBackupManifestDigest: string;
}): VerifiedWorkspaceDeletionClosure {
  assertCanonicalDirectory(input.closureRoot);
  const manifestPath = join(input.closureRoot, 'workspace-closure.json');
  const stat = lstatSync(manifestPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Workspace deletion closure manifest is not a regular file.');
  }
  const manifestText = readFileSync(manifestPath, 'utf8');
  const manifest = WorkspaceDeletionClosureSchema.parse(JSON.parse(manifestText));
  if (
    (input.expectedDeploymentId !== undefined &&
      manifest.sourceDeploymentId !== input.expectedDeploymentId) ||
    manifest.sourceWorkspaceId !== input.workspaceId ||
    manifest.deletionRequestId !== input.requestId ||
    manifest.originalOwnerUserId !== input.originalOwnerUserId ||
    manifest.sourceRegistryRevision !== input.sourceRegistryRevision ||
    manifest.closureId !== input.closureId ||
    manifest.recoveryBackupId !== input.recoveryBackupId ||
    manifest.recoveryBackupManifestDigest !== input.recoveryBackupManifestDigest
  ) {
    throw new Error('Workspace deletion closure identity is contradictory.');
  }
  const actual = listRegularFiles(input.closureRoot)
    .filter((path) => path !== manifestPath)
    .map((path) => inventoryEntry(input.closureRoot, path))
    .sort((left, right) => compareCodeUnits(left.path, right.path));
  if (JSON.stringify(actual) !== JSON.stringify(manifest.contentInventory)) {
    throw new Error('Workspace deletion closure inventory verification failed.');
  }
  const evidenceManifestText = readFileSync(
    join(input.closureRoot, 'records', 'evidence-manifests.jsonl'),
    'utf8'
  );
  const retainedEvidenceIds = new Set(
    (evidenceManifestText === ''
      ? []
      : evidenceManifestText
          .trimEnd()
          .split('\n')
          .map((line) => EvidenceBundleRecordSchema.parse(JSON.parse(line)))
    )
      .filter(
        (bundle) => bundle.retentionClass === 'restricted-raw' && bundle.importStatus !== 'expired'
      )
      .map((bundle) => bundle.id)
  );
  assertClosureShape(input.closureRoot, retainedEvidenceIds);
  const text = readFileSync(join(input.closureRoot, RECURRING_HISTORY_PATH), 'utf8');
  const history = readRecurringPortableHistory(JSON.parse(text));
  if (history.schedules.some((s) => s.workspaceId !== input.workspaceId))
    throw new Error('Recurring closure Workspace mismatch.');
  return { ...manifest, manifestDigest: digestText(manifestText) };
}

/** Returns the exact server-owned closure root for later recovery verification. */
export function existingWorkspaceDeletionClosureRoot(
  dataRoot: string,
  workspaceId: string,
  closureId: string
): string {
  const root = workspaceDeletionClosureRoot(dataRoot, workspaceId, closureId);
  assertCanonicalDirectory(root);
  return root;
}

export function workspaceDeletionClosureRoot(
  dataRoot: string,
  workspaceId: string,
  closureId: string
): string {
  assertSafeWorkspacePathSegment(workspaceId, 'Workspace id');
  assertSafeWorkspacePathSegment(closureId, 'Closure id');
  return join(dataRoot, 'server', 'exports', 'workspace-closures', workspaceId, closureId);
}

function aggregateUsageRows(
  records: readonly {
    readonly category: string;
    readonly unit: string;
    readonly quantity: number;
  }[]
): unknown[] {
  const aggregates = new Map<string, { category: string; unit: string; quantity: number }>();
  for (const record of records) {
    const key = `${record.category}\u0000${record.unit}`;
    const aggregate = aggregates.get(key) ?? {
      category: record.category,
      unit: record.unit,
      quantity: 0,
    };
    aggregate.quantity += record.quantity;
    aggregates.set(key, aggregate);
  }
  return [...aggregates.values()].sort((left, right) =>
    compareCodeUnits(`${left.category}:${left.unit}`, `${right.category}:${right.unit}`)
  );
}

function jsonLines(rows: readonly unknown[]): string {
  return rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function inventoryEntry(root: string, path: string) {
  const bytes = readFileSync(path);
  return {
    path: relative(root, path).split(sep).join('/'),
    bytes: bytes.length,
    digest: digestText(bytes),
  };
}

function listRegularFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      throw new Error('Workspace deletion closure cannot contain symbolic links.');
    }
    if (stat.isDirectory()) {
      files.push(...listRegularFiles(path));
    } else if (stat.isFile()) {
      files.push(path);
    } else {
      throw new Error('Workspace deletion closure contains an unsupported filesystem entry.');
    }
  }
  return files;
}

function assertClosureShape(root: string, retainedEvidenceIds: ReadonlySet<string>): void {
  const rootNames = new Set(readdirSync(root).sort());
  const expectedRootNames = new Set([
    'records',
    'workspace-closure.json',
    ...(retainedEvidenceIds.size > 0 ? ['evidence'] : []),
  ]);
  if (
    rootNames.size !== expectedRootNames.size ||
    [...rootNames].some((name) => !expectedRootNames.has(name))
  ) {
    throw new Error('Workspace deletion closure has an unexpected root shape.');
  }
  const recordsRoot = join(root, 'records');
  assertCanonicalDirectory(recordsRoot);
  const recordNames = new Set(readdirSync(recordsRoot).map((name) => `records/${name}`));
  if (
    recordNames.size !== CLOSURE_RECORD_PATHS.length ||
    CLOSURE_RECORD_PATHS.some((path) => !recordNames.has(path))
  ) {
    throw new Error('Workspace deletion closure record set is incomplete or extended.');
  }
  for (const path of CLOSURE_RECORD_PATHS) {
    const stat = lstatSync(join(root, path));
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Workspace deletion closure records must be regular files.');
    }
  }
  if (retainedEvidenceIds.size === 0) {
    return;
  }
  const evidenceRoot = join(root, 'evidence');
  assertCanonicalDirectory(evidenceRoot);
  const evidenceNames = new Set(readdirSync(evidenceRoot));
  if (
    evidenceNames.size !== retainedEvidenceIds.size ||
    [...evidenceNames].some((name) => !retainedEvidenceIds.has(name))
  ) {
    throw new Error('Workspace deletion closure evidence does not match its manifests.');
  }
  for (const evidenceId of retainedEvidenceIds) {
    assertSafeWorkspacePathSegment(evidenceId, 'Evidence bundle id');
    assertCanonicalDirectory(join(evidenceRoot, evidenceId));
  }
}

function digestText(value: string | Buffer): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}
