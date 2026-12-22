import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { RETAINED_FORMAT_VERSION, readRetainedV1 } from '@openkit/protocol';
import { WorkerObservationDataSchema } from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { workObservationBodyBundleId } from '../evidence-bundles.js';
import {
  type ControlProductOwner,
  getWorkspaceProductReadHandle,
} from './control-store-product-records.js';
import { bindWorkspaceSqlite, type CoreDb, type WorkspaceDb } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import { readSingleFileSnapshot } from './lifecycle-commit-p03.js';
import {
  NATIVE_THREAD_LOGIN_FEATURE,
  NativeThreadRequiredFeaturesSchema,
  registerNativeThreadLoginValidity,
} from './native-thread-login.js';
import { StoredThreadSnapshotV1Schema } from './retained-work-events-v1.js';
import {
  projectTurnStatus,
  StoredTurnV1Schema,
  StoredWorkOwnerV1Schema,
  TurnStateSchema,
} from './retained-work-metadata-v1.js';
import { serverWorkUnavailable } from './server-work-command.js';
import { readTurnSandboxRun } from './turn-launch-records.js';
import {
  AssistantSkillAdmissionSchema,
  workObservationBodyDescriptorSchema as bodyDescriptorSchema,
  ControlWorkObservationChunkInputSchema,
  ControlWorkObservationInputSchema,
  controlObservationSelectorSchema,
  isSupportedWorkObservationType,
  parseWorkObservationRecord,
} from './work-observation-codecs.js';
import {
  assertReapObservationPrefix,
  isObservationCompanion,
  NATIVE_OBSERVATION_BYTES,
  ObservationCollectionStoppedError,
  ObservationCounterSchema,
  ObservationCutoffSchema,
  type ObservationTruncation,
  ObservationTruncationSchema,
  reservedModelGap,
  TURN_OBSERVATION_CONTROL_BYTES,
  WORK_OBSERVATION_TRUNCATION_FEATURE,
} from './work-observation-collection.js';

export {
  AssistantSkillAdmissionSchema,
  ControlWorkObservationChunkInputSchema,
  ControlWorkObservationInputSchema,
  isSupportedWorkObservationType,
  parseWorkObservationRecord,
};

/** A scoped citation; publication edges are minted only by the storage owner. */
export interface WorkObservationReference {
  readonly kind: string;
  readonly scope: Readonly<Record<string, string>>;
  readonly locator: string;
  readonly digest?: string | undefined;
  readonly edge: 'association' | 'publication';
}

/** Shared trusted-producer shape for the canonical environment admission tuple. */
export type AssistantSkillAdmission = z.infer<typeof AssistantSkillAdmissionSchema>;

/** Owner-validated long-lived facts, never arbitrary original bodies. */
export interface WorkObservationDraft {
  readonly id: string;
  readonly type: string;
  readonly ts: string;
  readonly obs: 'nanocore' | 'llm-gateway' | 'worker-shim' | 'nanohost';
  readonly parent?: string | undefined;
  readonly corr?: string | undefined;
  readonly ret?:
    | 'ephemeral-diagnostic'
    | 'turn-evidence'
    | 'workspace-audit'
    | 'restricted-raw'
    | 'legal-hold'
    | undefined;
  readonly outcome?: 'ok' | 'error' | 'unknown' | undefined;
  readonly cert?: 'inferred' | undefined;
  readonly refs?: readonly WorkObservationReference[] | undefined;
  readonly ext?: Readonly<Record<string, unknown>> | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Persisted observation; sequence is Turn-local ingest order, not narrative order. */
export interface WorkObservationRecord extends WorkObservationDraft {
  readonly v: 1;
  readonly seq: number;
  readonly turnId: string;
}

/** Validates persisted lineage and reads historical coverage without using current policy. */
export function readWorkObservationTurnBinding(
  workspaceDb: WorkspaceDb | CoreDb,
  input: { readonly threadId: string; readonly turnId: string }
) {
  if (workspaceDb.scope === 'core') throw serverWorkUnavailable();
  const owner = { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId };
  const binding = readControlWorkObservationTurnBinding(workspaceDb.sqlite, owner, input);
  const root = join(
    workspaceDb.dataRoot,
    'workspaces',
    owner.workspaceId,
    'threads',
    input.threadId,
    'turns',
    input.turnId
  );
  return { root, turn: binding.turn, coverage: binding.coverage };
}

/** Reads complete ordered native pages; malformed or missing authority fails closed. */
export function readWorkObservations(
  workspaceDb: WorkspaceDb | CoreDb,
  input: { readonly threadId: string; readonly turnId: string }
): readonly WorkObservationRecord[] {
  if (workspaceDb.scope === 'core') throw serverWorkUnavailable();
  const owner = { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId };
  const records: WorkObservationRecord[] = [];
  let afterSequence = 0;
  for (;;) {
    const page = readControlWorkObservations(workspaceDb.sqlite, owner, {
      ...input,
      afterSequence,
    });
    records.push(...page);
    if (page.length < 128) return records;
    afterSequence = page.at(-1)!.seq;
  }
}

/** Exact immutable body identity prepared before the native SQL transition. */
export type WorkObservationBodyDescriptor = z.infer<typeof bodyDescriptorSchema>;

export { ObservationCollectionStoppedError };

type ObservationStopSelector = {
  threadId: string;
  turnId: string;
  launchId?: string | null;
};

/** Rechecks a cutoff in the already-admitted owner snapshot before agent contact. */
export function readAdmittedObservationCutoff(
  db: WorkspaceDb,
  input: ObservationStopSelector
): ObservationTruncation | undefined {
  return readSingleFileSnapshot(db.sqlite, () => {
    const candidate = db.sqlite
      .prepare(
        "SELECT 1 FROM control_turns WHERE id=? AND json_type(record_json,'$.observationCutoff') IS NOT NULL"
      )
      .get(input.turnId);
    if (!candidate) return undefined;
    const { turn } = readWorkObservationTurnBinding(db, input);
    if (
      input.launchId != null &&
      input.launchId !==
        readTurnSandboxRun(db.sqlite, { ...input, workspaceId: db.workspaceId })?.launch.launchId
    )
      throw new Error('recovery_required: observation cutoff worker lineage mismatch');
    return turn.observationCutoff?.summary;
  });
}

/** Uses the admitted Workspace and exact Turn for startup and stop delivery. */
export function readWorkspaceObservationCutoff(
  dataRoot: string,
  input: ObservationStopSelector & { workspaceId: string }
): ObservationTruncation | undefined {
  assertScopeAdmitted(dataRoot, 'workspace', input.workspaceId);
  const reader = getWorkspaceProductReadHandle(workspaceDbPath(dataRoot, input.workspaceId), {
    kind: 'workspace',
    workspaceId: input.workspaceId,
  });
  return readAdmittedObservationCutoff(
    bindWorkspaceSqlite(reader.sqlite, dataRoot, input.workspaceId),
    input
  );
}

/** Native index fields are checked against their frozen retained payload before use. */
interface ControlObservationRow {
  turn_id: string;
  sequence: number;
  id: string;
  schema_version: number;
  record_json: string;
}

const threadBindingSchema = z.object({
  id: StoredThreadSnapshotV1Schema.shape.id,
  owner: StoredWorkOwnerV1Schema,
  status: StoredThreadSnapshotV1Schema.shape.status,
  entryPath: StoredThreadSnapshotV1Schema.shape.entryPath,
  visibility: StoredThreadSnapshotV1Schema.shape.visibility,
  privateOwnerUserId: StoredThreadSnapshotV1Schema.shape.privateOwnerUserId,
  parentThreadId: StoredThreadSnapshotV1Schema.shape.parentThreadId,
  requiredFeatures: NativeThreadRequiredFeaturesSchema.optional(),
});
const turnBindingSchema = StoredTurnV1Schema.pick({
  id: true,
  owner: true,
  threadId: true,
  status: true,
  startedAt: true,
  completedAt: true,
  captureCoverage: true,
  requiredFeatures: true,
  reasoningEffort: true,
}).extend({
  terminalReason: z.string().min(1).optional(),
  observationCutoff: ObservationCutoffSchema.optional(),
  observationCounter: ObservationCounterSchema.optional(),
});

/** Whitelist metadata before any row crosses the SQLite boundary. */
function bindingProjection(fields: Record<string, unknown>): string {
  const keys = ['schemaVersion', ...Object.keys(fields)].map((key) => `'${key}'`).join(', ');
  return `(SELECT json_group_object(key, json(record_json -> fullkey)) FROM json_each(record_json)
    WHERE key IN (${keys})) AS metadata`;
}

interface ObservationOwnerRow {
  readonly schema_version: number;
  readonly revision: number;
  readonly bytes: number;
  readonly legacy_owner_absent: number;
  readonly status: string;
  readonly metadata: string;
  readonly ordinary_bytes?: number;
}

function validObservationOwnerRow(
  row: ObservationOwnerRow | undefined
): row is ObservationOwnerRow {
  return (
    row !== undefined &&
    row.schema_version === RETAINED_FORMAT_VERSION &&
    row.bytes <=
      (row.ordinary_bytes === undefined ? 65_536 : 65_536 + TURN_OBSERVATION_CONTROL_BYTES) &&
    (row.ordinary_bytes ?? row.bytes) <= 65_536 &&
    row.legacy_owner_absent === 1 &&
    Number.isSafeInteger(row.revision) &&
    row.revision >= 1
  );
}

/** Reads native Thread/Turn authority without materializing titles, descriptions or Item bodies. */
export function readControlWorkObservationTurnBinding(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  input: { readonly threadId: string; readonly turnId: string }
): {
  readonly turn: z.infer<typeof turnBindingSchema>;
  readonly revision: number;
  readonly coverage: NonNullable<z.infer<typeof turnBindingSchema>['captureCoverage']> | null;
} {
  if (!sqlite.inTransaction)
    return sqlite.transaction(() => readControlWorkObservationTurnBinding(sqlite, owner, input))();
  controlObservationSelectorSchema.parse(input);
  if (!isDeepStrictEqual(owner, StoredWorkOwnerV1Schema.parse(owner)))
    throw new Error('Observation database owner is invalid');
  registerNativeThreadLoginValidity(sqlite);
  const threadRow = sqlite
    .prepare(`SELECT schema_version, revision, workspace_id, status,
      length(CAST(record_json AS BLOB)) AS bytes,
      json_type(record_json, '$.workspaceId') IS NULL AS legacy_owner_absent,
      native_thread_login_valid(record_json -> '$.login') AS login_valid,
      ${bindingProjection(threadBindingSchema.shape)} FROM control_threads WHERE id=?`)
    .get(input.threadId) as
    | (ObservationOwnerRow & { workspace_id: string | null; login_valid: number | null })
    | undefined;
  const turnRow = drizzle(sqlite).get<
    ObservationOwnerRow & { thread_id: string }
  >(sql`SELECT schema_version, revision, thread_id, status,
      length(CAST(record_json AS BLOB)) AS bytes,
      length(CAST(json_remove(record_json, '$.observationCutoff', '$.observationCounter', '$.requiredFeatures') AS BLOB)) AS ordinary_bytes,
      json_type(record_json, '$.workspaceId') IS NULL AS legacy_owner_absent,
      ${sql.raw(bindingProjection(turnBindingSchema.shape))}
      FROM control_turns WHERE id=${input.turnId}`);
  if (!validObservationOwnerRow(threadRow) || !validObservationOwnerRow(turnRow))
    throw new Error('recovery_required: missing or invalid native observation owner');

  const threadMetadata: unknown = JSON.parse(threadRow.metadata);
  const turnMetadata = JSON.parse(turnRow.metadata);
  if (Object.hasOwn(turnMetadata, 'status') || Object.hasOwn(turnMetadata, 'launchId'))
    throw new Error('recovery_required: duplicate Turn binding');
  turnMetadata.status = projectTurnStatus(
    TurnStateSchema.parse(turnRow.status),
    turnMetadata.terminalReason
  );
  const thread = readRetainedV1(threadMetadata, () => threadBindingSchema.parse(threadMetadata));
  const turn = readRetainedV1(turnMetadata, () => turnBindingSchema.parse(turnMetadata));
  if (
    thread.id !== input.threadId ||
    thread.parentThreadId === thread.id ||
    turn.id !== input.turnId ||
    turn.threadId !== input.threadId ||
    turnRow.thread_id !== input.threadId ||
    threadRow.status !== thread.status ||
    threadRow.workspace_id !== (owner.kind === 'workspace' ? owner.workspaceId : null) ||
    !isDeepStrictEqual(thread.owner, owner) ||
    !isDeepStrictEqual(turn.owner, owner) ||
    (thread.visibility === 'server') !== (owner.kind === 'server') ||
    (thread.visibility === 'private') !== (thread.privateOwnerUserId !== undefined) ||
    (thread.entryPath === 'administration' &&
      owner.kind === 'workspace' &&
      thread.visibility !== 'private') ||
    threadRow.login_valid === 0 ||
    (threadRow.login_valid === 1) !==
      (thread.requiredFeatures?.includes(NATIVE_THREAD_LOGIN_FEATURE) === true)
  )
    throw new Error('recovery_required: native observation owner lineage mismatch');
  const truncated = turn.requiredFeatures?.includes(WORK_OBSERVATION_TRUNCATION_FEATURE) === true;
  if (
    (truncated && !turn.requiredFeatures?.includes('openkit.work-observations.v1')) ||
    (turn.observationCutoff && !truncated)
  )
    throw new Error('recovery_required: missing observation truncation feature');
  return { turn, revision: turnRow.revision, coverage: turn.captureCoverage ?? null };
}

/** Checks native row version, known semantics and indexed identity without rewriting descriptive additions. */
function decodeControlObservation(
  row: ControlObservationRow,
  turnId: string
): WorkObservationRecord {
  if (row.schema_version !== 1 || Buffer.byteLength(row.record_json) > NATIVE_OBSERVATION_BYTES)
    throw new Error('recovery_required: unsupported native observation record');
  const raw = JSON.parse(row.record_json) as Record<string, unknown>;
  if (
    raw.requiredFeatures !== undefined &&
    (!Array.isArray(raw.requiredFeatures) || raw.requiredFeatures.length !== 0)
  )
    throw new Error('recovery_required: unsupported required observation semantics');
  const record = parseWorkObservationRecord(raw);
  if (
    record.turnId !== turnId ||
    row.turn_id !== turnId ||
    record.seq !== row.sequence ||
    record.id !== row.id
  )
    throw new Error('recovery_required: native observation index mismatch');
  return record;
}

/** Checks the committed manifest before a native observation can be consumed. */
function assertControlObservationManifest(
  binding: ReturnType<typeof readControlWorkObservationTurnBinding>
): void {
  if (!binding.coverage || !binding.turn.requiredFeatures?.includes('openkit.work-observations.v1'))
    throw new Error('recovery_required: missing native observation capture manifest');
}

function assertObservationTruncation(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  binding: ReturnType<typeof readControlWorkObservationTurnBinding>,
  record: WorkObservationRecord
): void {
  if (record.type !== 'turn.reap') return;
  const truncated = record.payload.truncation !== undefined;
  if (
    truncated !==
      (binding.turn.requiredFeatures?.includes(WORK_OBSERVATION_TRUNCATION_FEATURE) === true) ||
    (binding.turn.observationCutoff &&
      !isDeepStrictEqual(record.payload.truncation, binding.turn.observationCutoff.summary))
  )
    throw new Error('recovery_required: inconsistent observation truncation feature or summary');
  const summary = ObservationTruncationSchema.optional().parse(record.payload.truncation);
  function* prior() {
    const rows = sqlite
      .prepare(
        'SELECT * FROM control_work_observations WHERE turn_id=? AND sequence<? ORDER BY sequence'
      )
      .iterate(record.turnId, record.seq) as Iterable<ControlObservationRow>;
    for (const row of rows)
      yield {
        record: decodeControlObservation(row, record.turnId),
        bytes: Buffer.byteLength(row.record_json),
      };
  }
  assertReapObservationPrefix(
    prior(),
    summary,
    record,
    ['pending', 'running'].includes(binding.turn.status) || !binding.turn.completedAt,
    { retainedSequence: binding.turn.observationCutoff?.retainedSequence, owner }
  );
}

/** Reads a bounded ordered native page; end the read before streaming or awaiting downstream work. */
export function readControlWorkObservations(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly afterSequence?: number;
    readonly limit?: number;
  }
): readonly WorkObservationRecord[] {
  return readControlObservationPage(sqlite, owner, input).map(({ record }) => record);
}

function readControlObservationPage(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly afterSequence?: number;
    readonly limit?: number;
  }
): readonly { record: WorkObservationRecord; bytes: number }[] {
  if (!sqlite.inTransaction)
    return sqlite.transaction(() => readControlObservationPage(sqlite, owner, input))();
  const binding = readControlWorkObservationTurnBinding(sqlite, owner, input);
  const after = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .parse(input.afterSequence ?? 0);
  const limit = z
    .number()
    .int()
    .min(1)
    .max(128)
    .parse(input.limit ?? 128);
  const rows = sqlite
    .prepare(
      'SELECT * FROM control_work_observations WHERE turn_id=? AND sequence>? ORDER BY sequence LIMIT ?'
    )
    .all(input.turnId, after, limit) as ControlObservationRow[];
  if (rows.length) assertControlObservationManifest(binding);
  return rows.map((row, index) => {
    const record = decodeControlObservation(row, input.turnId);
    if (record.seq !== after + index + 1)
      throw new Error('recovery_required: native observation sequence gap');
    assertObservationTruncation(sqlite, owner, binding, record);
    assertControlObservationLineage(sqlite, owner, input, record);
    return { record, bytes: Buffer.byteLength(row.record_json) };
  });
}

/** Verifies retained causal edges, expected bodies and the exact scope of publication descriptors. */
function assertControlObservationLineage(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  input: { readonly threadId: string; readonly turnId: string },
  record: WorkObservationRecord
): void {
  if (
    record.type === 'env.bound' &&
    (owner.kind === 'server'
      ? record.payload.workspaceId !== undefined ||
        (record.payload.owner as { kind?: string } | undefined)?.kind !== 'server'
      : record.payload.workspaceId !== owner.workspaceId || record.payload.owner !== undefined)
  )
    throw new Error('Environment binding database owner mismatch');
  if (!record.parent) return;
  const parentRow = sqlite
    .prepare('SELECT * FROM control_work_observations WHERE turn_id=? AND id=?')
    .get(input.turnId, record.parent) as ControlObservationRow | undefined;
  if (!parentRow) {
    // Portable remint preserves the format's Item parent alternative; it is not an observation-only edge.
    const itemRow = sqlite
      .prepare(
        "SELECT identity_json FROM control_product_entries WHERE kind='item' AND turn_id=? AND id=? ORDER BY revision DESC LIMIT 1"
      )
      .get(input.turnId, record.parent) as { identity_json: string } | undefined;
    const item = itemRow ? (JSON.parse(itemRow.identity_json) as Record<string, unknown>) : null;
    if (
      !isObservationCompanion(record) &&
      !(record.type === 'model.observed' && record.payload.direction === 'response') &&
      item?.id === record.parent &&
      item.turnId === input.turnId &&
      item.threadId === input.threadId &&
      isDeepStrictEqual(item.owner, owner)
    )
      return;
    throw new Error('recovery_required: missing native observation parent');
  }
  const parent = decodeControlObservation(parentRow, input.turnId);
  if (parent.seq >= record.seq)
    throw new Error('recovery_required: invalid native observation parent order');
  if (
    record.type === 'model.observed' &&
    record.payload.direction === 'response' &&
    (parent.type !== 'model.observed' ||
      parent.payload.direction !== 'request' ||
      parent.corr !== record.corr ||
      parent.payload.attempt !== record.payload.attempt)
  )
    throw new Error('recovery_required: model observation request lineage mismatch');
  if (record.type === 'model.capture-gap' && isObservationCompanion(record)) {
    const { v: _version, seq: _sequence, turnId: _turnId, ...draft } = record;
    const content = record.payload.content as { reason?: unknown };
    if (
      !admitsReservedModelGap(parent, draft) ||
      !isDeepStrictEqual(draft, reservedModelGap(parent, content.reason))
    )
      throw new Error('recovery_required: reserved model gap lineage mismatch');
  }
  if (record.type === 'content.published') {
    const bodies = z.array(bodyDescriptorSchema).parse(record.payload.bodies);
    // Import remints observation and bundle identities through their exact maps. Retained meaning uses the bound descriptors and refs, not a live producer's id derivation.
    assertControlBodyDescriptors(owner, input, parent, bodies, false);
    if (
      record.ts !== parent.ts ||
      record.obs !== parent.obs ||
      record.ret !== 'turn-evidence' ||
      !isDeepStrictEqual(record.refs, controlBodyReferences(owner, bodies))
    )
      throw new Error('recovery_required: native observation publication lineage mismatch');
  }
}

function hasReservedModelBody(row: WorkObservationRecord): boolean {
  return (
    row.type === 'model.observed' &&
    Array.isArray(row.payload.bodies) &&
    row.payload.bodies.length > 0
  );
}

function admitsReservedModelGap(parent: WorkObservationRecord, gap: WorkObservationDraft): boolean {
  return (
    hasReservedModelBody(parent) &&
    isDeepStrictEqual(gap.refs, parent.refs) &&
    gap.parent === parent.id &&
    gap.ts === parent.ts &&
    gap.obs === parent.obs &&
    gap.corr === parent.corr &&
    gap.payload.attempt === parent.payload.attempt &&
    gap.payload.direction === parent.payload.direction &&
    gap.payload.event === parent.payload.event
  );
}

/** Checks prepared identities against the deterministic body owner and the producer's expected-content declaration. */
function assertControlBodyDescriptors(
  owner: ControlProductOwner,
  input: { readonly threadId: string; readonly turnId: string },
  record: WorkObservationRecord,
  bodies: readonly WorkObservationBodyDescriptor[],
  requireDerivedIdentity = true
): void {
  if (!bodies.length) return;
  if (
    !['model.observed', 'runtime.observed'].includes(record.type) ||
    (record.payload.content as { state?: string } | undefined)?.state !== 'expected' ||
    new Set(bodies.map((body) => body.id)).size !== bodies.length
  )
    throw new Error('Observation body requires a unique expected-content declaration');
  for (const body of bodies) {
    bodyDescriptorSchema.parse(body);
    if (
      body.bytes > 16 * 1024 * 1024 ||
      (requireDerivedIdentity &&
        body.bundleId !==
          workObservationBodyBundleId(
            owner.kind === 'server' ? owner : owner.workspaceId,
            input.threadId,
            input.turnId,
            record.id,
            body.id
          ))
    )
      throw new Error('recovery_required: observation body owner mismatch');
  }
  if (record.type === 'runtime.observed') {
    const expected = WorkerObservationDataSchema.parse(record.payload).content;
    const body = bodies[0];
    if (
      expected.state !== 'expected' ||
      bodies.length !== 1 ||
      !body ||
      body.bytes !== expected.bytes ||
      `sha256:${body.sha256}` !== expected.sha256 ||
      body.boundary !== expected.boundary ||
      body.mediaType !== expected.mediaType
    )
      throw new Error('Runtime body contradicts its expected declaration');
  } else if (
    !isDeepStrictEqual(
      record.payload.bodies,
      bodies.map((body) => ({ ...body, state: 'expected' }))
    )
  )
    throw new Error('recovery_required: model body publication identity mismatch');
}

/** Only the observation owner mints scoped publication edges. */
function controlBodyReferences(
  owner: ControlProductOwner,
  bodies: readonly WorkObservationBodyDescriptor[]
): WorkObservationReference[] {
  return bodies.map((body) => ({
    kind: 'evidence-bundle',
    scope: {
      ...(owner.kind === 'server' ? { owner: 'server' } : { workspaceId: owner.workspaceId }),
      pathClass: 'backend',
    },
    locator: body.bundleId,
    digest: body.sha256,
    edge: 'publication',
  }));
}

/** Existing Server work writer with the immutable Server evidence root. */
export type ServerWorkObservationDb = {
  readonly scope: 'server-work';
  readonly sqlite: Database.Database;
  readonly dataRoot: string;
};
