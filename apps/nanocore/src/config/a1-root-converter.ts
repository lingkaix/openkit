import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  AGENT_CONNECTORS_FEATURE,
  AgentConfigV2Schema,
  type BootV1,
  digestOpenKitTree,
  formatSubscriptionInstanceId,
  GatewayConfigV1Schema,
  InternalRolesConfigV1WriteSchema,
  LocalAiBackendConfigV1Schema,
  ModelCatalogConfigV1Schema,
  ModelPresetsConfigV1Schema,
  ProviderConfigV2Schema,
  ProviderSubscriptionAccountSlotIdSchema,
  ServerRuntimeConfigV1Schema,
  SubscriptionProviderIdSchema,
  UserPreferencesConfigV1Schema,
  WorkspaceConfigSchema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import {
  readRetainedV1,
  TimestampSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { LIGHT_APP_KERNEL_FORMAT_VERSION } from '@openkit/protocol/retained';
import { z } from 'zod';
import { readResourceCatalogAt, verifySkillSnapshotAt } from '../catalog/resource-catalog.js';
import {
  convertLegacyCatalogDocumentToSupplyV2,
  ensureSupplyCatalogSchema,
  importLegacySkillCandidateInTx,
  importLegacySkillPayloadStateInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import { verifyLegacyCatalogPublicationMarkersInTx } from '../catalog/supply-publication-proof.js';
import {
  type ConvertLightAppSqliteForA1Fn,
  type ConvertLightAppSqliteInput,
  type ConvertLightAppSqliteResult,
  convertLightAppSqliteForA1,
} from '../generative-kernel/app-database.js';
import {
  openAppDbReadOnly,
  readVerifiedAppDefinition,
  readVerifiedAppDefinitionSchema,
} from '../generative-kernel/app-db.js';
import {
  METADATA_SQL,
  type RawAppMetadataRow,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import {
  assertSnapshotRelations,
  MAX_RESTORE_BYTES,
  readLightAppSnapshots,
  StoredLightAppSnapshotV1Schema,
  snapshotFile,
} from '../generative-kernel/snapshots.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import {
  ProviderSubscriptionAccountRecordError,
  readProviderSubscriptionAccountRecordFromDisk,
} from '../llm/provider-subscription-account-record.js';
import {
  ensureProviderSubscriptionAccountsSchema,
  resolveActiveSubscriptionVaultBindingInTx,
  upsertSubscriptionAccountObservationInTx,
} from '../llm/provider-subscription-sql.js';
import { OperationError } from '../operation-error-core.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { coreDbPath, serverStoragePath, userDbPath } from '../storage/fs-layout.js';
import { LIGHT_APP_DB_BASENAME, snapshotSqliteToPortableCopy } from '../storage/migrate.js';
import { readWorkspaceIdentityInTx } from '../storage/workspace-identity-read.js';
import { setControlWorkspaceNameForConversionInTx } from '../storage-operations/workspace.js';
import { getChannelRefusalShutdownFence } from '../workspace/channel-refusal.js';
import { bootConfigPath, loadBootConfig } from './boot-config.js';
import {
  agentKindDescriptor,
  gatewayKindDescriptor,
  internalRolesKindDescriptor,
  localAiKindDescriptor,
  modelCatalogKindDescriptor,
  modelPresetsKindDescriptor,
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
  subscriptionKindDescriptor,
  userPreferencesKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from './config-kind-descriptors.js';
import {
  type ConfigSqlHandle,
  deriveConfigInitialRevisionId,
  parseStrictConfigJsonc,
} from './config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  readConfigHeadIdInTx,
  readConfigHeadInTx,
} from './config-spine-sql.js';

/** Required baseline layout marker proving an admitted v0.2.0 a1 Data Root (not pre-baseline). */
export const ADMITTED_A1_LAYOUT_VERSION = 1;

/**
 * Prior-format Light App snapshot metadata schema (identical to `StoredLightAppSnapshotV1Schema`
 * except `kernelFormatVersion` accepts any positive integer from an earlier format before reseal).
 */
const PriorLightAppSnapshotV1Schema = z.object({
  snapshotId: z.string().uuid(),
  createdAt: TimestampSchema,
  reason: z.enum(['definition-migration', 'kernel-format-migration']),
  appRevision: z.number().int().positive(),
  schemaRevision: z.number().int().positive(),
  definitionVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  kernelFormatVersion: z.number().int().positive(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** Retained Light App snapshot metadata matching `StoredLightAppSnapshotV1Schema` (A-GEN-20/21). */
export type RetainedLightAppSnapshotMetadata = z.output<typeof PriorLightAppSnapshotV1Schema>;

/** Re-exported S3-owned stopped Light App SQLite conversion contract (frozen at `0d12a07f2ddd`). */
export type {
  ConvertLightAppSqliteForA1Fn,
  ConvertLightAppSqliteInput,
  ConvertLightAppSqliteResult,
};

/** Conversion evidence binding an original Light App snapshot digest to its resealed counterpart. */
export interface ResealedLightAppSnapshotProof {
  readonly workspaceId: string;
  readonly appId: string;
  readonly snapshotId: string;
  readonly oldSqliteSha256: string;
  readonly newSqliteSha256: string;
  readonly definitionVersion: string;
  readonly oldKernelFormatVersion: number;
  readonly newKernelFormatVersion: number;
  readonly automaticPreChange: boolean;
}

/** Conversion evidence for one populated Light App (live DB + automatic pre-change snapshot). */
export interface ConvertedLightAppProof {
  readonly workspaceId: string;
  readonly appId: string;
  readonly automaticPreChangeSnapshotId: string;
  readonly oldLiveDigest: string;
  readonly newLiveDigest: string;
  readonly definitionVersion: string;
  readonly oldKernelFormatVersion: number;
  readonly newKernelFormatVersion: number;
  readonly resealedSnapshotCount: number;
}

/** Non-secret boot field summary surfaced for the operator to provision `config/boot.jsonc`. */
export interface ExtractedBootFieldsSummary {
  readonly mode?: 'local' | 'server' | undefined;
  readonly serverBind?:
    | { readonly host?: string | undefined; readonly port?: number | undefined }
    | undefined;
  readonly vaultKeyFilePath?: string | undefined;
  readonly nanohostPresent: boolean;
  readonly retiredDiscordPresent: boolean;
}

/**
 * Transactional SQLite runner supplied by the stopped-root storage owner (`storage/boot-preparation`
 * or offline converter entry) so `a1-root-converter` never opens database handles on Main.
 */
export interface StoppedRootSqlRunner {
  runInTransaction<T>(dbPath: string, fn: (tx: ConfigSqlHandle) => T): T;
  resolveWorkspaceDbPath(dataRoot: string, workspaceId: string): string;
}

/** Input contract for the isolated stopped one-time a1 Data Root converter (S2 §5.4). */
export interface ConvertA1DataRootOptions {
  /** Frozen source Data Root (must already be on the admitted v0.2.0 baseline, Core stopped). */
  readonly sourceRoot: string;
  /** Verified synchronized private recovery copy (must be distinct from source and candidate). */
  readonly recoveryCopyRoot: string;
  /** Private staging candidate directory built from the frozen source. */
  readonly candidateRoot: string;
  /** Stopped-root transactional SQL runner owned by the storage layer. */
  readonly sqlRunner: StoppedRootSqlRunner;
  /** Operator-provisioned boot document checked (never written by Core) on the candidate. */
  readonly operatorBootConfig?: BootV1 | undefined;
  /** Audited conversion request identity and timestamp. */
  readonly conversionAuditEventId: string;
  readonly convertedAt: string;
  /** Target kernel format version for resealed Light Apps (defaults to current `LIGHT_APP_KERNEL_FORMAT_VERSION`). */
  readonly targetAppKernelFormatVersion?: number | undefined;
  /**
   * Light App owner conversion hook (`S3` `convertLightAppSqliteForA1`).
   * Defaults to S3's concrete `convertLightAppSqliteForA1`; pass `null` only to test fail-closed
   * refusal when no App converter is supplied for populated Light Apps.
   */
  readonly convertLightAppSqlite?: ConvertLightAppSqliteForA1Fn | null | undefined;
  /**
   * Optional override for automatic pre-change snapshot publishing; defaults to the real
   * production `publishPreChangeLightAppSnapshot` (which always runs for every populated App).
   */
  readonly publishPreChangeAppSnapshot?: typeof publishPreChangeLightAppSnapshot | undefined;
  /**
   * Optional override for post-conversion rollback verification; defaults to the real production
   * `verifyConvertedLightAppSnapshotWithRollbackReader` (which always runs for every resealed
   * snapshot and live App database).
   */
  readonly verifyConvertedSnapshotRollback?:
    | typeof verifyConvertedLightAppSnapshotWithRollbackReader
    | undefined;
}

/** Complete summary of one stopped a1 Data Root conversion run in private staging. */
export interface A1ConversionResult {
  readonly deploymentId: string;
  readonly extractedBoot: ExtractedBootFieldsSummary;
  readonly convertedServerKinds: readonly string[];
  readonly convertedWorkspaceIds: readonly string[];
  readonly convertedUserIds: readonly string[];
  readonly convertedLightApps: readonly ConvertedLightAppProof[];
  readonly resealedAppSnapshots: readonly ResealedLightAppSnapshotProof[];
  readonly retiredObsoleteFiles: readonly string[];
  readonly warnings: readonly string[];
}

function readJsoncFileStrict(filePath: string): Record<string, unknown> {
  return parseStrictConfigJsonc(readFileSync(filePath, 'utf8'), undefined, filePath);
}

/**
 * Verifies the frozen source Data Root is stopped, on the admitted v0.2.0 baseline, has no
 * live-only Channel refusal hold, and has a distinct verified recovery copy (S2 §5.4 step 1).
 */
export function verifyFrozenA1Source(options: {
  readonly sourceRoot: string;
  readonly recoveryCopyRoot: string;
  readonly candidateRoot: string;
}): { readonly deploymentId: string } {
  if (
    options.sourceRoot === options.recoveryCopyRoot ||
    options.sourceRoot === options.candidateRoot ||
    options.recoveryCopyRoot === options.candidateRoot
  ) {
    throw new OperationError(
      'invalid_request',
      'sourceRoot, recoveryCopyRoot, and candidateRoot must be three distinct directories.',
      400
    );
  }

  // Step 1a: live-only Channel refusal holds cutover until durably established in W.
  const liveFence = getChannelRefusalShutdownFence(options.sourceRoot);
  const liveOnly = liveFence.listLiveOnlyRefusals();
  if (liveOnly.length > 0) {
    throw new OperationError(
      'live_channel_refusal_hold',
      `Cutover held: live-only Channel refusal blocks exist without durable W proof for: ${liveOnly.join(', ')}.`,
      409
    );
  }

  // Step 1b: refuse live lock (Core must be stopped).
  const lockPath = join(options.sourceRoot, 'server', 'runtime', 'nanocore.lock');
  if (existsSync(lockPath)) {
    throw new OperationError(
      'data_root_locked',
      'Refusing a1 conversion: live server/runtime/nanocore.lock is present (stop Core first).',
      409
    );
  }

  // Step 1c: prove admitted v0.2.0 baseline (refuse pre-baseline / unknown roots unchanged).
  const layoutPath = join(options.sourceRoot, 'server', 'layout.json');
  if (!existsSync(layoutPath)) {
    throw new OperationError(
      'pre_baseline_root_refused',
      'Refusing conversion: missing server/layout.json (not an admitted v0.2.0 baseline root).',
      409
    );
  }
  const layout = JSON.parse(readFileSync(layoutPath, 'utf8')) as Record<string, unknown>;
  if (
    layout.layoutVersion !== ADMITTED_A1_LAYOUT_VERSION ||
    typeof layout.deploymentId !== 'string' ||
    layout.deploymentId.length === 0
  ) {
    throw new OperationError(
      'pre_baseline_root_refused',
      'Refusing conversion: server/layout.json does not prove an admitted v0.2.0 baseline.',
      409
    );
  }

  // Step 1d: verify private recovery copy exists and holds matching layout identity.
  const recoveryLayoutPath = join(options.recoveryCopyRoot, 'server', 'layout.json');
  if (!existsSync(recoveryLayoutPath)) {
    throw new OperationError(
      'missing_recovery_copy',
      'Refusing conversion: verified private recovery copy with server/layout.json is required before mutating anything.',
      409
    );
  }
  const recoveryLayout = JSON.parse(readFileSync(recoveryLayoutPath, 'utf8')) as Record<
    string,
    unknown
  >;
  if (recoveryLayout.deploymentId !== layout.deploymentId) {
    throw new OperationError(
      'recovery_copy_mismatch',
      'Refusing conversion: recovery copy deploymentId does not match the frozen source root.',
      409
    );
  }

  return { deploymentId: layout.deploymentId };
}

/** Core pre-change `app_metadata` identity columns common to both pre-0004 and post-0004 DBs. */
interface PriorAppMetadataRow {
  readonly appId: string;
  readonly workspaceId: string;
  readonly appRevision: number;
  readonly schemaRevision: number;
  readonly schemaDigest: string;
  readonly lifecycle: string;
  readonly kernelFormatVersion: number;
  readonly title?: string | undefined;
  readonly purpose?: string | undefined;
  readonly schemaJson?: string | undefined;
}

/** Verifies a pre-change Light App database read-only (supporting both pre-0004 and already-0004 schemas). */
function inspectPriorLightAppDb(
  dbPath: string,
  appRoot: string,
  workspaceId: string,
  appId: string
): { readonly metadata: PriorAppMetadataRow; readonly definitionJson: string } {
  const db = openAppDbReadOnly(dbPath);
  try {
    assertSnapshotRelations(db);
    const columns = new Set(
      (db.pragma('table_info(app_metadata)') as Array<{ readonly name: string }>).map(
        (col) => col.name
      )
    );
    const hasLegacySchemaJson = columns.has('schema_json');
    const selectSql = hasLegacySchemaJson
      ? `SELECT app_id AS appId, workspace_id AS workspaceId, title, purpose,
                app_revision AS appRevision, schema_revision AS schemaRevision,
                schema_digest AS schemaDigest, schema_json AS schemaJson,
                lifecycle, kernel_format_version AS kernelFormatVersion
         FROM app_metadata`
      : `SELECT app_id AS appId, workspace_id AS workspaceId,
                app_revision AS appRevision, schema_revision AS schemaRevision,
                schema_digest AS schemaDigest,
                lifecycle, kernel_format_version AS kernelFormatVersion
         FROM app_metadata`;
    const rows = db.prepare<[], PriorAppMetadataRow>(selectSql).all();
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.appId !== appId ||
      row.workspaceId !== workspaceId ||
      !Number.isSafeInteger(row.kernelFormatVersion) ||
      row.kernelFormatVersion < 1 ||
      !Number.isSafeInteger(row.appRevision) ||
      row.appRevision < 1 ||
      !Number.isSafeInteger(row.schemaRevision) ||
      row.schemaRevision < 1 ||
      !['active', 'retired'].includes(row.lifecycle) ||
      (hasLegacySchemaJson &&
        (typeof row.schemaJson !== 'string' ||
          row.schemaDigest !== `sha256:${sha256Hex(row.schemaJson)}`))
    ) {
      throw new OperationError(
        'damaged_app_source',
        `Light App "${appId}" in Workspace "${workspaceId}" failed pre-change metadata verification.`,
        409
      );
    }
    const defBytes = readVerifiedAppDefinition(appRoot, row.schemaDigest);
    const schema = readVerifiedAppDefinitionSchema(appRoot, row.schemaDigest);
    if (
      schema.appId !== appId ||
      schema.schemaRevision !== row.schemaRevision ||
      (hasLegacySchemaJson && (schema.title !== row.title || schema.purpose !== row.purpose))
    ) {
      throw new OperationError(
        'damaged_app_definition',
        `Light App "${appId}" definition does not match its stored app_metadata.`,
        409
      );
    }
    return { metadata: row, definitionJson: defBytes.toString('utf8') };
  } finally {
    db.close();
  }
}

function readPriorSnapshotMetadataFile(
  metaPath: string,
  expectedSnapshotId: string
): RetainedLightAppSnapshotMetadata {
  const parsed = readRetainedV1(JSON.parse(readFileSync(metaPath, 'utf8')), (value) =>
    PriorLightAppSnapshotV1Schema.parse(value)
  );
  if (parsed.snapshotId !== expectedSnapshotId) {
    throw new OperationError(
      'damaged_app_snapshot',
      `Light App snapshot "${expectedSnapshotId}" metadata identity mismatch.`,
      409
    );
  }
  return parsed;
}

/**
 * Production stopped-root pre-change automatic snapshot publisher (S2 §5.4, A-GEN-20/21).
 *
 * Inspects the frozen source live App database read-only, creates a WAL-free portable copy via
 * `snapshotSqliteToPortableCopy`, verifies metadata and definition bytes, and protects the
 * automatic `kernel-format-migration` snapshot byte-exact under `recoveryOriginalsAppDir` without
 * mutating `sourceAppDir`. Idempotent on resume: reuses an existing verified pre-change snapshot
 * matching the live database's digest and revision instead of duplicating it.
 */
export function publishPreChangeLightAppSnapshot(args: {
  readonly workspaceId: string;
  readonly appId: string;
  readonly sourceAppDir: string;
  readonly recoveryOriginalsAppDir: string;
  readonly createdAt: string;
}): {
  readonly metadata: RetainedLightAppSnapshotMetadata;
  readonly snapshotSqlitePath: string;
  readonly liveDigest: string;
  readonly definitionJson: string;
} {
  const sourceLiveDbPath = join(args.sourceAppDir, LIGHT_APP_DB_BASENAME);
  if (!existsSync(sourceLiveDbPath)) {
    throw new OperationError(
      'damaged_app_source',
      `Populated Light App "${args.appId}" is missing its live database file.`,
      409
    );
  }

  const recoverySnapshotsDir = join(args.recoveryOriginalsAppDir, 'snapshots');
  const recoveryDefinitionsDir = join(args.recoveryOriginalsAppDir, 'definitions');
  mkdirSync(recoverySnapshotsDir, { recursive: true });
  mkdirSync(recoveryDefinitionsDir, { recursive: true });

  // Copy frozen source DB (plus any existing WAL/SHM sidecars) into private recovery temp staging
  // so SQLite NEVER opens a handle or creates -shm/-wal files inside the frozen source directory!
  const tempSnapshotId = randomUUID();
  const stagedSrcCopyPath = join(recoverySnapshotsDir, `.${tempSnapshotId}.src.tmp`);
  const stagedCopyPath = join(recoverySnapshotsDir, `.${tempSnapshotId}.prechange.tmp`);
  try {
    copyFileSync(sourceLiveDbPath, stagedSrcCopyPath);
    for (const suffix of ['-wal', '-shm'] as const) {
      if (existsSync(`${sourceLiveDbPath}${suffix}`)) {
        copyFileSync(`${sourceLiveDbPath}${suffix}`, `${stagedSrcCopyPath}${suffix}`);
      }
    }
    snapshotSqliteToPortableCopy(stagedSrcCopyPath, stagedCopyPath);
    const { metadata: liveMeta, definitionJson } = inspectPriorLightAppDb(
      stagedCopyPath,
      args.sourceAppDir,
      args.workspaceId,
      args.appId
    );

    // Protect the verified live definition byte-exact in recovery originals.
    const defHex = liveMeta.schemaDigest.slice('sha256:'.length);
    const srcDefPath = join(args.sourceAppDir, 'definitions', `${defHex}.json`);
    const recDefPath = join(recoveryDefinitionsDir, `${defHex}.json`);
    if (!existsSync(recDefPath)) {
      copyFileSync(srcDefPath, recDefPath);
    }

    const bytes = readFileSync(stagedCopyPath);
    if (bytes.byteLength > MAX_RESTORE_BYTES) {
      throw new OperationError(
        'limit_exceeded',
        `Light App "${args.appId}" exceeds maximum snapshot restore size (${MAX_RESTORE_BYTES} bytes).`,
        409
      );
    }
    const liveDigest = `sha256:${sha256Hex(bytes)}`;

    // Protect original live DB portable copy in recovery originals if not already present.
    const recoveryLiveCopyPath = join(args.recoveryOriginalsAppDir, LIGHT_APP_DB_BASENAME);
    if (!existsSync(recoveryLiveCopyPath)) {
      writeFileAtomic(recoveryLiveCopyPath, bytes);
    }

    // Resume idempotence: reuse an already-protected kernel-format-migration snapshot matching this exact live state.
    for (const existingName of readdirSync(recoverySnapshotsDir)
      .filter((name) => /^[a-f0-9-]{36}\.json$/.test(name))
      .sort()) {
      const existingId = existingName.slice(0, -'.json'.length);
      const existingDbPath = join(recoverySnapshotsDir, snapshotFile(existingId));
      if (!existsSync(existingDbPath)) continue;
      const existingMeta = readPriorSnapshotMetadataFile(
        join(recoverySnapshotsDir, existingName),
        existingId
      );
      if (
        existingMeta.reason === 'kernel-format-migration' &&
        existingMeta.appRevision === liveMeta.appRevision &&
        existingMeta.schemaRevision === liveMeta.schemaRevision &&
        existingMeta.definitionVersion === liveMeta.schemaDigest &&
        existingMeta.kernelFormatVersion === liveMeta.kernelFormatVersion &&
        existingMeta.digest === liveDigest
      ) {
        const existingBytes = readFileSync(existingDbPath);
        if (`sha256:${sha256Hex(existingBytes)}` === liveDigest) {
          return {
            metadata: existingMeta,
            snapshotSqlitePath: existingDbPath,
            liveDigest,
            definitionJson,
          };
        }
      }
    }

    const metadata = PriorLightAppSnapshotV1Schema.parse({
      snapshotId: tempSnapshotId,
      createdAt: args.createdAt,
      reason: 'kernel-format-migration',
      appRevision: liveMeta.appRevision,
      schemaRevision: liveMeta.schemaRevision,
      definitionVersion: liveMeta.schemaDigest,
      kernelFormatVersion: liveMeta.kernelFormatVersion,
      digest: liveDigest,
    });

    const finalSqlitePath = join(recoverySnapshotsDir, snapshotFile(tempSnapshotId));
    const finalMetaPath = join(recoverySnapshotsDir, `${tempSnapshotId}.json`);
    writeFileAtomic(finalSqlitePath, bytes);
    writeFileAtomic(finalMetaPath, `${JSON.stringify(writeRetainedV1(metadata))}\n`);

    return {
      metadata,
      snapshotSqlitePath: finalSqlitePath,
      liveDigest,
      definitionJson,
    };
  } finally {
    for (const base of [stagedSrcCopyPath, stagedCopyPath]) {
      rmSync(base, { force: true });
      rmSync(`${base}-wal`, { force: true });
      rmSync(`${base}-shm`, { force: true });
    }
  }
}

/**
 * Production rollback-reader verifier matching `app-snapshot-worker.ts:verifySelected` and
 * `app-database.ts:restoreSnapshot` (A-GEN-21).
 *
 * Opens the candidate snapshot strictly through the existing App owner read path
 * (`readLightAppSnapshots`, `openAppDbReadOnly`, `assertSnapshotRelations`, `verifyMetadata`,
 * `readVerifiedAppDefinition`) and proves exact 4-field metadata parity against the snapshot seal.
 */
export function verifyConvertedLightAppSnapshotWithRollbackReader(args: {
  readonly workspaceId: string;
  readonly appId: string;
  readonly candidateAppDir: string;
  readonly snapshotId: string;
  readonly expectedDefinitionVersion: string;
  readonly expectedAppRevision: number;
  readonly expectedSchemaRevision: number;
  readonly targetKernelFormatVersion: number;
}): RetainedLightAppSnapshotMetadata {
  const snapshotsDir = join(args.candidateAppDir, 'snapshots');
  const listed = readLightAppSnapshots(snapshotsDir);
  const metadata = listed.find((entry) => entry.snapshotId === args.snapshotId);
  if (!metadata) {
    throw new OperationError(
      'recovery_required',
      `Resealed snapshot "${args.snapshotId}" was not returned by readLightAppSnapshots.`,
      409
    );
  }
  const sqlitePath = join(snapshotsDir, snapshotFile(args.snapshotId));
  if (!existsSync(sqlitePath)) {
    throw new OperationError(
      'recovery_required',
      `Resealed snapshot "${args.snapshotId}" SQLite file is missing.`,
      409
    );
  }
  const bytes = readFileSync(sqlitePath);
  if (bytes.byteLength > MAX_RESTORE_BYTES) {
    throw new OperationError(
      'limit_exceeded',
      `Resealed snapshot "${args.snapshotId}" exceeds restore byte limit.`,
      409
    );
  }
  const actualDigest = `sha256:${sha256Hex(bytes)}`;
  if (actualDigest !== metadata.digest) {
    throw new OperationError(
      'recovery_required',
      `Resealed snapshot "${args.snapshotId}" digest does not match its metadata seal.`,
      409
    );
  }

  const candidateDb = openAppDbReadOnly(sqlitePath);
  try {
    assertSnapshotRelations(candidateDb);
    const saved = verifyMetadata(
      candidateDb.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
      args.candidateAppDir,
      args.workspaceId,
      args.appId
    );
    if (
      saved.appRevision !== metadata.appRevision ||
      saved.schemaRevision !== metadata.schemaRevision ||
      saved.schemaDigest !== metadata.definitionVersion ||
      saved.kernelFormatVersion !== metadata.kernelFormatVersion ||
      saved.appRevision !== args.expectedAppRevision ||
      saved.schemaRevision !== args.expectedSchemaRevision ||
      saved.schemaDigest !== args.expectedDefinitionVersion ||
      saved.kernelFormatVersion !== args.targetKernelFormatVersion
    ) {
      throw new OperationError(
        'recovery_required',
        `Resealed snapshot "${args.snapshotId}" metadata does not match its converted SQLite content.`,
        409
      );
    }
  } finally {
    candidateDb.close();
  }

  return metadata;
}

/** Verifies a converted live Light App database through the real App owner read path. */
function verifyConvertedLiveLightApp(args: {
  readonly workspaceId: string;
  readonly appId: string;
  readonly candidateAppDir: string;
  readonly expectedDefinitionVersion: string;
  readonly expectedAppRevision: number;
  readonly expectedSchemaRevision: number;
  readonly targetKernelFormatVersion: number;
}): { readonly liveDigest: string } {
  const liveDbPath = join(args.candidateAppDir, LIGHT_APP_DB_BASENAME);
  if (!existsSync(liveDbPath)) {
    throw new OperationError(
      'recovery_required',
      `Converted live Light App "${args.appId}" database is missing.`,
      409
    );
  }
  const db = openAppDbReadOnly(liveDbPath);
  try {
    assertSnapshotRelations(db);
    const saved = verifyMetadata(
      db.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
      args.candidateAppDir,
      args.workspaceId,
      args.appId
    );
    if (
      saved.appRevision !== args.expectedAppRevision ||
      saved.schemaRevision !== args.expectedSchemaRevision ||
      saved.schemaDigest !== args.expectedDefinitionVersion ||
      saved.kernelFormatVersion !== args.targetKernelFormatVersion
    ) {
      throw new OperationError(
        'recovery_required',
        `Converted live Light App "${args.appId}" metadata does not match expected revision/definition.`,
        409
      );
    }
  } finally {
    db.close();
  }
  const liveDigest = `sha256:${sha256Hex(readFileSync(liveDbPath))}`;
  return { liveDigest };
}

/** Checks whether any Workspace in `sourceRoot` holds a populated Light App directory. */
function hasPopulatedLightApps(sourceRoot: string): boolean {
  const workspacesDir = join(sourceRoot, 'workspaces');
  if (!existsSync(workspacesDir)) return false;
  for (const workspaceId of readdirSync(workspacesDir).filter((id) => id.startsWith('ws_'))) {
    const lightAppsDir = join(workspacesDir, workspaceId, 'light-apps');
    if (!existsSync(lightAppsDir) || !statSync(lightAppsDir).isDirectory()) continue;
    for (const appId of readdirSync(lightAppsDir)) {
      const appDir = join(lightAppsDir, appId);
      if (statSync(appDir).isDirectory()) return true;
    }
  }
  return false;
}

/**
 * Converts one populated Light App (live database + protected pre-change automatic snapshot +
 * every retained historic snapshot) inside private staging, resealing each snapshot with its OWN
 * digest and current kernel format under the SAME snapshot ID and verifying every converted DB
 * through the existing App owner rollback reader (S2 §§5.4–5.5, R1 #4, A-GEN-20/21).
 */
export function convertAndResealLightApp(args: {
  readonly workspaceId: string;
  readonly appId: string;
  readonly sourceAppDir: string;
  readonly candidateAppDir: string;
  readonly recoveryOriginalsAppDir: string;
  readonly convertedAt: string;
  readonly targetKernelFormatVersion: number;
  readonly convertLightAppSqlite: ConvertLightAppSqliteForA1Fn;
  readonly publishPreChangeAppSnapshot?: typeof publishPreChangeLightAppSnapshot | undefined;
  readonly verifyConvertedSnapshotRollback?:
    | typeof verifyConvertedLightAppSnapshotWithRollbackReader
    | undefined;
}): {
  readonly appProof: ConvertedLightAppProof;
  readonly snapshotProofs: readonly ResealedLightAppSnapshotProof[];
} {
  const sourceSnapshotsDir = join(args.sourceAppDir, 'snapshots');
  const sourceDefinitionsDir = join(args.sourceAppDir, 'definitions');
  const candidateSnapshotsDir = join(args.candidateAppDir, 'snapshots');
  const candidateDefinitionsDir = join(args.candidateAppDir, 'definitions');
  const recoverySnapshotsDir = join(args.recoveryOriginalsAppDir, 'snapshots');
  const recoveryDefinitionsDir = join(args.recoveryOriginalsAppDir, 'definitions');

  mkdirSync(candidateSnapshotsDir, { recursive: true });
  mkdirSync(candidateDefinitionsDir, { recursive: true });
  mkdirSync(recoverySnapshotsDir, { recursive: true });
  mkdirSync(recoveryDefinitionsDir, { recursive: true });

  const publishPreChange = args.publishPreChangeAppSnapshot ?? publishPreChangeLightAppSnapshot;
  const verifyRollback =
    args.verifyConvertedSnapshotRollback ?? verifyConvertedLightAppSnapshotWithRollbackReader;

  // Step 1: Always publish & protect an automatic pre-change snapshot BEFORE any kernel conversion!
  const preChange = publishPreChange({
    workspaceId: args.workspaceId,
    appId: args.appId,
    sourceAppDir: args.sourceAppDir,
    recoveryOriginalsAppDir: args.recoveryOriginalsAppDir,
    createdAt: args.convertedAt,
  });

  // Ensure the live app's verified definition is copied into candidate definitions/.
  const liveDefHex = preChange.metadata.definitionVersion.slice('sha256:'.length);
  const srcLiveDefPath = join(sourceDefinitionsDir, `${liveDefHex}.json`);
  copyFileSync(srcLiveDefPath, join(candidateDefinitionsDir, `${liveDefHex}.json`));

  // Build ordered list of snapshots to convert & reseal: every historic snapshot in source + pre-change auto snapshot.
  interface PendingSnapshot {
    readonly snapshotId: string;
    readonly sourceSqlitePath: string;
    readonly metadata: RetainedLightAppSnapshotMetadata;
    readonly definitionJson: string;
    readonly automaticPreChange: boolean;
  }

  const pendingSnapshots: PendingSnapshot[] = [];

  if (existsSync(sourceSnapshotsDir)) {
    for (const metaFilename of readdirSync(sourceSnapshotsDir)
      .filter((name) => name.endsWith('.json'))
      .sort()) {
      const snapshotId = metaFilename.slice(0, -'.json'.length);
      const snapDbName = snapshotFile(snapshotId);
      const sourceMetaPath = join(sourceSnapshotsDir, metaFilename);
      const sourceSqlitePath = join(sourceSnapshotsDir, snapDbName);

      if (!existsSync(sourceSqlitePath)) {
        throw new OperationError(
          'damaged_app_snapshot',
          `Light App snapshot "${snapshotId}" is missing its SQLite file.`,
          409
        );
      }

      const meta = readPriorSnapshotMetadataFile(sourceMetaPath, snapshotId);

      // Verify old seal over exact original SQLite bytes (never trust unverified bytes).
      const originalBytes = readFileSync(sourceSqlitePath);
      if (originalBytes.byteLength > MAX_RESTORE_BYTES) {
        throw new OperationError(
          'limit_exceeded',
          `Light App snapshot "${snapshotId}" exceeds restore byte limit.`,
          409
        );
      }
      const actualOldDigest = `sha256:${sha256Hex(originalBytes)}`;
      if (actualOldDigest !== meta.digest) {
        throw new OperationError(
          'damaged_app_snapshot',
          `Light App snapshot "${snapshotId}" failed original seal verification (expected ${meta.digest}, got ${actualOldDigest}).`,
          409
        );
      }

      // Verify prior snapshot DB metadata & historical definition on a private temp copy
      // so SQLite NEVER opens a handle or writes -shm/-wal inside sourceAppDir!
      const inspectTempPath = join(candidateSnapshotsDir, `.${snapshotId}.inspect.tmp`);
      let inspectedSnap: ReturnType<typeof inspectPriorLightAppDb>;
      try {
        writeFileAtomic(inspectTempPath, originalBytes);
        inspectedSnap = inspectPriorLightAppDb(
          inspectTempPath,
          args.sourceAppDir,
          args.workspaceId,
          args.appId
        );
      } finally {
        rmSync(inspectTempPath, { force: true });
        rmSync(`${inspectTempPath}-wal`, { force: true });
        rmSync(`${inspectTempPath}-shm`, { force: true });
      }
      if (
        inspectedSnap.metadata.appRevision !== meta.appRevision ||
        inspectedSnap.metadata.schemaRevision !== meta.schemaRevision ||
        inspectedSnap.metadata.schemaDigest !== meta.definitionVersion ||
        inspectedSnap.metadata.kernelFormatVersion !== meta.kernelFormatVersion
      ) {
        throw new OperationError(
          'damaged_app_snapshot',
          `Light App snapshot "${snapshotId}" SQLite metadata does not match its metadata JSON.`,
          409
        );
      }

      // Protect original historic snapshot & historical definition byte-exact in recovery originals.
      const defHex = meta.definitionVersion.slice('sha256:'.length);
      const sourceDefPath = join(sourceDefinitionsDir, `${defHex}.json`);
      const recoveryDefPath = join(recoveryDefinitionsDir, `${defHex}.json`);
      if (!existsSync(recoveryDefPath)) copyFileSync(sourceDefPath, recoveryDefPath);
      copyFileSync(sourceDefPath, join(candidateDefinitionsDir, `${defHex}.json`));
      const recoverySnapSql = join(recoverySnapshotsDir, snapDbName);
      const recoverySnapJson = join(recoverySnapshotsDir, metaFilename);
      if (!existsSync(recoverySnapSql)) copyFileSync(sourceSqlitePath, recoverySnapSql);
      if (!existsSync(recoverySnapJson)) copyFileSync(sourceMetaPath, recoverySnapJson);

      pendingSnapshots.push({
        snapshotId,
        sourceSqlitePath,
        metadata: meta,
        definitionJson: inspectedSnap.definitionJson,
        automaticPreChange: false,
      });
    }
  }

  pendingSnapshots.push({
    snapshotId: preChange.metadata.snapshotId,
    sourceSqlitePath: preChange.snapshotSqlitePath,
    metadata: preChange.metadata,
    definitionJson: preChange.definitionJson,
    automaticPreChange: true,
  });

  // Step 2: Convert, reseal under the exact original snapshot ID, and verify via real rollback reader.
  const snapshotProofs: ResealedLightAppSnapshotProof[] = [];
  for (const item of pendingSnapshots) {
    const { snapshotId, metadata: meta, definitionJson, sourceSqlitePath } = item;
    const snapDbName = snapshotFile(snapshotId);
    const candSqlitePath = join(candidateSnapshotsDir, snapDbName);
    const candMetaPath = join(candidateSnapshotsDir, `${snapshotId}.json`);

    // Resume idempotence: if candidate already holds a fully verified resealed pair, reuse it!
    if (existsSync(candSqlitePath) && existsSync(candMetaPath)) {
      let reusable = false;
      try {
        const verifiedExisting = verifyRollback({
          workspaceId: args.workspaceId,
          appId: args.appId,
          candidateAppDir: args.candidateAppDir,
          snapshotId,
          expectedDefinitionVersion: meta.definitionVersion,
          expectedAppRevision: meta.appRevision,
          expectedSchemaRevision: meta.schemaRevision,
          targetKernelFormatVersion: args.targetKernelFormatVersion,
        });
        snapshotProofs.push({
          workspaceId: args.workspaceId,
          appId: args.appId,
          snapshotId,
          oldSqliteSha256: meta.digest,
          newSqliteSha256: verifiedExisting.digest,
          definitionVersion: meta.definitionVersion,
          oldKernelFormatVersion: meta.kernelFormatVersion,
          newKernelFormatVersion: verifiedExisting.kernelFormatVersion,
          automaticPreChange: item.automaticPreChange,
        });
        reusable = true;
      } catch {
        // Interrupted/partial candidate snapshot will be rebuilt cleanly below.
        reusable = false;
      }
      if (reusable) continue;
    }

    // Build current-format counterpart ONLY in private staging, preserving original snapshot ID.
    const stagingSqlitePath = join(candidateSnapshotsDir, `.${snapshotId}.staging.db`);
    try {
      copyFileSync(sourceSqlitePath, stagingSqlitePath);
      const converted = args.convertLightAppSqlite({
        workspaceId: args.workspaceId,
        appId: args.appId,
        sqlitePath: stagingSqlitePath,
        appRoot: args.candidateAppDir,
        role: 'snapshot',
        snapshotId,
        definitionJson,
        expectedDefinitionVersion: meta.definitionVersion,
        targetKernelFormatVersion: args.targetKernelFormatVersion,
      });
      if (
        converted.appRevision !== meta.appRevision ||
        converted.schemaRevision !== meta.schemaRevision ||
        converted.definitionVersion !== meta.definitionVersion ||
        converted.kernelFormatVersion !== args.targetKernelFormatVersion
      ) {
        throw new OperationError(
          'recovery_required',
          `Light App snapshot "${snapshotId}" converter returned mismatched revision/definition/kernelFormatVersion.`,
          409
        );
      }

      const convertedBytes = readFileSync(stagingSqlitePath);
      const newSqliteSha256 = `sha256:${sha256Hex(convertedBytes)}`;
      const resealedMeta = StoredLightAppSnapshotV1Schema.parse({
        snapshotId: meta.snapshotId,
        createdAt: meta.createdAt,
        reason: meta.reason,
        appRevision: converted.appRevision,
        schemaRevision: converted.schemaRevision,
        definitionVersion: converted.definitionVersion,
        kernelFormatVersion: converted.kernelFormatVersion,
        digest: newSqliteSha256,
      });

      // Publish converted SQLite and NEW seal under the exact original snapshot ID.
      writeFileAtomic(candSqlitePath, convertedBytes);
      writeFileAtomic(candMetaPath, `${JSON.stringify(writeRetainedV1(resealedMeta))}\n`);

      // Always verify through the real existing rollback reader BEFORE continuing!
      verifyRollback({
        workspaceId: args.workspaceId,
        appId: args.appId,
        candidateAppDir: args.candidateAppDir,
        snapshotId,
        expectedDefinitionVersion: meta.definitionVersion,
        expectedAppRevision: meta.appRevision,
        expectedSchemaRevision: meta.schemaRevision,
        targetKernelFormatVersion: args.targetKernelFormatVersion,
      });

      snapshotProofs.push({
        workspaceId: args.workspaceId,
        appId: args.appId,
        snapshotId,
        oldSqliteSha256: meta.digest,
        newSqliteSha256,
        definitionVersion: meta.definitionVersion,
        oldKernelFormatVersion: meta.kernelFormatVersion,
        newKernelFormatVersion: resealedMeta.kernelFormatVersion,
        automaticPreChange: item.automaticPreChange,
      });
    } catch (error) {
      rmSync(candSqlitePath, { force: true });
      rmSync(`${candSqlitePath}-wal`, { force: true });
      rmSync(`${candSqlitePath}-shm`, { force: true });
      rmSync(candMetaPath, { force: true });
      throw error;
    } finally {
      rmSync(stagingSqlitePath, { force: true });
      rmSync(`${stagingSqlitePath}-wal`, { force: true });
      rmSync(`${stagingSqlitePath}-shm`, { force: true });
    }
  }

  // Step 3: Convert and verify the live App database in private staging from the verified pre-change copy.
  const candLiveDbPath = join(args.candidateAppDir, LIGHT_APP_DB_BASENAME);
  const liveStagingDir = join(args.candidateAppDir, '.staging');
  const liveStagingPath = join(liveStagingDir, LIGHT_APP_DB_BASENAME);
  mkdirSync(liveStagingDir, { recursive: true });
  let newLiveDigest: string;
  try {
    copyFileSync(preChange.snapshotSqlitePath, liveStagingPath);
    const convertedLive = args.convertLightAppSqlite({
      workspaceId: args.workspaceId,
      appId: args.appId,
      sqlitePath: liveStagingPath,
      appRoot: args.candidateAppDir,
      role: 'live',
      snapshotId: null,
      definitionJson: preChange.definitionJson,
      expectedDefinitionVersion: preChange.metadata.definitionVersion,
      targetKernelFormatVersion: args.targetKernelFormatVersion,
    });
    if (
      convertedLive.appRevision !== preChange.metadata.appRevision ||
      convertedLive.schemaRevision !== preChange.metadata.schemaRevision ||
      convertedLive.definitionVersion !== preChange.metadata.definitionVersion ||
      convertedLive.kernelFormatVersion !== args.targetKernelFormatVersion
    ) {
      throw new OperationError(
        'recovery_required',
        `Light App "${args.appId}" live converter returned mismatched revision/definition/kernelFormatVersion.`,
        409
      );
    }
    writeFileAtomic(candLiveDbPath, readFileSync(liveStagingPath));
    newLiveDigest = verifyConvertedLiveLightApp({
      workspaceId: args.workspaceId,
      appId: args.appId,
      candidateAppDir: args.candidateAppDir,
      expectedDefinitionVersion: preChange.metadata.definitionVersion,
      expectedAppRevision: preChange.metadata.appRevision,
      expectedSchemaRevision: preChange.metadata.schemaRevision,
      targetKernelFormatVersion: args.targetKernelFormatVersion,
    }).liveDigest;
  } catch (error) {
    rmSync(candLiveDbPath, { force: true });
    rmSync(`${candLiveDbPath}-wal`, { force: true });
    rmSync(`${candLiveDbPath}-shm`, { force: true });
    throw error;
  } finally {
    rmSync(liveStagingDir, { recursive: true, force: true });
  }

  // Step 4: Verify the full candidate snapshots directory opens cleanly through readLightAppSnapshots.
  const finalListed = readLightAppSnapshots(candidateSnapshotsDir);
  if (finalListed.length < snapshotProofs.length) {
    throw new OperationError(
      'recovery_required',
      `Candidate Light App "${args.appId}" snapshot inventory is incomplete after conversion.`,
      409
    );
  }

  return {
    appProof: {
      workspaceId: args.workspaceId,
      appId: args.appId,
      automaticPreChangeSnapshotId: preChange.metadata.snapshotId,
      oldLiveDigest: preChange.liveDigest,
      newLiveDigest,
      definitionVersion: preChange.metadata.definitionVersion,
      oldKernelFormatVersion: preChange.metadata.kernelFormatVersion,
      newKernelFormatVersion: args.targetKernelFormatVersion,
      resealedSnapshotCount: snapshotProofs.length,
    },
    snapshotProofs,
  };
}

/**
 * Normalizes legacy a1 `"extensions": {}` (or non-empty legacy extensions without `schemaVersion`)
 * onto S2's `ClosedAuthorityExtensionEnvelopeSchema` (omitting empty legacy `{}`).
 */
function normalizeLegacyExtensionsField(raw: Record<string, unknown>): Record<string, unknown> {
  if (!('extensions' in raw)) return raw;
  const ext = raw.extensions;
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    const entries = Object.entries(ext as Record<string, unknown>);
    if (entries.length === 0) {
      const { extensions: _empty, ...rest } = raw;
      return rest;
    }
    if ('schemaVersion' in ext) return raw;
    return { ...raw, extensions: { schemaVersion: 1, ...(ext as Record<string, unknown>) } };
  }
  return raw;
}

/**
 * Splits a legacy `config/server.jsonc` object into non-secret Boot fields (for operator
 * provisioning), `server.runtime` document, and retired `channels.discord` report (without values).
 */
export function splitLegacyServerConfig(rawServerConfig: Record<string, unknown>): {
  readonly extractedBoot: ExtractedBootFieldsSummary;
  readonly serverRuntime: Record<string, unknown>;
} {
  const retiredDiscordPresent = Boolean(
    rawServerConfig.channels &&
      typeof rawServerConfig.channels === 'object' &&
      'discord' in (rawServerConfig.channels as Record<string, unknown>)
  );

  const rawServer = (rawServerConfig.server ?? {}) as Record<string, unknown>;
  const rawNanohost = (rawServerConfig.nanohost ?? {}) as Record<string, unknown>;
  const rawVault = (rawServerConfig.vault ?? {}) as Record<string, unknown>;
  const rawPolicy = (rawServerConfig.policy ?? {}) as Record<string, unknown>;

  const extractedBoot: ExtractedBootFieldsSummary = {
    mode:
      rawServerConfig.mode === 'local' || rawServerConfig.mode === 'server'
        ? rawServerConfig.mode
        : undefined,
    serverBind: rawServer.bind as ExtractedBootFieldsSummary['serverBind'],
    vaultKeyFilePath:
      rawVault.encryptedFile && typeof rawVault.encryptedFile === 'object'
        ? ((rawVault.encryptedFile as Record<string, unknown>).keyFilePath as string | undefined)
        : undefined,
    nanohostPresent: Boolean(rawServerConfig.nanohost),
    retiredDiscordPresent,
  };

  const runtimeServer: Record<string, unknown> = {};
  if (rawServer.fileReserveBytes !== undefined)
    runtimeServer.fileReserveBytes = rawServer.fileReserveBytes;
  if (rawServer.cors !== undefined) runtimeServer.cors = rawServer.cors;
  if (rawServer.publicBaseUrl !== undefined) runtimeServer.publicBaseUrl = rawServer.publicBaseUrl;

  const runtimeNanohost: Record<string, unknown> = {};
  if (rawNanohost.maxSandboxes !== undefined)
    runtimeNanohost.maxSandboxes = rawNanohost.maxSandboxes;
  if (rawNanohost.maxActiveTurnsPerSandbox !== undefined) {
    runtimeNanohost.maxActiveTurnsPerSandbox = rawNanohost.maxActiveTurnsPerSandbox;
  }

  const serverRuntime: Record<string, unknown> = {
    schemaVersion: 1,
    ...(rawServerConfig.requiredFeatures !== undefined
      ? { requiredFeatures: rawServerConfig.requiredFeatures }
      : {}),
    ...(rawServerConfig.auth !== undefined ? { auth: rawServerConfig.auth } : {}),
    ...(Object.keys(runtimeServer).length > 0 ? { server: runtimeServer } : {}),
    ...(rawServerConfig.defaults !== undefined ? { defaults: rawServerConfig.defaults } : {}),
    ...(rawPolicy.workDataCapture !== undefined
      ? { workDataCapture: rawPolicy.workDataCapture }
      : {}),
    ...(rawServerConfig.security !== undefined ? { security: rawServerConfig.security } : {}),
    ...(rawServerConfig.appUpdate !== undefined ? { appUpdate: rawServerConfig.appUpdate } : {}),
    ...(Object.keys(runtimeNanohost).length > 0 ? { nanohost: runtimeNanohost } : {}),
    ...(rawServerConfig.knowledgeMounts !== undefined
      ? { knowledgeMounts: rawServerConfig.knowledgeMounts }
      : {}),
    ...(rawServerConfig.knowledgeMaintenance !== undefined
      ? { knowledgeMaintenance: rawServerConfig.knowledgeMaintenance }
      : {}),
  };

  return { extractedBoot, serverRuntime };
}

/** Converts a legacy Provider v1 file object to `ProviderConfigV2`, lifting `extensions.openkit`. */
export function convertLegacyProviderToV2(
  rawProvider: Record<string, unknown>
): Record<string, unknown> {
  const rawExtensions = (rawProvider.extensions ?? {}) as Record<string, unknown>;
  const openkitExt = (rawExtensions.openkit ?? {}) as Record<string, unknown>;
  const subAcc = openkitExt.subscriptionAccount as { accountSlotId?: string } | undefined;
  const localBackend = openkitExt.localBackend as { backendId?: string } | undefined;

  let credentialSource: Record<string, unknown>;
  if (subAcc?.accountSlotId) {
    const idOrVendor = String(rawProvider.vendor ?? rawProvider.id ?? '')
      .toLowerCase()
      .replaceAll('_', '-');
    const subscriptionProviderId = idOrVendor.includes('xai') ? 'xai' : 'openai-codex';
    credentialSource = {
      kind: 'subscription',
      subscriptionProviderId,
      accountSlotId: subAcc.accountSlotId,
    };
  } else if (localBackend?.backendId) {
    credentialSource = {
      kind: 'local-backend',
      backendId: localBackend.backendId,
    };
  } else if (typeof rawProvider.secretRef === 'string' && rawProvider.secretRef.length > 0) {
    credentialSource = {
      kind: 'vault-key',
      secretRef: rawProvider.secretRef,
    };
  } else {
    credentialSource = { kind: 'none' };
  }

  const kind = rawProvider.kind === 'gateway' ? 'llm-gateway' : rawProvider.kind;
  return ProviderConfigV2Schema.parse({
    schemaVersion: 2,
    id: rawProvider.id,
    kind,
    ...(rawProvider.category !== undefined ? { category: rawProvider.category } : {}),
    ...(rawProvider.vendor !== undefined ? { vendor: rawProvider.vendor } : {}),
    displayName: rawProvider.displayName,
    ...(rawProvider.baseUrl !== undefined ? { baseUrl: rawProvider.baseUrl } : {}),
    ...(rawProvider.defaultModel !== undefined ? { defaultModel: rawProvider.defaultModel } : {}),
    models: rawProvider.models,
    ...(rawProvider.modelMetadata !== undefined
      ? { modelMetadata: rawProvider.modelMetadata }
      : {}),
    credentialSource,
  });
}

/** Converts a legacy Agent v1 file object to `AgentConfigV2`, rejecting `runtime.command` (R1 #6). */
export function convertLegacyAgentToV2(rawAgent: Record<string, unknown>): Record<string, unknown> {
  const runtime = (rawAgent.runtime ?? {}) as Record<string, unknown>;
  if ('command' in runtime && runtime.command !== undefined) {
    throw new OperationError(
      'unsupported_legacy_agent_command',
      `Refusing conversion of Agent "${String(rawAgent.id ?? 'unknown')}": authored runtime.command is rejected (Worker shim is fixed).`,
      409
    );
  }
  const hasConnectorFeature =
    Array.isArray(rawAgent.requiredFeatures) &&
    rawAgent.requiredFeatures.includes(AGENT_CONNECTORS_FEATURE);
  if (hasConnectorFeature && Array.isArray(rawAgent.profiles)) {
    for (const profile of rawAgent.profiles) {
      if (profile && typeof profile === 'object' && Object.hasOwn(profile, 'connectors')) {
        throw new OperationError(
          'invalid_request',
          `Refusing conversion of Agent "${String(rawAgent.id ?? 'unknown')}": only the base Agent can select connectors.`,
          400
        );
      }
    }
  }
  return AgentConfigV2Schema.parse({
    schemaVersion: 2,
    ...(rawAgent.requiredFeatures !== undefined
      ? { requiredFeatures: rawAgent.requiredFeatures }
      : {}),
    id: rawAgent.id,
    displayName: rawAgent.displayName,
    ...(rawAgent.defaultProfileId !== undefined
      ? { defaultProfileId: rawAgent.defaultProfileId }
      : {}),
    models: rawAgent.models,
    ...(rawAgent.profiles !== undefined ? { profiles: rawAgent.profiles } : {}),
    runtime: {
      adapter: runtime.adapter,
      kind: runtime.kind,
      ...(runtime.version !== undefined ? { version: runtime.version } : {}),
      ...(runtime.environment !== undefined ? { environment: runtime.environment } : {}),
      binaries: runtime.binaries,
      image: runtime.image,
    },
    ...(rawAgent.sandbox !== undefined ? { sandbox: rawAgent.sandbox } : {}),
    ...(rawAgent.skills !== undefined ? { skills: rawAgent.skills } : {}),
    ...(rawAgent.mcp !== undefined ? { mcp: rawAgent.mcp } : {}),
    ...(hasConnectorFeature && Object.hasOwn(rawAgent, 'connectors')
      ? { connectors: rawAgent.connectors }
      : {}),
    ...(rawAgent.workspace !== undefined ? { workspace: rawAgent.workspace } : {}),
  });
}

/**
 * Converts a legacy Workspace `data-sources.jsonc` object to `WorkspaceDataSourcesConfigV2`.
 * Preserves required nonempty `displayName` (including attached repositories) and lifts repository
 * designation into core (S2 §5.4 step 4, R1 #6).
 */
export function convertLegacyDataSourcesToV2(
  rawCatalog: Record<string, unknown>
): Record<string, unknown> {
  const rawSources = Array.isArray(rawCatalog.sources) ? rawCatalog.sources : [];
  const sources = rawSources.map((entry) => {
    const src = entry as Record<string, unknown>;
    const kind = String(src.kind);
    const displayName = typeof src.displayName === 'string' ? src.displayName.trim() : '';
    if (!displayName) {
      throw new OperationError(
        'missing_source_display_name',
        `Data source "${String(src.id ?? 'unknown')}" is missing required non-empty displayName.`,
        409
      );
    }
    const rawLoc = (src.locator ?? {}) as Record<string, unknown>;
    let locator: Record<string, unknown>;
    if (kind === 'git') {
      locator = {
        kind: 'git',
        url: rawLoc.url,
        commit: rawLoc.commit,
        ...(rawLoc.ref !== undefined ? { ref: rawLoc.ref } : {}),
      };
    } else if (kind === 'workspace-file' || kind === 'workspace-dir') {
      locator = { kind, relativePath: rawLoc.relativePath ?? rawLoc.path };
    } else if (kind === 'http-archive') {
      locator = {
        kind: 'http-archive',
        url: rawLoc.url,
        ...(rawLoc.digest ? { digest: rawLoc.digest } : {}),
      };
    } else if (kind === 'openkit-artifact') {
      locator = {
        kind: 'openkit-artifact',
        artifactId: rawLoc.artifactId,
        ...(rawLoc.version !== undefined ? { version: rawLoc.version } : {}),
      };
    } else {
      locator = {
        kind,
        bucketOrContainer: rawLoc.bucketOrContainer ?? rawLoc.bucket ?? 'default',
        ...(rawLoc.prefix !== undefined ? { prefix: rawLoc.prefix } : {}),
        ...(rawLoc.endpoint !== undefined ? { endpoint: rawLoc.endpoint } : {}),
        ...(rawLoc.region !== undefined ? { region: rawLoc.region } : {}),
      };
    }
    const rawExt = (src.extensions ?? {}) as Record<string, unknown>;
    const isRepo = Boolean(rawExt.repository) || Boolean(rawExt.workspaceRepository);
    const repoMeta = (rawExt.repository ?? rawExt.workspaceRepository) as
      | Record<string, unknown>
      | undefined;
    return {
      id: src.id,
      kind,
      displayName,
      locator,
      access: src.access,
      sensitivity: src.sensitivity,
      ...(src.vaultGrantRef !== undefined ? { vaultGrantRef: src.vaultGrantRef } : {}),
      allowedSlotKinds: src.allowedSlotKinds,
      status: src.status,
      ...(isRepo && kind === 'git'
        ? {
            repository: {
              role: repoMeta?.role === 'secondary' ? 'secondary' : 'primary',
              ...(typeof repoMeta?.defaultBranch === 'string'
                ? { defaultBranch: repoMeta.defaultBranch }
                : {}),
              worktreeMode: repoMeta?.worktreeMode === 'managed' ? 'managed' : 'public-readonly',
            },
          }
        : {}),
      requiredFeatures: Array.isArray(src.requiredFeatures) ? src.requiredFeatures : [],
    };
  });
  return WorkspaceDataSourcesConfigV2Schema.parse({
    schemaVersion: 2,
    ...(Array.isArray(rawCatalog.requiredFeatures) && rawCatalog.requiredFeatures.length > 0
      ? { requiredFeatures: rawCatalog.requiredFeatures }
      : {}),
    sources,
  });
}

function hasAuditEventsTableInTx(tx: ConfigSqlHandle): boolean {
  return (
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'`
    )?.ok === 1
  );
}

function asStorageReadTx(tx: ConfigSqlHandle): StorageReadTx {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
  };
}

const PLUGIN_TREE_LIMITS = { maxBytes: 64 * 1024 * 1024, maxEntries: 4096 } as const;

function assertWithinDirectoryBoundary(
  rootDir: string,
  candidatePath: string,
  label: string
): void {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${'/'}`) || isAbsolute(rel)) {
    throw new OperationError(
      'recovery_required',
      `Retained catalog path escaped ${label} directory boundary.`,
      409
    );
  }
}

function verifyPluginSnapshotAt(
  catalogRoot: string,
  version: { readonly entryId: string; readonly digest: string }
): void {
  if (!version.digest.startsWith('sha256:')) {
    throw new Error(`Unsupported plugin digest format: ${version.digest}`);
  }
  const hex = version.digest.slice('sha256:'.length);
  if (!/^[a-f0-9]{64}$/.test(hex)) {
    throw new Error(`Invalid plugin digest hex: ${version.digest}`);
  }
  const pluginsRoot = resolve(catalogRoot, 'plugin-snapshots');
  const directory = resolve(pluginsRoot, version.entryId, hex);
  assertWithinDirectoryBoundary(pluginsRoot, directory, 'plugin-snapshots');
  if (digestOpenKitTree(directory, PLUGIN_TREE_LIMITS).digest !== version.digest) {
    throw new Error('A plugin does not hold the files of its record.');
  }
}

function copyDirectoryTreeExcluding(
  sourceDir: string,
  targetDir: string,
  excludeNames: ReadonlySet<string>
): void {
  if (!existsSync(sourceDir)) return;
  const resolvedSource = resolve(sourceDir);
  const resolvedTarget = resolve(targetDir);
  for (const name of readdirSync(resolvedSource).sort()) {
    if (excludeNames.has(name)) continue;
    const srcPath = resolve(resolvedSource, name);
    const dstPath = resolve(resolvedTarget, name);
    assertWithinDirectoryBoundary(resolvedSource, srcPath, 'source catalog');
    assertWithinDirectoryBoundary(resolvedTarget, dstPath, 'candidate catalog');
    const stat = lstatSync(srcPath);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      throw new OperationError(
        'recovery_required',
        `Unsupported retained catalog filesystem entry: ${name}.`,
        409
      );
    }
    if (stat.isDirectory()) {
      mkdirSync(dstPath, { recursive: true });
      copyDirectoryTreeExcluding(srcPath, dstPath, new Set());
    } else {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Validates and converts one Server or Workspace legacy `catalog/catalog.json` into SQLite
 * `supply.catalog/default`, explicit `supply_payload_state` rows, and (for Workspace) operational
 * `skill_candidates` preserving terminal decisions and nullable submitter (S2 §§4.7, 5.4, R1 #3).
 *
 * Pre-flight checks run BEFORE any candidate copy or SQLite write so uncertain publication markers,
 * malformed legacy JSON, or missing/damaged retained Skill payload trees refuse with zero mutation.
 */
function convertLegacySupplyCatalogInTx(args: {
  readonly tx: ConfigSqlHandle;
  readonly owner: Parameters<typeof readResourceCatalogAt>[1];
  readonly sourceCatalogRoot: string;
  readonly candidateCatalogRoot: string;
  readonly targetGeneration: string;
  readonly conversionAuditEventId: string;
  readonly convertedAt: string;
}): { readonly converted: boolean; readonly retiredRelativePath: string | null } {
  const catalogPath = join(args.sourceCatalogRoot, 'catalog.json');
  const catalogExists = existsSync(catalogPath);
  const scopeLabel =
    args.owner.kind === 'server' ? 'server' : `workspace:${args.owner.workspaceId}`;
  const retiredRelativePath =
    args.owner.kind === 'server'
      ? 'server/catalog/catalog.json'
      : `workspaces/${args.owner.workspaceId}/catalog/catalog.json`;

  // Strictly read legacy catalog (also refuses published residue when catalog.json is missing).
  let legacyCatalog: ReturnType<typeof readResourceCatalogAt>;
  try {
    legacyCatalog = readResourceCatalogAt(catalogPath, args.owner);
  } catch (error) {
    throw new OperationError(
      'recovery_required',
      `Invalid or inconsistent legacy Supply catalog for ${scopeLabel}.`,
      409,
      { cause: error }
    );
  }

  // Confirm historical publication markers against committed Audit rows before projecting.
  const hasAudits = hasAuditEventsTableInTx(args.tx);
  if (hasAudits) {
    try {
      verifyLegacyCatalogPublicationMarkersInTx(asStorageReadTx(args.tx), {
        owner: args.owner,
        catalog: legacyCatalog,
        catalogExists,
        check: 'a1-supply-convert',
      });
    } catch (error) {
      throw new OperationError(
        'recovery_required',
        `Uncertain or unconfirmed legacy Supply publication markers for ${scopeLabel}.`,
        409,
        { cause: error }
      );
    }
  } else if (catalogExists && Object.keys(legacyCatalog.publicationAuditRefs ?? {}).length > 0) {
    throw new OperationError(
      'recovery_required',
      `Legacy Supply catalog for ${scopeLabel} carries publicationAuditRefs without audit_events confirmation evidence.`,
      409
    );
  }

  if (!catalogExists) {
    return { converted: false, retiredRelativePath: null };
  }

  // Verify every retained Skill and Plugin payload tree in source BEFORE any candidate copy or SQLite write.
  for (const version of legacyCatalog.skills.versions) {
    if (version.contentState === 'retained') {
      try {
        verifySkillSnapshotAt(args.sourceCatalogRoot, version, true);
      } catch (error) {
        throw new OperationError(
          'recovery_required',
          `Retained Skill payload tree verification failed for ${scopeLabel} (${version.entryId}/${version.digest}).`,
          409,
          { cause: error }
        );
      }
    }
  }
  for (const version of legacyCatalog.plugins.versions) {
    if (!version.digest) continue;
    try {
      verifyPluginSnapshotAt(args.sourceCatalogRoot, version);
    } catch (error) {
      throw new OperationError(
        'recovery_required',
        `Retained Plugin payload tree verification failed for ${scopeLabel} (${version.entryId}/${version.digest}).`,
        409,
        { cause: error }
      );
    }
  }

  // Copy retained payload directories (skill-snapshots, plugin-snapshots, etc.) into candidate WITHOUT catalog.json.
  copyDirectoryTreeExcluding(
    args.sourceCatalogRoot,
    args.candidateCatalogRoot,
    new Set(['catalog.json'])
  );
  for (const version of legacyCatalog.skills.versions) {
    if (version.contentState === 'retained') {
      try {
        verifySkillSnapshotAt(args.candidateCatalogRoot, version, true);
      } catch (error) {
        throw new OperationError(
          'recovery_required',
          `Copied candidate Skill payload tree verification failed for ${scopeLabel} (${version.entryId}/${version.digest}).`,
          409,
          { cause: error }
        );
      }
    }
  }
  for (const version of legacyCatalog.plugins.versions) {
    if (!version.digest) continue;
    try {
      verifyPluginSnapshotAt(args.candidateCatalogRoot, version);
    } catch (error) {
      throw new OperationError(
        'recovery_required',
        `Copied candidate Plugin payload tree verification failed for ${scopeLabel} (${version.entryId}/${version.digest}).`,
        409,
        { cause: error }
      );
    }
  }

  // Project standing Supply catalog into SQLite using S1's canonical V2 converter.
  const supplyDoc = convertLegacyCatalogDocumentToSupplyV2(legacyCatalog);
  const key =
    args.owner.kind === 'server'
      ? {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'supply.catalog' as const,
          instanceId: 'default',
        }
      : {
          scopeKind: 'workspace' as const,
          ownerId: args.owner.workspaceId,
          kind: 'supply.catalog' as const,
          instanceId: 'default',
        };
  if (!readConfigHeadIdInTx(args.tx, key)) {
    initializeConfigRevisionInTx(args.tx, supplyCatalogKindDescriptor, {
      key,
      origin: 'admitted-import',
      document: supplyDoc,
      auditEventId: args.conversionAuditEventId,
      publishedAt: args.convertedAt,
      targetGeneration: args.targetGeneration,
      reason: `One-time a1 conversion from ${retiredRelativePath}`,
    });
  }

  // Preserve explicit retained and purged Skill payload states (never inferring purged from missing files).
  for (const version of legacyCatalog.skills.versions) {
    importLegacySkillPayloadStateInTx(args.tx, {
      entryId: version.entryId,
      digest: version.digest,
      contentState: version.contentState,
    });
  }

  // Preserve Workspace operational Skill candidates including terminal dispositions and nullable submitter.
  if (args.owner.kind === 'workspace') {
    for (const candidate of legacyCatalog.skills.candidates) {
      const existing = args.tx.get(`SELECT 1 FROM skill_candidates WHERE id = ?`, candidate.id);
      if (!existing) {
        importLegacySkillCandidateInTx(args.tx, {
          id: candidate.id,
          entryId: candidate.entryId,
          producer: candidate.producer,
          submitter: candidate.submitter ?? null,
          summary: candidate.summary,
          createdAt: candidate.createdAt,
          baseDigest: candidate.baseDigest ?? null,
          candidateDigest: candidate.candidateDigest,
          disposition: candidate.disposition,
          decisionAuditRef: candidate.decision?.auditRef ?? null,
          decider: candidate.decision
            ? { kind: candidate.decision.actor.kind, id: candidate.decision.actor.id }
            : null,
          decidedAt: candidate.decision?.decidedAt ?? null,
          evidenceRefs: candidate.evidenceRefs,
        });
      }
    }
  }

  return { converted: true, retiredRelativePath };
}

/**
 * Runs the stopped one-time a1 Data Root conversion into private staging (`candidateRoot`) per
 * S2 §5.4 and R1 #1–#6.
 *
 * - Never writes `config/boot.jsonc` (operator provisions it on candidate; converter verifies it).
 * - Never mutates `sourceRoot` or `recoveryCopyRoot`.
 * - Converts Server (`C`), every Workspace (`W`), every User (`U`), Supply catalogs + operational
 *   candidates, subscriptions, Local AI, and every retained Light App snapshot pair + historical
 *   definitions before reporting readiness for atomic swap.
 */
export function convertA1DataRootInStaging(options: ConvertA1DataRootOptions): A1ConversionResult {
  const { deploymentId } = verifyFrozenA1Source({
    sourceRoot: options.sourceRoot,
    recoveryCopyRoot: options.recoveryCopyRoot,
    candidateRoot: options.candidateRoot,
  });

  const appConverter =
    options.convertLightAppSqlite === undefined
      ? convertLightAppSqliteForA1
      : options.convertLightAppSqlite;

  if (hasPopulatedLightApps(options.sourceRoot) && !appConverter) {
    throw new OperationError(
      'missing_app_converter',
      'Refusing a1 conversion: populated Light Apps are present but convertLightAppSqlite is not configured.',
      409
    );
  }

  const warnings: string[] = [];
  const convertedServerKinds: string[] = [];
  const convertedWorkspaceIds: string[] = [];
  const convertedUserIds: string[] = [];
  const convertedLightApps: ConvertedLightAppProof[] = [];
  const resealedAppSnapshots: ResealedLightAppSnapshotProof[] = [];
  const retiredObsoleteFiles: string[] = [];

  mkdirSync(join(options.candidateRoot, 'server', 'db'), { recursive: true });
  mkdirSync(join(options.candidateRoot, 'config'), { recursive: true });
  copyFileSync(
    join(options.sourceRoot, 'server', 'layout.json'),
    join(options.candidateRoot, 'server', 'layout.json')
  );

  // Copy Core, NanoHost, and Server Knowledge databases into candidate if present.
  const srcCoreDb = coreDbPath(options.sourceRoot);
  const candCoreDb = coreDbPath(options.candidateRoot);
  if (existsSync(srcCoreDb) && !existsSync(candCoreDb)) {
    copyFileSync(srcCoreDb, candCoreDb);
  }
  for (const scope of ['nanohost', 'server-knowledge'] as const) {
    const srcDb = serverStoragePath(options.sourceRoot, scope);
    const candDb = serverStoragePath(options.candidateRoot, scope);
    if (existsSync(srcDb) && !existsSync(candDb)) {
      mkdirSync(dirname(candDb), { recursive: true });
      copyFileSync(srcDb, candDb);
    }
  }

  // Step 2: Read frozen server.jsonc and split Boot vs server.runtime.
  let extractedBoot: ExtractedBootFieldsSummary = {
    nanohostPresent: false,
    retiredDiscordPresent: false,
  };
  let serverRuntimeDoc: Record<string, unknown> = { schemaVersion: 1 };
  const legacyServerConfigPath = join(options.sourceRoot, 'config', 'server.jsonc');
  if (existsSync(legacyServerConfigPath)) {
    const rawServer = readJsoncFileStrict(legacyServerConfigPath);
    const split = splitLegacyServerConfig(rawServer);
    extractedBoot = split.extractedBoot;
    serverRuntimeDoc = split.serverRuntime;
    if (extractedBoot.retiredDiscordPresent) {
      warnings.push(
        'Retired channels.discord detected in legacy server.jsonc and excluded from C configuration (preserved only in recovery originals).'
      );
    }
    retiredObsoleteFiles.push('config/server.jsonc');
  }

  // Verify operator-provisioned boot.jsonc on candidate if present (Core NEVER writes boot.jsonc!).
  if (existsSync(bootConfigPath(options.candidateRoot))) {
    loadBootConfig({
      dataRoot: options.candidateRoot,
      explicitMode: extractedBoot.mode ?? 'local',
      env: extractedBoot.mode === 'server' ? { BETTER_AUTH_SECRET: 'x'.repeat(32) } : {},
    });
  }

  // Step 4 & 6 (Server C): Commit server standing revisions and operational tables in ONE C transaction.
  options.sqlRunner.runInTransaction(candCoreDb, (tx) => {
    ensureConfigSpineSchema(tx, 'server');
    ensureSupplyCatalogSchema(tx, 'server');
    ensureProviderSubscriptionAccountsSchema(tx);

    // server.runtime/default (idempotent resume check!)
    const srKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'server.runtime' as const,
      instanceId: 'default',
    };
    if (!readConfigHeadIdInTx(tx, srKey)) {
      initializeConfigRevisionInTx(tx, serverRuntimeKindDescriptor, {
        key: srKey,
        origin: 'admitted-import',
        document: ServerRuntimeConfigV1Schema.parse(serverRuntimeDoc),
        auditEventId: options.conversionAuditEventId,
        publishedAt: options.convertedAt,
        targetGeneration: deploymentId,
        reason: 'One-time a1 conversion from config/server.jsonc',
      });
    }
    convertedServerKinds.push('server.runtime/default');

    // gateway/default
    const legacyGateway = join(options.sourceRoot, 'config', 'gateway.jsonc');
    if (existsSync(legacyGateway)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'gateway' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = normalizeLegacyExtensionsField(readJsoncFileStrict(legacyGateway));
        initializeConfigRevisionInTx(tx, gatewayKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: GatewayConfigV1Schema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/gateway.jsonc',
        });
      }
      convertedServerKinds.push('gateway/default');
      retiredObsoleteFiles.push('config/gateway.jsonc');
    }

    // model-presets/default
    const legacyPresets = join(options.sourceRoot, 'config', 'model-presets.jsonc');
    if (existsSync(legacyPresets)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'model-presets' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = normalizeLegacyExtensionsField(readJsoncFileStrict(legacyPresets));
        initializeConfigRevisionInTx(tx, modelPresetsKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: ModelPresetsConfigV1Schema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/model-presets.jsonc',
        });
      }
      convertedServerKinds.push('model-presets/default');
      retiredObsoleteFiles.push('config/model-presets.jsonc');
    }

    // model-catalog/default
    const legacyCatalog = join(options.sourceRoot, 'config', 'model-catalog.jsonc');
    if (existsSync(legacyCatalog)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'model-catalog' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = normalizeLegacyExtensionsField(readJsoncFileStrict(legacyCatalog));
        initializeConfigRevisionInTx(tx, modelCatalogKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: ModelCatalogConfigV1Schema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/model-catalog.jsonc',
        });
      }
      convertedServerKinds.push('model-catalog/default');
      retiredObsoleteFiles.push('config/model-catalog.jsonc');
    }

    // internal-roles/default
    const legacyRoles = join(options.sourceRoot, 'config', 'internal-role-profiles.jsonc');
    if (existsSync(legacyRoles)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'internal-roles' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = normalizeLegacyExtensionsField(readJsoncFileStrict(legacyRoles));
        initializeConfigRevisionInTx(tx, internalRolesKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: InternalRolesConfigV1WriteSchema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/internal-role-profiles.jsonc',
        });
      }
      convertedServerKinds.push('internal-roles/default');
      retiredObsoleteFiles.push('config/internal-role-profiles.jsonc');
    }

    // providers/*.provider.jsonc
    const providersDir = join(options.sourceRoot, 'config', 'providers');
    if (existsSync(providersDir)) {
      for (const file of readdirSync(providersDir)
        .filter((f) => f.endsWith('.provider.jsonc'))
        .sort()) {
        const raw = readJsoncFileStrict(join(providersDir, file));
        const converted = ProviderConfigV2Schema.parse(convertLegacyProviderToV2(raw));
        const key = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'provider' as const,
          instanceId: converted.id,
        };
        if (!readConfigHeadIdInTx(tx, key)) {
          initializeConfigRevisionInTx(tx, providerKindDescriptor, {
            key,
            origin: 'admitted-import',
            document: converted,
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: `One-time a1 conversion from config/providers/${file}`,
          });
        }
        convertedServerKinds.push(`provider/${converted.id}`);
        retiredObsoleteFiles.push(`config/providers/${file}`);
      }
    }

    // agents/*.agent.jsonc (rejects authored runtime.command per R1 #6!)
    const agentsDir = join(options.sourceRoot, 'config', 'agents');
    if (existsSync(agentsDir)) {
      for (const file of readdirSync(agentsDir)
        .filter((f) => f.endsWith('.agent.jsonc'))
        .sort()) {
        const raw = readJsoncFileStrict(join(agentsDir, file));
        const converted = AgentConfigV2Schema.parse(convertLegacyAgentToV2(raw));
        const key = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'agent' as const,
          instanceId: converted.id,
        };
        if (!readConfigHeadIdInTx(tx, key)) {
          initializeConfigRevisionInTx(tx, agentKindDescriptor, {
            key,
            origin: 'admitted-import',
            document: converted,
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: `One-time a1 conversion from config/agents/${file}`,
          });
        }
        convertedServerKinds.push(`agent/${converted.id}`);
        retiredObsoleteFiles.push(`config/agents/${file}`);
      }
    }

    // provider-subscriptions/<provider>/accounts/<slot>/account.json
    const subsRoot = join(options.sourceRoot, 'server', 'files', 'provider-subscriptions');
    if (existsSync(subsRoot)) {
      for (const providerIdRaw of readdirSync(subsRoot).sort()) {
        const parsedProvider = SubscriptionProviderIdSchema.safeParse(providerIdRaw);
        if (!parsedProvider.success) {
          throw new OperationError(
            'recovery_required',
            `Invalid legacy subscription provider directory "${providerIdRaw}" during a1 conversion.`,
            409
          );
        }
        const providerId = parsedProvider.data;
        const accDir = join(subsRoot, providerId, 'accounts');
        if (!existsSync(accDir)) continue;
        for (const slotIdRaw of readdirSync(accDir).sort()) {
          const parsedSlot = ProviderSubscriptionAccountSlotIdSchema.safeParse(slotIdRaw);
          if (!parsedSlot.success) {
            throw new OperationError(
              'recovery_required',
              `Invalid legacy subscription account slot "${slotIdRaw}" under "${providerId}" during a1 conversion.`,
              409
            );
          }
          const slotId = parsedSlot.data;
          const pair = { subscriptionProviderId: providerId, accountSlotId: slotId };
          let record: ReturnType<typeof readProviderSubscriptionAccountRecordFromDisk>;
          try {
            record = readProviderSubscriptionAccountRecordFromDisk(options.sourceRoot, pair);
          } catch (error) {
            if (error instanceof ProviderSubscriptionAccountRecordError) {
              throw new OperationError(
                'recovery_required',
                `Invalid or unreadable legacy subscription account.json for ${providerId}/${slotId}.`,
                409,
                { cause: error }
              );
            }
            throw error;
          }
          if (!record) {
            throw new OperationError(
              'recovery_required',
              `Missing legacy subscription account.json for ${providerId}/${slotId}.`,
              409
            );
          }

          // S2 §5.4 #4: cross-check legacy vaultReferenceId, active pair binding, and metadata versions
          // (`vault_references.current_version === vault_material.material_version > 0`, never reading ciphertext).
          const vaultBinding = resolveActiveSubscriptionVaultBindingInTx(tx, pair);
          if (vaultBinding.status === 'conflict') {
            throw new OperationError(
              'recovery_required',
              `Multiple active Vault references (${vaultBinding.referenceIds.join(', ')}) exist for subscription ${providerId}/${slotId}.`,
              409
            );
          }
          if (record.vaultReferenceId !== undefined) {
            const hasVaultTables =
              tx.get<{ readonly name: string }>(
                `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_references'`
              ) !== undefined &&
              tx.get<{ readonly name: string }>(
                `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_material'`
              ) !== undefined;
            const vaultRow = hasVaultTables
              ? tx.get<{
                  readonly reference_id: string;
                  readonly status: string;
                  readonly secret_kind: string;
                  readonly current_version: number;
                  readonly subscription_provider_id: string | null;
                  readonly subscription_account_slot_id: string | null;
                  readonly material_version: number | null;
                }>(
                  `SELECT r.reference_id, r.status, r.secret_kind, r.current_version,
                          r.subscription_provider_id, r.subscription_account_slot_id,
                          m.material_version
                   FROM vault_references r
                   LEFT JOIN vault_material m ON m.reference_id = r.reference_id
                   WHERE r.reference_id = ?`,
                  record.vaultReferenceId
                )
              : undefined;
            if (
              vaultRow &&
              vaultRow.status === 'active' &&
              vaultRow.secret_kind === 'provider-subscription-oauth' &&
              (vaultRow.subscription_provider_id !== providerId ||
                vaultRow.subscription_account_slot_id !== slotId)
            ) {
              throw new OperationError(
                'recovery_required',
                `Legacy subscription ${providerId}/${slotId} vaultReferenceId "${record.vaultReferenceId}" is bound to a different subscription pair in Core Vault storage.`,
                409
              );
            }
            if (
              !vaultRow ||
              vaultRow.status !== 'active' ||
              vaultRow.secret_kind !== 'provider-subscription-oauth' ||
              vaultBinding.status !== 'bound' ||
              vaultBinding.referenceId !== record.vaultReferenceId
            ) {
              throw new OperationError(
                'recovery_required',
                `Legacy subscription ${providerId}/${slotId} vaultReferenceId "${record.vaultReferenceId}" does not match active Vault binding in Core Vault storage.`,
                409
              );
            }
            if (
              typeof vaultRow.current_version !== 'number' ||
              !Number.isInteger(vaultRow.current_version) ||
              vaultRow.current_version < 1
            ) {
              throw new OperationError(
                'recovery_required',
                `Active Vault reference "${record.vaultReferenceId}" for subscription ${providerId}/${slotId} has invalid current_version.`,
                409
              );
            }
            if (
              typeof vaultRow.material_version !== 'number' ||
              !Number.isInteger(vaultRow.material_version) ||
              vaultRow.material_version < 1
            ) {
              throw new OperationError(
                'recovery_required',
                `Active Vault reference "${record.vaultReferenceId}" for subscription ${providerId}/${slotId} has no valid vault_material metadata row.`,
                409
              );
            }
            if (vaultRow.current_version !== vaultRow.material_version) {
              throw new OperationError(
                'recovery_required',
                `Active Vault reference "${record.vaultReferenceId}" for subscription ${providerId}/${slotId} current_version (${vaultRow.current_version}) does not match vault_material.material_version (${vaultRow.material_version}).`,
                409
              );
            }
          } else {
            if (record.status === 'logged_in') {
              throw new OperationError(
                'recovery_required',
                `Legacy subscription ${providerId}/${slotId} is marked logged_in without a vaultReferenceId binding.`,
                409
              );
            }
            if (vaultBinding.status === 'bound') {
              throw new OperationError(
                'recovery_required',
                `Legacy subscription ${providerId}/${slotId} has no vaultReferenceId while active Vault reference "${vaultBinding.referenceId}" is bound in Core Vault storage.`,
                409
              );
            }
          }

          upsertSubscriptionAccountObservationInTx(tx, {
            pair,
            createdAt: record.createdAt,
            nowIso: record.updatedAt,
            status: record.status,
            accountLabel: record.accountLabel ?? null,
            planLabel: record.planLabel ?? null,
            message: record.message ?? null,
          });
          const instanceId = formatSubscriptionInstanceId(providerId, slotId);
          const subKey = {
            scopeKind: 'server' as const,
            ownerId: 'server',
            kind: 'subscription' as const,
            instanceId,
          };
          if (!readConfigHeadIdInTx(tx, subKey)) {
            initializeConfigRevisionInTx(tx, subscriptionKindDescriptor, {
              key: subKey,
              origin: 'admitted-import',
              document: {
                schemaVersion: 1,
                subscriptionProviderId: providerId,
                accountSlotId: slotId,
                ...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
                ...(record.codexAutoUseWeeklyReset !== undefined
                  ? { codexAutoUseWeeklyReset: record.codexAutoUseWeeklyReset }
                  : {}),
                ...(record.codexAutoUseExpiringReset !== undefined
                  ? { codexAutoUseExpiringReset: record.codexAutoUseExpiringReset }
                  : {}),
                ...(record.codexUseCredits !== undefined
                  ? { codexUseCredits: record.codexUseCredits }
                  : {}),
              },
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from account.json',
            });
          }
          convertedServerKinds.push(`subscription/${instanceId}`);
          retiredObsoleteFiles.push(
            `server/files/provider-subscriptions/${providerId}/accounts/${slotId}/account.json`
          );
        }
      }
    }

    // server/catalog/catalog.json -> C supply.catalog/default + operational supply_payload_state
    const convertedServerSupply = convertLegacySupplyCatalogInTx({
      tx,
      owner: { kind: 'server' },
      sourceCatalogRoot: join(options.sourceRoot, 'server', 'catalog'),
      candidateCatalogRoot: join(options.candidateRoot, 'server', 'catalog'),
      targetGeneration: deploymentId,
      conversionAuditEventId: options.conversionAuditEventId,
      convertedAt: options.convertedAt,
    });
    if (convertedServerSupply.converted && convertedServerSupply.retiredRelativePath) {
      convertedServerKinds.push('supply.catalog/default');
      retiredObsoleteFiles.push(convertedServerSupply.retiredRelativePath);
    }

    // local-ai/state.json
    const localAiFile = join(options.sourceRoot, 'server', 'files', 'local-ai', 'state.json');
    if (existsSync(localAiFile)) {
      const raw = JSON.parse(readFileSync(localAiFile, 'utf8')) as {
        backends?: Record<
          string,
          { enabled: boolean; selectedModelId: string; threads: number; licenseAcceptedAt: string }
        >;
      };
      for (const [backendId, state] of Object.entries(raw.backends ?? {})) {
        const key = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'local-ai' as const,
          instanceId: backendId,
        };
        if (!readConfigHeadIdInTx(tx, key)) {
          initializeConfigRevisionInTx(tx, localAiKindDescriptor, {
            key,
            origin: 'admitted-import',
            document: LocalAiBackendConfigV1Schema.parse({
              schemaVersion: 1,
              backendId,
              enabled: state.enabled,
              selectedModelId: state.selectedModelId,
              threads: state.threads,
              licenseAcceptance: {
                acceptedAt: state.licenseAcceptedAt,
                modelId: state.selectedModelId,
              },
            }),
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: 'One-time a1 conversion from local-ai/state.json',
          });
        }
        convertedServerKinds.push(`local-ai/${backendId}`);
      }
      retiredObsoleteFiles.push('server/files/local-ai/state.json');
    }
  });

  // Step 4 & 6 (Workspaces W + Light App Snapshots A):
  // Collect and validate all retained Workspace IDs across Core storage workspace_registry and
  // workspaces/ directories BEFORE any path resolution or candidate writes (S2 §5.4).
  const registeredWorkspaceIds = new Set<string>();
  options.sqlRunner.runInTransaction(candCoreDb, (tx) => {
    const hasRegistry =
      tx.get<{ readonly ok: number }>(
        `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'workspace_registry'`
      )?.ok === 1;
    if (!hasRegistry) return;
    for (const row of tx.all<{ readonly workspace_id: string }>(
      `SELECT workspace_id FROM workspace_registry WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'`
    )) {
      const parsedId = WorkspaceIdSchema.safeParse(row.workspace_id);
      if (!parsedId.success) {
        throw new OperationError(
          'recovery_required',
          `Core storage workspace_registry contains an invalid Workspace ID (${JSON.stringify(row.workspace_id)}).`,
          409
        );
      }
      registeredWorkspaceIds.add(parsedId.data);
    }
  });
  const workspacesDir = join(options.sourceRoot, 'workspaces');
  const workspaceIds = new Set<string>(registeredWorkspaceIds);
  if (existsSync(workspacesDir)) {
    for (const entry of readdirSync(workspacesDir).filter((id) => id.startsWith('ws_'))) {
      const parsedId = WorkspaceIdSchema.safeParse(entry);
      if (!parsedId.success) {
        throw new OperationError(
          'recovery_required',
          `Source workspaces directory contains an invalid Workspace ID entry (${JSON.stringify(entry)}).`,
          409
        );
      }
      const entryPath = join(workspacesDir, parsedId.data);
      const entryStat = lstatSync(entryPath);
      if (entryStat.isSymbolicLink()) {
        throw new OperationError(
          'recovery_required',
          `Source workspaces directory contains a symbolic link Workspace entry (${parsedId.data}).`,
          409
        );
      }
      if (entryStat.isDirectory()) {
        workspaceIds.add(parsedId.data);
      }
    }
  }
  for (const workspaceId of [...workspaceIds].sort()) {
    const srcWsDir = join(workspacesDir, workspaceId);
    if (!existsSync(srcWsDir) || !lstatSync(srcWsDir).isDirectory()) {
      throw new OperationError(
        'recovery_required',
        `Retained Workspace ${workspaceId} is registered in Core storage but missing its source directory.`,
        409
      );
    }
    const legacyWsConfig = join(srcWsDir, 'config', 'workspace.jsonc');
    if (!existsSync(legacyWsConfig)) {
      throw new OperationError(
        'recovery_required',
        `Retained Workspace ${workspaceId} is missing config/workspace.jsonc for stopped name and settings conversion.`,
        409
      );
    }
    // Single frozen read of config/workspace.jsonc for BOTH schema validation and projection (S2 §5.4 step 2).
    let rawWsConfig: Record<string, unknown>;
    let parsedWsConfig: ReturnType<typeof WorkspaceConfigSchema.parse>;
    try {
      rawWsConfig = readJsoncFileStrict(legacyWsConfig);
      parsedWsConfig = WorkspaceConfigSchema.parse(rawWsConfig);
    } catch (cause) {
      throw new OperationError(
        'recovery_required',
        `Retained Workspace ${workspaceId} has an invalid config/workspace.jsonc during stopped conversion.`,
        409,
        { cause }
      );
    }
    const sourceWorkspaceName = parsedWsConfig.workspace.name.trim();
    if (sourceWorkspaceName.length === 0) {
      throw new OperationError(
        'recovery_required',
        `Retained Workspace ${workspaceId} config/workspace.jsonc has an empty workspace name.`,
        409
      );
    }

    const candWsDir = join(options.candidateRoot, 'workspaces', workspaceId);
    mkdirSync(join(candWsDir, 'db'), { recursive: true });

    const srcWsDb = options.sqlRunner.resolveWorkspaceDbPath(options.sourceRoot, workspaceId);
    if (!existsSync(srcWsDb)) {
      throw new OperationError(
        'recovery_required',
        `Retained Workspace ${workspaceId} is missing its Workspace SQLite database for stopped conversion.`,
        409
      );
    }
    const candWsDb = options.sqlRunner.resolveWorkspaceDbPath(options.candidateRoot, workspaceId);
    const candidateDbExisted = existsSync(candWsDb);
    if (!candidateDbExisted) {
      copyFileSync(srcWsDb, candWsDb);
    }

    options.sqlRunner.runInTransaction(candWsDb, (tx) => {
      ensureConfigSpineSchema(tx, 'workspace');
      ensureSupplyCatalogSchema(tx, 'workspace');

      // W/config/workspace.jsonc -> workspace.settings/default + validated name in control_workspaces
      // atomically inside the SAME candidate Workspace transaction using the single frozen read.
      const wsObj = (rawWsConfig.workspace ?? {}) as Record<string, unknown>;
      const wsPolicy = (wsObj.policy ?? {}) as Record<string, unknown>;
      const settingsDoc = WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        ...(wsObj.channels === 'off' ? { channels: 'off' } : {}),
        ...(wsObj.defaultAgentId !== undefined ? { defaultAgentId: wsObj.defaultAgentId } : {}),
        ...(wsPolicy.workDataCapture !== undefined
          ? { workDataCapture: wsPolicy.workDataCapture }
          : {}),
        ...(wsObj.knowledgeMounts !== undefined ? { knowledgeMounts: wsObj.knowledgeMounts } : {}),
        ...(wsObj.knowledgeMaintenance !== undefined
          ? { knowledgeMaintenance: wsObj.knowledgeMaintenance }
          : {}),
        agents: Array.isArray(wsObj.agents) ? wsObj.agents : [],
        internalRoles: Array.isArray(wsObj.internalRoles) ? wsObj.internalRoles : [],
        ...(wsObj.assistant !== undefined ? { assistant: wsObj.assistant } : {}),
        roots: Array.isArray(wsObj.roots) ? wsObj.roots : [],
      });
      const expectedSettingsDigest =
        workspaceSettingsKindDescriptor.computeDocumentDigest(settingsDoc);
      const key = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };

      // Guard BEFORE writing: validate candidate control_workspaces and read any pre-existing
      // workspace.settings/default head/history before mutating either settings or name.
      const existingSettingsHead = readConfigHeadInTx(tx, workspaceSettingsKindDescriptor, key);
      const existingSettingsRevCount =
        tx.get<{ readonly count: number }>(
          `SELECT COUNT(*) AS count FROM config_revisions
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`,
          workspaceId
        )?.count ?? 0;

      const controlRow = tx.get<{
        readonly id: string;
        readonly schemaVersion: unknown;
        readonly record_json: string;
      }>(
        `SELECT id, schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?`,
        workspaceId
      );
      if (!controlRow || controlRow.id !== workspaceId) {
        throw new OperationError(
          'recovery_required',
          `Workspace ${workspaceId} control_workspaces row is missing or mismatched during conversion.`,
          409
        );
      }
      let parsedExistingControl: ReturnType<typeof StoredWorkspaceV1Schema.parse>;
      try {
        parsedExistingControl = readRetainedV1(controlRow, () =>
          StoredWorkspaceV1Schema.parse(JSON.parse(controlRow.record_json))
        );
      } catch (cause) {
        throw new OperationError(
          'recovery_required',
          `Retained Workspace ${workspaceId} has corrupt control_workspaces during stopped conversion.`,
          409,
          { cause }
        );
      }
      if (parsedExistingControl.id !== workspaceId) {
        throw new OperationError(
          'recovery_required',
          `Retained Workspace ${workspaceId} control_workspaces record id ${parsedExistingControl.id} does not match expected owner.`,
          409
        );
      }
      // On a reused candidate database (or any database that already carries workspace.settings
      // state), a conflicting pre-existing control_workspaces name must be refused before either
      // branch initializes settings or writes the name. On a fresh pre-S2 source copy with zero
      // settings state, workspace.jsonc is authoritative over any stale legacy row name.
      if (
        (candidateDbExisted || existingSettingsHead !== null || existingSettingsRevCount > 0) &&
        parsedExistingControl.name !== undefined &&
        parsedExistingControl.name.trim() !== sourceWorkspaceName
      ) {
        throw new OperationError(
          'recovery_required',
          `Retained Workspace ${workspaceId} has conflicting pre-existing control_workspaces name; refusing to overwrite.`,
          409
        );
      }

      // Guard BEFORE writing: refuse pre-existing conflicting settings head or revision history
      // without overwriting; accept only the sole matching initial admitted-import revision
      // verified against the actual initializer (preserving its revision identity on resume).
      if (existingSettingsHead !== null || existingSettingsRevCount > 0) {
        const expectedInitialRevisionId =
          existingSettingsHead && existingSettingsHead.auditEventId.length > 0
            ? deriveConfigInitialRevisionId({
                key,
                origin: 'admitted-import',
                targetGeneration: deploymentId,
                documentVersion: workspaceSettingsKindDescriptor.documentVersion,
                documentDigest: expectedSettingsDigest,
                auditEventId: existingSettingsHead.auditEventId,
              })
            : null;
        if (
          !existingSettingsHead ||
          existingSettingsRevCount !== 1 ||
          existingSettingsHead.predecessorId !== null ||
          existingSettingsHead.removed ||
          existingSettingsHead.key.scopeKind !== key.scopeKind ||
          existingSettingsHead.key.ownerId !== key.ownerId ||
          existingSettingsHead.key.kind !== key.kind ||
          existingSettingsHead.key.instanceId !== key.instanceId ||
          existingSettingsHead.origin !== 'admitted-import' ||
          existingSettingsHead.documentDigest !== expectedSettingsDigest ||
          existingSettingsHead.documentVersion !==
            workspaceSettingsKindDescriptor.documentVersion ||
          existingSettingsHead.targetGeneration !== deploymentId ||
          existingSettingsHead.proposer !== null ||
          existingSettingsHead.decisionId !== null ||
          existingSettingsHead.requestKey !== null ||
          expectedInitialRevisionId === null ||
          existingSettingsHead.revisionId !== expectedInitialRevisionId
        ) {
          throw new OperationError(
            'recovery_required',
            `Retained Workspace ${workspaceId} has pre-existing conflicting workspace.settings/default state; refusing to overwrite.`,
            409
          );
        }
      } else {
        initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: settingsDoc,
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from workspace.jsonc',
        });
      }

      // Single-owner control_workspaces write (check-storage-path single writer invariant).
      setControlWorkspaceNameForConversionInTx(tx, workspaceId, sourceWorkspaceName);

      // Verify converted identity via M1's single-owner reader BEFORE retiring workspace.jsonc.
      const verifiedIdentity = readWorkspaceIdentityInTx(tx, workspaceId);
      if (
        !verifiedIdentity ||
        verifiedIdentity.storageOwner !== 's2-sqlite' ||
        verifiedIdentity.name !== sourceWorkspaceName
      ) {
        throw new OperationError(
          'recovery_required',
          `Retained Workspace ${workspaceId} failed post-conversion identity verification.`,
          409
        );
      }
      retiredObsoleteFiles.push(`workspaces/${workspaceId}/config/workspace.jsonc`);

      // W/config/data-sources.jsonc -> workspace.data-sources/default (preserves displayName!)
      const legacySources = join(srcWsDir, 'config', 'data-sources.jsonc');
      if (existsSync(legacySources)) {
        const srcRaw = readJsoncFileStrict(legacySources);
        const converted = WorkspaceDataSourcesConfigV2Schema.parse(
          convertLegacyDataSourcesToV2(srcRaw)
        );
        const dsKey = {
          scopeKind: 'workspace' as const,
          ownerId: workspaceId,
          kind: 'workspace.data-sources' as const,
          instanceId: 'default',
        };
        if (!readConfigHeadIdInTx(tx, dsKey)) {
          initializeConfigRevisionInTx(tx, workspaceDataSourcesKindDescriptor, {
            key: dsKey,
            origin: 'admitted-import',
            document: converted,
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: 'One-time a1 conversion from data-sources.jsonc',
          });
        }
        retiredObsoleteFiles.push(`workspaces/${workspaceId}/config/data-sources.jsonc`);
      }

      // W/catalog/catalog.json -> supply.catalog/default + operational supply_payload_state + skill_candidates
      const convertedWorkspaceSupply = convertLegacySupplyCatalogInTx({
        tx,
        owner: { kind: 'workspace', workspaceId },
        sourceCatalogRoot: join(srcWsDir, 'catalog'),
        candidateCatalogRoot: join(candWsDir, 'catalog'),
        targetGeneration: deploymentId,
        conversionAuditEventId: options.conversionAuditEventId,
        convertedAt: options.convertedAt,
      });
      if (convertedWorkspaceSupply.converted && convertedWorkspaceSupply.retiredRelativePath) {
        retiredObsoleteFiles.push(convertedWorkspaceSupply.retiredRelativePath);
      }
    });

    // Populated Light Apps (S2 §§5.4–5.5, R1 #4, A-GEN-20/21): automatic pre-change snapshot,
    // live DB + historic snapshot conversion, reseal under same IDs, and real rollback verification.
    const lightAppsDir = join(srcWsDir, 'light-apps');
    if (existsSync(lightAppsDir)) {
      for (const appId of readdirSync(lightAppsDir).sort()) {
        const srcAppDir = join(lightAppsDir, appId);
        if (!statSync(srcAppDir).isDirectory()) continue;
        if (!appConverter) {
          throw new OperationError(
            'missing_app_converter',
            `Refusing a1 conversion for Light App "${appId}": convertLightAppSqlite is required.`,
            409
          );
        }
        const { appProof, snapshotProofs } = convertAndResealLightApp({
          workspaceId,
          appId,
          sourceAppDir: srcAppDir,
          candidateAppDir: join(candWsDir, 'light-apps', appId),
          recoveryOriginalsAppDir: join(
            options.recoveryCopyRoot,
            'workspaces',
            workspaceId,
            'light-apps',
            appId
          ),
          convertedAt: options.convertedAt,
          targetKernelFormatVersion:
            options.targetAppKernelFormatVersion ?? LIGHT_APP_KERNEL_FORMAT_VERSION,
          publishPreChangeAppSnapshot: options.publishPreChangeAppSnapshot,
          convertLightAppSqlite: appConverter,
          verifyConvertedSnapshotRollback: options.verifyConvertedSnapshotRollback,
        });
        convertedLightApps.push(appProof);
        resealedAppSnapshots.push(...snapshotProofs);
      }
    }

    convertedWorkspaceIds.push(workspaceId);
  }

  // Step 4 & 6 (Users U):
  const usersDir = join(options.sourceRoot, 'users');
  if (existsSync(usersDir)) {
    for (const userId of readdirSync(usersDir)
      .filter((id) => id.startsWith('usr_'))
      .sort()) {
      const srcUserDir = join(usersDir, userId);
      if (!statSync(srcUserDir).isDirectory()) continue;
      const candUserDir = join(options.candidateRoot, 'users', userId);
      mkdirSync(join(candUserDir, 'db'), { recursive: true });
      const srcUserDb = userDbPath(options.sourceRoot, userId);
      const candUserDb = userDbPath(options.candidateRoot, userId);
      if (existsSync(srcUserDb) && !existsSync(candUserDb)) {
        copyFileSync(srcUserDb, candUserDb);
      }
      options.sqlRunner.runInTransaction(candUserDb, (tx) => {
        ensureConfigSpineSchema(tx, 'user');
        const legacyUserConfig = join(srcUserDir, 'config', 'user.jsonc');
        if (existsSync(legacyUserConfig)) {
          const raw = readJsoncFileStrict(legacyUserConfig);
          const { defaultKnowledgeBaseId: _droppedKb, ...rest } = raw;
          const key = {
            scopeKind: 'user' as const,
            ownerId: userId,
            kind: 'user.preferences' as const,
            instanceId: 'default',
          };
          if (!readConfigHeadIdInTx(tx, key)) {
            initializeConfigRevisionInTx(tx, userPreferencesKindDescriptor, {
              key,
              origin: 'admitted-import',
              document: UserPreferencesConfigV1Schema.parse(rest),
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from user.jsonc',
            });
          }
          retiredObsoleteFiles.push(`users/${userId}/config/user.jsonc`);
        }
      });
      convertedUserIds.push(userId);
    }
  }

  return {
    deploymentId,
    extractedBoot,
    convertedServerKinds,
    convertedWorkspaceIds,
    convertedUserIds,
    convertedLightApps,
    resealedAppSnapshots,
    retiredObsoleteFiles,
    warnings,
  };
}
