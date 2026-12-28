import { lstat, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackageSnapshotRecord as AppApiAgentEnvironmentPackageSnapshotRecord } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  RetainedAgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
} from '@openkit/config-schema';
import {
  compareCodeUnits,
  LaunchIdSchema,
  readRetainedV1,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  readCanonicalTextFileAsync,
  syncCanonicalDirectoryAsync,
  syncCanonicalTreeAsync,
  writeCanonicalFileAtomicAsync,
} from '@openkit/storage';
import { z } from 'zod';
import { assertSafeWorkspacePathSegment } from '../storage/workspace-path-segment.js';
import {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
} from './agent-environment-snapshot-errors.js';

const StoredAgentEnvironmentSnapshotV1Schema = z
  .object({
    snapshotId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    turnId: TurnIdSchema,
    threadId: ThreadIdSchema,
    launchId: LaunchIdSchema,
    agentId: z.string().min(1),
    packageId: z.string().min(1),
    runtimeKind: z.string().min(1),
    backendKind: z.string().min(1),
    contentDigest: z.string().min(1),
    snapshot: z.record(z.string(), z.any()),
    createdAt: TimestampSchema,
  })
  .strip();

/** Durable Workspace-owned AEP snapshot record with its validated known-field view. */
export type AgentEnvironmentPackageSnapshotRecord = Omit<
  AppApiAgentEnvironmentPackageSnapshotRecord,
  'snapshot'
> & { readonly snapshot: AgentEnvironmentPackage };

/** Ledger read retaining the digest-covered original JSON as a non-enumerable property. */
export type AgentEnvironmentPackageSnapshotReadRecord = AgentEnvironmentPackageSnapshotRecord & {
  readonly retainedSnapshot: AgentEnvironmentPackage;
};

/** Plain IPC-safe transport pair crossing the file-worker boundary without losing `retainedSnapshot`. */
export interface SerializedAepSnapshotRecord {
  readonly record: AgentEnvironmentPackageSnapshotRecord;
  readonly retainedSnapshot: AgentEnvironmentPackage;
}

function launchesRootAtDatabasePath(databasePath: string): string {
  return join(dirname(dirname(databasePath)), 'runtime', 'launches');
}

/** Identity of the Policy that a package was admitted with, in the serialization of its snapshot. */
export const admittedPolicyDigest = ({ policy }: AgentEnvironmentPackage): string =>
  `sha256:${sha256Hex(JSON.stringify(policy))}`;

function snapshotDigest(snapshot: Readonly<Record<string, unknown>>): string {
  return sha256Hex(JSON.stringify(snapshot));
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

/** Only a keyed read translates a digest or path disagreement into a retained read failure. */
class SnapshotIntegrityError extends Error {}

function validateSnapshotRecord(
  workspaceId: string,
  value: unknown
): AgentEnvironmentPackageSnapshotReadRecord {
  const candidate = value as AgentEnvironmentPackageSnapshotReadRecord;
  const hasRetainedSnapshot =
    candidate &&
    typeof candidate === 'object' &&
    Object.getOwnPropertyDescriptor(candidate, 'retainedSnapshot')?.enumerable === false;
  const parsed = StoredAgentEnvironmentSnapshotV1Schema.parse(
    hasRetainedSnapshot ? { ...candidate, snapshot: candidate.retainedSnapshot } : value
  );
  if (parsed.contentDigest !== snapshotDigest(parsed.snapshot)) {
    throw new SnapshotIntegrityError(
      `Agent environment package snapshot digest mismatch: ${parsed.snapshotId}`
    );
  }
  const snapshot = RetainedAgentEnvironmentPackageSchema.parse(parsed.snapshot);
  if (
    hasRetainedSnapshot &&
    !isDeepStrictEqual(snapshot, RetainedAgentEnvironmentPackageSchema.parse(candidate.snapshot))
  ) {
    throw new Error(
      `Agent environment package snapshot retained core mismatch: ${parsed.snapshotId}`
    );
  }
  if (
    !isDeepStrictEqual(
      parsed.snapshot,
      redactAgentEnvironmentPackageSnapshot(parsed.snapshot as AgentEnvironmentPackage)
    )
  ) {
    throw new Error(`Agent environment package snapshot is not redacted: ${parsed.snapshotId}`);
  }
  const record: AgentEnvironmentPackageSnapshotRecord = { ...parsed, snapshot };
  if (record.workspaceId !== workspaceId) {
    throw new Error(`Workspace snapshot owner mismatch: ${workspaceId}`);
  }
  assertSafeWorkspacePathSegment(record.launchId, 'launch ID');
  assertSafeWorkspacePathSegment(record.snapshotId, 'snapshot id');
  if (
    record.snapshotId !== snapshot.snapshotId ||
    record.workspaceId !== snapshot.scope.workspaceId ||
    record.turnId !== snapshot.scope.turnId ||
    record.threadId !== snapshot.scope.threadId ||
    record.launchId !== snapshot.scope.launchId ||
    record.agentId !== snapshot.agent.agentId ||
    record.packageId !== snapshot.packageId ||
    record.runtimeKind !== snapshot.agent.runtimeKind ||
    record.backendKind !== snapshot.backend.preferred
  ) {
    throw new Error(`Agent environment package snapshot lineage mismatch: ${record.snapshotId}`);
  }
  return Object.defineProperty(record, 'retainedSnapshot', {
    value: parsed.snapshot,
  }) as AgentEnvironmentPackageSnapshotReadRecord;
}

/** The Thread and the Turns that a stored record names, or null when its text does not name one Thread. */
function runOfStoredRecord(raw: string): { threadId: string; turnIds: unknown[] } | null {
  try {
    const { threadId, turnId, snapshot } = JSON.parse(raw);
    return typeof threadId === 'string' && snapshot.scope.threadId === threadId
      ? { threadId, turnIds: [turnId, snapshot.scope.turnId] }
      : null;
  } catch {
    return null;
  }
}

async function readSnapshotFile(
  workspaceId: string,
  path: string,
  launchId: string,
  snapshotId: string,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord> {
  const entry = await lstat(path);
  if (!entry.isFile()) {
    throw new Error(`Agent environment package snapshot is not a regular file: ${snapshotId}`);
  }
  const raw = await readCanonicalTextFileAsync(path, signal);
  let record: AgentEnvironmentPackageSnapshotReadRecord;
  try {
    record = readRetainedV1(JSON.parse(raw), (value) => validateSnapshotRecord(workspaceId, value));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError || cause instanceof TypeError) {
      throw new AgentEnvironmentSnapshotReadError({ cause });
    }
    throw cause;
  }
  if (record.launchId !== launchId || record.snapshotId !== snapshotId) {
    throw new SnapshotIntegrityError(
      `Agent environment package snapshot path mismatch: ${snapshotId}`
    );
  }
  return record;
}

async function ensureCanonicalParents(
  root: string,
  launchId: string,
  createMissing: boolean
): Promise<'present' | 'created'> {
  const parents = [
    dirname(root),
    root,
    join(root, launchId),
    join(root, launchId, 'aep-snapshots'),
  ];
  let created = false;
  for (const directory of parents) {
    const entry = await lstatOrNull(directory);
    if (entry) {
      if (!entry.isDirectory()) {
        throw new Error(
          `Agent environment package snapshot parent is not a directory: ${launchId}`
        );
      }
      continue;
    }
    if (!createMissing) {
      throw new Error(`Agent environment package snapshot parent is missing: ${launchId}`);
    }
    await mkdir(directory, { recursive: false }).catch(async (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await lstat(directory);
      if (!existing.isDirectory()) {
        throw new Error(
          `Agent environment package snapshot parent is not a directory: ${launchId}`
        );
      }
    });
    created = true;
  }
  return created ? 'created' : 'present';
}

/** Converts a read record into a plain IPC-serializable pair for the file worker reply. */
export function serializeAepSnapshotRecord(
  record: AgentEnvironmentPackageSnapshotReadRecord
): SerializedAepSnapshotRecord {
  const { retainedSnapshot } = record;
  return { record: { ...record }, retainedSnapshot };
}

/** Persists one redacted AEP snapshot inside the shared off-Main file worker. */
export async function recordAgentEnvironmentPackageSnapshotInWorker(
  scope: { readonly workspaceId: string; readonly databasePath: string },
  input: { readonly environmentPackage: AgentEnvironmentPackage; readonly createdAt: string },
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord> {
  let record: AgentEnvironmentPackageSnapshotReadRecord;
  try {
    const snapshot = AgentEnvironmentPackageSchema.parse(
      redactAgentEnvironmentPackageSnapshot(input.environmentPackage)
    );
    record = validateSnapshotRecord(scope.workspaceId, {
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
    throw new AgentEnvironmentSnapshotPreparationError({ cause });
  }
  const root = launchesRootAtDatabasePath(scope.databasePath);
  const path = join(root, record.launchId, 'aep-snapshots', `${record.snapshotId}.json`);
  const parentStatus = await ensureCanonicalParents(root, record.launchId, true);
  const checkMatch = async () => {
    const existing = await readSnapshotFile(
      scope.workspaceId,
      path,
      record.launchId,
      record.snapshotId,
      signal
    );
    if (
      existing.contentDigest === record.contentDigest &&
      JSON.stringify(existing.retainedSnapshot) === JSON.stringify(record.retainedSnapshot)
    ) {
      await syncCanonicalTreeAsync(path);
      await syncCanonicalDirectoryAsync(dirname(path));
      return existing;
    }
    throw new Error(`Agent environment package snapshot conflict: ${record.snapshotId}`);
  };
  if (parentStatus === 'present' && (await lstatOrNull(path))) {
    return checkMatch();
  }
  const serialized = `${JSON.stringify(
    writeRetainedV1({ ...record, snapshot: record.retainedSnapshot }),
    null,
    2
  )}\n`;
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  signal?.throwIfAborted();
  try {
    await writeCanonicalFileAtomicAsync(
      path,
      serialized,
      byteLength,
      undefined,
      undefined,
      'create',
      signal
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return checkMatch();
  }
  return readSnapshotFile(scope.workspaceId, path, record.launchId, record.snapshotId, signal);
}

/** Reads the snapshot of one launch inside the shared off-Main file worker, or null if absent. */
export async function findAgentEnvironmentPackageSnapshotInWorker(
  scope: { readonly workspaceId: string; readonly databasePath: string },
  { launchId, snapshotId }: { readonly launchId: string; readonly snapshotId: string },
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  assertSafeWorkspacePathSegment(launchId, 'launch ID');
  assertSafeWorkspacePathSegment(snapshotId, 'snapshot id');
  const root = launchesRootAtDatabasePath(scope.databasePath);
  const path = join(root, launchId, 'aep-snapshots', `${snapshotId}.json`);
  if (!(await lstatOrNull(path))) return null;
  await ensureCanonicalParents(root, launchId, false);
  try {
    return await readSnapshotFile(scope.workspaceId, path, launchId, snapshotId, signal);
  } catch (cause) {
    if (!(cause instanceof SnapshotIntegrityError)) throw cause;
    signal?.throwIfAborted();
    throw new AgentEnvironmentSnapshotReadError({ cause });
  }
}

/**
 * Lists redacted AEP snapshots inside the shared off-Main file worker in stable order.
 *
 * `threadIds` limits the list to the records of these Threads. A record outside them, or one that
 * names no Thread, is left out before it is checked, so it cannot fail the list. `turnId` limits
 * them further to one Turn, in the same way.
 */
export async function listExportableAgentEnvironmentPackageSnapshotsInWorker(
  scope: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
    readonly turnId?: string | undefined;
  },
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord[]> {
  const root = launchesRootAtDatabasePath(scope.databasePath);
  const rootEntry = await lstatOrNull(root);
  if (!rootEntry) return [];
  if (!rootEntry.isDirectory()) {
    throw new Error('Agent environment package session root must be a directory.');
  }
  const threads = scope.threadIds && new Set(scope.threadIds);
  const records: AgentEnvironmentPackageSnapshotReadRecord[] = [];
  for (const sessionEntry of await readdir(root, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (sessionEntry.isSymbolicLink()) {
      if (threads) continue;
      throw new Error(`Agent environment package session path is symbolic: ${sessionEntry.name}`);
    }
    if (!sessionEntry.isDirectory()) continue;
    const snapshotsRoot = join(root, sessionEntry.name, 'aep-snapshots');
    const snapshotsEntry = await lstatOrNull(snapshotsRoot);
    if (!snapshotsEntry) continue;
    if (!snapshotsEntry.isDirectory()) {
      if (threads) continue;
      throw new Error(
        `Agent environment package snapshot root must be a directory: ${sessionEntry.name}`
      );
    }
    for (const snapshotEntry of await readdir(snapshotsRoot, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (snapshotEntry.isSymbolicLink()) {
        if (threads) continue;
        throw new Error(
          `Agent environment package snapshot path is symbolic: ${snapshotEntry.name}`
        );
      }
      if (!snapshotEntry.isFile() || !snapshotEntry.name.endsWith('.json')) continue;
      const path = join(snapshotsRoot, snapshotEntry.name);
      if (threads || scope.turnId) {
        const raw = await readCanonicalTextFileAsync(path, signal).catch(() => '');
        signal?.throwIfAborted();
        const run = runOfStoredRecord(raw);
        if (!run || (threads && !threads.has(run.threadId))) continue;
        if (scope.turnId && !run.turnIds.includes(scope.turnId)) continue;
      }
      const snapshotId = snapshotEntry.name.slice(0, -'.json'.length);
      records.push(
        await readSnapshotFile(scope.workspaceId, path, sessionEntry.name, snapshotId, signal)
      );
    }
  }
  records.sort(
    (left, right) =>
      compareCodeUnits(left.createdAt, right.createdAt) ||
      compareCodeUnits(left.snapshotId, right.snapshotId)
  );
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.snapshotId)) {
      throw new Error(`Duplicate agent environment package snapshot id: ${record.snapshotId}`);
    }
    seen.add(record.snapshotId);
  }
  return records;
}

/** Reads a single redacted AEP snapshot by snapshotId inside the shared off-Main file worker. */
export async function readAgentEnvironmentPackageSnapshotByIdInWorker(
  scope: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
  },
  snapshotId: string,
  signal?: AbortSignal
): Promise<AgentEnvironmentPackageSnapshotReadRecord | null> {
  assertSafeWorkspacePathSegment(snapshotId, 'snapshot id');
  const records = await listExportableAgentEnvironmentPackageSnapshotsInWorker(scope, signal);
  return records.find((candidate) => candidate.snapshotId === snapshotId) ?? null;
}
