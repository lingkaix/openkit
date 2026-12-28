import { randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { type ActorRef, ActorRefSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  type LightAppAdmittedSchema,
  LightAppAdmittedSchemaSchema,
  type LightAppDefinitionSource,
} from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { changeTables, configureOwnedSqlite } from '../storage/control-store.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  StorageOperationRefusalError,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { applyAppMigrations } from '../storage/migrate.js';
import { encodePrincipalColumns, parseStrictJsonText } from '../storage/retained-format-codec.js';
import {
  lightAppRoot,
  openAppDbReadOnly,
  readVerifiedAppDefinition,
  writeDurableFile,
} from './app-db.js';
import {
  type AppMetadataRow,
  METADATA_SQL,
  parseSchema,
  projectRecord,
  type RawAppMetadataRow,
  verifyMetadata,
} from './app-model.js';
import { collectionTableName, createSchemaDdl, fieldColumnName, quoteIdent } from './native.js';
import { findChangedExports } from './schema.js';
import {
  MAX_RESTORE_BYTES,
  publishSnapshot,
  type SnapshotProof,
  snapshotStage,
} from './snapshots.js';

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The single worker runs this synchronously under the owning Workspace view. Only a complete app is visible. */
export function withAppPublication<T>(
  path: string,
  appId: string,
  existing: () => T,
  create: (sqlite: Database.Database, stage: string) => T,
  onPublished?: (fileIdentity: string) => void
): T {
  const root = dirname(path);
  const inventory = dirname(root);
  const workspace = dirname(inventory);
  if (realpathSync(workspace) !== workspace)
    throw new StorageOperationRefusalError('recovery_required');
  const directory = lstatSync(inventory, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory())
    throw new StorageOperationRefusalError('recovery_required');
  const present = lstatSync(root, { throwIfNoEntry: false });
  if (present) {
    if (!present.isDirectory() || !lstatSync(path, { throwIfNoEntry: false })?.isFile())
      throw new StorageOperationRefusalError('recovery_required');
    return existing();
  }
  // The Data Root lock excludes a second Core. Only this serial worker can own this exact
  // deterministic sibling; it is outside the inventory and cannot be a published app.
  const stage = join(workspace, `.app-create-${appId}`);
  const orphan = lstatSync(stage, { throwIfNoEntry: false });
  if (orphan) {
    if (!orphan.isDirectory() || realpathSync(stage) !== stage)
      throw new StorageOperationRefusalError('recovery_required');
    rmSync(stage, { recursive: true });
  }
  mkdirSync(stage, { mode: 0o700 });
  const privatePath = join(stage, 'data.sqlite');
  let committed = false;
  try {
    const sqlite = new Database(privatePath);
    let result: T;
    try {
      configureOwnedSqlite(sqlite);
      applyAppMigrations(sqlite);
      result = create(sqlite, stage);
      committed = true;
      if (sqlite.pragma('wal_checkpoint(TRUNCATE)', { simple: true }) !== 0)
        throw new Error('App checkpoint failed.');
    } finally {
      if (sqlite.open) sqlite.close();
    }
    sync(privatePath);
    sync(stage);
    const publishedStats = lstatSync(privatePath);
    const publishedIdentity = `${publishedStats.dev}:${publishedStats.ino}`;
    if (!directory) mkdirSync(inventory, { mode: 0o700 });
    sync(workspace);
    if (realpathSync(inventory) !== inventory || lstatSync(root, { throwIfNoEntry: false }))
      throw new Error('App publication target changed.');
    renameSync(stage, root);
    sync(inventory);
    sync(workspace);
    onPublished?.(publishedIdentity);
    return result;
  } catch (error) {
    if (committed)
      throw new ControlStoreWorkerError(
        'commit-unknown',
        'unknown',
        undefined,
        undefined,
        undefined,
        {
          cause: error,
        }
      );
    rmSync(stage, { recursive: true });
    throw error;
  }
}

/** Restore only the admitted collection rows. Neither receipts nor Audit are read from the copy. */
function copyCollections(
  tx: StorageWriteTx,
  source: Database.Database,
  current: AppMetadataRow,
  saved: AppMetadataRow
) {
  const next = parseSchema(saved);
  changeTables(
    tx,
    parseSchema(current).collections.map(
      (c) => `DROP TABLE ${quoteIdent(collectionTableName(c.id))}`
    )
  );
  changeTables(tx, createSchemaDdl(next));
  for (const collection of next.collections) {
    const table = quoteIdent(collectionTableName(collection.id));
    const names = [
      'id',
      'revision',
      'created',
      'updated',
      'creator_kind',
      'creator_id',
      'creator_responsible_user_id',
      'last_mutator_kind',
      'last_mutator_id',
      'last_mutator_responsible_user_id',
      'create_request_id',
      'last_request_id',
      'write_schema_revision',
      ...collection.fields.map((f) => fieldColumnName(f.id)),
    ];
    const columns = names.map(quoteIdent).join(',');
    const row = `(${names.map(() => '?').join(',')})`;
    const batch: unknown[][] = [];
    function flush() {
      if (!batch.length) return;
      const inserted = tx.run(
        `INSERT INTO ${table} (${columns}) VALUES ${batch.map(() => row).join(',')}`,
        ...batch.flat()
      );
      if (inserted.changes !== batch.length) damaged();
      batch.length = 0;
    }
    for (const values of source
      .prepare<[], unknown[]>(`SELECT ${columns} FROM ${table}`)
      .raw()
      .iterate()) {
      batch.push(values);
      if (batch.length === 64) flush();
    }
    flush();
  }
}

/** A-GEN-21: restore from the verified private file inside the live app's one transaction. */
export function restoreSnapshot(
  ctx: StorageWriteContext,
  app: AppMetadataRow,
  input: {
    requestId: string;
    expectedAppRevision: number;
    snapshotId: string;
    proof: SnapshotProof | null;
    preserveExports?: boolean | undefined;
  },
  sender: { actor: ActorRef }
) {
  const { proof } = input;
  const { tx, dataRoot } = ctx;
  if (app.appRevision !== input.expectedAppRevision || app.lifecycle !== 'active')
    throw new StorageOperationRefusalError('conflict');
  if (!dataRoot || !proof?.restore || proof.restore.metadata.snapshotId !== input.snapshotId)
    damaged();
  const { workspaceId, appId } = app;
  const path = join(
    dirname(snapshotStage({ dataRoot, workspaceId, appId, snapshotId: proof.metadata.snapshotId })),
    'restore'
  );
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    realpathSync(path) !== path ||
    stat.size !== proof.restore.bytes ||
    stat.ctimeMs !== proof.restore.ctimeMs ||
    `${stat.dev}:${stat.ino}` !== proof.restore.identity
  )
    damaged();
  if (proof.bytes > MAX_RESTORE_BYTES || stat.size > MAX_RESTORE_BYTES)
    throw new StorageOperationRefusalError('limit_exceeded');
  const source = openAppDbReadOnly(path);
  try {
    const saved = verifyMetadata(
      source.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
      lightAppRoot(dataRoot, workspaceId, appId),
      workspaceId,
      appId
    );
    const expected = proof.restore.metadata;
    if (
      saved.schemaDigest !== expected.definitionVersion ||
      saved.schemaRevision !== expected.schemaRevision ||
      saved.appRevision !== expected.appRevision ||
      saved.lifecycle !== 'active'
    )
      damaged();
    if (
      input.preserveExports &&
      findChangedExports(parseSchema(app), parseSchema(saved)).length > 0
    ) {
      throw new StorageOperationRefusalError('action_export_protected', {
        owner: 'Light Apps',
        check: 'preserve-exports',
        stage: 'execute',
      });
    }
    publishSnapshot(dataRoot, tx, app, proof);
    copyCollections(tx, source, app, saved);
    const actorCols = encodePrincipalColumns(sender.actor);
    const changed = tx.run(
      `UPDATE app_metadata SET app_revision=app_revision+1,schema_revision=?,schema_digest=?,kernel_format_version=?,definition_source_entry_id=?,definition_source_digest=?,updated_at=?,last_mutator_kind=?,last_mutator_id=?,last_mutator_responsible_user_id=?,last_request_id=? WHERE app_id=? AND app_revision=? AND lifecycle='active'`,
      saved.schemaRevision,
      saved.schemaDigest,
      saved.kernelFormatVersion,
      saved.definitionSourceEntryId,
      saved.definitionSourceDigest,
      ctx.now,
      actorCols.kind,
      actorCols.id,
      actorCols.responsibleUserId,
      input.requestId,
      appId,
      input.expectedAppRevision
    );
    if (changed.changes !== 1) damaged();
    return app.appRevision + 1;
  } finally {
    source.close();
  }
}

function damaged(): never {
  throw new StorageOperationRefusalError('recovery_required');
}

/** The worker publishes this private directory only after the registered write has committed. */
export function initializeApp(
  ctx: StorageWriteContext,
  input: {
    appId: string;
    workspaceId: string;
    requestId: string;
    actor: ActorRef;
    schema: LightAppAdmittedSchema;
    source: LightAppDefinitionSource | null;
  }
) {
  if (!ctx.appStage) damaged();
  const { appId, workspaceId, requestId, actor } = input;
  const { schema, source } = input;
  const schemaJson = JSON.stringify(schema);
  const hash = sha256Hex(schemaJson);
  writeDurableFile(join(ctx.appStage, 'definitions', `${hash}.json`), schemaJson);
  changeTables(ctx.tx, createSchemaDdl(schema));
  const actorCols = encodePrincipalColumns(actor);
  const inserted = ctx.tx.run(
    `INSERT INTO app_metadata (
       app_id,workspace_id,schema_version,app_revision,schema_revision,schema_digest,
       definition_source_entry_id,definition_source_digest,lifecycle,created_at,updated_at,
       creator_kind,creator_id,creator_responsible_user_id,
       last_mutator_kind,last_mutator_id,last_mutator_responsible_user_id,
       create_request_id,last_request_id
     ) VALUES (?,?,1,1,1,?,?,?,'active',?,?,?,?,?,?,?,?,?,?)`,
    appId,
    workspaceId,
    `sha256:${hash}`,
    source?.entryId ?? null,
    source?.digest ?? null,
    ctx.now,
    ctx.now,
    actorCols.kind,
    actorCols.id,
    actorCols.responsibleUserId,
    actorCols.kind,
    actorCols.id,
    actorCols.responsibleUserId,
    requestId,
    requestId
  );
  if (inserted.changes !== 1) damaged();
}

const StrictDefinitionSourceSchema = z.strictObject({
  entryId: z.string().min(1),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

interface LegacyAppMetadataRow {
  readonly app_id: string;
  readonly workspace_id: string;
  readonly title: string;
  readonly purpose: string;
  readonly app_revision: number;
  readonly schema_revision: number;
  readonly schema_digest: string;
  readonly schema_json: string;
  readonly lifecycle: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly creator_json: string;
  readonly last_mutator_json: string;
  readonly create_request_id: string;
  readonly last_request_id: string;
  readonly kernel_format_version: number;
  readonly definition_source_json: string | null;
}

/** Result of one lossless S3 Light App SQLite conversion (`S3 §4.2`, `DA-1`). */
export interface ConvertedLightAppSummary {
  readonly converted: boolean;
  readonly alreadyS3: boolean;
  readonly appId: string | null;
  readonly workspaceId: string | null;
  readonly appRevision: number | null;
  readonly schemaRevision: number | null;
  readonly schemaDigest: string | null;
  readonly kernelFormatVersion: number | null;
  readonly convertedCollectionTables: number;
  readonly convertedRecordCount: number;
}

/** Shared input contract between S2 stopped conversion and S3 physical App DB conversion (`S3 §4.2`). */
export interface ConvertLightAppSqliteInput {
  readonly workspaceId: string;
  readonly appId: string;
  readonly sqlitePath: string;
  readonly appRoot: string;
  readonly role: 'live' | 'snapshot';
  readonly snapshotId: string | null;
  readonly definitionJson: string;
  readonly expectedDefinitionVersion: string;
  readonly targetKernelFormatVersion: number;
}

/** Shared result contract returned by `convertLightAppSqliteForA1` for S2 resealing and verification. */
export interface ConvertLightAppSqliteResult {
  readonly appRevision: number;
  readonly schemaRevision: number;
  readonly definitionVersion: string;
  readonly kernelFormatVersion: number;
}

/** Function type for the shared S3 physical Light App SQLite converter (`live` and `snapshot`). */
export type ConvertLightAppSqliteForA1Fn = (
  input: ConvertLightAppSqliteInput
) => ConvertLightAppSqliteResult;

function conversionRefusal(check: string, cause?: unknown): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Light Apps',
    check,
    stage: 'validate',
    ...(cause !== undefined ? { cause } : {}),
  });
}

function parseStrictPrincipalJson(raw: unknown, check: string) {
  if (typeof raw !== 'string') conversionRefusal(check);
  let parsed: unknown;
  try {
    parsed = parseStrictJsonText(raw);
  } catch (error) {
    conversionRefusal(check, error);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    conversionRefusal(check);
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.some((k) => k !== 'kind' && k !== 'id' && k !== 'responsibleUserId')) {
    conversionRefusal(check);
  }
  const actor = ActorRefSchema.safeParse(parsed);
  if (!actor.success) conversionRefusal(check, actor.error);
  return encodePrincipalColumns(actor.data);
}

function listCollectionTables(sqlite: Database.Database): string[] {
  return sqlite
    .prepare<[], { readonly name: string }>(
      `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'c\\_%' ESCAPE '\\'
         ORDER BY name`
    )
    .all()
    .map((row) => row.name);
}

function tableColumnNames(sqlite: Database.Database, table: string): Set<string> {
  const rows = sqlite.pragma(`table_info(${quoteIdent(table)})`) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function cleanupStagedDbFiles(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

/**
 * Losslessly converts a populated or empty pre-0004 Light App SQLite database to S3 §4.2 format
 * in place via an atomic staged copy, refusing before modifying any unsupported or damaged root.
 *
 * Preserves App identity, Workspace ownership, lifecycle, revisions, definition source, request IDs,
 * typed principals on `app_metadata` and every `c_*` collection table, every typed business row,
 * and verified `definitions/<sha256>.json` digests (`S3 §4.2`, `DA-1`).
 */
export function convertPreS3LightAppInPlace(input: {
  readonly sqlitePath: string;
  readonly appRoot: string;
  readonly workspaceId?: string | undefined;
  readonly appId?: string | undefined;
  readonly expectedDefinitionJson?: string | undefined;
}): ConvertedLightAppSummary {
  const { sqlitePath, appRoot, expectedDefinitionJson } = input;
  const stat = lstatSync(sqlitePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    conversionRefusal('s3-convert-source-path');
  }

  // Phase 1: Complete read-only validation BEFORE opening any write handle or modifying any file.
  const inspect = openAppDbReadOnly(sqlitePath);
  let alreadyS3 = false;
  let populatedSchema: LightAppAdmittedSchema | null = null;
  let legacyMeta: LegacyAppMetadataRow | null = null;
  const legacyCollectionNames: string[] = [];
  let expectedRecordCount = 0;

  try {
    const metaCols = tableColumnNames(inspect, 'app_metadata');
    const hasS3Meta = metaCols.has('schema_version') && metaCols.has('creator_kind');
    const actualCollections = listCollectionTables(inspect);

    if (hasS3Meta) {
      for (const table of actualCollections) {
        const cols = tableColumnNames(inspect, table);
        if (cols.has('creator_json') || cols.has('last_mutator_json')) {
          conversionRefusal('s3-convert-mixed-collection-format');
        }
      }
      const rows = inspect.prepare<[], RawAppMetadataRow>(METADATA_SQL).all();
      if (rows.length > 1) conversionRefusal('s3-convert-multiple-owners');
      if (rows.length === 0) {
        if (actualCollections.length > 0) conversionRefusal('s3-convert-orphaned-collections');
        alreadyS3 = true;
        return {
          converted: false,
          alreadyS3: true,
          appId: null,
          workspaceId: null,
          appRevision: null,
          schemaRevision: null,
          schemaDigest: null,
          kernelFormatVersion: null,
          convertedCollectionTables: 0,
          convertedRecordCount: 0,
        };
      }
      const raw = rows[0]!;
      const expectedWorkspaceId = input.workspaceId ?? raw.workspaceId;
      const expectedAppId = input.appId ?? raw.appId;
      if (raw.workspaceId !== expectedWorkspaceId) {
        conversionRefusal('s3-convert-workspace-mismatch');
      }
      if (raw.appId !== expectedAppId) {
        conversionRefusal('s3-convert-app-mismatch');
      }
      if (raw.kernelFormatVersion !== LIGHT_APP_KERNEL_FORMAT_VERSION) {
        conversionRefusal('s3-convert-unsupported-kernel-version');
      }
      if (expectedDefinitionJson !== undefined) {
        const actualDigest = `sha256:${sha256Hex(expectedDefinitionJson)}`;
        if (actualDigest !== raw.schemaDigest) conversionRefusal('s3-convert-definition-mismatch');
        let parsedSchema: LightAppAdmittedSchema;
        try {
          parsedSchema = LightAppAdmittedSchemaSchema.parse(
            parseStrictJsonText(expectedDefinitionJson)
          );
        } catch (error) {
          conversionRefusal('s3-convert-schema-invalid', error);
        }
        if (
          parsedSchema.appId !== raw.appId ||
          parsedSchema.schemaRevision !== raw.schemaRevision
        ) {
          conversionRefusal('s3-convert-schema-identity-mismatch');
        }
      } else {
        verifyMetadata(rows, appRoot, expectedWorkspaceId, expectedAppId);
      }
      alreadyS3 = true;
      return {
        converted: false,
        alreadyS3: true,
        appId: raw.appId,
        workspaceId: raw.workspaceId,
        appRevision: raw.appRevision,
        schemaRevision: raw.schemaRevision,
        schemaDigest: raw.schemaDigest,
        kernelFormatVersion: raw.kernelFormatVersion,
        convertedCollectionTables: 0,
        convertedRecordCount: 0,
      };
    }

    // Legacy pre-0004 layout checks.
    for (const required of [
      'app_id',
      'workspace_id',
      'title',
      'purpose',
      'app_revision',
      'schema_revision',
      'schema_digest',
      'schema_json',
      'lifecycle',
      'created_at',
      'updated_at',
      'creator_json',
      'last_mutator_json',
      'create_request_id',
      'last_request_id',
      'kernel_format_version',
      'definition_source_json',
    ]) {
      if (!metaCols.has(required)) conversionRefusal('s3-convert-unsupported-schema');
    }

    const rows = inspect
      .prepare<[], LegacyAppMetadataRow>('SELECT * FROM app_metadata LIMIT 2')
      .all();
    if (rows.length > 1) conversionRefusal('s3-convert-multiple-owners');
    if (rows.length === 0) {
      if (actualCollections.length > 0) conversionRefusal('s3-convert-orphaned-collections');
    } else {
      legacyMeta = rows[0]!;
      if (
        legacyMeta.kernel_format_version !== LIGHT_APP_KERNEL_FORMAT_VERSION ||
        (legacyMeta.lifecycle !== 'active' && legacyMeta.lifecycle !== 'retired') ||
        !Number.isSafeInteger(legacyMeta.app_revision) ||
        legacyMeta.app_revision <= 0 ||
        !Number.isSafeInteger(legacyMeta.schema_revision) ||
        legacyMeta.schema_revision <= 0 ||
        !legacyMeta.create_request_id ||
        !legacyMeta.last_request_id
      ) {
        conversionRefusal('s3-convert-metadata-invalid');
      }
      if (input.workspaceId && legacyMeta.workspace_id !== input.workspaceId) {
        conversionRefusal('s3-convert-workspace-mismatch');
      }
      if (input.appId && legacyMeta.app_id !== input.appId) {
        conversionRefusal('s3-convert-app-mismatch');
      }
      if (!/^sha256:[0-9a-f]{64}$/.test(legacyMeta.schema_digest)) {
        conversionRefusal('s3-convert-schema-digest');
      }
      if (typeof legacyMeta.schema_json !== 'string') {
        conversionRefusal('s3-convert-schema-json');
      }
      if (`sha256:${sha256Hex(legacyMeta.schema_json)}` !== legacyMeta.schema_digest) {
        conversionRefusal('s3-convert-schema-digest-mismatch');
      }

      // Verify definition bytes on disk (or caller-verified snapshot definition) agree byte-for-byte.
      const definitionText =
        expectedDefinitionJson !== undefined
          ? expectedDefinitionJson
          : readVerifiedAppDefinition(appRoot, legacyMeta.schema_digest).toString('utf8');
      if (
        `sha256:${sha256Hex(definitionText)}` !== legacyMeta.schema_digest ||
        definitionText !== legacyMeta.schema_json
      ) {
        conversionRefusal('s3-convert-definition-mismatch');
      }

      let parsedSchema: LightAppAdmittedSchema;
      try {
        parsedSchema = LightAppAdmittedSchemaSchema.parse(parseStrictJsonText(definitionText));
      } catch (error) {
        conversionRefusal('s3-convert-schema-invalid', error);
      }
      if (
        parsedSchema.appId !== legacyMeta.app_id ||
        parsedSchema.schemaRevision !== legacyMeta.schema_revision ||
        parsedSchema.title !== legacyMeta.title ||
        parsedSchema.purpose !== legacyMeta.purpose
      ) {
        conversionRefusal('s3-convert-schema-identity-mismatch');
      }
      populatedSchema = parsedSchema;

      // Validate principals and optional definition_source_json strictly before writing anything.
      parseStrictPrincipalJson(legacyMeta.creator_json, 's3-convert-creator-json');
      parseStrictPrincipalJson(legacyMeta.last_mutator_json, 's3-convert-last-mutator-json');
      if (legacyMeta.definition_source_json !== null) {
        let parsedSource: unknown;
        try {
          parsedSource = parseStrictJsonText(legacyMeta.definition_source_json);
        } catch (error) {
          conversionRefusal('s3-convert-definition-source-json', error);
        }
        const checkedSource = StrictDefinitionSourceSchema.safeParse(parsedSource);
        if (!checkedSource.success) {
          conversionRefusal('s3-convert-definition-source-json', checkedSource.error);
        }
      }

      // Verify every collection table matches the admitted schema and every business row is valid.
      const expectedCollectionNames = new Set(
        parsedSchema.collections.map((c) => collectionTableName(c.id))
      );
      if (
        actualCollections.length !== expectedCollectionNames.size ||
        actualCollections.some((name) => !expectedCollectionNames.has(name))
      ) {
        conversionRefusal('s3-convert-collection-mismatch');
      }
      for (const collection of parsedSchema.collections) {
        const table = collectionTableName(collection.id);
        const cols = tableColumnNames(inspect, table);
        const isLegacy = cols.has('creator_json') && cols.has('last_mutator_json');
        const isTyped = cols.has('creator_kind') && cols.has('last_mutator_kind');
        if (isLegacy === isTyped) conversionRefusal('s3-convert-collection-columns');
        for (const field of collection.fields) {
          if (!cols.has(fieldColumnName(field.id))) {
            conversionRefusal('s3-convert-collection-field-missing');
          }
        }
        if (isLegacy) {
          legacyCollectionNames.push(table);
          for (const row of inspect
            .prepare<[], Record<string, unknown>>(`SELECT * FROM ${quoteIdent(table)}`)
            .iterate()) {
            if (
              typeof row.id !== 'string' ||
              row.id.length === 0 ||
              typeof row.revision !== 'number' ||
              !Number.isSafeInteger(row.revision) ||
              row.revision <= 0 ||
              typeof row.write_schema_revision !== 'number' ||
              !Number.isSafeInteger(row.write_schema_revision) ||
              row.write_schema_revision <= 0 ||
              typeof row.created !== 'string' ||
              row.created.length === 0 ||
              typeof row.updated !== 'string' ||
              row.updated.length === 0 ||
              typeof row.create_request_id !== 'string' ||
              row.create_request_id.length === 0 ||
              typeof row.last_request_id !== 'string' ||
              row.last_request_id.length === 0
            ) {
              conversionRefusal('s3-convert-record-invalid');
            }
            parseStrictPrincipalJson(row.creator_json, 's3-convert-record-creator');
            parseStrictPrincipalJson(row.last_mutator_json, 's3-convert-record-mutator');
            expectedRecordCount += 1;
          }
        }
      }
    }
  } finally {
    inspect.close();
  }

  if (alreadyS3) {
    return {
      converted: false,
      alreadyS3: true,
      appId: null,
      workspaceId: null,
      appRevision: null,
      schemaRevision: null,
      schemaDigest: null,
      kernelFormatVersion: null,
      convertedCollectionTables: 0,
      convertedRecordCount: 0,
    };
  }

  // Phase 2: Atomic staged conversion on a private sibling copy (original stays byte-identical on any error).
  const stagePath = join(
    dirname(sqlitePath),
    `.s3-app-convert-${process.pid}-${randomUUID()}.sqlite`
  );
  try {
    copyFileSync(sqlitePath, stagePath);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${sqlitePath}${suffix}`)) {
        copyFileSync(`${sqlitePath}${suffix}`, `${stagePath}${suffix}`);
      }
    }

    const staged = new Database(stagePath);
    let convertedRecordCount = 0;
    try {
      configureOwnedSqlite(staged);

      // 2a. Convert legacy `c_*` collection tables on the private staged copy with FK verification.
      if (populatedSchema && legacyCollectionNames.length > 0) {
        const legacySet = new Set(legacyCollectionNames);
        const fullDdl = createSchemaDdl(populatedSchema);
        staged.pragma('foreign_keys = OFF');
        try {
          for (const collection of populatedSchema.collections) {
            const table = collectionTableName(collection.id);
            if (!legacySet.has(table)) continue;
            const quotedTable = quoteIdent(table);
            const tempTable = `${table}_s3_conv`;
            const quotedTemp = quoteIdent(tempTable);
            const tableDdl = fullDdl.filter(
              (stmt) =>
                stmt.startsWith(`CREATE TABLE ${quotedTable} `) ||
                stmt.includes(` ON ${quotedTable} `)
            );
            if (tableDdl.length === 0) conversionRefusal('s3-convert-ddl-missing');
            staged.exec(
              tableDdl[0]!.replace(`CREATE TABLE ${quotedTable} `, `CREATE TABLE ${quotedTemp} `)
            );
            const fieldCols = collection.fields.map((field) => fieldColumnName(field.id));
            const targetCols = [
              'id',
              'revision',
              'created',
              'updated',
              'creator_kind',
              'creator_id',
              'creator_responsible_user_id',
              'last_mutator_kind',
              'last_mutator_id',
              'last_mutator_responsible_user_id',
              'create_request_id',
              'last_request_id',
              'write_schema_revision',
              ...fieldCols,
            ];
            const insertStmt = staged.prepare(
              `INSERT INTO ${quotedTemp} (${targetCols.map(quoteIdent).join(', ')}) VALUES (${targetCols.map(() => '?').join(', ')})`
            );
            for (const row of staged
              .prepare<[], Record<string, unknown>>(`SELECT * FROM ${quotedTable} ORDER BY id`)
              .all()) {
              const creator = parseStrictPrincipalJson(
                row.creator_json,
                's3-convert-record-creator'
              );
              const mutator = parseStrictPrincipalJson(
                row.last_mutator_json,
                's3-convert-record-mutator'
              );
              insertStmt.run(
                row.id,
                row.revision,
                row.created,
                row.updated,
                creator.kind,
                creator.id,
                creator.responsibleUserId,
                mutator.kind,
                mutator.id,
                mutator.responsibleUserId,
                row.create_request_id,
                row.last_request_id,
                row.write_schema_revision,
                ...fieldCols.map((col) => row[col] ?? null)
              );
              convertedRecordCount += 1;
            }
            staged.exec(`DROP TABLE ${quotedTable}`);
            staged.exec(`ALTER TABLE ${quotedTemp} RENAME TO ${quotedTable}`);
            for (const indexSql of tableDdl.slice(1)) {
              staged.exec(indexSql);
            }
          }
        } finally {
          staged.pragma('foreign_keys = ON');
        }
        const fkViolations = staged.pragma('foreign_key_check') as unknown[];
        if (fkViolations.length > 0) conversionRefusal('s3-convert-fk-violation');
      }

      // 2b. Apply 0004 lossless `app_metadata` migration via the single Drizzle journal owner.
      applyAppMigrations(staged);

      // 2c. Full post-conversion verification before atomic swap.
      const integrity = staged.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') conversionRefusal('s3-convert-integrity-check');
      const fkCheck = staged.pragma('foreign_key_check') as unknown[];
      if (fkCheck.length > 0) conversionRefusal('s3-convert-fk-violation');

      if (legacyMeta && populatedSchema) {
        const rawRows = staged.prepare<[], RawAppMetadataRow>(METADATA_SQL).all();
        if (rawRows.length !== 1) conversionRefusal('s3-convert-post-metadata-missing');
        if (expectedDefinitionJson === undefined) {
          verifyMetadata(rawRows, appRoot, legacyMeta.workspace_id, legacyMeta.app_id);
        }
        let verifiedCount = 0;
        for (const collection of populatedSchema.collections) {
          for (const row of staged
            .prepare<[], Record<string, unknown>>(
              `SELECT * FROM ${quoteIdent(collectionTableName(collection.id))} ORDER BY id`
            )
            .iterate()) {
            projectRecord(collection, populatedSchema.schemaRevision, row);
            verifiedCount += 1;
          }
        }
        if (verifiedCount !== expectedRecordCount) {
          conversionRefusal('s3-convert-record-count-mismatch');
        }
      }

      if (staged.pragma('wal_checkpoint(TRUNCATE)', { simple: true }) !== 0) {
        conversionRefusal('s3-convert-checkpoint');
      }
    } finally {
      if (staged.open) staged.close();
    }

    sync(stagePath);
    renameSync(stagePath, sqlitePath);
    rmSync(`${sqlitePath}-wal`, { force: true });
    rmSync(`${sqlitePath}-shm`, { force: true });
    cleanupStagedDbFiles(stagePath);
    sync(dirname(sqlitePath));

    return {
      converted: true,
      alreadyS3: false,
      appId: legacyMeta?.app_id ?? null,
      workspaceId: legacyMeta?.workspace_id ?? null,
      appRevision: legacyMeta?.app_revision ?? null,
      schemaRevision: legacyMeta?.schema_revision ?? null,
      schemaDigest: legacyMeta?.schema_digest ?? null,
      kernelFormatVersion: legacyMeta?.kernel_format_version ?? null,
      convertedCollectionTables: legacyCollectionNames.length,
      convertedRecordCount,
    };
  } catch (error) {
    cleanupStagedDbFiles(stagePath);
    throw error;
  }
}

/**
 * Shared S3 physical Light App SQLite converter invoked by S2's stopped converter for BOTH live
 * `data.sqlite` and every staged historical/pre-change snapshot (`S3 §4.2`, `DA-1`).
 *
 * Refuses unsupported kernel format versions, mismatched definitions, or damaged populated roots
 * before modifying the staged SQLite file.
 */
export const convertLightAppSqliteForA1: ConvertLightAppSqliteForA1Fn = (
  input: ConvertLightAppSqliteInput
): ConvertLightAppSqliteResult => {
  if (input.targetKernelFormatVersion !== LIGHT_APP_KERNEL_FORMAT_VERSION) {
    conversionRefusal('s3-convert-unsupported-kernel-version');
  }
  if (input.role === 'snapshot' && (!input.snapshotId || input.snapshotId.length === 0)) {
    conversionRefusal('s3-convert-missing-snapshot-id');
  }
  if (input.role === 'live' && input.snapshotId !== null) {
    conversionRefusal('s3-convert-unexpected-snapshot-id');
  }
  const actualDigest = `sha256:${sha256Hex(input.definitionJson)}`;
  if (actualDigest !== input.expectedDefinitionVersion) {
    conversionRefusal('s3-convert-definition-mismatch');
  }
  const summary = convertPreS3LightAppInPlace({
    sqlitePath: input.sqlitePath,
    appRoot: input.appRoot,
    workspaceId: input.workspaceId,
    appId: input.appId,
    expectedDefinitionJson: input.definitionJson,
  });
  if (
    summary.appRevision === null ||
    summary.schemaRevision === null ||
    summary.schemaDigest === null ||
    summary.kernelFormatVersion === null
  ) {
    conversionRefusal('s3-convert-empty-populated-source');
  }
  return {
    appRevision: summary.appRevision,
    schemaRevision: summary.schemaRevision,
    definitionVersion: summary.schemaDigest,
    kernelFormatVersion: summary.kernelFormatVersion,
  };
};
