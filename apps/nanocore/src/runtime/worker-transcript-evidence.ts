import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { LaunchIdSchema, ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { publishImmutableFile, readVerifiedFile } from '../storage/content-body.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
  recordEvidenceBundleInTx,
} from '../storage/evidence-bundle-records.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  admittedPolicyDigest,
} from './aep-snapshot-worker-ops.js';
import { type HistoryWriter, refuseHistoryConflict } from './history-events.js';
import { historyIntegrityError, readTurnRow } from './history-records.js';
import { type RuntimeEvidence, recordRuntimeEvidenceInTx } from './runtime-evidence-v1.js';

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

// One package starts one Worker for one Turn, so it names the records of its transcript.
const recordId = (prefix: 'evb' | 'rte', packageSnapshotId: string) =>
  `${prefix}_${sha256Hex(`worker-transcript:${packageSnapshotId}`).slice(0, 24)}`;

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
      const kept = {
        id,
        workspaceId,
        threadId,
        turnId,
        goalId: null,
        launchId,
        backendType: 'nanohost' as const,
        sourceKind: 'worker-transcript' as const,
        summary: 'The files that the Worker wrote about its Turn, as they arrived.',
        rawEvidenceRefs: files.map(({ name }) => ({
          kind: 'worker-transcript' as const,
          ref: name,
        })),
        redactedEvidenceRefs: [],
        contentDigests: files.map(({ contentDigest }) => contentDigest),
        retentionClass: 'restricted-raw' as const,
        sensitivityClass: 'restricted' as const,
        importStatus: (verified ? 'verified' : 'quarantined') as 'verified' | 'quarantined',
        requiredFeatures: ['evidence.bundle.v1', 'worker.runtime-provenance.v1'],
      };
      const row = ctx.tx.get<EvidenceBundleRow>(
        'SELECT * FROM evidence_bundles WHERE evidence_bundle_id = ?',
        id
      );
      const stored = row ? evidenceBundleFromRow(row) : null;
      const { createdAt: firstAt, ...storedBundle } = stored ?? { createdAt: ctx.now };
      // The first time stays. Other content for this bundle is History's own conflict.
      if (stored && !isDeepStrictEqual(storedBundle, kept))
        refuseHistoryConflict('transcript-bundle');
      const directory = join(input.contentRoot, id);
      for (const { name, contentDigest, byteLength, stagingPath } of files)
        publishImmutableFile(
          directory,
          basename(name),
          readVerifiedFile(stagingPath, { contentDigest, byteLength })
        );
      recordEvidenceBundleInTx(ctx.tx, { ...kept, createdAt: firstAt });
      return null;
    },
  },
});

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
