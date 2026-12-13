import { syncCanonicalDirectory, syncCanonicalTree } from '@openkit/storage';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';

export type {
  AgentEnvironmentPackageSnapshotReadRecord,
  AgentEnvironmentPackageSnapshotRecord,
} from '../storage/workspace-file-records.js';
export {
  AgentEnvironmentSnapshotReadError,
  listExportableAgentEnvironmentPackageSnapshots,
  snapshotDigest,
} from '../storage/workspace-file-records.js';

import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { lstat as lstatAsync, readdir as readdirAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { writeRetainedV1 } from '@openkit/protocol';
import type { WorkspaceDb } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  type AgentEnvironmentPackageSnapshotRecord,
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

/** Local write-intent failure whose decoder cause stays private at publication. */
export class AgentEnvironmentSnapshotPreparationError extends Error {
  /** @param cause Private construction or validation failure. */
  constructor(cause: unknown) {
    super('The agent environment snapshot could not be prepared.', { cause });
  }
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
export function recordAgentEnvironmentPackageSnapshot(
  workspaceDb: WorkspaceDb,
  input: RecordAgentEnvironmentPackageSnapshotInput
): AgentEnvironmentPackageSnapshotRecord {
  let record: AgentEnvironmentPackageSnapshotRecord;
  try {
    const snapshot = AgentEnvironmentPackageSchema.parse(
      redactAgentEnvironmentPackageSnapshot(input.environmentPackage)
    );
    record = validateSnapshotRecord(workspaceDb, {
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

  return writeSnapshotRecord(workspaceDb, record);
}

/** Control-loop friendly async variant of {@link recordAgentEnvironmentPackageSnapshot}. */
export async function recordAgentEnvironmentPackageSnapshotAsync(
  workspaceDb: WorkspaceDb,
  input: RecordAgentEnvironmentPackageSnapshotInput
): Promise<AgentEnvironmentPackageSnapshotRecord> {
  let record: AgentEnvironmentPackageSnapshotRecord;
  try {
    const snapshot = AgentEnvironmentPackageSchema.parse(
      redactAgentEnvironmentPackageSnapshot(input.environmentPackage)
    );
    await yieldToMain();
    record = validateSnapshotRecord(workspaceDb, {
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

  await yieldToMain();
  const path = snapshotPath(workspaceDb, record.launchId, record.snapshotId);
  if (await lstatOrNullAsync(path)) {
    return await requireMatchingSnapshotRecordAsync(workspaceDb, path, record);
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
    return await requireMatchingSnapshotRecordAsync(workspaceDb, path, record);
  }
  await yieldToMain();
  return await readSnapshotRecordAsync(workspaceDb, path, record.launchId, record.snapshotId);
}

async function requireMatchingSnapshotRecordAsync(
  workspaceDb: WorkspaceDb,
  path: string,
  expected: AgentEnvironmentPackageSnapshotRecord
): Promise<AgentEnvironmentPackageSnapshotRecord> {
  const existing = await readSnapshotRecordAsync(
    workspaceDb,
    path,
    expected.launchId,
    expected.snapshotId
  );
  if (
    existing.contentDigest === expected.contentDigest &&
    JSON.stringify(existing.retainedSnapshot) ===
      JSON.stringify('retainedSnapshot' in expected ? expected.retainedSnapshot : expected.snapshot)
  ) {
    syncCanonicalTree(path);
    syncCanonicalDirectory(dirname(path));
    return existing;
  }
  throw new Error(`Agent environment package snapshot conflict: ${expected.snapshotId}`);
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
