import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  canonicalJsonText,
  deriveEntityId,
  LaunchIdSchema,
  readRetainedV1,
  SandboxIncarnationIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkerStorageTargetIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { assertCanonicalDirectoryAsync, readCanonicalFileAsync } from '@openkit/storage';
import { z } from 'zod';
import { appendAuditEvent, type PreparedAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { OperationError } from '../operation-error-core.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';

import {
  EMPTY_DIRECTORY,
  sameWorkspaceSnapshot,
  WorkspaceCollectionError,
  type WorkspaceSnapshotPair,
} from './workspace-collect-wire.js';

/** Frozen retained v1 snapshot references; transport schema changes do not reinterpret saved pairs. */
const StoredWorkspaceSnapshotPairV1Schema = z.object({
  tree: z.string().regex(/^[0-9a-f]{40}$/),
  manifest: z.string().regex(/^[0-9a-f]{40}$/),
});

/** Exact admitted volume and collection lineage; no private credentials enter these records. */
export const WorkspaceCollectionIdentitySchema = z.object({
  workspaceId: WorkspaceIdSchema,
  storageRef: WorkerStorageTargetIdSchema,
  scopeDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  workSlot: z.string().min(1),
  attachmentGeneration: z.number().int().positive(),
  sandboxId: SandboxIncarnationIdSchema,
  collectionId: z.string().min(1),
  launchId: LaunchIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  packageSnapshotId: z.string().min(1),
});
/** Known identity core; the reader ignores additive stored evidence. */
export type WorkspaceCollectionIdentity = z.infer<typeof WorkspaceCollectionIdentitySchema>;

/** Core-owned accepted state and independent captured-state cursor. */
export interface WorkspaceSnapshotCursor {
  acceptedBase: WorkspaceSnapshotPair;
  head: WorkspaceSnapshotPair;
  acceptedCommit: string | null;
}
/** Immutable scan receipt, including observations and cumulative candidate bytes. */
export interface WorkspaceCollectionOutcome {
  identity: WorkspaceCollectionIdentity;
  result: Record<string, unknown>;
  candidate: Buffer | null;
  isLink: boolean;
  credentialCheck: 'passed';
}
// Committed records are still an admission boundary after restart; additive evidence remains readable.
const StoredCaptureObservationV1Schema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('candidate'),
      sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      byteLength: z
        .number()
        .int()
        .positive()
        .max(256 * 1024 * 1024),
      head: StoredWorkspaceSnapshotPairV1Schema,
      previousHead: StoredWorkspaceSnapshotPairV1Schema,
      acceptedBase: StoredWorkspaceSnapshotPairV1Schema,
      unstable: z.boolean(),
    })
    .passthrough(),
  z
    .object({
      outcome: z.literal('empty'),
      head: StoredWorkspaceSnapshotPairV1Schema,
      previousHead: StoredWorkspaceSnapshotPairV1Schema,
      acceptedBase: StoredWorkspaceSnapshotPairV1Schema,
      unstable: z.boolean(),
    })
    .passthrough(),
  z.object({ outcome: z.literal('no_new_head'), unstable: z.boolean() }).passthrough(),
]);
/** Original pre-publication capture observation; byte identity may be supplied by preserved source. */
export const WorkspaceCaptureObservationSchema = z.discriminatedUnion('outcome', [
  StoredCaptureObservationV1Schema.options[0].partial({ sha256: true, byteLength: true }),
  StoredCaptureObservationV1Schema.options[1],
  StoredCaptureObservationV1Schema.options[2],
]);
/** Original complete retained receipt result, shared by the native reply validator. */
export const StoredCollectionResultSchema = StoredCaptureObservationV1Schema.and(
  z
    .object({
      credentialCheck: z.literal('passed'),
      collectedAt: TimestampSchema.pipe(z.iso.datetime({ offset: true })),
      acceptedCommit: z
        .string()
        .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
        .nullable(),
      pendingEarlierLinks: z.array(z.string().min(1)),
    })
    .passthrough()
);
/** Why Core did not collect the files of a Worker, as one sentence of the Audit record says it. */
const UNAVAILABLE_SUMMARY = {
  sandbox_ended_before_collection:
    'The files of a Worker were not collected before its Sandbox ended',
  credential_in_files:
    'The files of a Worker were not collected, because they contain one of its credentials',
  check_values_unavailable:
    'The files of a Worker were not collected, because Core cannot look for its credentials in them',
  host_could_not_read:
    'The files of a Worker were not collected, because the Host could not read or send them',
  files_not_stored:
    'The files of a Worker were not collected, because Core could not store what the Host sent',
} as const;
/** Why the files of one Worker were not collected. */
export const UnavailableFilesCauseSchema = z.enum(
  Object.keys(UNAVAILABLE_SUMMARY) as [
    keyof typeof UNAVAILABLE_SUMMARY,
    ...(keyof typeof UNAVAILABLE_SUMMARY)[],
  ]
);
export type UnavailableFilesCause = z.output<typeof UnavailableFilesCauseSchema>;
/** The files of a Worker that Core did not collect. It says nothing about what they were. */
const StoredUnavailableFilesSchema = z.looseObject({
  outcome: z.literal('unavailable'),
  cause: UnavailableFilesCauseSchema,
  recordedAt: TimestampSchema.pipe(z.iso.datetime({ offset: true })),
});
/** The terminal record that takes the place of a receipt, under the same key. */
export interface UnavailableWorkerFiles {
  readonly identity: WorkspaceCollectionIdentity;
  readonly result: z.output<typeof StoredUnavailableFilesSchema>;
}
/** Reads both durable snapshot components without substituting a review commit. */
export function readWorkspaceSnapshotCursor(
  tx: StorageReadTx,
  identity: Pick<WorkspaceCollectionIdentity, 'workspaceId' | 'storageRef' | 'workSlot'>
): WorkspaceSnapshotCursor | null {
  const row = tx.get<{
    schemaVersion: unknown;
    accepted_base_json: string | null;
    head_json: string | null;
    accepted_commit: string | null;
  }>(
    'SELECT schema_version AS schemaVersion, accepted_base_json, head_json, accepted_commit FROM workspace_snapshot_cursors WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot
  );
  if (row) readRetainedV1(row, () => undefined);
  if (row && (row.accepted_base_json === null) !== (row.head_json === null))
    throw new z.ZodError([
      { code: 'custom', message: 'Workspace snapshot cursor is partially initialized.', path: [] },
    ]);
  return row && row.accepted_base_json !== null && row.head_json !== null
    ? {
        acceptedBase: StoredWorkspaceSnapshotPairV1Schema.parse(JSON.parse(row.accepted_base_json)),
        head: StoredWorkspaceSnapshotPairV1Schema.parse(JSON.parse(row.head_json)),
        acceptedCommit: z
          .string()
          .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
          .nullable()
          .parse(row.accepted_commit),
      }
    : null;
}
/**
 * The Audit event that commits together with one receipt. Its ID follows from the key of the
 * collection, and its summary names the digest of exactly what the receipt stores.
 */
function collectionAudit(
  identity: WorkspaceCollectionIdentity,
  stored: { readonly identityJson: string; readonly resultJson: string }
): PreparedAuditEvent {
  const { workspaceId, storageRef, workSlot, collectionId, threadId, turnId, launchId } = identity;
  const result = JSON.parse(stored.resultJson);
  const digest = sha256CanonicalJson({ identity: JSON.parse(stored.identityJson), result });
  const key = { kind: 'workspace-collection', workspaceId, storageRef, workSlot, collectionId };
  return prepareAuditEvent({
    auditEventId: deriveEntityId('aud', canonicalJsonText(key)),
    workspaceId,
    threadId,
    turnId,
    launchId,
    resource: collectionId,
    ...(result.outcome === 'unavailable'
      ? {
          action: 'files.capture.unavailable',
          outcome: 'failed' as const,
          summary: `${UNAVAILABLE_SUMMARY[UnavailableFilesCauseSchema.parse(result.cause)]} (sha256:${digest}).`,
          now: new Date(result.recordedAt),
        }
      : {
          action: 'files.capture.published',
          outcome: 'succeeded' as const,
          summary: `Published the files of a Worker (${result.outcome}, sha256:${digest}).`,
          now: new Date(result.collectedAt),
        }),
  });
}

/** A receipt without the Audit event that committed with it, or with another one, proves nothing. */
function requireCollectionAudit(tx: StorageReadTx, expected: PreparedAuditEvent): void {
  const { id, action, resource, outcome, threadId, turnId, launchId, summary } = expected;
  const row = tx.get(
    `SELECT action, resource, outcome, thread_id AS threadId, turn_id AS turnId,
            launch_id AS launchId, summary
     FROM audit_events WHERE audit_event_id = ?`,
    id
  );
  if (
    !isDeepStrictEqual(
      { ...(row as object) },
      { action, resource, outcome, threadId, turnId, launchId, summary }
    )
  )
    throw new OperationError(
      'recovery_required',
      'A receipt of collected files has no matching Audit event.',
      409
    );
}

interface StoredCollection {
  readonly identity: WorkspaceCollectionIdentity;
  readonly result: { readonly outcome?: unknown };
  readonly candidate: Buffer | null;
  readonly isLink: number;
  readonly audit: PreparedAuditEvent;
}

/** One record under the key of a collection. The caller still checks what it says. */
function readStoredCollection(
  tx: StorageReadTx,
  identity: WorkspaceCollectionIdentity
): StoredCollection | null {
  const row = tx.get<{
    schemaVersion: unknown;
    identity_json: string;
    result_json: string;
    candidate: Buffer | null;
    is_link: number;
  }>(
    'SELECT schema_version AS schemaVersion, identity_json, result_json, candidate, is_link FROM workspace_snapshot_collections WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND collection_id = ?',
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    identity.collectionId
  );
  if (!row) return null;
  readRetainedV1(row, () => undefined);
  const stored = WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json));
  if (!isDeepStrictEqual(stored, WorkspaceCollectionIdentitySchema.parse(identity)))
    throw new z.ZodError([
      {
        code: 'custom',
        message: 'Workspace collection identity conflicts with its committed receipt.',
        path: [],
      },
    ]);
  return {
    identity: stored,
    result: JSON.parse(row.result_json),
    candidate: row.candidate,
    isLink: row.is_link,
    audit: collectionAudit(stored, {
      identityJson: row.identity_json,
      resultJson: row.result_json,
    }),
  };
}

/** Reads the record that the files of one Worker are not available, or null when there is none. */
export function readUnavailableWorkerFiles(
  tx: StorageReadTx,
  identity: WorkspaceCollectionIdentity
): UnavailableWorkerFiles | null {
  const row = readStoredCollection(tx, identity);
  if (row?.result.outcome !== 'unavailable') return null;
  const result = StoredUnavailableFilesSchema.parse(row.result);
  if (row.candidate !== null || row.isLink !== 0)
    throw new z.ZodError([
      { code: 'custom', message: 'A record of unavailable files names files.', path: [] },
    ]);
  requireCollectionAudit(tx, row.audit);
  return { identity: row.identity, result };
}

/** Records for good that the files of one Worker are not collected. The caller proved why. */
export function recordUnavailableWorkerFiles(
  tx: StorageWriteTx,
  identity: WorkspaceCollectionIdentity,
  cause: UnavailableFilesCause,
  now: string
): UnavailableWorkerFiles {
  const known = readUnavailableWorkerFiles(tx, identity);
  if (known) return known;
  if (readWorkspaceCollection(tx, identity))
    throw new OperationError(
      'recovery_required',
      'The files of this Worker are already in the Workspace.',
      409
    );
  const result = StoredUnavailableFilesSchema.parse({
    outcome: 'unavailable',
    cause,
    recordedAt: now,
  });
  insertCollection(tx, identity, result, null, false);
  return { identity, result };
}

/** A Worker by the launch and the package that it had. */
export interface UncollectedWorker {
  readonly launchId: string;
  readonly packageSnapshotId: string;
}

/** What the Workspace knows of the Workers that worked in one directory after its last accepted files. */
export interface UncollectedRecords {
  /** The Workers whose files were not collected. The next collection can bring what they left. */
  readonly uncollected: readonly UncollectedWorker[];
  /** The attachment of the directory whose files were accepted last, or 0. */
  readonly acceptedGeneration: number;
}

/** Reads the records of the Workspace. A restore takes them back, so the Workers after it are missing. */
export function readUncollectedRecords(
  tx: StorageReadTx,
  place: Pick<WorkspaceCollectionIdentity, 'workspaceId' | 'storageRef' | 'workSlot'>
): UncollectedRecords {
  const rows = tx.all<{ schemaVersion: unknown; identity: string; outcome: string }>(
    `SELECT schema_version AS schemaVersion, identity_json AS identity,
            json_extract(result_json, '$.outcome') AS outcome
     FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?
     ORDER BY rowid DESC`,
    place.workspaceId,
    place.storageRef,
    place.workSlot
  );
  const identityOf = (row: (typeof rows)[number]) =>
    readRetainedV1(row, () => WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity)));
  const last = rows.findIndex(({ outcome }) => outcome !== 'unavailable');
  const accepted = rows[last];
  return {
    uncollected: (accepted ? rows.slice(0, last) : rows).map((row) => {
      const { launchId, packageSnapshotId } = identityOf(row);
      return { launchId, packageSnapshotId };
    }),
    acceptedGeneration: accepted ? identityOf(accepted).attachmentGeneration : 0,
  };
}

/** How many Workers left files in a storage after its last accepted ones, in all of its directories. */
export function countUncollectedWorkers(
  tx: StorageReadTx,
  { workspaceId, storageRef }: Pick<WorkspaceCollectionIdentity, 'workspaceId' | 'storageRef'>
): number {
  return tx
    .all<{ readonly workSlot: string }>(
      `SELECT DISTINCT work_slot AS workSlot FROM workspace_snapshot_collections
       WHERE workspace_id = ? AND storage_ref = ?`,
      workspaceId,
      storageRef
    )
    .reduce(
      (count, { workSlot }) =>
        count +
        readUncollectedRecords(tx, { workspaceId, storageRef, workSlot }).uncollected.length,
      0
    );
}

/** Writes one record under the key of a collection, together with its Audit event. */
function insertCollection(
  tx: StorageWriteTx,
  identity: WorkspaceCollectionIdentity,
  result: Record<string, unknown>,
  candidate: Buffer | null,
  isLink: boolean
): void {
  const identityJson = JSON.stringify(identity);
  const resultJson = JSON.stringify(result);
  tx.run(
    'INSERT INTO workspace_snapshot_collections (workspace_id, storage_ref, work_slot, collection_id, identity_json, result_json, candidate, is_link, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    identity.collectionId,
    identityJson,
    resultJson,
    candidate,
    isLink ? 1 : 0,
    writeRetainedV1({}).schemaVersion
  );
  appendAuditEvent(tx, collectionAudit(identity, { identityJson, resultJson }));
}

/**
 * Reads the exact committed collection identity for restart without another scan. It refuses files
 * that are recorded as unavailable; a caller that can go on without files asks for that record.
 */
export function readWorkspaceCollection(
  tx: StorageReadTx,
  identity: WorkspaceCollectionIdentity
): WorkspaceCollectionOutcome | null {
  const row = readStoredCollection(tx, identity);
  if (!row) return null;
  if (row.result.outcome === 'unavailable')
    throw new OperationError(
      'recovery_required',
      'The files of this Worker are recorded as unavailable.',
      409
    );
  const { identity: stored } = row;
  const result = StoredCollectionResultSchema.parse(row.result);
  if (row.isLink !== (result.outcome === 'no_new_head' && result.unstable === false ? 0 : 1))
    throw new z.ZodError([
      { code: 'custom', message: 'Workspace collection link evidence is invalid.', path: [] },
    ]);
  if (result.outcome === 'no_new_head' && result.unstable === true) {
    for (const field of ['head', 'previousHead', 'acceptedBase'])
      StoredWorkspaceSnapshotPairV1Schema.parse(result[field]);
  }
  if (
    result.outcome === 'candidate'
      ? !row.candidate ||
        row.candidate.length !== result.byteLength ||
        `sha256:${createHash('sha256').update(row.candidate).digest('hex')}` !== result.sha256
      : row.candidate !== null
  )
    throw new z.ZodError([
      {
        code: 'custom',
        message: 'Workspace collection committed candidate identity is invalid.',
        path: [],
      },
    ]);
  requireCollectionAudit(tx, row.audit);
  return {
    identity: stored,
    result,
    candidate: row.candidate,
    isLink: row.isLink === 1,
    credentialCheck: 'passed',
  };
}

/** Records only the exact first initialization authority; it names no accepted pair or captured head. */
export function authorizeWorkspaceBaselineInitialization(
  tx: StorageWriteTx,
  identity: WorkspaceCollectionIdentity
): void {
  const existing = tx.get(
    'SELECT schema_version AS schemaVersion FROM workspace_snapshot_cursors WHERE workspace_id=? AND storage_ref=? AND work_slot=?',
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot
  );
  if (existing) readRetainedV1(existing, () => undefined);
  tx.run(
    'INSERT INTO workspace_snapshot_cursors (workspace_id, storage_ref, work_slot, accepted_base_json, head_json, baseline_identity_json, schema_version) VALUES (?, ?, ?, NULL, NULL, ?, ?) ON CONFLICT DO NOTHING',
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    JSON.stringify(identity),
    writeRetainedV1({}).schemaVersion
  );
}
/** Requires the same unfinished initialization, never a retained unrelated slot. */
export function requireWorkspaceBaselineInitialization(
  tx: StorageReadTx,
  identity: WorkspaceCollectionIdentity
): void {
  const row = tx.get<{ schemaVersion: unknown; baseline_identity_json: string }>(
    'SELECT schema_version AS schemaVersion, baseline_identity_json FROM workspace_snapshot_cursors WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot
  );
  const stored =
    row &&
    readRetainedV1(row, () =>
      WorkspaceCollectionIdentitySchema.safeParse(JSON.parse(row.baseline_identity_json))
    );
  if (
    !stored?.success ||
    !isDeepStrictEqual(stored.data, WorkspaceCollectionIdentitySchema.parse(identity))
  )
    throw new WorkspaceCollectionError({
      outcome: 'recovery_required',
      cause: 'accepted_base_unknown',
    });
}
/**
 * Atomically initializes base and cursor after Git pin verification, or verifies the independently derived non-Git tree.
 * @param expectedTree Independently supplied non-Git tree, or null after the caller verifies a Git commit pin.
 * @param acceptedCommit Verified Git source pin, or null for non-Git initialization.
 */
export function acceptWorkspaceBaseline(
  tx: StorageWriteTx,
  identity: WorkspaceCollectionIdentity,
  head: WorkspaceSnapshotPair,
  expectedTree: string | null,
  acceptedCommit: string | null = null
): void {
  const pair = StoredWorkspaceSnapshotPairV1Schema.parse(head);
  if (
    expectedTree === null
      ? acceptedCommit === null || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(acceptedCommit)
      : !/^[0-9a-f]{40}$/.test(expectedTree)
  )
    throw new WorkspaceCollectionError({
      outcome: 'recovery_required',
      cause: 'baseline_source_unavailable',
    });
  if (expectedTree !== null && pair.tree !== expectedTree)
    throw new WorkspaceCollectionError({
      outcome: 'recovery_required',
      cause: 'baseline_mismatch',
    });
  requireWorkspaceBaselineInitialization(tx, identity);
  const cursor = readWorkspaceSnapshotCursor(tx, identity);
  if (cursor) {
    if (!sameWorkspaceSnapshot(cursor.acceptedBase, pair))
      throw new Error('Workspace baseline identity conflicts with the retained cursor.');
    return;
  }
  tx.run(
    'UPDATE workspace_snapshot_cursors SET accepted_base_json = ?, head_json = ?, accepted_commit = ? WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
    JSON.stringify(pair),
    JSON.stringify(pair),
    acceptedCommit,
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot
  );
}
/** Commits one contiguous capture, its candidate and its Audit event in the enclosing write transaction. */
export function acceptWorkspaceCapture(
  tx: StorageWriteTx,
  identity: WorkspaceCollectionIdentity,
  result: Record<string, unknown>,
  candidate: Buffer | null,
  preserved?: RawWorkspaceCapture
): WorkspaceCollectionOutcome {
  if (
    preserved &&
    (!isDeepStrictEqual(preserved.identity, identity) ||
      !isDeepStrictEqual(preserved.candidate, candidate))
  )
    throw new Error('Preserved Workspace capture contradicts its publication.');
  const candidateIdentity = candidate
    ? {
        byteLength: candidate.length,
        sha256: `sha256:${createHash('sha256').update(candidate).digest('hex')}`,
      }
    : {};
  if (
    result.outcome === 'candidate' &&
    ((result.byteLength !== undefined && result.byteLength !== candidateIdentity.byteLength) ||
      (result.sha256 !== undefined && result.sha256 !== candidateIdentity.sha256))
  )
    throw new Error('Workspace collection candidate identity disagrees with its bytes.');
  const known = readWorkspaceCollection(tx, identity);
  if (known) {
    if (
      !isDeepStrictEqual(
        known.result,
        result.outcome === 'no_new_head' && result.unstable === true
          ? {
              ...result,
              ...candidateIdentity,
              credentialCheck: 'passed',
              collectedAt: known.result.collectedAt,
              acceptedCommit: known.result.acceptedCommit,
              pendingEarlierLinks: known.result.pendingEarlierLinks,
              previousHead: known.result.previousHead,
              head: known.result.head,
              acceptedBase: known.result.acceptedBase,
            }
          : {
              ...result,
              ...candidateIdentity,
              credentialCheck: 'passed',
              collectedAt: known.result.collectedAt,
              acceptedCommit: known.result.acceptedCommit,
              pendingEarlierLinks: known.result.pendingEarlierLinks,
            }
      ) ||
      !isDeepStrictEqual(known.candidate, candidate)
    )
      throw new Error('Workspace collection replay disagrees with its committed bytes.');
    return known;
  }
  const cursor = readWorkspaceSnapshotCursor(tx, identity);
  if (!cursor)
    throw new WorkspaceCollectionError({
      outcome: 'recovery_required',
      cause: 'accepted_base_unknown',
    });
  const changed = result.outcome === 'candidate' || result.outcome === 'empty';
  const observation = result.outcome === 'no_new_head' && result.unstable === true;
  if (!changed && result.outcome !== 'no_new_head')
    throw new Error('Failed workspace collection cannot advance its cursor.');
  let head = cursor.head;
  if (changed) {
    const previous = StoredWorkspaceSnapshotPairV1Schema.parse(result.previousHead);
    const accepted = StoredWorkspaceSnapshotPairV1Schema.parse(result.acceptedBase);
    head = StoredWorkspaceSnapshotPairV1Schema.parse(result.head);
    if (!sameWorkspaceSnapshot(previous, cursor.head))
      throw new WorkspaceCollectionError({
        outcome: 'recovery_required',
        cause: 'previous_head_mismatch',
      });
    if (!sameWorkspaceSnapshot(accepted, cursor.acceptedBase))
      throw new WorkspaceCollectionError({
        outcome: 'recovery_required',
        cause: 'accepted_base_unknown',
      });
    if (sameWorkspaceSnapshot(head, previous))
      throw new Error('Changed workspace collection has no new head.');
    if (
      result.outcome === 'empty' &&
      (!sameWorkspaceSnapshot(head, accepted) || candidate !== null)
    )
      throw new Error('Empty workspace candidate disagrees with the accepted base.');
    if (
      result.outcome === 'candidate' &&
      (!candidate || candidate.length === 0 || sameWorkspaceSnapshot(head, accepted))
    )
      throw new Error('Workspace candidate is empty or contradicts its accepted base.');
  } else if (candidate !== null || typeof result.unstable !== 'boolean')
    throw new Error('Unchanged workspace collection carries invalid candidate or stability.');
  const pendingEarlierLinks =
    result.outcome === 'candidate'
      ? tx
          .all<{
            schemaVersion: unknown;
            collection_id: string;
          }>(
            "SELECT c.schema_version AS schemaVersion,c.collection_id FROM workspace_snapshot_collections c JOIN staged_workspace_reviews r ON r.workspace_id = c.workspace_id AND r.change_set_id = c.change_set_id WHERE c.workspace_id = ? AND c.storage_ref = ? AND c.work_slot = ? AND r.status = 'pending' ORDER BY c.rowid",
            identity.workspaceId,
            identity.storageRef,
            identity.workSlot
          )
          .map((row) => readRetainedV1(row, () => row.collection_id))
      : [];
  const checkedResult = {
    ...result,
    ...candidateIdentity,
    credentialCheck: 'passed',
    // Freeze the first durable capture time for output and review replay.
    collectedAt: new Date().toISOString(),
    acceptedCommit: cursor.acceptedCommit,
    pendingEarlierLinks,
  };
  const storedResult = observation
    ? {
        ...checkedResult,
        previousHead: cursor.head,
        head: cursor.head,
        acceptedBase: cursor.acceptedBase,
      }
    : checkedResult;
  const receipt = {
    identity,
    result: storedResult,
    candidate,
    isLink: changed || observation,
    credentialCheck: 'passed' as const,
  };
  insertCollection(tx, identity, storedResult, candidate, receipt.isLink);
  if (changed)
    tx.run(
      'UPDATE workspace_snapshot_cursors SET head_json = ? WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
      JSON.stringify(head),
      identity.workspaceId,
      identity.storageRef,
      identity.workSlot
    );
  return receipt;
}

/** Names the change set in which a person reviews the files of this collection. */
export function linkCollectionToChangeSet(
  tx: StorageWriteTx,
  identity: WorkspaceCollectionIdentity,
  changeSetId: string
): void {
  tx.run(
    'UPDATE workspace_snapshot_collections SET change_set_id = ? WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND collection_id = ?',
    changeSetId,
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    identity.collectionId
  );
}

/** Makes the files that a person accepted the base of the next comparison in this directory. */
export function moveAcceptedBase(
  tx: StorageWriteTx,
  place: Pick<WorkspaceCollectionIdentity, 'workspaceId' | 'storageRef' | 'workSlot'>,
  acceptedBase: WorkspaceSnapshotPair
): void {
  tx.run(
    'UPDATE workspace_snapshot_cursors SET accepted_base_json = ? WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
    JSON.stringify(acceptedBase),
    place.workspaceId,
    place.storageRef,
    place.workSlot
  );
}

/**
 * Moves a directory's snapshot cursor after the Host reported that a named snapshot is gone,
 * only while the cursor still matches the exact pair that the refused request named.
 * Returns true when the cursor moved, false when nothing changed (stale cursor, Git base loss,
 * already at target, or missing cursor).
 */
export function recoverWorkspaceSnapshotCursor(
  tx: StorageWriteTx,
  place: Pick<WorkspaceCollectionIdentity, 'workspaceId' | 'storageRef' | 'workSlot'>,
  expected: {
    readonly acceptedBase: WorkspaceSnapshotPair;
    readonly head: WorkspaceSnapshotPair;
  },
  cause: 'snapshot_unavailable' | 'accepted_base_unknown'
): boolean {
  const cursor = readWorkspaceSnapshotCursor(tx, place);
  if (!cursor) return false;
  if (
    !sameWorkspaceSnapshot(cursor.acceptedBase, expected.acceptedBase) ||
    !sameWorkspaceSnapshot(cursor.head, expected.head)
  ) {
    return false;
  }
  if (cause === 'snapshot_unavailable') {
    if (sameWorkspaceSnapshot(cursor.head, cursor.acceptedBase)) return false;
    tx.run(
      'UPDATE workspace_snapshot_cursors SET head_json = ? WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
      JSON.stringify(cursor.acceptedBase),
      place.workspaceId,
      place.storageRef,
      place.workSlot
    );
    return true;
  }
  if (cursor.acceptedCommit !== null) return false;
  if (
    sameWorkspaceSnapshot(cursor.acceptedBase, EMPTY_DIRECTORY) &&
    sameWorkspaceSnapshot(cursor.head, EMPTY_DIRECTORY)
  ) {
    return false;
  }
  tx.run(
    'UPDATE workspace_snapshot_cursors SET accepted_base_json = ?, head_json = ? WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?',
    JSON.stringify(EMPTY_DIRECTORY),
    JSON.stringify(EMPTY_DIRECTORY),
    place.workspaceId,
    place.storageRef,
    place.workSlot
  );
  return true;
}

/** Closed capture source facts; SQL alone owns receipts, cursors and disposition. */
export const RawWorkspaceCaptureV1Schema = z.object({
  identity: WorkspaceCollectionIdentitySchema,
  result: z.object({
    outcome: z.literal('candidate'),
    sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    byteLength: z
      .number()
      .int()
      .positive()
      .max(256 * 1024 * 1024),
    head: StoredWorkspaceSnapshotPairV1Schema,
    previousHead: StoredWorkspaceSnapshotPairV1Schema,
    acceptedBase: StoredWorkspaceSnapshotPairV1Schema,
    unstable: z.boolean(),
    collectedAt: z.iso.datetime({ offset: true }),
  }),
});
/** Verified original source material; this value confers no admission or receipt. */
export type RawWorkspaceCapture = z.infer<typeof RawWorkspaceCaptureV1Schema> & {
  candidate: Buffer;
};
/** Resolves only a caller-derived exact original collection key. */
function captureSourceRoot(workspaceRoot: string, identity: WorkspaceCollectionIdentity): string {
  WorkspaceCollectionIdentitySchema.parse(identity);
  if (!/^(turn-end|release|successor|launch)-[0-9a-f]{64}$/.test(identity.collectionId))
    throw new Error('Workspace capture requires an exact code-owned boundary key.');
  return join(workspaceRoot, 'evidence', 'backend', 'workspace-capture', identity.collectionId);
}

/** Reads the same bytes from a Workspace that is not at its place, such as a copy. */
export async function readRawWorkspaceCaptureAt(
  workspaceRoot: string,
  identity: WorkspaceCollectionIdentity
): Promise<RawWorkspaceCapture | null> {
  const root = captureSourceRoot(workspaceRoot, identity);
  for (const path of [
    workspaceRoot,
    dirname(dirname(dirname(root))),
    dirname(dirname(root)),
    dirname(root),
    root,
  ]) {
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!metadata) return null;
    await assertCanonicalDirectoryAsync(path);
  }
  if (!isDeepStrictEqual((await readdir(root)).sort(), ['collection.json', 'complete']))
    throw new Error('Workspace capture source inventory conflicts.');
  const metadataPath = join(root, 'collection.json');
  const metadata = await lstat(metadataPath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 65_536)
    throw new Error('Workspace capture source metadata is invalid.');
  const bytes = await readCanonicalFileAsync(metadataPath, metadata.size);
  if (bytes.length > 65_536) throw new Error('Workspace capture source metadata is too large.');
  const source = readRetainedV1(
    JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)),
    (value) => RawWorkspaceCaptureV1Schema.parse(value)
  );
  if (!isDeepStrictEqual(source.identity, WorkspaceCollectionIdentitySchema.parse(identity)))
    throw new Error('Workspace capture source lineage conflicts.');
  const candidatePath = join(root, 'complete');
  const file = await lstat(candidatePath);
  if (!file.isFile() || file.isSymbolicLink() || file.size !== source.result.byteLength)
    throw new Error('Workspace capture source candidate size conflicts.');
  const candidate = await readCanonicalFileAsync(candidatePath, source.result.byteLength);
  if (
    candidate.length !== source.result.byteLength ||
    (await captureDigest(candidate)) !== source.result.sha256
  )
    throw new Error('Workspace capture source candidate digest conflicts.');
  return { ...source, candidate };
}

/** Computes a SHA-256 digest in bounded 64 KiB slices with cooperative event-loop yields. */
async function captureDigest(bytes: Buffer): Promise<string> {
  const hash = createHash('sha256');
  for (let offset = 0; offset < bytes.length; offset += 65_536) {
    hash.update(bytes.subarray(offset, offset + 65_536));
    if (offset + 65_536 < bytes.length) await yieldToIo();
  }
  return `sha256:${hash.digest('hex')}`;
}
