import {
  readCanonicalTextFileAsync,
  syncCanonicalDirectory,
  syncCanonicalDirectoryAsync,
  syncCanonicalTree,
  syncCanonicalTreeAsync,
  writeCanonicalFileAtomicAsync,
} from '@openkit/storage';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';

export type {
  AgentEnvironmentPackageSnapshotReadRecord,
  AgentEnvironmentPackageSnapshotRecord,
} from '../storage/workspace-file-records.js';
export {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
  listExportableAgentEnvironmentPackageSnapshots,
  snapshotDigest,
} from '../storage/workspace-file-records.js';

import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { lstat as lstatAsync, readdir as readdirAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import type { WorkspaceDb } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  type AgentEnvironmentPackageSnapshotRecord,
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
  assertPathSegment,
  assertWorkspaceOwner,
  launchesRoot,
  launchesRootAtDatabasePath,
  readSnapshotRecord,
  readSnapshotRecordAsync,
  snapshotDigest,
  validateSnapshotRecord,
} from '../storage/workspace-file-records.js';

/**
 * Reads the canonical SessionCompatibilityKey projected by the AEP resolver.
 *
 * @param environmentPackage Admitted package or non-dispatchable planning metadata.
 * @returns The existing session-static key, before backend path materialization.
 */
export function sessionCompatibilityKeyFromPackage(
  environmentPackage: Pick<AgentEnvironmentPackage, 'extensions'>
): string {
  return (
    environmentPackage.extensions.openkit as {
      sessionWorkspace: SessionWorkspaceMaterializationPlan;
    }
  ).sessionWorkspace.compatibilityKey.digest;
}

/** Input for recording an AEP snapshot. */
export interface RecordAgentEnvironmentPackageSnapshotInput {
  /** Full parsed version 1 AEP snapshot. The helper stores only its redacted form. */
  readonly environmentPackage: AgentEnvironmentPackage;
  /** Record creation timestamp. */
  readonly createdAt: string;
}

/**
 * Persists one immutable, redacted AEP snapshot in the workspace ledger.
 *
 * @param workspaceDb Open workspace database.
 * @param input AEP snapshot input.
 * @returns Stored snapshot record.
 */
/** Prepares one validated, redacted AEP snapshot record without performing filesystem I/O. */
function prepareSnapshotRecord(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  input: RecordAgentEnvironmentPackageSnapshotInput
): AgentEnvironmentPackageSnapshotRecord {
  try {
    const snapshot = AgentEnvironmentPackageSchema.parse(
      redactAgentEnvironmentPackageSnapshot(input.environmentPackage)
    );
    return validateSnapshotRecord(workspaceDb, {
      snapshotId: snapshot.snapshotId,
      workspaceId: snapshot.scope.workspaceId,
      turnId: snapshot.scope.turnId,
      threadId: snapshot.scope.threadId,
      launchId: snapshot.scope.launchId,
      agentId: snapshot.agent.agentId,
      packageId: snapshot.packageId,
      runtimeKind: snapshot.agent.runtimeKind,
      backendKind: snapshot.backend.preferred,
      contentDigest: snapshotDigest(snapshot),
      snapshot,
      createdAt: input.createdAt,
    });
  } catch (cause) {
    throw new AgentEnvironmentSnapshotPreparationError(cause);
  }
}

export function recordAgentEnvironmentPackageSnapshot(
  workspaceDb: WorkspaceDb,
  input: RecordAgentEnvironmentPackageSnapshotInput
): AgentEnvironmentPackageSnapshotRecord {
  const record = prepareSnapshotRecord(workspaceDb, input);
  return writeSnapshotRecord(workspaceDb, record);
}

/**
 * Reads one durable AEP snapshot record or throws when missing.
 *
 * @param workspaceDb Open workspace database.
 * @param workspaceId Workspace id.
 * @param snapshotId AEP snapshot id.
 * @returns Stored AEP snapshot record.
 */
export function requireAgentEnvironmentPackageSnapshot(
  workspaceDb: WorkspaceDb,
  workspaceId: string,
  snapshotId: string
): AgentEnvironmentPackageSnapshotReadRecord {
  assertWorkspaceOwner(workspaceDb, workspaceId);
  assertPathSegment(snapshotId, 'snapshot id');
  const startedAt = performance.now();
  try {
    const root = launchesRoot(workspaceDb);
    let owner: { path: string; launchId: string } | undefined;
    if (existsSync(root)) {
      if (!lstatSync(root).isDirectory()) {
        throw new Error('Agent environment package session root must be a directory.');
      }
      // Snapshot ids are opaque retained data: locate the filename without decoding history.
      for (const sessionEntry of readdirSync(root, { withFileTypes: true })) {
        if (sessionEntry.isSymbolicLink()) {
          throw new Error(
            `Agent environment package session path is symbolic: ${sessionEntry.name}`
          );
        }
        if (!sessionEntry.isDirectory()) continue;
        const snapshotsRoot = join(root, sessionEntry.name, 'aep-snapshots');
        if (!existsSync(snapshotsRoot)) continue;
        if (!lstatSync(snapshotsRoot).isDirectory()) {
          throw new Error(
            `Agent environment package snapshot root must be a directory: ${sessionEntry.name}`
          );
        }
        const filename = `${snapshotId}.json`;
        // Filesystem case folding must not turn a different retained id into this record's owner.
        if (!readdirSync(snapshotsRoot).includes(filename)) continue;
        const path = join(snapshotsRoot, filename);
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (!entry) continue;
        if (entry.isSymbolicLink()) {
          throw new Error(
            `Agent environment package snapshot path is symbolic: ${snapshotId}.json`
          );
        }
        if (!entry.isFile()) continue;
        // Only an actual named record owns a session id; unrelated directory names are ignored.
        assertPathSegment(sessionEntry.name, 'launch ID');
        // Export refuses duplicate ids rather than choosing by createdAt; lookup stays fail-closed.
        if (owner) throw new Error(`Duplicate agent environment package snapshot: ${snapshotId}`);
        owner = { path, launchId: sessionEntry.name };
      }
    }
    if (!owner) {
      throw new Error(`Agent environment package snapshot not found: ${snapshotId}`);
    }
    return readSnapshotRecord(workspaceDb, owner.path, owner.launchId, snapshotId);
  } finally {
    try {
      const durationMs = performance.now() - startedAt;
      if (durationMs >= 100) {
        console.error(
          JSON.stringify({
            stage: 'aep-lookup',
            durationMs: Math.round(durationMs),
            timestamp: new Date().toISOString(),
            workspaceId: workspaceDb.workspaceId,
            packageSnapshotId: snapshotId,
          })
        );
      }
    } catch {
      // Diagnostics must not change the owning operation.
    }
  }
}

/**
 * Reads the one snapshot a durable record names, or null only for definite absence.
 *
 * Callers that already hold an AgentSession and snapshot id use this instead of the export listing,
 * so an unrelated malformed snapshot cannot fail their read. A snapshot that exists but does not
 * validate still throws. Permission and I/O failures propagate; noncanonical entries refuse.
 *
 * @param workspaceDb Open workspace database.
 * @param workspaceId Workspace id.
 * @param launchId AgentSession that owns the snapshot.
 * @param snapshotId AEP snapshot id.
 * @returns Stored AEP snapshot record, or null when its canonical location is definitely absent.
 * @throws Error for inaccessible storage, noncanonical entries or invalid retained bytes.
 */
export function findNamedAgentEnvironmentPackageSnapshot(
  workspaceDb: WorkspaceDb,
  workspaceId: string,
  launchId: string,
  snapshotId: string
): AgentEnvironmentPackageSnapshotReadRecord | null {
  assertWorkspaceOwner(workspaceDb, workspaceId);
  const path = snapshotPath(workspaceDb, launchId, snapshotId);

  const root = launchesRoot(workspaceDb);
  return findNamedSnapshotAtPath(workspaceDb, root, path, launchId, snapshotId);
}

/**
 * Reads the original immutable snapshot in the canonical live Workspace namespace.
 * Native callers first resolve the original live attempt; this is only a file selector,
 * not a database handle, admission proof, connection or new retained record.
 * Existing handle-based callers retain their exact physical/custom-root namespace.
 */
export function findNamedAgentEnvironmentPackageSnapshotAtDataRoot(
  dataRoot: string,
  workspaceId: string,
  launchId: string,
  snapshotId: string
): AgentEnvironmentPackageSnapshotReadRecord | null {
  assertPathSegment(workspaceId, 'Workspace id');
  assertPathSegment(launchId, 'launch ID');
  assertPathSegment(snapshotId, 'snapshot id');
  const root = launchesRootAtDatabasePath(workspaceDbPath(dataRoot, workspaceId));
  const path = join(root, launchId, 'aep-snapshots', `${snapshotId}.json`);
  return findNamedSnapshotAtPath({ workspaceId }, root, path, launchId, snapshotId);
}

/** Shared original immutable-file checks; ownership metadata is not a pretend SQLite handle. */
function findNamedSnapshotAtPath(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  root: string,
  path: string,
  launchId: string,
  snapshotId: string
): AgentEnvironmentPackageSnapshotReadRecord | null {
  // Inspect only the named path. Missing entries prove absence; unreadable storage does not.
  // Parent checks also refuse links and non-directories before a child can appear missing.
  for (const directory of [dirname(root), root, join(root, launchId), dirname(path)]) {
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isDirectory()) {
      throw new Error(
        `Agent environment package snapshot parent is not a canonical directory: ${snapshotId}`
      );
    }
  }
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;

  return readSnapshotRecord(workspaceDb, path, launchId, snapshotId);
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

async function lstatOrNullAsync(path: string) {
  try {
    return await lstatAsync(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

async function findNamedSnapshotAtPathAsync(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  root: string,
  path: string,
  launchId: string,
  snapshotId: string
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  for (const directory of [dirname(root), root, join(root, launchId), dirname(path)]) {
    const entry = await lstatOrNullAsync(directory);
    if (!entry) return null;
    if (!entry.isDirectory()) {
      throw new Error(
        `Agent environment package snapshot parent is not a canonical directory: ${snapshotId}`
      );
    }
  }
  if (!(await lstatOrNullAsync(path))) return null;
  return await readSnapshotRecordAsync(workspaceDb, path, launchId, snapshotId);
}

/** Closed-handle snapshot locator so async callers never hold SQLite open across an await. */
export type WorkspaceSnapshotRootRef =
  | WorkspaceDb
  | { readonly workspaceId: string; readonly databasePath: string };

function resolveAsyncSnapshotOwner(
  owner: WorkspaceSnapshotRootRef,
  workspaceId: string
): { readonly ownerRef: Pick<WorkspaceDb, 'workspaceId'>; readonly root: string } {
  if ('databasePath' in owner) {
    if (owner.workspaceId !== workspaceId) {
      throw new Error(`Workspace snapshot owner mismatch: ${workspaceId}`);
    }
    return {
      ownerRef: { workspaceId: owner.workspaceId },
      root: launchesRootAtDatabasePath(owner.databasePath),
    };
  }
  assertWorkspaceOwner(owner, workspaceId);
  return { ownerRef: owner, root: launchesRoot(owner) };
}

/** Off-loop async variant of {@link findNamedAgentEnvironmentPackageSnapshot}. */
export async function findNamedAgentEnvironmentPackageSnapshotAsync(
  workspaceDb: WorkspaceSnapshotRootRef,
  workspaceId: string,
  launchId: string,
  snapshotId: string
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  const { ownerRef, root } = resolveAsyncSnapshotOwner(workspaceDb, workspaceId);
  assertPathSegment(launchId, 'launch ID');
  assertPathSegment(snapshotId, 'snapshot id');
  const path = join(root, launchId, 'aep-snapshots', `${snapshotId}.json`);
  return await findNamedSnapshotAtPathAsync(ownerRef, root, path, launchId, snapshotId);
}

/** Off-loop async variant of {@link findNamedAgentEnvironmentPackageSnapshotAtDataRoot}. */
export async function findNamedAgentEnvironmentPackageSnapshotAtDataRootAsync(
  dataRoot: string,
  workspaceId: string,
  launchId: string,
  snapshotId: string
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  assertPathSegment(workspaceId, 'Workspace id');
  assertPathSegment(launchId, 'launch ID');
  assertPathSegment(snapshotId, 'snapshot id');
  const root = launchesRootAtDatabasePath(workspaceDbPath(dataRoot, workspaceId));
  const path = join(root, launchId, 'aep-snapshots', `${snapshotId}.json`);
  return await findNamedSnapshotAtPathAsync({ workspaceId }, root, path, launchId, snapshotId);
}

/** Off-loop async variant of {@link requireAgentEnvironmentPackageSnapshot}. */
export async function requireAgentEnvironmentPackageSnapshotAsync(
  workspaceDb: WorkspaceSnapshotRootRef,
  workspaceId: string,
  snapshotId: string
): Promise<AgentEnvironmentPackageSnapshotReadRecord> {
  const { ownerRef, root } = resolveAsyncSnapshotOwner(workspaceDb, workspaceId);
  assertPathSegment(snapshotId, 'snapshot id');
  let owner: { path: string; launchId: string } | undefined;
  const rootEntry = await lstatOrNullAsync(root);
  if (rootEntry) {
    if (!rootEntry.isDirectory()) {
      throw new Error('Agent environment package session root must be a directory.');
    }
    for (const sessionEntry of await readdirAsync(root, { withFileTypes: true })) {
      if (sessionEntry.isSymbolicLink()) {
        throw new Error(`Agent environment package session path is symbolic: ${sessionEntry.name}`);
      }
      if (!sessionEntry.isDirectory()) continue;
      const snapshotsRoot = join(root, sessionEntry.name, 'aep-snapshots');
      const snapshotsEntry = await lstatOrNullAsync(snapshotsRoot);
      if (!snapshotsEntry) continue;
      if (!snapshotsEntry.isDirectory()) {
        throw new Error(
          `Agent environment package snapshot root must be a directory: ${sessionEntry.name}`
        );
      }
      const filename = `${snapshotId}.json`;
      if (!(await readdirAsync(snapshotsRoot)).includes(filename)) continue;
      const path = join(snapshotsRoot, filename);
      const entry = await lstatOrNullAsync(path);
      if (!entry) continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`Agent environment package snapshot path is symbolic: ${snapshotId}.json`);
      }
      if (!entry.isFile()) continue;
      assertPathSegment(sessionEntry.name, 'launch ID');
      if (owner) throw new Error(`Duplicate agent environment package snapshot: ${snapshotId}`);
      owner = { path, launchId: sessionEntry.name };
    }
  }
  if (!owner) {
    throw new Error(`Agent environment package snapshot not found: ${snapshotId}`);
  }
  return await readSnapshotRecordAsync(ownerRef, owner.path, owner.launchId, snapshotId);
}

/** Captures a retained Session's exact named snapshot selection, including definite directory absence. */
export function readAgentEnvironmentPackageSnapshotInventory(
  workspaceDb: WorkspaceDb,
  launchId: string
): readonly string[] | null {
  assertPathSegment(launchId, 'launch ID');
  const root = launchesRoot(workspaceDb);
  const directory = join(root, launchId, 'aep-snapshots');
  for (const parent of [dirname(root), root, join(root, launchId), directory]) {
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isDirectory())
      throw new Error('Agent environment snapshot parent is not canonical.');
  }
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort();
}

/**
 * Replays exported redacted AEP snapshots into an imported workspace.
 *
 * @param workspaceDb Open target workspace database.
 * @param records Exported records already rewritten to the target workspace id.
 */
export function importAgentEnvironmentPackageSnapshots(
  workspaceDb: WorkspaceDb,
  records: readonly AgentEnvironmentPackageSnapshotRecord[]
): void {
  for (const record of records) {
    writeSnapshotRecord(workspaceDb, validateSnapshotRecord(workspaceDb, record));
  }
}

/**
 * Writes one validated immutable snapshot using atomic no-clobber publication.
 *
 * @param workspaceDb Workspace that owns the snapshot.
 * @param record Validated snapshot record.
 * @returns Newly written or existing identical record.
 * @throws Error when the same snapshot id already names different content.
 */
function writeSnapshotRecord(
  workspaceDb: WorkspaceDb,
  record: AgentEnvironmentPackageSnapshotRecord
): AgentEnvironmentPackageSnapshotRecord {
  const path = snapshotPath(workspaceDb, record.launchId, record.snapshotId);

  if (existsSync(path)) {
    return requireMatchingSnapshotRecord(workspaceDb, path, record);
  }

  try {
    writeFileAtomic(
      path,
      `${JSON.stringify(writeRetainedV1({ ...record, snapshot: 'retainedSnapshot' in record ? record.retainedSnapshot : record.snapshot }), null, 2)}\n`,
      undefined,
      'create'
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return requireMatchingSnapshotRecord(workspaceDb, path, record);
  }

  return readSnapshotRecord(workspaceDb, path, record.launchId, record.snapshotId);
}

/**
 * Returns an existing identical snapshot or rejects an immutable-id conflict.
 *
 * @param workspaceDb Workspace that owns the snapshot.
 * @param path Existing canonical file path.
 * @param expected Candidate record for the same id.
 * @returns Existing identical snapshot record.
 */
function requireMatchingSnapshotRecord(
  workspaceDb: WorkspaceDb,
  path: string,
  expected: AgentEnvironmentPackageSnapshotRecord
): AgentEnvironmentPackageSnapshotRecord {
  const existing = readSnapshotRecord(workspaceDb, path, expected.launchId, expected.snapshotId);

  if (
    existing.contentDigest === expected.contentDigest &&
    JSON.stringify(existing.retainedSnapshot) ===
      JSON.stringify('retainedSnapshot' in expected ? expected.retainedSnapshot : expected.snapshot)
  ) {
    // Identical replay must finish an interrupted publication acknowledgement.
    syncCanonicalTree(path);
    syncCanonicalDirectory(dirname(path));
    return existing;
  }

  throw new Error(`Agent environment package snapshot conflict: ${expected.snapshotId}`);
}

/**
 * Resolves the canonical snapshot file path.
 *
 * @param workspaceDb Workspace that owns the snapshot.
 * @param launchId launch directory id.
 * @param snapshotId Snapshot file id.
 * @returns Absolute canonical snapshot path.
 */
function snapshotPath(workspaceDb: WorkspaceDb, launchId: string, snapshotId: string): string {
  assertPathSegment(launchId, 'launch ID');
  assertPathSegment(snapshotId, 'snapshot id');
  return join(launchesRoot(workspaceDb), launchId, 'aep-snapshots', `${snapshotId}.json`);
}

function snapshotPathAtRoot(root: string, launchId: string, snapshotId: string): string {
  assertPathSegment(launchId, 'launch ID');
  assertPathSegment(snapshotId, 'snapshot id');
  return join(root, launchId, 'aep-snapshots', `${snapshotId}.json`);
}

/** Walks the canonical AEP snapshot parent chain in order, refusing links and non-directories. */
async function assertCanonicalSnapshotParentsAsync(
  root: string,
  launchId: string,
  allowMissingPrefix: boolean
): Promise<'present' | 'missing'> {
  const directory = join(root, launchId, 'aep-snapshots');
  for (const parent of [dirname(root), root, join(root, launchId), directory]) {
    const entry = await lstatOrNullAsync(parent);
    if (!entry) {
      if (allowMissingPrefix) return 'missing';
      throw new Error('Agent environment snapshot parent is not canonical.');
    }
    if (!entry.isDirectory()) {
      throw new Error('Agent environment snapshot parent is not canonical.');
    }
  }
  return 'present';
}

/** Off-loop async variant of {@link readAgentEnvironmentPackageSnapshotInventory}. */
export async function readAgentEnvironmentPackageSnapshotInventoryAsync(
  workspaceDb: WorkspaceSnapshotRootRef,
  launchId: string
): Promise<readonly string[] | null> {
  assertPathSegment(launchId, 'launch ID');
  const root =
    'databasePath' in workspaceDb
      ? launchesRootAtDatabasePath(workspaceDb.databasePath)
      : launchesRoot(workspaceDb);
  const status = await assertCanonicalSnapshotParentsAsync(root, launchId, true);
  if (status === 'missing') return null;
  const directory = join(root, launchId, 'aep-snapshots');
  return (await readdirAsync(directory)).filter((name) => name.endsWith('.json')).sort();
}

/** Structural async file capacity reservation accepted by off-loop AEP snapshot writers. */
export interface SnapshotFileReservation {
  recordWritten(bytes: number): void;
  assertAvailableAsync(): Promise<void>;
  release(): void;
  consumePrepared?(byteLength: number): SnapshotFileReservation;
}

/** Structural async file capacity owner accepted by off-loop AEP snapshot writers. */
export interface SnapshotFileAdmission {
  reserveAsync(
    writes: {
      readonly stagingBytes: bigint;
      readonly extractionBytes: bigint;
      readonly derivativeBytes: bigint;
      readonly publicationBytes: bigint;
    },
    priorityOrOptions?:
      | 'ordinary'
      | 'control'
      | { readonly priority?: 'ordinary' | 'control'; readonly signal?: AbortSignal }
  ): Promise<SnapshotFileReservation>;
}

/** Off-loop async variant of {@link recordAgentEnvironmentPackageSnapshot} using create-only atomic publication and explicit capacity admission. */
export async function recordAgentEnvironmentPackageSnapshotAsync(
  workspaceDb: WorkspaceSnapshotRootRef,
  input: RecordAgentEnvironmentPackageSnapshotInput,
  admission?: SnapshotFileAdmission | SnapshotFileReservation,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotRecord> {
  const ownerRef: Pick<WorkspaceDb, 'workspaceId'> = { workspaceId: workspaceDb.workspaceId };
  const root =
    'databasePath' in workspaceDb
      ? launchesRootAtDatabasePath(workspaceDb.databasePath)
      : launchesRoot(workspaceDb);
  const record = prepareSnapshotRecord(ownerRef, input);
  return await writeSnapshotRecordAsync(ownerRef, root, record, admission, signal);
}

/** Off-loop async variant of {@link importAgentEnvironmentPackageSnapshots}. */
export async function importAgentEnvironmentPackageSnapshotsAsync(
  workspaceDb: WorkspaceSnapshotRootRef,
  records: readonly AgentEnvironmentPackageSnapshotRecord[],
  admission?: SnapshotFileAdmission | SnapshotFileReservation,
  signal?: AbortSignal
): Promise<void> {
  const ownerRef: Pick<WorkspaceDb, 'workspaceId'> = { workspaceId: workspaceDb.workspaceId };
  const root =
    'databasePath' in workspaceDb
      ? launchesRootAtDatabasePath(workspaceDb.databasePath)
      : launchesRoot(workspaceDb);
  for (const record of records) {
    await writeSnapshotRecordAsync(
      ownerRef,
      root,
      validateSnapshotRecord(ownerRef, record),
      admission,
      signal
    );
  }
}

function parseExactSnapshotRecord(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  raw: string,
  launchId: string,
  snapshotId: string
): AgentEnvironmentPackageSnapshotReadRecord {
  let parseFailure: unknown;
  let hasParseFailure = false;
  let record: AgentEnvironmentPackageSnapshotReadRecord | undefined;
  try {
    record = readRetainedV1(JSON.parse(raw), (value) => validateSnapshotRecord(workspaceDb, value));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError || cause instanceof TypeError) {
      parseFailure = cause;
      hasParseFailure = true;
    } else {
      throw cause;
    }
  }
  if (hasParseFailure) throw new AgentEnvironmentSnapshotReadError(parseFailure);
  if (record!.launchId !== launchId || record!.snapshotId !== snapshotId) {
    throw new Error(`Agent environment package snapshot path mismatch: ${snapshotId}`);
  }
  return record!;
}

async function readExactSnapshotRecordAsync(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  root: string,
  path: string,
  launchId: string,
  snapshotId: string,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord> {
  await assertCanonicalSnapshotParentsAsync(root, launchId, false);
  const raw = await readCanonicalTextFileAsync(path, signal);
  return parseExactSnapshotRecord(workspaceDb, raw, launchId, snapshotId);
}

async function writeSnapshotRecordAsync(
  ownerRef: Pick<WorkspaceDb, 'workspaceId'>,
  root: string,
  record: AgentEnvironmentPackageSnapshotRecord,
  admission?: SnapshotFileAdmission | SnapshotFileReservation,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotRecord> {
  const path = snapshotPathAtRoot(root, record.launchId, record.snapshotId);
  const parentStatus = await assertCanonicalSnapshotParentsAsync(root, record.launchId, true);
  if (parentStatus === 'present' && (await lstatOrNullAsync(path))) {
    return await requireMatchingSnapshotRecordAsync(ownerRef, root, path, record, signal);
  }
  const serialized = `${JSON.stringify(
    writeRetainedV1({
      ...record,
      snapshot: 'retainedSnapshot' in record ? record.retainedSnapshot : record.snapshot,
    }),
    null,
    2
  )}\n`;
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  signal?.throwIfAborted();
  const reservation = !admission
    ? undefined
    : 'reserveAsync' in admission
      ? await admission.reserveAsync(
          {
            stagingBytes: BigInt(byteLength),
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes: 65_536n,
          },
          signal ? { signal } : 'ordinary'
        )
      : admission.consumePrepared
        ? admission.consumePrepared(byteLength)
        : admission;
  try {
    await writeCanonicalFileAtomicAsync(
      path,
      serialized,
      byteLength,
      reservation,
      undefined,
      'create',
      signal
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return await requireMatchingSnapshotRecordAsync(ownerRef, root, path, record, signal);
  }
  return await readExactSnapshotRecordAsync(
    ownerRef,
    root,
    path,
    record.launchId,
    record.snapshotId,
    signal
  );
}

async function requireMatchingSnapshotRecordAsync(
  ownerRef: Pick<WorkspaceDb, 'workspaceId'>,
  root: string,
  path: string,
  expected: AgentEnvironmentPackageSnapshotRecord,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotRecord> {
  const existing = await readExactSnapshotRecordAsync(
    ownerRef,
    root,
    path,
    expected.launchId,
    expected.snapshotId,
    signal
  );
  if (
    existing.contentDigest === expected.contentDigest &&
    JSON.stringify(existing.retainedSnapshot) ===
      JSON.stringify('retainedSnapshot' in expected ? expected.retainedSnapshot : expected.snapshot)
  ) {
    await syncCanonicalTreeAsync(path);
    await syncCanonicalDirectoryAsync(dirname(path));
    return existing;
  }
  throw new Error(`Agent environment package snapshot conflict: ${expected.snapshotId}`);
}
