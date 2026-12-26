import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LaunchIdSchema, ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
  recordEvidenceBundleInTx,
} from '../files/evidence-bundle-records.js';
import { type HistoryWriter, refuseHistoryConflict } from '../history/history-events.js';
import { historyIntegrityError, readTurnRow, type TurnRow } from '../history/history-records.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { publishImmutableFile, readVerifiedFile } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  admittedPolicyDigest,
} from './aep-snapshot-worker-ops.js';
import { type RuntimeEvidence, recordRuntimeEvidenceInTx } from './runtime-evidence-v1.js';
import { deriveWorkerCheckpointStage } from './worker-checkpoint-stage.js';

/** What Core knows about one file that a Worker writes about its Turn, before it looks at its records. */
export const TranscriptFileSchema = z.strictObject({
  name: z.enum(['events.jsonl', 'items.jsonl']),
  /** `withheld` arrived, but Core may not keep it. `unknown` belongs to a Core that ended meanwhile. */
  state: z.enum(['delivered', 'withheld', 'absent', 'failed', 'unknown']),
  /** Why the file is not kept, unless the records show that it is. */
  reason: z.string().min(1).nullable(),
  /** Identity of the bytes as the Host delivered them. */
  contentDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable(),
  byteLength: z.number().int().nonnegative().nullable(),
});
export type TranscriptFile = z.output<typeof TranscriptFileSchema>;

/** What Core got of the transcript of a Worker, and whether it agrees with the live reports. */
export const WorkerTranscriptCheckSchema = z.strictObject({
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  /** The Policy in the package that this Worker was admitted with, when the package can be read. */
  policyDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable(),
  files: z.array(TranscriptFileSchema).min(1),
  problem: z.strictObject({ code: z.string().min(1), message: z.string().min(1) }).nullable(),
});
export type WorkerTranscriptCheck = z.output<typeof WorkerTranscriptCheckSchema>;

const KeepInputSchema = z.strictObject({
  caller: z.strictObject({ kind: z.literal('core') }),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  /** The directory of the restricted evidence of this Workspace. */
  contentRoot: z.string().min(1),
  verified: z.boolean(),
  files: z
    .array(
      z.strictObject({
        name: TranscriptFileSchema.shape.name,
        contentDigest: z.string(),
        byteLength: z.number().int().nonnegative(),
        /** The private copy that the Host transfer made. */
        stagingPath: z.string().min(1),
      })
    )
    .min(1),
});
type KeepInput = z.output<typeof KeepInputSchema>;

const TeardownInputSchema = z.strictObject({
  caller: z.strictObject({ kind: z.literal('core') }),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: LaunchIdSchema.nullable(),
  packageSnapshotId: z.string().min(1).nullable(),
});
type TeardownInput = z.output<typeof TeardownInputSchema>;

// One package starts one Worker for one Turn, so it names the records of its transcript.
const recordId = (prefix: 'evb' | 'rte', packageSnapshotId: string) =>
  `${prefix}_${sha256Hex(`worker-transcript:${packageSnapshotId}`).slice(0, 24)}`;

/** Where the files of the Worker of one package are kept. */
export const transcriptDirectory = (contentRoot: string, packageSnapshotId: string): string =>
  join(contentRoot, recordId('evb', packageSnapshotId));

/** A file that Core kept, with the digest of its record. */
export interface KeptTranscriptFile {
  readonly name: TranscriptFile['name'];
  readonly contentDigest: string;
}

/** What Core has of a Worker whose Turn it did not end. */
export interface WorkerLeavings {
  readonly files: readonly KeptTranscriptFile[];
  /** Whether it is recorded that the files which the Worker changed do not come. */
  readonly areFilesMissing: boolean;
}

const LeavingsInputSchema = TeardownInputSchema.omit({ launchId: true }).extend({
  packageSnapshotId: z.string().min(1),
});
type LeavingsInput = z.output<typeof LeavingsInputSchema>;

/**
 * Keeps the files that a Worker wrote about its Turn, exactly as they arrived.
 *
 * This is restricted raw evidence. The product shows that it exists and what its digests are, never
 * where it is or what is in it. The files are durable before the record that names them.
 */
export const workerTranscriptOperations = defineOwnerStorageOperations('History', {
  keep: {
    kind: 'write',
    op: 'history.worker-transcript.keep',
    families: ['workspace'],
    whileArchiving: true,
    validateInput: (payload: unknown): KeepInput => {
      const { success, data } = KeepInputSchema.safeParse(payload);
      if (success) return data;
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'History',
        check: 'worker-transcript',
        stage: 'validate',
      });
    },
    bindSubject: ({ workspaceId }: KeepInput) => `workspace:${workspaceId}`,
    // The input admits no caller but Core.
    authorize: (_ctx: StorageReadContext, { caller }: KeepInput) => ({
      allowed: true as const,
      grant: caller,
    }),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: KeepInput): null => {
      const { workspaceId, threadId, turnId, launchId, packageSnapshotId, verified, files } = input;
      const turn = readTurnRow(ctx.tx, { kind: 'workspace', workspaceId }, turnId)?.turn;
      if (turn?.threadId !== threadId) refuseHistoryConflict('transcript-owner');
      const id = recordId('evb', packageSnapshotId);
      const directory = transcriptDirectory(input.contentRoot, packageSnapshotId);
      for (const { name, contentDigest, byteLength, stagingPath } of files)
        publishImmutableFile(
          directory,
          basename(name),
          readVerifiedFile(stagingPath, { contentDigest, byteLength })
        );
      // The answer of an earlier attempt can be lost. What it stored stays as it is.
      const arrived = files.map((file) => ({ ...file, state: 'delivered' as const, reason: null }));
      if (describeFiles(ctx.tx, turnId, id, arrived).every(({ state }) => state === 'kept'))
        return null;
      recordEvidenceBundleInTx(ctx.tx, {
        id,
        workspaceId,
        threadId,
        turnId,
        goalId: null,
        launchId,
        backendType: 'nanohost',
        sourceKind: 'worker-transcript',
        summary: 'The files that the Worker wrote about its Turn, as they arrived.',
        rawEvidenceRefs: files.map(({ name }) => ({ kind: 'worker-transcript', ref: name })),
        redactedEvidenceRefs: [],
        contentDigests: files.map(({ contentDigest }) => contentDigest),
        retentionClass: 'restricted-raw',
        sensitivityClass: 'restricted',
        importStatus: verified ? 'verified' : 'quarantined',
        requiredFeatures: ['evidence.bundle.v1', 'worker.runtime-provenance.v1'],
        createdAt: ctx.now,
      });
      return null;
    },
  },
  leavings: {
    kind: 'read',
    op: 'history.worker-transcript.leavings',
    families: ['workspace'],
    validateInput: (payload: unknown): LeavingsInput => {
      const { success, data } = LeavingsInputSchema.safeParse(payload);
      if (success) return data;
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'History',
        check: 'worker-transcript',
        stage: 'validate',
      });
    },
    bindSubject: ({ workspaceId }: LeavingsInput) => `workspace:${workspaceId}`,
    authorize: (_ctx: StorageReadContext, { caller }: LeavingsInput) => ({
      allowed: true as const,
      grant: caller,
    }),
    validateOutput: (value: unknown) => value as WorkerLeavings,
    handler: ({ tx }: StorageReadContext, input: LeavingsInput): WorkerLeavings => {
      const { threadId, turnId, packageSnapshotId } = input;
      const names = TranscriptFileSchema.shape.name.options;
      const files = describeFiles(
        tx,
        turnId,
        recordId('evb', packageSnapshotId),
        names.map((name) => ({
          ...{ name, state: 'unknown' as const, reason: null },
          ...{ contentDigest: null, byteLength: null },
        }))
      );
      return {
        files: files.flatMap(({ name, state, contentDigest }) =>
          state === 'kept' && contentDigest ? [{ name, contentDigest }] : []
        ),
        areFilesMissing:
          tx.get(
            `SELECT 1 FROM audit_events
             WHERE thread_id = ? AND turn_id = ? AND action = 'files.capture.unavailable' LIMIT 1`,
            threadId,
            turnId
          ) !== undefined,
      };
    },
  },
  teardown: {
    kind: 'write',
    op: 'history.worker-run.teardown',
    families: ['workspace'],
    whileArchiving: true,
    validateInput: (payload: unknown): TeardownInput => {
      const { success, data } = TeardownInputSchema.safeParse(payload);
      if (success) return data;
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'History',
        check: 'worker-run',
        stage: 'validate',
      });
    },
    bindSubject: ({ workspaceId }: TeardownInput) => `workspace:${workspaceId}`,
    authorize: (_ctx: StorageReadContext, { caller }: TeardownInput) => ({
      allowed: true as const,
      grant: caller,
    }),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: TeardownInput): null => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const row = readTurnRow(ctx.tx, owner, input.turnId);
      // Release already happened. A missing Turn has nothing to attach, so it does not fail the release.
      if (!row) return null;
      if (row.turn.threadId !== input.threadId) refuseHistoryConflict('run-evidence');
      recordWorkerRunEvidence(
        {
          tx: ctx.tx,
          owner,
          contentRoot: null,
          now: ctx.now,
          requestId: null,
          generation: ctx.generation,
        },
        input.turnId,
        {
          packageSnapshotId: input.packageSnapshotId,
          launchId: input.launchId,
          sandboxReleased: true,
          outcome: endedOutcome(row),
        }
      );
      return null;
    },
  },
});

export async function readWorkerLeavings(
  dataRoot: string,
  worker: Omit<LeavingsInput, 'caller'>,
  signal: AbortSignal
): Promise<WorkerLeavings> {
  const { workspaceId, threadId, turnId, packageSnapshotId } = worker;
  return getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
    workerTranscriptOperations.ops.leavings,
    { caller: { kind: 'core' }, workspaceId, threadId, turnId, packageSnapshotId },
    { signal }
  );
}

/** The package that started a Worker, as far as its transcript depends on it. */
type StartingPackage = Pick<
  AgentEnvironmentPackageSnapshotReadRecord,
  'snapshotId' | 'launchId' | 'threadId' | 'turnId' | 'retainedSnapshot'
>;

/**
 * Proves that the record of a transcript still says what Core found: the files that it keeps, and the
 * Policy of the package that started this Worker for this Turn. What Core could not measure has no
 * measurement in the record, and that stays readable.
 */
export function verifyTranscriptRecord(
  tx: StorageReadTx,
  record: RuntimeEvidence,
  packages: readonly StartingPackage[],
  /** Size of a file that the bundle keeps, or null when the file is lost. */
  sizeOf: (path: string, digest: string) => number | null
): void {
  const disagrees = (check: string): never => {
    throw historyIntegrityError(`transcript-${check}`);
  };
  const started = packages.find(({ snapshotId }) => recordId('rte', snapshotId) === record.id);
  if (
    record.policyDigest !== null &&
    (!started ||
      started.launchId !== record.launchId ||
      started.threadId !== record.threadId ||
      started.turnId !== record.turnId ||
      admittedPolicyDigest(started.retainedSnapshot) !== record.policyDigest)
  )
    disagrees('package');

  const bundleId = record.id.replace(/^rte_/, 'evb_');
  const row = tx.get<EvidenceBundleRow>(
    'SELECT * FROM evidence_bundles WHERE evidence_bundle_id = ?',
    bundleId
  );
  const bundle = row ? evidenceBundleFromRow(row) : null;
  if (!isDeepStrictEqual(record.evidenceBundleIds, bundle ? [bundleId] : [])) disagrees('bundle');
  if (
    bundle &&
    (bundle.sourceKind !== 'worker-transcript' ||
      bundle.launchId !== record.launchId ||
      bundle.threadId !== record.threadId ||
      bundle.turnId !== record.turnId)
  )
    disagrees('bundle');

  const measured = new Map(record.downloadManifest.map((file) => [file.path, file]));
  for (const { path, digest } of record.downloadManifest) {
    TranscriptFileSchema.shape.name.parse(path);
    if (!record.contentDigests.includes(digest)) disagrees('digest');
  }
  bundle?.rawEvidenceRefs.forEach(({ ref }, index) => {
    const digest = bundle.contentDigests[index]!;
    const file = measured.get(ref);
    if (!record.contentDigests.includes(digest)) disagrees('digest');
    // Core that ended before the Turn did kept the file and cannot say how large it was.
    if (!file && record.outcome === 'unknown') return;
    const size = sizeOf(`${bundleId}/${ref}`, digest);
    // The owner of the evidence says what a lost file means for the copy.
    if (file?.digest !== digest || (size !== null && file.size !== size)) disagrees('file');
  });
}

/**
 * Tells which files are kept. Only the stored bundle decides that: a write whose answer was lost may
 * have kept them, and so may a Core that ended before the Turn did.
 */
function describeFiles(
  tx: StorageReadTx,
  turnId: string,
  bundleId: string,
  files: readonly TranscriptFile[]
): (Omit<TranscriptFile, 'state'> & { readonly state: TranscriptFile['state'] | 'kept' })[] {
  const row = tx.get<EvidenceBundleRow>(
    'SELECT * FROM evidence_bundles WHERE evidence_bundle_id = ?',
    bundleId
  );
  const bundle = row ? evidenceBundleFromRow(row) : null;
  if (bundle && bundle.turnId !== turnId) refuseHistoryConflict('transcript-bundle');
  const digests = new Map(
    bundle?.rawEvidenceRefs.map(({ ref }, index) => [ref, bundle.contentDigests[index]])
  );
  return files.map((file) => {
    const contentDigest = digests.get(file.name);
    if (!contentDigest) return file;
    if (file.contentDigest && file.contentDigest !== contentDigest)
      refuseHistoryConflict('transcript-bundle');
    return { ...file, state: 'kept', reason: null, contentDigest };
  });
}

/**
 * Records what Core got of the transcript of an ended Worker Turn and what it found.
 *
 * It is stored in the transaction that ends the Turn, so an ended Turn never waits for its evidence.
 */
export function recordTranscriptCheck(
  writer: HistoryWriter,
  turnId: string,
  { launchId, packageSnapshotId, policyDigest, files: known, problem }: WorkerTranscriptCheck
): void {
  const turn = readTurnRow(writer.tx, writer.owner, turnId)?.turn;
  if (!turn || writer.owner.kind !== 'workspace') refuseHistoryConflict('transcript-owner');
  const bundleId = recordId('evb', packageSnapshotId);
  const files = describeFiles(writer.tx, turnId, bundleId, known);
  const isKept = files.some(({ state }) => state === 'kept');
  // Core that ended before the Turn did cannot say what it had found.
  const isUnknown = known.some(({ state }) => state === 'unknown');
  const summary = isUnknown
    ? 'Core ended before it could finish the evidence of this Worker.'
    : problem
      ? 'The transcript of the Worker is incomplete or does not agree with its live reports.'
      : 'The transcript of the Worker agrees with what it reported while it ran.';
  recordRuntimeEvidenceInTx(writer.tx, {
    id: recordId('rte', packageSnapshotId),
    workspaceId: writer.owner.workspaceId,
    threadId: turn.threadId,
    turnId,
    goalId: null,
    taskId: null,
    launchId,
    backendType: 'nanohost',
    backendVersion: null,
    placement: 'unknown',
    phase: 'transcript-collection',
    summary,
    policyDigest,
    workerImage: null,
    sandboxSummary: null,
    capabilitySummary: null,
    uploadManifest: [],
    downloadManifest: files.flatMap(({ name, contentDigest, byteLength }) =>
      contentDigest === null || byteLength === null
        ? []
        : [{ path: name, size: byteLength, digest: contentDigest }]
    ),
    transcriptSummary: `${files.map(coverageOf).join(' ')} Package ${packageSnapshotId}.`,
    workspaceChangeSummary: null,
    controlSummary: null,
    outcome: isUnknown ? 'unknown' : problem ? 'failed' : 'succeeded',
    exitCode: null,
    signal: null,
    stopReason: null,
    errorCode: problem?.code ?? null,
    errorMessage: problem?.message ?? null,
    redactedStdoutSummary: null,
    redactedStderrSummary: null,
    evidenceBundleIds: isKept ? [bundleId] : [],
    contentDigests: files.flatMap(({ contentDigest }) => contentDigest ?? []),
    requiredFeatures: ['runtime.evidence.v1', 'worker.runtime-provenance.v1'],
    createdAt: writer.now,
    startedAt: null,
    completedAt: null,
    collectedAt: writer.now,
  });
}

function coverageOf({ name, state, reason }: ReturnType<typeof describeFiles>[number]): string {
  if (state === 'kept') return `${name}: kept.`;
  if (state === 'absent') return `${name}: the Worker wrote none.`;
  const what = {
    delivered: 'arrived, not kept',
    withheld: 'arrived, not kept',
    failed: 'did not arrive',
    unknown: 'not known',
  }[state];
  return `${name}: ${what} (${reason ?? 'not_stored'}).`;
}

/** How the Turn ended, as far as a checkpoint record may say. A live Turn has no ending. */
type RunOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** Facts the ending already has. Nothing here is read back from a Sandbox. */
export interface WorkerRunEvidence {
  readonly packageSnapshotId: string | null;
  readonly launchId: string | null;
  /** True only after the Host proved that an admitted Sandbox is gone. */
  readonly sandboxReleased: boolean;
  /** Null while the Turn has not ended. The checkpoint is not written then. */
  readonly outcome: RunOutcome | null;
}

interface CheckpointFacts {
  readonly checkpoint_id: string;
  readonly goal_id: string | null;
  readonly task_id: string | null;
  readonly request_input_hash: string;
  readonly worker_session_id: string | null;
  readonly context_digest: string | null;
}

const TAKEN_CONTEXT = /^ctxpkg_sha256_[a-f0-9]{64}$/;

const runRecordId = (prefix: 'evb' | 'rte', kind: string, key: string) =>
  `${prefix}_${sha256Hex(`${kind}:${key}`).slice(0, 24)}`;

const contentDigest = (text: string) => `sha256:${sha256Hex(text)}`;

function named(value: string | null): string | null {
  return value !== null && value.length > 0 ? value : null;
}

function launchIdOf(sessionId: string | null, fallback: string | null): string | null {
  if (sessionId !== null && LaunchIdSchema.safeParse(sessionId).success) return sessionId;
  if (fallback !== null && LaunchIdSchema.safeParse(fallback).success) return fallback;
  return null;
}

function endedOutcome(row: TurnRow): RunOutcome | null {
  if (row.state === 'Completed') return 'completed';
  if (row.state === 'Failed') return 'failed';
  if (row.state !== 'Cancelled') return null;
  return row.stored.terminalReason === 'interrupted' ? 'interrupted' : 'cancelled';
}

function evidenceOutcome(outcome: RunOutcome): RuntimeEvidence['outcome'] {
  switch (outcome) {
    case 'completed':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'interrupted':
      return 'unknown';
  }
}

function runtimeListed(tx: StorageReadTx, id: string): boolean {
  return (
    tx.get<{ readonly id: string }>(
      'SELECT runtime_evidence_id AS id FROM runtime_evidence WHERE runtime_evidence_id = ?',
      id
    ) !== undefined
  );
}

function bundleCreatedAt(tx: StorageReadTx, id: string): string | null {
  return (
    tx.get<{ readonly created_at: string }>(
      'SELECT created_at FROM evidence_bundles WHERE evidence_bundle_id = ?',
      id
    )?.created_at ?? null
  );
}

/**
 * Lists what a Worker Turn already stored: the checkpoint, what was placed in the Sandbox, and the
 * teardown when that release is proved. A repeat keeps the first record. A missing fact is absent.
 */
export function recordWorkerRunEvidence(
  writer: HistoryWriter,
  turnId: string,
  input: WorkerRunEvidence
): void {
  if (writer.owner.kind !== 'workspace') return;
  const row = readTurnRow(writer.tx, writer.owner, turnId);
  if (!row) return;
  const turn = row.turn;
  const { workspaceId } = writer.owner;
  const checkpoint = writer.tx.get<CheckpointFacts>(
    `SELECT checkpoint_id, goal_id, task_id, request_input_hash, worker_session_id,
            context_digest
       FROM worker_turn_checkpoints
      WHERE workspace_id = ? AND turn_id = ?`,
    workspaceId,
    turnId
  );
  const goalId = named(checkpoint?.goal_id ?? null);
  const taskId = named(checkpoint?.task_id ?? null);
  const launchId = launchIdOf(checkpoint?.worker_session_id ?? null, input.launchId);
  const taken =
    checkpoint?.context_digest && TAKEN_CONTEXT.test(checkpoint.context_digest)
      ? checkpoint.context_digest
      : null;
  const packageId = input.packageSnapshotId;
  const shared = {
    workspaceId,
    threadId: turn.threadId,
    turnId,
    goalId,
    taskId,
    launchId,
    tx: writer.tx,
    now: writer.now,
  };
  if (checkpoint && input.outcome !== null) {
    const digest = contentDigest(
      `${checkpoint.checkpoint_id}\n${checkpoint.request_input_hash}\n${taken ?? ''}`
    );
    listRunFact(shared, {
      kind: 'worker-checkpoint',
      key: turnId,
      phase: 'checkpoint',
      summary: 'The checkpoint of this Worker Turn.',
      sandboxSummary: null,
      controlSummary: null,
      outcome: evidenceOutcome(input.outcome),
      // The checkpoint column is empty. The ended Turn says why it stopped.
      stopReason: deriveWorkerCheckpointStage(
        { worker_session_id: checkpoint.worker_session_id },
        row
      ).stopReason,
      contentDigests: [digest],
    });
  }
  if (taken !== null) {
    const summary = 'The Context Package this Worker started with.';
    listRunFact(shared, {
      kind: 'worker-sandbox-input',
      key: packageId ?? turnId,
      phase: 'sandbox-create',
      summary,
      sandboxSummary: summary,
      controlSummary: null,
      outcome: 'succeeded',
      stopReason: null,
      contentDigests: [taken],
    });
  } else if (packageId !== null) {
    // The ending names a package only after that package was placed. The materialization row is
    // written later, once the Worker has started, so it cannot be the proof for this end.
    const summary =
      'An input was placed in the Sandbox. Nothing shows that the Worker started with it.';
    listRunFact(shared, {
      kind: 'worker-sandbox-input',
      key: packageId,
      phase: 'sandbox-create',
      summary,
      sandboxSummary: summary,
      controlSummary: null,
      outcome: 'succeeded',
      stopReason: null,
      contentDigests: [contentDigest(`placed:${packageId}`)],
    });
  }
  if (input.sandboxReleased) {
    const key = packageId ?? turnId;
    listRunFact(shared, {
      kind: 'worker-teardown',
      key,
      phase: 'teardown',
      summary: 'The Host proved that this Sandbox is gone.',
      sandboxSummary: null,
      controlSummary: 'The Host proved that this Sandbox is gone.',
      outcome: 'succeeded',
      stopReason: null,
      contentDigests: [contentDigest(`teardown:${key}`)],
    });
  }
}

interface RunFact {
  readonly kind: 'worker-sandbox-input' | 'worker-checkpoint' | 'worker-teardown';
  readonly key: string;
  readonly phase: RuntimeEvidence['phase'];
  readonly summary: string;
  readonly sandboxSummary: string | null;
  readonly controlSummary: string | null;
  readonly outcome: RuntimeEvidence['outcome'];
  readonly stopReason: string | null;
  readonly contentDigests: readonly string[];
}

function listRunFact(
  scope: {
    readonly tx: StorageWriteTx;
    readonly now: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly goalId: string | null;
    readonly taskId: string | null;
    readonly launchId: string | null;
  },
  fact: RunFact
): void {
  const runtimeId = runRecordId('rte', fact.kind, fact.key);
  if (runtimeListed(scope.tx, runtimeId)) return;
  const bundleId = runRecordId('evb', fact.kind, fact.key);
  const createdAt = bundleCreatedAt(scope.tx, bundleId) ?? scope.now;
  const digests = [...fact.contentDigests];
  recordEvidenceBundleInTx(scope.tx, {
    id: bundleId,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    goalId: scope.goalId,
    turnId: scope.turnId,
    launchId: scope.launchId,
    backendType: 'nanohost',
    sourceKind: fact.kind,
    summary: fact.summary,
    rawEvidenceRefs: [],
    redactedEvidenceRefs: [],
    contentDigests: digests,
    retentionClass: 'turn-evidence',
    sensitivityClass: 'product-safe',
    importStatus: 'collected',
    requiredFeatures: ['evidence.bundle.v1'],
    createdAt,
  });
  recordRuntimeEvidenceInTx(scope.tx, {
    id: runtimeId,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    goalId: scope.goalId,
    taskId: scope.taskId,
    launchId: scope.launchId,
    backendType: 'nanohost',
    backendVersion: null,
    placement: 'unknown',
    phase: fact.phase,
    summary: fact.summary,
    policyDigest: null,
    workerImage: null,
    sandboxSummary: fact.sandboxSummary,
    capabilitySummary: null,
    uploadManifest: [],
    downloadManifest: [],
    transcriptSummary: null,
    workspaceChangeSummary: null,
    controlSummary: fact.controlSummary,
    outcome: fact.outcome,
    exitCode: null,
    signal: null,
    stopReason: fact.stopReason,
    errorCode: null,
    errorMessage: null,
    redactedStdoutSummary: null,
    redactedStderrSummary: null,
    evidenceBundleIds: [bundleId],
    contentDigests: digests,
    requiredFeatures: ['runtime.evidence.v1'],
    createdAt,
    startedAt: null,
    completedAt: createdAt,
    collectedAt: createdAt,
  });
}

/**
 * Records a teardown that was proved after the Turn had already ended.
 *
 * The release itself is unchanged. A failure here does not put the Sandbox back.
 */
export async function recordProvedSandboxTeardown(
  scope: WorkspaceHistoryScope,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string | null;
    readonly packageSnapshotId: string | null;
  }
): Promise<void> {
  const { dataRoot, owner, signal } = scope;
  const target = await workspaceTarget(dataRoot, owner.workspaceId, { access: 'write', signal });
  await getCoreStorageClient(dataRoot).write(
    target,
    workerTranscriptOperations.ops.teardown,
    {
      caller: { kind: 'core' },
      workspaceId: owner.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      launchId: input.launchId,
      packageSnapshotId: input.packageSnapshotId,
    },
    signal ? { signal } : undefined
  );
}
