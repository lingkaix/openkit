import {
  canonicalJsonText,
  compareCodeUnits,
  isEntityId,
  SandboxPhysicalStopResultSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type {
  HostDesiredObject,
  HostObjectStatus,
  HostSandboxObjectSpec,
  HostTransferObjectSpec,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { SandboxStopRecord } from '../storage/lifecycle-bindings-execution.js';
import {
  computeDesiredObjectBudget,
  type DesiredAuthoritativeReadyContext,
  type DesiredBoundObligation,
  type DesiredHandoffState,
  type DesiredObjectBudgetEntry,
  type DesiredObjectDecideEvent,
  type DesiredObjectDecideOutput,
  type DesiredObjectDecisionState,
  type DesiredObjectRecordState,
  type DesiredStepOutcome,
  decideDesiredObjectTransition,
  desiredObjectBudgetError,
} from './desired-object-decide.js';
import {
  type CallerSettlementMeta,
  type ControlHostObjectBlobSchema,
  type ControlNanoHostDesiredObjectsInput,
  type ControlNanoHostDesiredObjectsResult,
  HOST_OBJECT_BLOB_MAX_BYTES,
  NanoHostDesiredObjectsRefusal,
  type ParsedHostDesiredRevisionRow,
  type ParsedOutboxImagePreparedProjection,
  type ParsedOutboxProjection,
  type ParsedStoredDesiredObjectRow,
  type ParsedStoredOutboxRow,
  parseAuthoritativeReadyPin,
  parseObservedAt,
  parseRawDesiredObjectsCommand,
  parseReconcileOutboxCommand,
  parseStoredDesiredObjectRow,
  parseStoredHostDesiredRevisionRow,
  parseStoredObjectBlobRow,
  parseStoredOutboxRow,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
  type StoredSettlementMeta,
  serializeStoredSettlementMeta,
  serializeStoredSettlementMetaForDb,
  transferStageConflict,
} from './nanohost-desired-objects-codecs.js';
import type {
  hostDesiredObjects,
  hostDesiredRevisions,
  hostNativeHandoffOutbox,
  hostObjectBlobs,
} from './nanohost-desired-objects-schema.js';

/** Prepared Core journal write planned before decide and executed through the write-only port. */
export type DesiredJournalWrite = { readonly kind: string } & Readonly<Record<string, unknown>>;

/** Prepared settlements of one open obligation for outcomes that do not depend on a Host report. */
export interface DesiredObligationJournal {
  readonly cancelled: DesiredJournalWrite | null;
  readonly unknown: DesiredJournalWrite | null;
}

/** Query for resolving Core fact-table obligations for one desired object. */
export interface DesiredFactQuery {
  readonly mode: 'admit' | 'reload';
  readonly imageHandoff: ParsedOutboxImagePreparedProjection | null;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly meta: CallerSettlementMeta;
  readonly desiredRowExists: boolean;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly observedAt: string;
}

/** Facts resolved from Core fact tables for one desired object. */
export interface DesiredObjectFacts {
  readonly obligations: readonly DesiredBoundObligation[];
  readonly obligationJournal: ReadonlyMap<string, DesiredObligationJournal>;
  readonly allocationOpen: boolean;
  readonly admission: {
    readonly executionId: string;
    readonly stepId: string;
    readonly intentWrite: DesiredJournalWrite | null;
  } | null;
  readonly acquireStep: { readonly executionId: string; readonly stepId: string } | null;
}

/** Report-specific prepared settlements of one reported object during apply-sync. */
export interface DesiredReportJournal {
  readonly acquisitionDecisionDigest: string | null;
  readonly imageResult: DesiredJournalWrite | null;
  readonly retirementResult: DesiredJournalWrite | null;
  readonly retirementRefusedReason: string | null;
}

type StoredRevisionRow = typeof hostDesiredRevisions.$inferSelect;
type StoredDesiredObjectRow = typeof hostDesiredObjects.$inferSelect;
type StoredObjectBlobRow = typeof hostObjectBlobs.$inferSelect;
type StoredOutboxRow = typeof hostNativeHandoffOutbox.$inferSelect;

const SELECT_REVISION_SQL = `
  SELECT
    target_id AS targetId,
    revision,
    last_sync_epoch AS lastSyncEpoch,
    last_sync_generation AS lastSyncGeneration,
    last_sync_seq AS lastSyncSeq,
    last_sync_digest AS lastSyncDigest,
    last_sent_revision AS lastSentRevision,
    updated_at AS updatedAt,
    schema_version AS schemaVersion
  FROM host_desired_revisions
`;

const SELECT_DESIRED_OBJECT_SQL = `
  SELECT
    target_id AS targetId,
    object_id AS objectId,
    kind,
    want,
    spec_json AS specJson,
    spec_digest AS specDigest,
    desired_revision AS desiredRevision,
    ever_contacted AS everContacted,
    origin_epoch_id AS originEpochId,
    settlement_meta_json AS settlementMetaJson,
    created_at AS createdAt,
    updated_at AS updatedAt,
    last_observed_epoch AS lastObservedEpoch,
    last_observed_seq AS lastObservedSeq,
    last_observed_attempt AS lastObservedAttempt,
    last_status_json AS lastStatusJson,
    settled_at AS settledAt,
    forgotten_at AS forgottenAt,
    schema_version AS schemaVersion
  FROM host_desired_objects
`;

const SELECT_BLOB_SQL = `
  SELECT
    digest,
    byte_length AS byteLength,
    content_base64 AS contentBase64,
    created_at AS createdAt,
    schema_version AS schemaVersion
  FROM host_object_blobs
`;

const SELECT_OUTBOX_SQL = `
  SELECT
    handoff_id AS handoffId,
    target_id AS targetId,
    object_id AS objectId,
    handoff_kind AS handoffKind,
    original_key AS originalKey,
    result_digest AS resultDigest,
    projection_json AS projectionJson,
    state,
    created_at AS createdAt,
    completed_at AS completedAt,
    schema_version AS schemaVersion
  FROM host_native_handoff_outbox
`;

function runExactTxChanges(
  tx: StorageWriteTx,
  expected: number,
  label: string,
  statement: string,
  ...params: unknown[]
): void {
  const result = tx.run(statement, ...params);
  if (result.changes !== expected) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `${label} changed ${result.changes} rows; expected ${expected}.`
    );
  }
}

/** Authenticated Host observer context forwarded into in-transaction Core obligation checks. */
export interface HostDesiredSyncObserver {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
}

/** Synchronous in-transaction Core fact resolver, report preparation and write-only journal port. */
export interface HostDesiredSyncObligationHooks {
  readAuthoritativeReadyFacts(targetId: string): DesiredAuthoritativeReadyContext | null;
  readReservedSandboxIds?: ((targetId: string) => readonly string[]) | undefined;
  readSandboxStops?:
    | ((sandboxRuntimeIds: readonly string[]) => ReadonlyMap<string, SandboxStopRecord>)
    | undefined;
  verifyPhysicalEpochReplacementFence(
    input: {
      readonly deploymentId: string;
      readonly targetId: string;
      readonly originPhysicalEpoch: string;
      readonly observingPhysicalEpoch: string;
    } & (
      | { readonly fenceRef: string }
      | {
          readonly incarnationId: string;
          readonly sandboxBindingRef: string;
          readonly observingGeneration: number;
        }
    )
  ): boolean;
  verifyOperatorFenceAttestation(input: {
    readonly deploymentId: string;
    readonly targetId: string;
    readonly objectId: string;
    readonly attestationRef: string;
  }): boolean;
  verifyNativeHandoffReceipt(input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly meta: Record<string, unknown>;
  }): boolean;
  /** B-R5: the one fact resolver for admission, withdrawal and reload; refuses instead of inventing. */
  resolveDesiredObjectFacts(query: DesiredFactQuery): DesiredObjectFacts;
  /** Reads which incarnation and target a Core Sandbox allocation key names. */
  locateSandboxAllocation(
    createRequestId: string
  ): { readonly targetId: string; readonly incarnationId: string } | null;
  /** Prepares the report-specific journal writes of one reported object (reads only). */
  prepareReportJournal(input: {
    readonly objectId: string;
    readonly meta: StoredSettlementMeta;
    readonly facts: DesiredObjectFacts;
    readonly status: HostObjectStatus;
    readonly observer: HostDesiredSyncObserver | null;
    readonly storageRequestBound: Record<string, unknown> | null;
  }): DesiredReportJournal;
  /** Prepares the Native idle-delete receipt settlement of a sandbox-runtime handoff (reads only). */
  prepareIdleDeleteReceipt(input: {
    readonly deleteRequestId: string;
    readonly receiptResult: Record<string, unknown>;
    readonly observer: HostDesiredSyncObserver | null;
  }):
    | { readonly kind: 'write'; readonly write: DesiredJournalWrite }
    | { readonly kind: 'replayed' }
    | { readonly kind: 'refused'; readonly reason: string }
    | { readonly kind: 'none' };
  /** Write-only journal port: executes one prepared write and never reads to decide. */
  writeJournal(write: DesiredJournalWrite): void;
}

/** Loaded journal preparation of one transaction: facts, report writes and receipt writes. */
interface DesiredJournalPrep {
  readonly facts: Map<string, DesiredObjectFacts>;
  readonly reports: Map<string, DesiredReportJournal>;
  readonly receipts: Map<string, DesiredJournalWrite>;
}

const VALIDATED_DESIRED_ADMISSION_BRAND: unique symbol = Symbol('ValidatedDesiredAdmission');

interface ValidatedDesiredAdmission {
  readonly [VALIDATED_DESIRED_ADMISSION_BRAND]: true;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly specDigest: string;
  readonly resolvedOriginEpochId: string | null;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly callerMeta: CallerSettlementMeta;
  readonly facts: DesiredObjectFacts;
  readonly sandboxAllocation: { readonly executionId: string; readonly stepId: string } | null;
  readonly initialObligations: readonly DesiredBoundObligation[];
  readonly admitAllocation: boolean;
  readonly blobInsert: {
    readonly digest: string;
    readonly byteLength: number;
    readonly contentBase64: string;
  } | null;
}

const HEX_REQUEST_ID_RE = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const IdleDeleteExactStopResultSchema = SandboxPhysicalStopResultSchema.options[1].extend({
  proofKind: z.literal('exact'),
});

const StorageInspectResultSchema = z
  .object({
    storageRef: z.string().min(1),
    state: z.enum([
      'missing',
      'initializing',
      'available',
      'attached',
      'incomplete',
      'unknown',
      'conflicted',
    ]),
    layoutDigest: z.string().min(1).nullable(),
    scopeDigest: z.string().min(1).nullable(),
    attachment: z
      .object({
        generation: z.number().int().positive().safe(),
        sandboxId: z.string().refine((value) => isEntityId('sbxi', value)),
      })
      .nullable(),
    capacity: z
      .object({
        availableBytes: z.number().int().nonnegative().safe(),
        totalBytes: z.number().int().nonnegative().safe(),
      })
      .refine(({ availableBytes, totalBytes }) => availableBytes <= totalBytes),
    targets: z.array(
      z.object({
        target: z.string().min(1),
        volumeRef: z.string().min(1),
        initialized: z.boolean(),
      })
    ),
  })
  .strict();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickPlainFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host storage object result is invalid.'
    );
  }
  return Object.fromEntries(Object.entries(value).filter(([name]) => fields.includes(name)));
}

function trySanitizeStorageInspectResult(
  raw: Record<string, unknown>
):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } {
  try {
    const core = pickPlainFields(raw, [
      'attachment',
      'capacity',
      'layoutDigest',
      'scopeDigest',
      'state',
      'storageRef',
      'targets',
    ]);
    if (core.attachment !== null && core.attachment !== undefined) {
      const attachment = pickPlainFields(core.attachment, ['generation', 'sandboxId']);
      if (!isEntityId('sbxi', attachment.sandboxId)) {
        return {
          ok: false,
          reason: 'NanoHost storage attachment has an invalid Sandbox identity.',
        };
      }
      core.attachment = attachment;
    }
    core.capacity = pickPlainFields(core.capacity, ['availableBytes', 'totalBytes']);
    if (Array.isArray(core.targets)) {
      core.targets = core.targets.map((target) =>
        pickPlainFields(target, ['initialized', 'target', 'volumeRef'])
      );
    }
    const parsed = StorageInspectResultSchema.safeParse(core);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'Host storage inspect result failed schema or capacity validation.',
      };
    }
    return { ok: true, data: parsed.data };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Host storage inspect result is invalid.',
    };
  }
}

function deriveStepOutcomeFromRealState(
  record: StoredNanoHostDesiredObject,
  outboxRows: readonly ParsedStoredOutboxRow[]
): DesiredStepOutcome {
  const lastStatus = record.lastStatus;
  const pendingOutbox = outboxRows.find((r) => r.state === 'pending');
  const completedOutbox = outboxRows.find((r) => r.state === 'completed');
  const settledTimestamp =
    record.settledAt !== null
      ? record.settledAt
      : completedOutbox !== undefined && completedOutbox.completedAt !== null
        ? completedOutbox.completedAt
        : pendingOutbox !== undefined
          ? pendingOutbox.createdAt
          : null;

  const handoffRow = pendingOutbox !== undefined ? pendingOutbox : completedOutbox;
  const settledOrUpdated = settledTimestamp !== null ? settledTimestamp : record.updatedAt;
  // A prepared image's outcome is the one its handoff carries; a later accepted absence proof
  // may replace the stored status but never the handed-off outcome.
  if (
    record.kind === 'image' &&
    handoffRow !== undefined &&
    handoffRow.handoffKind === 'image-prepared'
  ) {
    if (handoffRow.resultDigest === 'failure:effect_failed') {
      const failedStatus = lastStatus !== null && lastStatus.phase === 'failed' ? lastStatus : null;
      return {
        state: 'failed',
        owner:
          failedStatus !== null && failedStatus.cause === 'contradictory_final' ? 'core' : 'host',
        reason: failedStatus !== null ? failedStatus.cause : 'effect_failed',
        failedCheck: null,
        settledAt: settledOrUpdated,
      };
    }
    return {
      state: 'succeeded',
      imageDigest: handoffRow.resultDigest,
      settledAt: settledOrUpdated,
    };
  }

  if (lastStatus !== null) {
    if (lastStatus.phase === 'succeeded') {
      const digest =
        record.kind === 'image' && typeof lastStatus.result.digest === 'string'
          ? lastStatus.result.digest
          : null;
      return {
        state: 'succeeded',
        imageDigest: digest,
        settledAt: settledOrUpdated,
      };
    }
    if (lastStatus.phase === 'failed') {
      return {
        state: 'failed',
        owner: lastStatus.cause === 'contradictory_final' ? 'core' : 'host',
        reason: lastStatus.cause,
        failedCheck: null,
        settledAt: settledOrUpdated,
      };
    }
    if (lastStatus.phase === 'unknown' && record.settledAt !== null) {
      return {
        state: 'unknown',
        reason: lastStatus.what,
        settledAt: record.settledAt,
      };
    }
    if (lastStatus.phase === 'absent') {
      if (lastStatus.proof.kind === 'never_started') {
        return { state: 'cancelled', reason: 'never_started', settledAt: settledOrUpdated };
      }
      if (lastStatus.proof.kind === 'exact_stop') {
        return { state: 'succeeded', imageDigest: null, settledAt: settledOrUpdated };
      }
      return { state: 'unknown', reason: lastStatus.proof.kind, settledAt: settledOrUpdated };
    }
  }
  if (record.settledAt !== null && record.contactLevel === 0) {
    return {
      state: 'cancelled',
      reason: 'withdrawn before exposure',
      settledAt: record.settledAt,
    };
  }
  return { state: 'open' };
}

function hydrateRecordState(input: {
  readonly row: typeof hostDesiredObjects.$inferSelect;
  readonly outboxRowsForObject: readonly ParsedStoredOutboxRow[];
  readonly resolveReloadFacts: (row: ParsedStoredDesiredObjectRow) => DesiredObjectFacts;
}): { readonly state: DesiredObjectRecordState; readonly facts: DesiredObjectFacts } {
  const parsed = parseStoredDesiredObjectRow(input.row);
  const { record, meta } = parsed;
  const facts = input.resolveReloadFacts(parsed);

  const pendingOutbox = input.outboxRowsForObject.find((r) => r.state === 'pending');
  const completedOutbox =
    pendingOutbox === undefined
      ? input.outboxRowsForObject.find((r) => r.state === 'completed')
      : undefined;
  let handoff: DesiredHandoffState = { state: 'none' };
  if (pendingOutbox !== undefined) {
    handoff = {
      state: 'pending',
      handoffKind: pendingOutbox.handoffKind,
      originalKey: pendingOutbox.originalKey,
      resultDigest: pendingOutbox.resultDigest,
    };
  } else if (completedOutbox !== undefined && completedOutbox.completedAt !== null) {
    handoff = {
      state: 'completed',
      handoffId: completedOutbox.handoffId,
      handoffKind: completedOutbox.handoffKind,
      originalKey: completedOutbox.originalKey,
      resultDigest: completedOutbox.resultDigest,
      completedAt: completedOutbox.completedAt,
    };
  }

  return {
    facts,
    state: {
      targetId: record.targetId,
      objectId: record.objectId,
      kind: record.kind,
      want: record.want,
      spec: record.spec,
      specDigest: record.specDigest,
      desiredRevision: record.desiredRevision,
      contactLevel: record.contactLevel,
      originEpochId: record.originEpochId,
      meta,
      stepOutcome: deriveStepOutcomeFromRealState(record, input.outboxRowsForObject),
      handoff,
      allocationState: facts.allocationOpen ? 'open' : 'none',
      obligations: facts.obligations,
      lastStatus: record.lastStatus,
      lastObservedEpoch: record.lastObservedEpoch,
      lastObservedSeq: record.lastObservedSeq,
      lastObservedAttempt: record.lastObservedAttempt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      settledAt: record.settledAt,
      forgottenAt: record.forgottenAt,
    },
  };
}

function loadTargetDecisionState(input: {
  readonly readTx: StorageReadTx;
  readonly targetId: string;
  readonly subjectObjectId: string | null;
  readonly checkHistoricalIds: readonly string[];
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly obligationHooks: HostDesiredSyncObligationHooks;
  readonly observedAt: string;
}): { readonly state: DesiredObjectDecisionState; readonly prep: DesiredJournalPrep } {
  const {
    readTx,
    targetId,
    subjectObjectId,
    checkHistoricalIds,
    authoritativeReady,
    obligationHooks,
    observedAt,
  } = input;
  const rawRevRow = readTx.get<StoredRevisionRow>(
    `${SELECT_REVISION_SQL} WHERE target_id = ?`,
    targetId
  );
  const targetRevision = parseStoredHostDesiredRevisionRow(rawRevRow);

  const rawOutboxRows = readTx.all<StoredOutboxRow>(
    `${SELECT_OUTBOX_SQL} WHERE target_id = ?`,
    targetId
  );
  const parsedOutboxRows = rawOutboxRows.map(parseStoredOutboxRow);
  const outboxByObjectId = new Map<string, ParsedStoredOutboxRow[]>();
  const pendingOutbox: ParsedStoredOutboxRow[] = [];
  for (const ob of parsedOutboxRows) {
    const list = outboxByObjectId.get(ob.objectId);
    if (list !== undefined) list.push(ob);
    else outboxByObjectId.set(ob.objectId, [ob]);
    if (ob.state === 'pending') pendingOutbox.push(ob);
  }
  const outboxOf = (objectId: string): readonly ParsedStoredOutboxRow[] => {
    const list = outboxByObjectId.get(objectId);
    return list !== undefined ? list : [];
  };

  const resolveReloadFacts = ({ record, object, meta }: ParsedStoredDesiredObjectRow) => {
    const image = outboxOf(record.objectId).find((row) => row.handoffKind === 'image-prepared');
    return obligationHooks.resolveDesiredObjectFacts({
      mode: 'reload',
      targetId,
      object,
      meta,
      desiredRowExists: true,
      authoritativeReady,
      observedAt,
      imageHandoff: image?.projection.handoffKind === 'image-prepared' ? image.projection : null,
    });
  };
  const facts = new Map<string, DesiredObjectFacts>();
  const rawActiveRows = readTx.all<StoredDesiredObjectRow>(
    `${SELECT_DESIRED_OBJECT_SQL} WHERE target_id = ? AND forgotten_at IS NULL`,
    targetId
  );
  const activeObjects = rawActiveRows
    .map((row) => {
      const hydrated = hydrateRecordState({
        row,
        outboxRowsForObject: outboxOf(row.objectId),
        resolveReloadFacts,
      });
      facts.set(hydrated.state.objectId, hydrated.facts);
      return hydrated.state;
    })
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId));

  let subject: DesiredObjectRecordState | null = null;
  if (subjectObjectId !== null) {
    const activeMatch = activeObjects.find((r) => r.objectId === subjectObjectId);
    if (activeMatch !== undefined) {
      subject = activeMatch;
    } else {
      const historicalRow = readTx.get<StoredDesiredObjectRow>(
        `${SELECT_DESIRED_OBJECT_SQL} WHERE target_id = ? AND object_id = ?`,
        targetId,
        subjectObjectId
      );
      if (historicalRow !== undefined) {
        const hydrated = hydrateRecordState({
          row: historicalRow,
          outboxRowsForObject: outboxOf(historicalRow.objectId),
          resolveReloadFacts,
        });
        facts.set(hydrated.state.objectId, hydrated.facts);
        subject = hydrated.state;
      }
    }
  }

  const activeIdSet = new Set(activeObjects.map((r) => r.objectId));
  const historicalObjectIds: string[] = [];
  for (const id of checkHistoricalIds) {
    if (activeIdSet.has(id)) continue;
    const historicalRow = readTx.get<StoredDesiredObjectRow>(
      `${SELECT_DESIRED_OBJECT_SQL} WHERE target_id = ? AND object_id = ?`,
      targetId,
      id
    );
    if (historicalRow !== undefined) {
      // B-R1: a closed (history) row decodes as strictly as an active row before it counts.
      parseStoredDesiredObjectRow(historicalRow);
      historicalObjectIds.push(id);
    }
  }

  assertTargetRowsAgree(targetId, targetRevision, activeObjects, subject);
  assertOutboxRowsAgree(
    readTx,
    targetId,
    parsedOutboxRows,
    activeObjects,
    subject,
    resolveReloadFacts
  );

  return {
    state: {
      targetId,
      targetRevision,
      activeObjects,
      subject,
      historicalObjectIds,
      pendingOutbox,
      authoritativeReady,
      blobDigestsReferencedElsewhere: readTx
        .all<{ readonly digest: string | null }>(
          `SELECT DISTINCT json_extract(spec_json, '$.dockerfileDigest') AS digest
           FROM host_desired_objects
           WHERE target_id <> ?
             AND forgotten_at IS NULL
             AND kind = 'image'
             AND json_extract(spec_json, '$.operation') = 'build'`,
          targetId
        )
        .map((row) => row.digest)
        .filter((digest): digest is string => typeof digest === 'string'),
      reservedSandboxIds: obligationHooks.readReservedSandboxIds?.(targetId) ?? [],
    },
    prep: { facts, reports: new Map(), receipts: new Map() },
  };
}

/**
 * B-R1: Cross-row FORMAT-01 / FORMAT-02 invariants that no single row can state. A desired row
 * without its revision row, or a revision or send stamp above the target bound, is corrupt.
 */
function assertTargetRowsAgree(
  targetId: string,
  targetRevision: ParsedHostDesiredRevisionRow,
  activeObjects: readonly DesiredObjectRecordState[],
  subject: DesiredObjectRecordState | null
): void {
  const rows =
    subject !== null && !activeObjects.some((row) => row.objectId === subject.objectId)
      ? [...activeObjects, subject]
      : activeObjects;
  if (rows.length === 0) return;
  if (!targetRevision.exists) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Target ${targetId} has desired objects but no host_desired_revisions row.`
    );
  }
  const sentBound = targetRevision.lastSync !== null ? targetRevision.lastSync.sentRevision : null;
  for (const row of rows) {
    if (row.desiredRevision > targetRevision.revision) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${row.objectId} desired_revision ${row.desiredRevision} is above target revision ${targetRevision.revision}.`
      );
    }
    for (const stamp of [
      row.meta.runSentRevision,
      row.meta.absentSentRevision,
      row.meta.forgetSentRevision,
    ]) {
      if (stamp !== null && (sentBound === null || stamp > sentBound)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Desired object ${row.objectId} carries send stamp ${stamp} above the target last_sent_revision ${String(sentBound)}.`
        );
      }
    }
  }
}

function loadDecodedDesiredRow(
  readTx: StorageReadTx,
  targetId: string,
  objectId: string
): ParsedStoredDesiredObjectRow | null {
  const row = readTx.get<StoredDesiredObjectRow>(
    `${SELECT_DESIRED_OBJECT_SQL} WHERE target_id = ? AND object_id = ?`,
    targetId,
    objectId
  );
  return row !== undefined ? parseStoredDesiredObjectRow(row) : null;
}

/**
 * B-R1: Every outbox row agrees with the desired row it hands off: same kind, the original key and
 * projection of the original action, and a stored status that the handoff digest can come from.
 */
function assertOutboxRowsAgree(
  readTx: StorageReadTx,
  targetId: string,
  outboxRows: readonly ParsedStoredOutboxRow[],
  activeObjects: readonly DesiredObjectRecordState[],
  subject: DesiredObjectRecordState | null,
  resolveReloadFacts: (row: ParsedStoredDesiredObjectRow) => DesiredObjectFacts
): void {
  for (const ob of outboxRows) {
    const fault = (detail: string): NanoHostDesiredObjectsRefusal =>
      new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained handoff outbox row ${ob.handoffId} ${detail}`
      );
    const loaded =
      activeObjects.find((row) => row.objectId === ob.objectId) ??
      (subject !== null && subject.objectId === ob.objectId ? subject : null);
    const decoded = loaded === null ? loadDecodedDesiredRow(readTx, targetId, ob.objectId) : null;
    const kind = loaded !== null ? loaded.kind : decoded !== null ? decoded.record.kind : null;
    const meta = loaded !== null ? loaded.meta : decoded !== null ? decoded.meta : null;
    const spec = loaded !== null ? loaded.spec : decoded !== null ? decoded.record.spec : null;
    const lastStatus =
      loaded !== null ? loaded.lastStatus : decoded !== null ? decoded.record.lastStatus : null;
    const forgottenAt =
      loaded !== null ? loaded.forgottenAt : decoded !== null ? decoded.record.forgottenAt : null;
    if (kind === null || meta === null || spec === null) {
      throw fault('has no desired object row.');
    }
    if (ob.state === 'pending' && forgottenAt !== null) {
      throw fault('is pending for a closed desired object.');
    }
    if (ob.projection.handoffKind === 'image-prepared') {
      if (decoded !== null) resolveReloadFacts(decoded);
      const proj = ob.projection;
      if (kind !== 'image' || meta.metaKind !== 'image-prepared') {
        throw fault('hands off a desired object without prepared-image metadata.');
      }
      if (
        proj.operation !== meta.operation ||
        proj.authoredArtifactId !== meta.authoredArtifactId ||
        proj.authoredArtifactVersion !== meta.authoredArtifactVersion ||
        proj.authoredContentDigest !== meta.authoredContentDigest ||
        proj.inputDigest !== meta.inputDigest ||
        (proj.originalExecutionRef === null) !== (meta.originalExecutionRef === null) ||
        (proj.originalExecutionRef !== null &&
          meta.originalExecutionRef !== null &&
          (proj.originalExecutionRef.executionId !== meta.originalExecutionRef.executionId ||
            proj.originalExecutionRef.stepId !== meta.originalExecutionRef.stepId))
      ) {
        throw fault('projection disagrees with the desired prepared-image metadata.');
      }
      if (
        lastStatus !== null &&
        lastStatus.phase === 'absent' &&
        lastStatus.proof.kind === 'never_started'
      ) {
        // A handoff starts from a Host result, so never_started can never follow it.
        throw fault('hands off a Host result of an object whose stored status is never_started.');
      }
      const failure = ob.resultDigest === 'failure:effect_failed';
      const statusAgrees =
        lastStatus !== null &&
        (lastStatus.phase === 'absent' ||
          (failure && lastStatus.phase === 'failed') ||
          (!failure &&
            lastStatus.phase === 'succeeded' &&
            lastStatus.result.digest === ob.resultDigest));
      if (!statusAgrees) {
        throw fault('has a result digest without a matching stored Host status.');
      }
    } else if (ob.projection.handoffKind === 'sandbox-runtime') {
      if (kind !== 'sandbox' || spec.deleteRequestId !== ob.projection.deleteRequestId) {
        throw fault('hands off a Sandbox stop for another desired object or delete request.');
      }
    } else if (kind !== 'storage') {
      throw fault('hands off a storage binding for a non-storage desired object.');
    }
  }
}

/**
 * B-R2 / B-1 / B-3: SOLE module-private SQLite writer for desired-object tables.
 * Takes ONLY `(tx, decision)` and asserts exact row counts on every mutation.
 */
function applyDesiredObjectDecisionInTx(
  tx: StorageWriteTx,
  decision: DesiredObjectDecideOutput
): void {
  if (decision.disposition !== 'mutated') {
    return;
  }

  if (decision.blobOp.kind === 'insert') {
    runExactTxChanges(
      tx,
      1,
      `insert host_object_blobs ${decision.blobOp.digest}`,
      `INSERT INTO host_object_blobs (
        digest, byte_length, content_base64, created_at, schema_version
      ) VALUES (?, ?, ?, ?, 1)`,
      decision.blobOp.digest,
      decision.blobOp.byteLength,
      decision.blobOp.contentBase64,
      decision.blobOp.createdAt
    );
  }

  for (const op of decision.objectOps) {
    const rec = op.record;
    const serializedMeta = serializeStoredSettlementMetaForDb(rec.meta);
    const settlementMetaJson = canonicalJsonText(serializedMeta);
    const lastStatusJson = rec.lastStatus !== null ? canonicalJsonText(rec.lastStatus) : null;
    if (op.kind === 'insert') {
      runExactTxChanges(
        tx,
        1,
        `insert host_desired_objects ${rec.objectId}`,
        `INSERT INTO host_desired_objects (
          target_id, object_id, kind, want, spec_json, spec_digest,
          desired_revision, ever_contacted, origin_epoch_id, settlement_meta_json,
          created_at, updated_at, last_observed_epoch, last_observed_seq,
          last_observed_attempt, last_status_json, settled_at, forgotten_at, schema_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        rec.targetId,
        rec.objectId,
        rec.kind,
        rec.want,
        canonicalJsonText(rec.spec),
        rec.specDigest,
        rec.desiredRevision,
        rec.contactLevel,
        rec.originEpochId,
        settlementMetaJson,
        rec.createdAt,
        rec.updatedAt,
        rec.lastObservedEpoch,
        rec.lastObservedSeq,
        rec.lastObservedAttempt,
        lastStatusJson,
        rec.settledAt,
        rec.forgottenAt
      );
    } else {
      runExactTxChanges(
        tx,
        1,
        `update host_desired_objects ${rec.objectId}`,
        `UPDATE host_desired_objects
         SET want = ?,
             desired_revision = ?,
             ever_contacted = ?,
             settlement_meta_json = ?,
             last_observed_epoch = ?,
             last_observed_seq = ?,
             last_observed_attempt = ?,
             last_status_json = ?,
             settled_at = ?,
             forgotten_at = ?,
             updated_at = ?
         WHERE target_id = ? AND object_id = ?`,
        rec.want,
        rec.desiredRevision,
        rec.contactLevel,
        settlementMetaJson,
        rec.lastObservedEpoch,
        rec.lastObservedSeq,
        rec.lastObservedAttempt,
        lastStatusJson,
        rec.settledAt,
        rec.forgottenAt,
        rec.updatedAt,
        rec.targetId,
        rec.objectId
      );
    }
  }

  for (const ob of decision.outboxOps) {
    if (ob.kind === 'insert') {
      runExactTxChanges(
        tx,
        1,
        `insert host_native_handoff_outbox ${ob.handoffId}`,
        `INSERT INTO host_native_handoff_outbox (
          handoff_id, target_id, object_id, handoff_kind, original_key,
          result_digest, projection_json, state, created_at, completed_at, schema_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, 1)`,
        ob.handoffId,
        ob.targetId,
        ob.objectId,
        ob.handoffKind,
        ob.originalKey,
        ob.resultDigest,
        canonicalJsonText(ob.projection),
        ob.createdAt
      );
    } else {
      runExactTxChanges(
        tx,
        1,
        `complete host_native_handoff_outbox ${ob.handoffId}`,
        `UPDATE host_native_handoff_outbox
         SET state = 'completed', completed_at = ?
         WHERE handoff_id = ? AND state = 'pending'`,
        ob.completedAt,
        ob.handoffId
      );
    }
  }

  if (decision.revisionOp.kind === 'insert') {
    runExactTxChanges(
      tx,
      1,
      `insert host_desired_revisions ${decision.revisionOp.targetId}`,
      `INSERT INTO host_desired_revisions (
        target_id, revision, last_sync_epoch, last_sync_generation,
        last_sync_seq, last_sync_digest, last_sent_revision, updated_at, schema_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      decision.revisionOp.targetId,
      decision.revisionOp.revision,
      decision.revisionOp.lastSyncEpoch,
      decision.revisionOp.lastSyncGeneration,
      decision.revisionOp.lastSyncSeq,
      decision.revisionOp.lastSyncDigest,
      decision.revisionOp.lastSentRevision,
      decision.revisionOp.updatedAt
    );
  } else if (decision.revisionOp.kind === 'update') {
    runExactTxChanges(
      tx,
      1,
      `update host_desired_revisions ${decision.revisionOp.targetId}`,
      `UPDATE host_desired_revisions
       SET revision = ?,
           last_sync_epoch = ?,
           last_sync_generation = ?,
           last_sync_seq = ?,
           last_sync_digest = ?,
           last_sent_revision = ?,
           updated_at = ?
       WHERE target_id = ?`,
      decision.revisionOp.revision,
      decision.revisionOp.lastSyncEpoch,
      decision.revisionOp.lastSyncGeneration,
      decision.revisionOp.lastSyncSeq,
      decision.revisionOp.lastSyncDigest,
      decision.revisionOp.lastSentRevision,
      decision.revisionOp.updatedAt,
      decision.revisionOp.targetId
    );
  }

  for (const digest of decision.blobPruneDigests) {
    runExactTxChanges(
      tx,
      1,
      `delete host_object_blobs ${digest}`,
      `DELETE FROM host_object_blobs WHERE digest = ?`,
      digest
    );
  }
}

/**
 * B-R2: Maps the journal part of one decision onto the writes that load prepared. It reads no
 * Core state and decides nothing: each planned step, allocation, admission or receipt operation has
 * exactly one prepared write, and a missing one is an internal fault that refuses the transaction.
 */
function planJournalWrites(
  decision: DesiredObjectDecideOutput,
  prep: DesiredJournalPrep
): readonly DesiredJournalWrite[] {
  if (decision.disposition !== 'mutated') return [];
  const writes: DesiredJournalWrite[] = [];
  const missing = (what: string): NanoHostDesiredObjectsRefusal =>
    new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `No prepared Core journal write exists for ${what}.`
    );
  const factsOf = (objectId: string): DesiredObjectFacts => {
    const facts = prep.facts.get(objectId);
    if (facts === undefined) throw missing(`desired object ${objectId}`);
    return facts;
  };
  for (const op of decision.objectOps) {
    if (
      op.kind === 'insert' &&
      op.record.kind === 'sandbox' &&
      op.record.allocationState === 'open'
    ) {
      const admission = factsOf(op.record.objectId).admission;
      if (admission === null) throw missing(`the Sandbox allocation of ${op.record.objectId}`);
      if (admission.intentWrite !== null) writes.push(admission.intentWrite);
    }
  }
  for (const op of decision.journalStepOps) {
    const transition = op.transition;
    const label = `${transition.obligationKind} ${transition.obligationId} (${transition.outcome.state})`;
    if (transition.outcome.state === 'cancelled' || transition.outcome.state === 'unknown') {
      const journal = factsOf(op.objectId).obligationJournal.get(transition.obligationId);
      const write =
        journal === undefined
          ? null
          : transition.outcome.state === 'cancelled'
            ? journal.cancelled
            : journal.unknown;
      if (write === null) throw missing(label);
      writes.push(write);
      continue;
    }
    const report = prep.reports.get(op.objectId);
    if (report === undefined) throw missing(label);
    if (transition.obligationKind === 'image-acquire') {
      if (report.imageResult === null) throw missing(label);
      writes.push(report.imageResult);
    } else if (transition.obligationKind === 'retirement-inspection') {
      if (report.retirementRefusedReason !== null) throw missing(label);
      // A compatible prior receipt replays: the inspection is already settled.
      if (report.retirementResult !== null) writes.push(report.retirementResult);
    } else {
      throw missing(label);
    }
  }
  // No fact names an open allocation, so a transition of one has no prepared write.
  for (const { transition } of decision.journalAllocationOps)
    throw missing(`the Sandbox allocation ${transition.createRequestId}`);
  for (const op of decision.outboxOps) {
    if (op.kind !== 'complete') continue;
    const receipt = prep.receipts.get(op.handoffId);
    if (receipt !== undefined) writes.push(receipt);
  }
  return writes;
}

/**
 * B-R2: The one `load -> decide -> apply` driver. decide is pure and plans every write; apply writes
 * the desired-object tables; the journal writes of the same plan follow through the write-only port.
 * No write happens before decide, and nothing after apply decides.
 */
function runDesiredTransaction(
  tx: StorageWriteTx,
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent,
  obligationHooks: HostDesiredSyncObligationHooks,
  prep: DesiredJournalPrep
): DesiredObjectDecideOutput['reply'] {
  const decision = decideDesiredObjectTransition(state, event);
  if (decision.disposition === 'refused') {
    const err = decision.refusalError;
    throw new NanoHostDesiredObjectsRefusal(
      err !== null ? err.wireCode : 'nanohost_object_protocol_fault',
      err !== null ? err.reason : 'Desired object transition refused.',
      err !== null ? err.httpStatus : 409,
      err?.boundKind !== undefined ? { boundKind: err.boundKind } : undefined
    );
  }
  const journalWrites = planJournalWrites(decision, prep);
  applyDesiredObjectDecisionInTx(tx, decision);
  for (const write of journalWrites) {
    obligationHooks.writeJournal(write);
  }
  return decision.reply;
}

function validateAndPrepareBlob(
  readTx: StorageReadTx,
  blob: z.infer<typeof ControlHostObjectBlobSchema> | null
): {
  readonly digest: string;
  readonly byteLength: number;
  readonly contentBase64: string;
} | null {
  if (blob === null) return null;
  const bytes = Buffer.from(blob.contentBase64, 'base64');
  if (bytes.byteLength !== blob.byteLength || bytes.byteLength > HOST_OBJECT_BLOB_MAX_BYTES) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Object blob ${blob.digest} byteLength disagrees with decoded content length.`,
      400
    );
  }
  const actualDigest = `sha256:${sha256Hex(bytes)}`;
  if (actualDigest !== blob.digest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Object blob content digest (${actualDigest}) disagrees with declared digest (${blob.digest}).`,
      400
    );
  }
  const existing = readTx.get<StoredObjectBlobRow>(
    `${SELECT_BLOB_SQL} WHERE digest = ?`,
    blob.digest
  );
  if (existing !== undefined) {
    const parsedExisting = parseStoredObjectBlobRow(existing);
    if (!parsedExisting.body.equals(bytes)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Object blob ${blob.digest} conflicts with already stored bytes.`
      );
    }
    return null;
  }
  return {
    digest: blob.digest,
    byteLength: blob.byteLength,
    contentBase64: bytes.toString('base64'),
  };
}

/**
 * B-4 / B-R5: The one admission validator for `upsert` and `admit-sandbox-allocation`. Every
 * Core fact comes from the one resolver; the allocation reference is the resolved one, never the
 * caller's.
 */
function validateHostDesiredObjectAdmission(input: {
  readonly readTx: StorageReadTx;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly callerMeta: CallerSettlementMeta;
  readonly originEpochId: string | null;
  readonly blob: z.infer<typeof ControlHostObjectBlobSchema> | null;
  readonly obligationHooks: HostDesiredSyncObligationHooks;
  readonly observedAt: string;
}): ValidatedDesiredAdmission {
  const { readTx, targetId, object, originEpochId, blob, obligationHooks, observedAt } = input;
  const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(targetId);
  const specDigest = sha256CanonicalJson(object.spec);
  const desiredRowExists =
    readTx.get<{ readonly objectId: string }>(
      `SELECT object_id AS objectId FROM host_desired_objects WHERE target_id = ? AND object_id = ?`,
      targetId,
      object.id
    ) !== undefined;
  let callerMeta = input.callerMeta;

  if (object.kind === 'sandbox') {
    if (originEpochId !== null && originEpochId !== object.spec.originPhysicalEpoch) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Sandbox desired object ${object.id} originEpochId conflicts with spec.originPhysicalEpoch.`
      );
    }
    if (
      object.want === 'run' &&
      (authoritativeReady === null ||
        object.spec.originPhysicalEpoch !== authoritativeReady.physicalEpoch)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Sandbox desired object ${object.id} originPhysicalEpoch (${object.spec.originPhysicalEpoch}) does not match the authoritative Ready Epoch.`
      );
    }
    const facts = obligationHooks.resolveDesiredObjectFacts({
      mode: 'admit',
      imageHandoff: null,
      targetId,
      object,
      meta: callerMeta,
      desiredRowExists,
      authoritativeReady,
      observedAt,
    });
    const initialObligations = facts.obligations.filter((item) => item.kind === 'idle-delete');
    if (
      callerMeta.metaKind === 'sandbox' &&
      callerMeta.idleDeleteReceiptRequired &&
      !initialObligations.some((item) => item.open)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Sandbox desired object ${object.id} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
      );
    }
    const admission = facts.admission;
    if (admission !== null && callerMeta.metaKind === 'sandbox') {
      callerMeta = {
        ...callerMeta,
        originalExecutionRef: { executionId: admission.executionId, stepId: admission.stepId },
        attemptId: object.spec.attemptId,
        createRequestId: object.spec.createRequestId,
      };
    }
    return {
      [VALIDATED_DESIRED_ADMISSION_BRAND]: true,
      targetId,
      object,
      specDigest,
      resolvedOriginEpochId: object.spec.originPhysicalEpoch,
      authoritativeReady,
      callerMeta,
      facts,
      sandboxAllocation:
        admission !== null
          ? { executionId: admission.executionId, stepId: admission.stepId }
          : null,
      initialObligations,
      admitAllocation: admission !== null && object.want === 'run',
      blobInsert: null,
    };
  }

  let blobInsert: ValidatedDesiredAdmission['blobInsert'] = null;
  if (object.kind === 'image') {
    if (object.spec.operation === 'build') {
      if (!HEX_REQUEST_ID_RE.test(object.id)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} must use a 64-character lowercase hex request ID.`,
          400
        );
      }
      if (
        !SHA256_DIGEST_RE.test(object.spec.dockerfileDigest) ||
        !Number.isSafeInteger(object.spec.dockerfileByteLength) ||
        object.spec.dockerfileByteLength <= 0
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} has invalid dockerfileDigest or dockerfileByteLength.`,
          400
        );
      }
      if (blob !== null) {
        if (
          blob.digest !== object.spec.dockerfileDigest ||
          blob.byteLength !== object.spec.dockerfileByteLength
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} blob disagrees with spec dockerfileDigest/dockerfileByteLength.`,
            400
          );
        }
        blobInsert = validateAndPrepareBlob(readTx, blob);
      } else {
        const storedBlob = readTx.get<StoredObjectBlobRow>(
          `${SELECT_BLOB_SQL} WHERE digest = ?`,
          object.spec.dockerfileDigest
        );
        if (storedBlob === undefined) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} references missing dockerfile blob ${object.spec.dockerfileDigest}.`,
            400
          );
        }
        if (parseStoredObjectBlobRow(storedBlob).byteLength !== object.spec.dockerfileByteLength) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} stored blob length disagrees with spec.`,
            400
          );
        }
      }
    } else {
      if (
        object.spec.operation === 'acquire' &&
        callerMeta.metaKind === 'image-prepared' &&
        !HEX_REQUEST_ID_RE.test(object.id)
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Prepared image acquire ${object.id} must use a 64-character lowercase hex request ID.`,
          400
        );
      }
      if (blob !== null) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image ${object.spec.operation} ${object.id} cannot attach a build-input blob.`,
          400
        );
      }
    }
  } else if (blob !== null) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Desired object ${object.kind} ${object.id} cannot attach a build-input blob.`,
      400
    );
  }

  const facts = obligationHooks.resolveDesiredObjectFacts({
    mode: 'admit',
    imageHandoff: null,
    targetId,
    object,
    meta: callerMeta,
    desiredRowExists,
    authoritativeReady,
    observedAt,
  });
  let resolvedEpoch: string | null = originEpochId;
  if (authoritativeReady !== null) {
    if (originEpochId !== null && originEpochId !== authoritativeReady.physicalEpoch) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Desired ${object.kind} object ${object.id} originEpochId conflicts with the authoritative Ready Epoch.`
      );
    }
    resolvedEpoch = authoritativeReady.physicalEpoch;
  } else if (object.want === 'run') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Desired ${object.kind} object ${object.id} admission requires authoritative Ready facts.`
    );
  } else if (originEpochId !== null && !isEntityId('hepoch', originEpochId)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Desired ${object.kind} object ${object.id} has an invalid originEpochId.`
    );
  }
  return {
    [VALIDATED_DESIRED_ADMISSION_BRAND]: true,
    targetId,
    object,
    specDigest,
    resolvedOriginEpochId: resolvedEpoch,
    authoritativeReady,
    callerMeta,
    facts,
    sandboxAllocation: null,
    initialObligations: facts.obligations,
    admitAllocation: false,
    blobInsert,
  };
}

/** A-1: Strictly reads ONLY the last accepted Host Sync coordinates from `host_desired_revisions` (all-or-none 5-tuple, zero object decode). */
export function readNanoHostLastSync(
  readTx: StorageReadTx,
  targetId: string
): StoredHostDesiredSyncCoordinates | null {
  const revRow = readTx.get<StoredRevisionRow>(
    `${SELECT_REVISION_SQL} WHERE target_id = ?`,
    targetId
  );
  const parsed = parseStoredHostDesiredRevisionRow(revRow);
  if (parsed.lastSync === null) return null;
  return {
    epoch: parsed.lastSync.epoch,
    generation: parsed.lastSync.generation,
    seq: parsed.lastSync.seq,
    digest: parsed.lastSync.digest,
  };
}

/** Compact off-Main Host capacity projection derived from Core desired objects and NanoHost Sandboxes. */
export interface NanoHostCapacityProjection {
  readonly slotCount: number;
  readonly occupiedSlots: number;
  readonly activeObjects: number;
  readonly committedUsage: number;
  readonly remainingFree: number;
  readonly openSandboxIds: readonly string[];
  readonly hasHeadroom: boolean;
  readonly reason: string | null;
}

/**
 * Reads active (`forgotten_at IS NULL`) desired objects for one Host target in compact budget form,
 * failing closed on any malformed kind, want, or spec JSON.
 */
export function readActiveDesiredObjectsForBudget(
  readTx: StorageReadTx,
  targetId: string
): DesiredObjectBudgetEntry[] {
  const rows = readTx.all<{
    readonly objectId: string;
    readonly kind: string;
    readonly want: string;
    readonly specJson: string;
  }>(
    `SELECT object_id AS objectId, kind, want, spec_json AS specJson
     FROM host_desired_objects
     WHERE target_id = ? AND forgotten_at IS NULL`,
    targetId
  );
  const active: DesiredObjectBudgetEntry[] = [];
  for (const row of rows) {
    if (
      row.kind !== 'image' &&
      row.kind !== 'sandbox' &&
      row.kind !== 'storage' &&
      row.kind !== 'transfer'
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${row.objectId} has invalid kind ${String(row.kind)}.`
      );
    }
    if (row.want !== 'run' && row.want !== 'absent' && row.want !== 'forget') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${row.objectId} has invalid want ${String(row.want)}.`
      );
    }
    let spec: Record<string, unknown> = {};
    if (row.kind === 'transfer') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.specJson);
      } catch (cause) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Desired object ${row.objectId} spec_json is not valid JSON.`,
          409,
          { cause }
        );
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Desired object ${row.objectId} spec_json is not an object.`
        );
      }
      spec = parsed as Record<string, unknown>;
    }
    active.push({ objectId: row.objectId, kind: row.kind, want: row.want, spec });
  }
  return active;
}

/**
 * Evaluates a compact Host capacity projection inside the storage worker without copying full
 * desired-object specs or Sandbox rows onto the Main thread. Refuses invalid stored rows fail-closed.
 */
export function computeNanoHostCapacityProjection(
  coreTx: StorageReadTx,
  targetId: string,
  nanohostFacts: {
    readonly slotCount: number;
    readonly openSandboxIds: readonly string[];
    readonly reservedSandboxIds: readonly string[];
  }
): NanoHostCapacityProjection {
  const active = readActiveDesiredObjectsForBudget(coreTx, targetId);
  const budget = computeDesiredObjectBudget(active, nanohostFacts.reservedSandboxIds);
  const reason = desiredObjectBudgetError(active, nanohostFacts.reservedSandboxIds, {
    addingSandboxId: '__probe_next_sandbox__',
  });
  return {
    slotCount: nanohostFacts.slotCount,
    occupiedSlots: nanohostFacts.openSandboxIds.length,
    activeObjects: budget.activeCount,
    committedUsage: budget.committedUsage,
    remainingFree: budget.remainingFree,
    openSandboxIds: nanohostFacts.openSandboxIds,
    hasHeadroom: reason === null,
    reason,
  };
}

/** Reads the durable active desired set for one target from `core.sqlite`. */
export function readNanoHostDesiredSet(
  readTx: StorageReadTx,
  targetId: string
): {
  readonly revision: number;
  readonly objects: readonly HostDesiredObject[];
  readonly records: readonly StoredNanoHostDesiredObject[];
  readonly lastSync: StoredHostDesiredSyncCoordinates | null;
} {
  const revRow = readTx.get<StoredRevisionRow>(
    `${SELECT_REVISION_SQL} WHERE target_id = ?`,
    targetId
  );
  const parsedRev = parseStoredHostDesiredRevisionRow(revRow);
  const lastSync: StoredHostDesiredSyncCoordinates | null = parsedRev.exists
    ? parsedRev.lastSync !== null
      ? {
          epoch: parsedRev.lastSync.epoch,
          generation: parsedRev.lastSync.generation,
          seq: parsedRev.lastSync.seq,
          digest: parsedRev.lastSync.digest,
        }
      : { epoch: null, generation: null, seq: null, digest: null }
    : null;
  const rawObjects = readTx.all<StoredDesiredObjectRow>(
    `${SELECT_DESIRED_OBJECT_SQL} WHERE target_id = ? AND forgotten_at IS NULL`,
    targetId
  );
  const parsedRows = rawObjects
    .map(parseStoredDesiredObjectRow)
    .sort((left, right) => compareCodeUnits(left.record.objectId, right.record.objectId));
  return {
    revision: parsedRev.revision,
    objects: parsedRows.map((entry) => entry.object),
    records: parsedRows.map((entry) => entry.record),
    lastSync,
  };
}

/** Reads one durable desired object record by exact primary key from `core.sqlite`, including forgotten history. */
export function readNanoHostDesiredObject(
  readTx: StorageReadTx,
  targetId: string,
  objectId: string
): StoredNanoHostDesiredObject | null {
  const row = readTx.get<StoredDesiredObjectRow>(
    `${SELECT_DESIRED_OBJECT_SQL} WHERE target_id = ? AND object_id = ?`,
    targetId,
    objectId
  );
  return row !== undefined ? parseStoredDesiredObjectRow(row).record : null;
}

/** Reads and verifies one durable content-addressed build-input blob from `core.sqlite` (FORMAT-03). */
export function readNanoHostObjectBlob(
  readTx: StorageReadTx,
  digest: string
): { readonly digest: string; readonly byteLength: number; readonly body: Buffer } | null {
  const row = readTx.get<StoredObjectBlobRow>(`${SELECT_BLOB_SQL} WHERE digest = ?`, digest);
  return row !== undefined ? parseStoredObjectBlobRow(row) : null;
}

/** Reads and strictly decodes one `host_native_handoff_outbox` row by canonical `(targetId, objectId, handoffKind)`. */
export function readHostNativeHandoffOutboxRow<
  K extends 'image-prepared' | 'sandbox-runtime' | 'storage-binding',
>(
  readTx: StorageReadTx,
  targetId: string,
  objectId: string,
  handoffKind: K
): {
  readonly handoffId: string;
  readonly targetId: string;
  readonly objectId: string;
  readonly handoffKind: K;
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly projection: Extract<ParsedOutboxProjection, { readonly handoffKind: K }>;
  readonly state: 'pending' | 'completed';
  readonly createdAt: string;
  readonly completedAt: string | null;
} | null {
  const handoffId = `${targetId}:${objectId}:${handoffKind}`;
  const row = readTx.get<StoredOutboxRow>(`${SELECT_OUTBOX_SQL} WHERE handoff_id = ?`, handoffId);
  if (row === undefined) return null;
  const parsed = parseStoredOutboxRow(row);
  if (parsed.handoffKind !== handoffKind || parsed.projection.handoffKind !== handoffKind) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${handoffId} handoffKind (${parsed.handoffKind}) disagrees with requested kind ${handoffKind}.`
    );
  }
  return {
    handoffId: parsed.handoffId,
    targetId: parsed.targetId,
    objectId: parsed.objectId,
    handoffKind,
    originalKey: parsed.originalKey,
    resultDigest: parsed.resultDigest,
    projection: parsed.projection as Extract<ParsedOutboxProjection, { readonly handoffKind: K }>,
    state: parsed.state,
    createdAt: parsed.createdAt,
    completedAt: parsed.completedAt,
  };
}

/** Applies one atomic durable mutation to Core's desired-object set inside the registered Core write transaction. */
export function applyNanoHostDesiredObjectsMutation(
  tx: StorageWriteTx,
  readTx: StorageReadTx,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks: HostDesiredSyncObligationHooks,
  rawPinnedReady: DesiredAuthoritativeReadyContext | null,
  rawObservedAt: string,
  closingAttemptId: string | null = null,
  writtenAt: string = rawObservedAt
): ControlNanoHostDesiredObjectsResult {
  const input = parseRawDesiredObjectsCommand(rawInput);
  const pinnedReady = parseAuthoritativeReadyPin(rawPinnedReady);
  const observedAt = parseObservedAt(rawObservedAt);

  if (input.kind === 'admit-sandbox-allocation' || input.kind === 'upsert') {
    const isAllocation = input.kind === 'admit-sandbox-allocation';
    const targetId = input.targetId;
    const object: HostDesiredObject = input.object;
    const validated = validateHostDesiredObjectAdmission({
      readTx,
      targetId,
      object,
      callerMeta: input.callerMeta,
      originEpochId:
        input.kind === 'admit-sandbox-allocation'
          ? input.object.spec.originPhysicalEpoch
          : input.originEpochId,
      blob: input.kind === 'upsert' ? input.blob : null,
      obligationHooks,
      observedAt,
    });
    if (isAllocation && validated.sandboxAllocation === null) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Core Sandbox allocation for ${object.id} resolved no allocation step.`
      );
    }
    const { state, prep } = loadTargetDecisionState({
      readTx,
      targetId,
      subjectObjectId: object.id,
      checkHistoricalIds: [],
      authoritativeReady: validated.authoritativeReady,
      obligationHooks,
      observedAt,
    });
    if (!prep.facts.has(object.id)) prep.facts.set(object.id, validated.facts);
    const reply = runDesiredTransaction(
      tx,
      state,
      {
        kind: 'admit',
        replyKind: isAllocation ? 'admit-sandbox-allocation' : 'upsert',
        object: validated.object,
        specDigest: validated.specDigest,
        resolvedOriginEpochId: validated.resolvedOriginEpochId,
        pinnedReady,
        callerMeta: validated.callerMeta,
        initialObligations: validated.initialObligations,
        admitAllocation: validated.admitAllocation,
        sandboxAllocation: validated.sandboxAllocation,
        blobInsert: validated.blobInsert,
        observedAt,
      },
      obligationHooks,
      prep
    );
    return reply as ControlNanoHostDesiredObjectsResult;
  }

  if (input.kind === 'withdraw' || input.kind === 'stage-transfer') {
    const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(input.targetId);
    const { state, prep } = loadTargetDecisionState({
      readTx,
      targetId: input.targetId,
      subjectObjectId: input.objectId,
      checkHistoricalIds: [],
      authoritativeReady,
      obligationHooks,
      observedAt,
    });
    if (input.kind === 'withdraw') {
      let explicitObligation: DesiredBoundObligation | null = null;
      const sandboxWithdrawPatch = input.withdrawPatch;
      if (
        state.subject !== null &&
        state.subject.kind === 'sandbox' &&
        sandboxWithdrawPatch !== null &&
        sandboxWithdrawPatch.idleDeleteReceiptRequired === true
      ) {
        // The resolver already found this incarnation's idle-delete occurrence, if one is open.
        const openIdle = state.subject.obligations.find(
          (item) => item.kind === 'idle-delete' && item.open
        );
        if (openIdle === undefined) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Sandbox desired object ${input.objectId} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
          );
        }
        explicitObligation = openIdle;
      }
      const reply = runDesiredTransaction(
        tx,
        state,
        {
          kind: 'withdraw',
          objectId: input.objectId,
          advanceRequestId: input.advanceRequestId,
          pinnedReady,
          explicitObligation,
          sandboxWithdrawPatch,
          observedAt,
        },
        obligationHooks,
        prep
      );
      return reply as ControlNanoHostDesiredObjectsResult;
    }

    const stagePatch = input.stagePatch;
    if (stagePatch !== null && state.subject !== null && state.subject.kind === 'transfer') {
      // The staged digest must fit the stored transfer spec (parsed once by the row decoder).
      const stageConflict = transferStageConflict(
        state.subject.spec as HostTransferObjectSpec,
        stagePatch.kind === 'export' ? stagePatch.stagedExport : null,
        stagePatch.kind === 'collect' ? stagePatch.stagedCollect : null
      );
      if (stageConflict !== null) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Transfer ${input.objectId} ${stageConflict}`
        );
      }
    }
    const reply = runDesiredTransaction(
      tx,
      state,
      {
        kind: 'stage-transfer',
        objectId: input.objectId,
        advanceRequestId: input.advanceRequestId,
        pinnedReady,
        stagePatch,
        observedAt,
      },
      obligationHooks,
      prep
    );
    return reply as ControlNanoHostDesiredObjectsResult;
  }

  if (input.kind === 'withdraw-core-sandbox-allocation') {
    // One transaction: locate the incarnation from the allocation fact, then the same
    // load -> decide -> apply withdrawal as advance-want (no re-entry, no second read).
    const located = obligationHooks.locateSandboxAllocation(input.createRequestId);
    if (located !== null && located.targetId !== input.targetId) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Sandbox allocation ${input.createRequestId} belongs to target ${located.targetId}, not ${input.targetId}.`
      );
    }
    const objectId = located !== null ? located.incarnationId : input.createRequestId;
    const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(input.targetId);
    const { state, prep } = loadTargetDecisionState({
      readTx,
      targetId: input.targetId,
      subjectObjectId: located !== null ? located.incarnationId : null,
      checkHistoricalIds: [],
      authoritativeReady,
      obligationHooks,
      observedAt,
    });
    if (
      located !== null &&
      (state.subject?.kind !== 'sandbox' ||
        state.subject.spec.createRequestId !== input.createRequestId)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Core Sandbox allocation ${input.createRequestId} names incarnation ${located.incarnationId} without a matching desired object.`
      );
    }
    const reply = runDesiredTransaction(
      tx,
      state,
      closingAttemptId !== null
        ? {
            kind: 'abort-allocation',
            attemptId: closingAttemptId,
            createRequestId: input.createRequestId,
            observedAt,
          }
        : {
            kind: 'withdraw',
            objectId,
            advanceRequestId: `withdraw-allocation:${input.createRequestId}`,
            pinnedReady,
            explicitObligation: null,
            sandboxWithdrawPatch: null,
            observedAt,
          },
      obligationHooks,
      prep
    );
    if (reply === null || reply.kind !== 'advance-want') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Core Sandbox allocation ${input.createRequestId} withdrawal returned no withdrawal reply.`
      );
    }
    return {
      kind: 'withdraw-core-sandbox-allocation',
      revision: reply.revision,
      withdrawn: reply.record !== null,
      want: reply.record !== null ? reply.record.want : null,
    };
  }

  // apply-sync: single load -> decide -> apply pass (B-R2).
  const { inventory } = input;
  const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(input.targetId);
  const { state, prep } = loadTargetDecisionState({
    readTx,
    targetId: input.targetId,
    subjectObjectId: null,
    checkHistoricalIds: inventory.objects.map((o) => o.id),
    authoritativeReady,
    obligationHooks,
    observedAt,
  });
  const observer: HostDesiredSyncObserver | null =
    input.observer !== null
      ? {
          targetId: input.targetId,
          identityId: input.observer.identityId,
          deploymentId: input.observer.deploymentId,
          physicalEpoch: inventory.session.physicalEpoch,
          connectionGeneration: inventory.session.connectionGeneration,
          receiptStoreId: input.observer.receiptStoreId,
        }
      : null;

  const inventoryDigest = sha256CanonicalJson(inventory);
  const { lastSync } = state.targetRevision;
  const isExactRepeat =
    lastSync !== null &&
    lastSync.epoch === inventory.session.physicalEpoch &&
    lastSync.generation === inventory.session.connectionGeneration &&
    lastSync.seq === inventory.seq &&
    lastSync.digest === inventoryDigest;
  const activeById = new Map(state.activeObjects.map((row) => [row.objectId, row]));
  const reportFactsByObjectId: Record<
    string,
    {
      readonly epochReplacementFenceVerified: boolean;
      readonly operatorFenceAttestationVerified: boolean;
      readonly acquisitionDecisionDigest: string | null;
      readonly storageInspectRefusedReason: string | null;
      readonly sanitizedStorageResult: Readonly<Record<string, unknown>> | null;
      readonly sandboxStopHandoffDigest: string | null;
      readonly sandboxStopHandoffProjection: Readonly<Record<string, unknown>> | null;
    }
  > = {};

  for (const status of isExactRepeat ? [] : inventory.objects) {
    const row = activeById.get(status.id);
    const facts = prep.facts.get(status.id);
    if (row === undefined || facts === undefined) continue;
    let epochReplacementFenceVerified = false;
    let operatorFenceAttestationVerified = false;
    let storageInspectRefusedReason: string | null = null;
    let sanitizedStorageResult: Readonly<Record<string, unknown>> | null = null;
    let sandboxStopHandoffDigest: string | null = null;
    let sandboxStopHandoffProjection: Readonly<Record<string, unknown>> | null = null;
    let storageRequestBound: Record<string, unknown> | null = null;

    if (status.phase === 'absent' && status.proof.kind === 'epoch_replacement') {
      epochReplacementFenceVerified =
        observer !== null &&
        obligationHooks.verifyPhysicalEpochReplacementFence({
          deploymentId: observer.deploymentId,
          targetId: row.targetId,
          originPhysicalEpoch: status.proof.originPhysicalEpoch,
          observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
          fenceRef: status.proof.fenceRef,
        }) === true;
    } else if (status.phase === 'absent' && status.proof.kind === 'operator_fence') {
      operatorFenceAttestationVerified =
        observer !== null &&
        obligationHooks.verifyOperatorFenceAttestation({
          deploymentId: observer.deploymentId,
          targetId: row.targetId,
          objectId: row.objectId,
          attestationRef: status.proof.attestationRef,
        }) === true;
    }

    if (row.kind === 'sandbox' && status.phase === 'absent' && status.proof.kind === 'exact_stop') {
      const deleteRequestId =
        typeof row.spec.deleteRequestId === 'string' ? row.spec.deleteRequestId : null;
      const hasOpenIdleDelete = row.obligations.some((o) => o.kind === 'idle-delete' && o.open);
      const hasWriterObservation = Object.keys(status.proof.writerObservation).length > 0;
      if (
        hasOpenIdleDelete &&
        deleteRequestId !== null &&
        HEX_REQUEST_ID_RE.test(deleteRequestId)
      ) {
        const parsedReceipt = IdleDeleteExactStopResultSchema.safeParse({
          requestId: deleteRequestId,
          state: 'deleted',
          proofKind: 'exact',
          sandboxId: status.proof.sandboxId,
          incarnationId: status.proof.incarnationId,
          originPhysicalEpoch: status.proof.originPhysicalEpoch,
          observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
          ...(hasWriterObservation ? { writerObservation: status.proof.writerObservation } : {}),
        });
        if (!parsedReceipt.success) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Host Sandbox ${row.objectId} stop proof failed receipt schema validation.`
          );
        }
        sandboxStopHandoffDigest = sha256CanonicalJson(parsedReceipt.data);
        sandboxStopHandoffProjection = {
          deleteRequestId,
          receiptResult: parsedReceipt.data,
          observer,
        };
      }
    } else if (row.kind === 'storage' && row.spec.operation === 'inspect') {
      if (status.phase === 'succeeded') {
        const sanitized = trySanitizeStorageInspectResult(status.result);
        if (!sanitized.ok) {
          storageInspectRefusedReason = sanitized.reason;
        } else {
          sanitizedStorageResult = { ...sanitized.data };
          storageRequestBound = sanitized.data;
        }
      } else if (status.phase === 'failed') {
        storageRequestBound = { failureCode: 'effect_failed' };
      }
    }

    const report = obligationHooks.prepareReportJournal({
      objectId: row.objectId,
      meta: row.meta,
      facts,
      status,
      observer,
      storageRequestBound,
    });
    prep.reports.set(row.objectId, report);
    if (storageInspectRefusedReason === null && report.retirementRefusedReason !== null) {
      storageInspectRefusedReason = report.retirementRefusedReason;
    }

    reportFactsByObjectId[row.objectId] = {
      epochReplacementFenceVerified,
      operatorFenceAttestationVerified,
      acquisitionDecisionDigest: report.acquisitionDecisionDigest,
      storageInspectRefusedReason,
      sanitizedStorageResult,
      sandboxStopHandoffDigest,
      sandboxStopHandoffProjection,
    };
  }

  // The Host cannot prove an older Epoch stopped. Include retained Native proof
  // even on the first inventory of a successor, before it sees the old Run.
  const priorEpochStops = new Set<string>();
  if (authoritativeReady && !isExactRepeat) {
    for (const row of state.activeObjects) {
      if (
        row.kind === 'sandbox' &&
        row.originEpochId !== null &&
        row.originEpochId !== authoritativeReady.physicalEpoch &&
        typeof row.spec.sandboxBindingRef === 'string' &&
        obligationHooks.verifyPhysicalEpochReplacementFence({
          deploymentId: authoritativeReady.deploymentId,
          targetId: row.targetId,
          originPhysicalEpoch: row.originEpochId,
          observingPhysicalEpoch: authoritativeReady.physicalEpoch,
          observingGeneration: authoritativeReady.connectionGeneration,
          incarnationId: row.objectId,
          sandboxBindingRef: row.spec.sandboxBindingRef,
        })
      )
        priorEpochStops.add(row.objectId);
    }
  }

  const sandboxIds = state.activeObjects
    .filter((row) => row.kind === 'sandbox')
    .map((row) => row.objectId);
  const reply = runDesiredTransaction(
    tx,
    state,
    {
      kind: 'apply-sync',
      priorEpochStops,
      pinnedReady,
      inventory,
      inventoryDigest,
      isExactRepeat,
      sandboxStops:
        sandboxIds.length > 0
          ? (obligationHooks.readSandboxStops?.(sandboxIds) ?? new Map())
          : new Map(),
      hostRepeatsStops: input.hostRepeatsStops,
      repeatedStopIds: new Set(input.repeatedStopIds),
      observer,
      reportFactsByObjectId,
      observedAt,
      writtenAt,
    },
    obligationHooks,
    prep
  );
  return reply as ControlNanoHostDesiredObjectsResult;
}

/**
 * Reconciles one pending `host_native_handoff_outbox` entry strictly from durable Core + Native facts (B-R2 / B-5).
 * Caller supplies ONLY `(targetId, objectId, handoffKind)`.
 */
export function reconcileNativeHandoffOutboxInTx(
  tx: StorageWriteTx,
  readTx: StorageReadTx,
  rawInput: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
  },
  obligationHooks: HostDesiredSyncObligationHooks,
  observedAt: string = new Date().toISOString()
): {
  readonly revision: number;
  readonly record: StoredNanoHostDesiredObject;
} | null {
  const input = parseReconcileOutboxCommand(rawInput);
  const { state, prep } = loadTargetDecisionState({
    readTx,
    targetId: input.targetId,
    subjectObjectId: input.objectId,
    checkHistoricalIds: [],
    authoritativeReady: obligationHooks.readAuthoritativeReadyFacts(input.targetId),
    obligationHooks,
    observedAt,
  });
  if (state.subject === null) return null;
  const handoffId = `${input.targetId}:${input.objectId}:${input.handoffKind}`;
  const outboxRow = state.pendingOutbox.find((row) => row.handoffId === handoffId);
  if (outboxRow === undefined || outboxRow.state !== 'pending') {
    return null;
  }

  const existing = state.subject;
  let receiverDecision: 'pending' | 'verified' | 'refused' = 'pending';
  let idleDeleteClosed = false;

  if (outboxRow.projection.handoffKind === 'sandbox-runtime') {
    const proj = outboxRow.projection;
    const subjectSpec = existing.spec as HostSandboxObjectSpec;
    const serializedMeta = serializeStoredSettlementMeta(existing.meta);
    // B-F12: Verify the Native receipt first; the idle-delete settlement is prepared, never run, here.
    const nativeVerified =
      obligationHooks.verifyNativeHandoffReceipt({
        targetId: input.targetId,
        objectId: input.objectId,
        handoffKind: input.handoffKind,
        originalKey: outboxRow.originalKey,
        resultDigest: outboxRow.resultDigest,
        meta: {
          ...(serializedMeta !== null ? serializedMeta : {}),
          deleteRequestId: proj.deleteRequestId,
          sandboxBindingRef: subjectSpec.sandboxBindingRef,
        },
      }) === true;
    if (nativeVerified) {
      const openIdle = existing.obligations.find((o) => o.kind === 'idle-delete' && o.open);
      if (openIdle !== undefined) {
        const prepared = obligationHooks.prepareIdleDeleteReceipt({
          deleteRequestId: proj.deleteRequestId,
          receiptResult: { ...proj.receiptResult },
          observer: proj.observer,
        });
        if (prepared.kind === 'write' || prepared.kind === 'replayed') {
          receiverDecision = 'verified';
          idleDeleteClosed = true;
          if (prepared.kind === 'write') prep.receipts.set(handoffId, prepared.write);
        }
      } else {
        receiverDecision = 'verified';
      }
    }
  } else {
    // For images, reload already verified the prepared identity, Host status and bound terminal step.
    const nativeVerified =
      obligationHooks.verifyNativeHandoffReceipt({
        targetId: input.targetId,
        objectId: input.objectId,
        handoffKind: input.handoffKind,
        originalKey: outboxRow.originalKey,
        resultDigest: outboxRow.resultDigest,
        meta: { ...outboxRow.rawProjection },
      }) === true;
    if (nativeVerified) {
      receiverDecision = 'verified';
    }
  }

  const reply = runDesiredTransaction(
    tx,
    state,
    {
      kind: 'complete-handoff',
      objectId: input.objectId,
      handoffId,
      handoffKind: input.handoffKind,
      originalKey: outboxRow.originalKey,
      resultDigest: outboxRow.resultDigest,
      receiverDecision,
      refusalReason: null,
      idleDeleteClosed,
      observedAt,
    },
    obligationHooks,
    prep
  );
  if (reply === null || reply.kind !== 'handoff-reconciled') {
    return null;
  }
  return { revision: reply.revision, record: reply.record };
}
