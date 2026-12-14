import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  AuditEventIdSchema,
  canonicalIdentifierName,
  compareCodeUnits,
  deriveEntityId,
  PolicyDigestV1Schema,
  readRetainedV1,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditEventFromRow } from '../audit-events.js';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { KernelCommandError } from '../generative-kernel/errors.js';
import type {
  CommandRequestName,
  CommandRequestRecord,
  CommandRequestResponse,
  CommandRequestResponseKind,
  CommandRequestScope,
} from '../lib/store.js';
import type { AppDb } from './app-db.js';
import { lightAppDbPath, openExistingAppDb } from './app-db.js';
import {
  type CommandRequestOwner,
  commandRequestOwner,
  commandRequestValues,
  normalizeCommandRequestResponse,
  parseCommandScope,
  parseStoredCommandScope,
  readCommandResponseMetadata,
} from './command-request-codecs.js';
import type {
  ChannelInboundEnvelope,
  ChannelInboundKey,
  ChannelInboundReceipt,
  PairingAuditIntent,
  PairingAuditReceipt,
} from './communication-port.js';
import {
  ChannelInboundEnvelopeSchema,
  ChannelInboundKeySchema,
  ChannelInboundOriginSchema,
  ChannelInboundOutcomeSchema,
  PairingAuditIntentSchema,
  ServerWorkKernelIntentSchema,
  ServerWorkKernelRefusalSchema,
} from './control-store-admission-codecs.js';
import { commandInputHash } from './control-store-input.js';
import type { ControlProductOwner } from './control-store-product-records.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
  getWorkspaceProductReadHandle,
  hasActiveWorkspaceMainReadHandle,
  openControlStoreProductReadHandle,
} from './control-store-product-records.js';
import { pruneSettledDecidingReceiptsInTx } from './core-write-receipts.js';
import type { ControlSqlStatement } from './core-write-types.js';
import {
  bindCoreSqlite,
  bindWorkspaceSqlite,
  type CoreDb,
  openUserReadDb,
  type UserDb,
  type WorkspaceDb,
} from './db.js';
import { coreDbPath, resolveDataRootPath, userDbPath, workspaceDbPath } from './fs-layout.js';
import {
  readNanoHostPhysicalEpochHistory,
  readTarget,
  vaultEpochFenceOccurrence,
} from './nanohost-epoch-invalidation.js';
import { readNanoHostObservation } from './nanohost-observation-reader.js';
import type { NanoHostEpochInvalidation, NanoHostEpochReceipt } from './nanohost-port.js';
import type { ServerWorkIntent, ServerWorkReceipt } from './server-work-port.js';
import type { StorageReceiptLookup } from './storage-owner.js';
import { storageReceipt, storageRequestId } from './storage-owner.js';
import {
  NanoHostEpochInvalidationSchema,
  type VaultEpochPlacement,
} from './vault-native-codecs.js';
import type { ControlWorkspaceDeletionInput } from './workspace-deletion-codecs.js';

/** Raw SQLite row for one command idempotency request. */
type CommandRequestRow = {
  readonly schemaVersion?: number;
  readonly key: string;
  readonly command: CommandRequestName;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseKind: CommandRequestResponseKind;
  readonly responseId: string;
  readonly responseJson: string | null;
  readonly preparationOpen?: number;
  readonly createdAt: string;
  readonly expiresAt: string | null;
};

/** Scoped database that can own command idempotency requests. */
type CommandRequestDb = CoreDb | UserDb | WorkspaceDb | AppDb;

const APP_COMMAND_REQUEST_SELECT = `SELECT
  request_key AS key,
  command_name AS command,
  request_id AS requestId,
  scope_json AS scopeJson,
  input_hash AS inputHash,
  response_kind AS responseKind,
  response_id AS responseId,
  response_json AS responseJson,
  created_at AS createdAt,
  expires_at AS expiresAt
FROM idempotency_requests`;

/** App receipts retain the existing native Kernel format; Core/User/Workspace version their JSON row. */
export const COMMAND_REQUEST_SELECT = APP_COMMAND_REQUEST_SELECT.replace(
  'SELECT\n',
  'SELECT\n  schema_version AS schemaVersion,\n'
);

// A direct acceptance stays live only while its *own* v1 Artifact commit points
// to the open publication Turn. A later Turn on the same Thread cannot pin it.
const OPEN_PREPARATION = `(command_name='worker_environment.prepare' AND response_kind='artifact'
  AND response_json IS NOT NULL AND EXISTS (
    SELECT 1 FROM artifact_version_heads a JOIN control_turns t ON t.id=a.turn_id
    WHERE a.artifact_id=idempotency_requests.response_id AND a.accepted_version_id=1
      AND instr(a.command_key, 'artifact.submit|' || idempotency_requests.request_id || '|')=1
      AND a.thread_id=t.thread_id AND t.thread_id=json_extract(idempotency_requests.scope_json,'$.threadId')
      AND json_extract(t.record_json,'$.triggerActor.kind')='user'
  AND json_extract(t.record_json,'$.agentId') IS NULL
  AND json_extract(t.record_json,'$.owner.workspaceId')=json_extract(idempotency_requests.scope_json,'$.workspaceId')
  AND json_extract(t.record_json,'$.triggerActor.id')=json_extract(idempotency_requests.scope_json,'$.actorId')
      AND t.status IN ('Queued','Running','Waiting','Cancelling')))`;
const WORKSPACE_RECEIPT_SELECT = COMMAND_REQUEST_SELECT.replace(
  'SELECT\n',
  `SELECT\n  ${OPEN_PREPARATION} AS preparationOpen,\n`
);

/** The owning database selects the versioned Core row or the separately versioned native App row. */
function commandRequestSelect(db: CommandRequestDb): string {
  if (db.scope === 'workspace') return WORKSPACE_RECEIPT_SELECT;
  return db.scope === 'app' ? APP_COMMAND_REQUEST_SELECT : COMMAND_REQUEST_SELECT;
}

export { normalizeCommandRequestResponse };

/**
 * Stores an App command only on its actual native worker connection.
 *
 * @param db Native App database that owns the request scope.
 * @param record Complete command request record.
 */
export function recordCommandRequestRecordInDb(db: AppDb, record: CommandRequestRecord): void {
  if (db.scope !== 'app')
    throw new Error('Native admission receipts belong to the database worker.');
  assertControlProductWriter(db.sqlite);
  assertCommandRequestDbOwner(db, record.scope);
  writeCommandRequestRecordInDb(db, record);
}

/** Writes the original receipt in its complete native tuple and prunes ordinary expiry only on that physical owner. */
export function recordControlCommandRequestRecordInDb(
  db: CoreDb | WorkspaceDb | UserDb,
  record: CommandRequestRecord
): void {
  assertControlProductWriter(db.sqlite);
  assertCommandRequestDbOwner(db, record.scope);
  writeCommandRequestRecordInDb(db, record);
  pruneControlAdmissionReceipts(
    db.sqlite,
    db.scope === 'core'
      ? { kind: 'server' }
      : db.scope === 'user'
        ? { kind: 'user', userId: db.userId }
        : { kind: 'workspace', workspaceId: db.workspaceId },
    record.createdAt
  );
}

const permanentKernelScope = '{"coreId":"server"}';

type KernelRequestRow = Omit<CommandRequestRow, 'command' | 'responseKind'> & {
  command: string;
  responseKind: string;
};

function readKernelRequestRow(db: CoreDb, requestId: string): KernelRequestRow | undefined {
  return db.sqlite.prepare(`${COMMAND_REQUEST_SELECT} WHERE request_key = ?`).get(requestId) as
    | KernelRequestRow
    | undefined;
}

function matchesKernelRequestRow(
  row: KernelRequestRow,
  intent: { verb: string; requestId: string; inputDigest: string },
  responseId: string
): boolean {
  return (
    row.command === intent.verb &&
    row.responseKind === 'storage-receipt' &&
    row.requestId === intent.requestId &&
    row.key === intent.requestId &&
    row.scopeJson === permanentKernelScope &&
    row.inputHash === intent.inputDigest &&
    row.responseId === responseId &&
    row.expiresAt === null
  );
}

export function insertKernelRequest(
  db: CoreDb,
  intent: { verb: string; requestId: string; inputDigest: string },
  responseId: string,
  payload: unknown,
  createdAt: string
): void {
  assertControlProductWriter(db.sqlite);
  db.sqlite
    .prepare(`INSERT INTO idempotency_requests
      (schema_version, request_key, command_name, request_id, scope_json, input_hash,
       response_kind, response_id, response_json, created_at, expires_at)
      VALUES (1, ?, ?, ?, ?, ?, 'storage-receipt', ?, ?, ?, NULL)`)
    .run(
      intent.requestId,
      intent.verb,
      intent.requestId,
      permanentKernelScope,
      intent.inputDigest,
      responseId,
      canonicalIdentifierName(payload),
      createdAt
    );
}

export { vaultEpochFenceOccurrence } from './nanohost-epoch-invalidation.js';

/** Reconnecting the same physical Epoch does not reopen the retired writer. */
export function vaultEpochMayAuthorizeWriter(
  db: CoreDb,
  placement?: VaultEpochPlacement,
  native?: Database.Database
): boolean {
  if (!placement) {
    return (
      db.sqlite
        .prepare(
          "SELECT 1 FROM idempotency_requests WHERE command_name='fence-vault-epoch' LIMIT 1"
        )
        .get() === undefined
    );
  }
  // A committed Native close already denies new delegated effects while Vault readback is pending.
  const read = (sqlite: Database.Database) => {
    const target = readTarget(sqlite, placement.runtimeTargetId);
    const history = readNanoHostPhysicalEpochHistory(sqlite, placement);
    return (
      !!target &&
      !!history &&
      target.ready === 1 &&
      target.freshEmpty === 1 &&
      target.deploymentId === placement.deploymentId &&
      target.physicalEpoch === placement.physicalEpoch &&
      String(target.generation) === placement.generation &&
      history.fencedByEpoch === null &&
      history.closedUpToGeneration < target.generation
    );
  };
  const host = native
    ? { state: 'ready' as const, value: read(native) }
    : readNanoHostObservation(db.dataRoot, read);
  if (host.state !== 'ready' || !host.value) return false;
  const key = storageRequestId(vaultEpochFenceOccurrence(placement));
  if (readKernelRequestRow(db, key)) return false;
  return (
    db.sqlite
      .prepare(`SELECT 1 FROM idempotency_requests
    WHERE command_name='fence-vault-epoch' AND response_id=?
      AND (schema_version<>1 OR response_kind<>'storage-receipt' OR response_json IS NULL
        OR json_extract(response_json, '$.intent.target.physicalEpoch') IS NULL
        OR (json_extract(response_json, '$.intent.deploymentId')=?
          AND json_extract(response_json, '$.intent.target.physicalEpoch')=?))
    LIMIT 1`)
      .get(placement.runtimeTargetId, placement.deploymentId, placement.physicalEpoch) === undefined
  );
}

const retainedEpochReceiptSchema = z.strictObject({
  intent: NanoHostEpochInvalidationSchema,
  disposition: z.literal('applied'),
  result: z.strictObject({
    fencedHolderReceiptIds: NanoHostEpochInvalidationSchema.shape.target.shape.holderReceiptIds,
  }),
  receiptDigest: PolicyDigestV1Schema,
});

const reservedEpochFenceSchema = z.strictObject({
  state: z.literal('reserved'),
  intent: NanoHostEpochInvalidationSchema,
});
const retainedEpochFenceSchema = z.union([reservedEpochFenceSchema, retainedEpochReceiptSchema]);

function parseEpochFenceIntent(input: unknown): NanoHostEpochInvalidation | null {
  const parsed = NanoHostEpochInvalidationSchema.safeParse(input);
  if (!parsed.success) return null;
  const candidate = parsed.data;
  const expected = vaultEpochFenceOccurrence({
    deploymentId: candidate.deploymentId,
    generation: candidate.expectedGeneration,
    runtimeTargetId: candidate.target.runtimeTargetId,
    physicalEpoch: candidate.target.physicalEpoch,
  });
  const digest = sha256CanonicalJson(candidate.target);
  if (
    expected.occurrenceKey !== candidate.occurrenceKey ||
    candidate.requestId !== storageRequestId(expected) ||
    (candidate.inputDigest !== digest && candidate.inputDigest !== `sha256:${digest}`) ||
    canonicalIdentifierName(candidate.target.holderReceiptIds) !==
      canonicalIdentifierName([...new Set(candidate.target.holderReceiptIds)].sort())
  )
    return null;
  return candidate;
}

/** Reads the original, including its pre-fence hold, without making an effect decision. */
export function readNanoHostEpochFenceRecord(
  db: CoreDb,
  requestId: string
):
  | { readonly state: 'absent' | 'unknown' }
  | { readonly state: 'reserved'; readonly intent: NanoHostEpochInvalidation }
  | { readonly state: 'settled'; readonly receipt: NanoHostEpochReceipt } {
  const row = readKernelRequestRow(db, requestId);
  if (!row) return { state: 'absent' };
  try {
    const retained = readRetainedV1(row, () =>
      retainedEpochFenceSchema.parse(JSON.parse(row.responseJson ?? 'null'))
    );
    if (
      !matchesKernelRequestRow(row, retained.intent, retained.intent.target.runtimeTargetId) ||
      !parseEpochFenceIntent(retained.intent)
    )
      return { state: 'unknown' };
    if ('state' in retained) return retained;
    if (
      canonicalIdentifierName(retained.result.fencedHolderReceiptIds) !==
        canonicalIdentifierName(retained.intent.target.holderReceiptIds) ||
      storageReceipt(retained.intent, { disposition: 'applied', result: retained.result })
        .receiptDigest !== retained.receiptDigest
    )
      return { state: 'unknown' };
    return { state: 'settled', receipt: retained };
  } catch {
    return { state: 'unknown' };
  }
}

/** Reads Host qualification for the exact original Epoch and covered connection generation. */
export function readAppliedNanoHostPhysicalEpochFence(
  db: CoreDb,
  placement: {
    deploymentId: string;
    runtimeTargetId: string;
    physicalEpoch: string;
    minimumGeneration: number;
  },
  fenceRef: string | null,
  native?: Database.Database
): {
  readonly receipt: { readonly receiptDigest: string };
  readonly coveredGeneration: number;
  readonly fencedByEpoch: string;
} | null {
  if (!Number.isSafeInteger(placement.minimumGeneration) || placement.minimumGeneration < 1)
    return null;
  const read = (sqlite: Database.Database) => readNanoHostPhysicalEpochHistory(sqlite, placement);
  try {
    const observed = native
      ? { state: 'ready' as const, value: read(native) }
      : readNanoHostObservation(db.dataRoot, read);
    const history = observed.state === 'ready' ? observed.value : null;
    // C8: the stored qualification digest is bare hex; every fence ref carries the `sha256:` tag.
    const tagged = history?.fenceProofRef ? `sha256:${history.fenceProofRef}` : null;
    return history?.fencedByEpoch &&
      tagged &&
      history.closedUpToGeneration >= placement.minimumGeneration &&
      (fenceRef === null || tagged === fenceRef)
      ? {
          receipt: { receiptDigest: tagged },
          coveredGeneration: history.closedUpToGeneration,
          fencedByEpoch: history.fencedByEpoch,
        }
      : null;
  } catch {
    return null;
  }
}

/** Finds the one physical-Epoch history, including unsettled or malformed overlaps. */
export function readNanoHostEpochRetirementHistory(
  db: CoreDb,
  placement: {
    readonly runtimeTargetId: string;
    readonly deploymentId: string;
    readonly physicalEpoch: string;
  }
): ReturnType<typeof readNanoHostEpochFenceRecord> {
  const rows = db.sqlite
    .prepare(`SELECT request_key AS requestId FROM idempotency_requests
    WHERE command_name='fence-vault-epoch'
      AND (response_id=? OR json_extract(response_json,'$.intent.target.runtimeTargetId')=?)
      AND (schema_version<>1 OR response_kind<>'storage-receipt' OR response_json IS NULL
        OR json_type(response_json,'$.intent.target.runtimeTargetId') IS NOT 'text'
        OR json_type(response_json,'$.intent.deploymentId') IS NOT 'text'
        OR json_type(response_json,'$.intent.target.physicalEpoch') IS NOT 'text'
        OR (json_extract(response_json,'$.intent.deploymentId')=?
          AND json_extract(response_json,'$.intent.target.physicalEpoch')=?))
    LIMIT 2`)
    .all(
      placement.runtimeTargetId,
      placement.runtimeTargetId,
      placement.deploymentId,
      placement.physicalEpoch
    ) as { requestId: string }[];
  if (rows.length === 0) return { state: 'absent' };
  if (rows.length !== 1) return { state: 'unknown' };
  const record = readNanoHostEpochFenceRecord(db, rows[0]!.requestId);
  if (record.state !== 'reserved' && record.state !== 'settled') return { state: 'unknown' };
  const intent = record.state === 'reserved' ? record.intent : record.receipt.intent;
  return intent.target.runtimeTargetId === placement.runtimeTargetId &&
    intent.deploymentId === placement.deploymentId &&
    intent.target.physicalEpoch === placement.physicalEpoch
    ? record
    : { state: 'unknown' };
}

export function inspectNanoHostEpochFenceReceipt(
  db: CoreDb,
  input: NanoHostEpochInvalidation,
  completeHistory: boolean
): StorageReceiptLookup<NanoHostEpochReceipt> {
  const intent = parseEpochFenceIntent(input);
  if (!intent) return { state: 'conflict' };
  const record = readNanoHostEpochFenceRecord(db, intent.requestId);
  if (record.state === 'unknown') return record;
  if (record.state === 'settled' || record.state === 'reserved') {
    const original = record.state === 'settled' ? record.receipt.intent : record.intent;
    if (canonicalIdentifierName(original) !== canonicalIdentifierName(intent))
      return { state: 'conflict' };
    if (record.state === 'settled') return record;
  }
  return { state: completeHistory ? 'absent' : 'unknown' };
}

/** Closes predecessor admission under the exact occurrence before publishing its census. */
export function insertNanoHostEpochFenceReservation(
  db: CoreDb,
  input: NanoHostEpochInvalidation
): void {
  const intent = parseEpochFenceIntent(input);
  if (!intent) throw new Error('NanoHost Epoch census is outside its original occurrence.');
  insertKernelRequest(
    db,
    intent,
    intent.target.runtimeTargetId,
    {
      state: 'reserved',
      intent,
    },
    new Date().toISOString()
  );
}

export function writeNanoHostEpochFenceReceipt(
  db: CoreDb,
  intent: NanoHostEpochInvalidation
): NanoHostEpochReceipt {
  const receipt = retainedEpochReceiptSchema.parse(
    storageReceipt(intent, {
      disposition: 'applied',
      result: { fencedHolderReceiptIds: intent.target.holderReceiptIds },
    })
  );
  assertControlProductWriter(db.sqlite);
  const changed = db.sqlite
    .prepare(`UPDATE idempotency_requests SET response_json=?
    WHERE request_key=? AND response_kind='storage-receipt' AND response_json=?`)
    .run(
      canonicalIdentifierName(receipt),
      intent.requestId,
      canonicalIdentifierName({ state: 'reserved', intent })
    );
  if (changed.changes !== 1) throw new Error('NanoHost Epoch fence lost its original reservation.');
  return receipt;
}

const retainedPairingReceiptSchema = z
  .object({
    intent: PairingAuditIntentSchema,
    disposition: z.literal('applied'),
    result: z.strictObject({ eventId: AuditEventIdSchema }),
    receiptDigest: PolicyDigestV1Schema,
  })
  .strict();

/** Reads the complete pairing receipt after the caller verifies current read authority. */
export function inspectPairingAuditReceipt(
  db: CoreDb,
  intent: PairingAuditIntent,
  completeHistory: boolean
): StorageReceiptLookup<PairingAuditReceipt> {
  if (
    intent.requestId !== storageRequestId(intent) ||
    intent.occurrenceKey !== intent.target.eventId
  )
    return { state: 'conflict' };
  const row = readKernelRequestRow(db, intent.requestId);
  if (!row) return { state: completeHistory ? 'absent' : 'unknown' };
  try {
    const receipt = readRetainedV1(row, () =>
      retainedPairingReceiptSchema.parse(JSON.parse(row.responseJson ?? 'null'))
    );
    if (
      !matchesKernelRequestRow(row, receipt.intent, receipt.result.eventId) ||
      receipt.result.eventId !== receipt.intent.target.eventId ||
      receipt.intent.occurrenceKey !== receipt.intent.target.eventId
    )
      return { state: 'unknown' };
    const expected = storageReceipt(receipt.intent, {
      disposition: 'applied',
      result: receipt.result,
    });
    if (receipt.receiptDigest !== expected.receiptDigest) return { state: 'unknown' };
    if (canonicalIdentifierName(intent) !== canonicalIdentifierName(receipt.intent))
      return { state: 'conflict' };
    const audit = db.sqlite
      .prepare('SELECT * FROM audit_events WHERE audit_event_id = ?')
      .get(receipt.result.eventId);
    if (!audit || sha256CanonicalJson(auditEventFromRow(audit)) !== receipt.intent.inputDigest)
      return { state: 'unknown' };
    return { state: 'settled', receipt };
  } catch {
    return { state: 'unknown' };
  }
}

/** Writes the original permanent pairing receipt in the native Audit transaction. */
export function writePairingAuditReceipt(
  db: CoreDb,
  intent: PairingAuditIntent,
  createdAt: string
): PairingAuditReceipt {
  assertControlProductWriter(db.sqlite);
  const receipt = retainedPairingReceiptSchema.parse(
    storageReceipt(intent, {
      disposition: 'applied',
      result: { eventId: intent.target.eventId },
    })
  );
  insertKernelRequest(db, intent, receipt.result.eventId, receipt, createdAt);
  return receipt;
}

const retainedChannelReceiptSchema = z.strictObject({
  intent: ChannelInboundEnvelopeSchema,
  disposition: z.literal('applied'),
  result: ChannelInboundOutcomeSchema,
  receiptDigest: PolicyDigestV1Schema,
});
const retainedChannelRequestSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('reserved'), envelope: ChannelInboundEnvelopeSchema }),
  z.strictObject({ state: z.literal('origin-bound'), origin: ChannelInboundOriginSchema }),
  z.strictObject({
    state: z.literal('settled'),
    origin: ChannelInboundOriginSchema.nullable(),
    receipt: retainedChannelReceiptSchema,
  }),
]);
type RetainedChannelRequest = z.infer<typeof retainedChannelRequestSchema>;

export function channelRequestEnvelope(state: RetainedChannelRequest): ChannelInboundEnvelope {
  if (state.state === 'reserved') return state.envelope;
  if (state.state === 'origin-bound') return state.origin.envelope;
  return state.receipt.intent;
}

/** Validates the permanent occurrence, version, stage and complete receipt before disclosure. */
export function inspectChannelInboundReceipt(
  db: CoreDb,
  key: ChannelInboundKey,
  completeHistory: boolean
): RetainedChannelRequest | { state: 'absent' } | { state: 'unknown' } {
  const parsed = ChannelInboundKeySchema.safeParse({
    deploymentId: key.deploymentId,
    sourceOwner: key.sourceOwner,
    verb: key.verb,
    occurrenceKey: key.occurrenceKey,
  });
  if (!parsed.success) return { state: 'unknown' };
  const requestId = storageRequestId(parsed.data);
  const row = readKernelRequestRow(db, requestId);
  if (!row) return { state: completeHistory ? 'absent' : 'unknown' };
  try {
    const state = readRetainedV1(row, () =>
      retainedChannelRequestSchema.parse(JSON.parse(row.responseJson ?? 'null'))
    );
    const envelope = channelRequestEnvelope(state);
    if (
      !matchesKernelRequestRow(row, envelope, requestId) ||
      envelope.requestId !== storageRequestId(envelope) ||
      envelope.requestId !== requestId
    )
      return { state: 'unknown' };
    if (state.state === 'settled') {
      if (
        (state.receipt.result.kind === 'handled') !== (state.origin === null) ||
        (state.origin &&
          canonicalIdentifierName(state.origin.envelope) !== canonicalIdentifierName(envelope)) ||
        state.receipt.receiptDigest !==
          storageReceipt(envelope, {
            disposition: 'applied',
            result: state.receipt.result,
          }).receiptDigest
      )
        return { state: 'unknown' };
    }
    return state;
  } catch {
    return { state: 'unknown' };
  }
}

/** Allocates one permanent reservation for the first authenticated occurrence. */
export function insertChannelInboundReservation(
  db: CoreDb,
  envelope: ChannelInboundEnvelope,
  createdAt: string
): void {
  insertKernelRequest(
    db,
    envelope,
    envelope.requestId,
    {
      state: 'reserved',
      envelope,
    },
    createdAt
  );
}

/** The saved phase and exact original payload guard all later stage transitions. */
export function replaceChannelInboundStage(
  db: CoreDb,
  original: RetainedChannelRequest,
  next: RetainedChannelRequest
): void {
  assertControlProductWriter(db.sqlite);
  const envelope = channelRequestEnvelope(original);
  const changed = db.sqlite
    .prepare(`UPDATE idempotency_requests
    SET response_json = ?
    WHERE request_key = ? AND response_kind = 'storage-receipt' AND response_json = ?`)
    .run(canonicalIdentifierName(next), envelope.requestId, canonicalIdentifierName(original));
  if (changed.changes !== 1) throw new Error('Channel occurrence lost its original stage.');
}

/** Commits the outcome at the original permanent key and preserves its bound origin. */
export function writeChannelInboundSettlement(
  db: CoreDb,
  original: Extract<RetainedChannelRequest, { state: 'reserved' | 'origin-bound' }>,
  outcome: Extract<ChannelInboundReceipt, { disposition: 'applied' }>['result']
): ChannelInboundReceipt {
  const envelope = channelRequestEnvelope(original);
  const receipt = storageReceipt(envelope, { disposition: 'applied', result: outcome });
  replaceChannelInboundStage(db, original, {
    state: 'settled',
    origin: original.state === 'origin-bound' ? original.origin : null,
    receipt,
  });
  return receipt;
}

const serverWorkReceiptCarriage = z.strictObject({
  intent: ServerWorkKernelIntentSchema,
  receiptDigest: PolicyDigestV1Schema,
});
const retainedServerWorkReceiptSchema = z.discriminatedUnion('disposition', [
  serverWorkReceiptCarriage.extend({
    disposition: z.literal('applied'),
    result: z.strictObject({ decisionRef: AuditEventIdSchema }),
  }),
  serverWorkReceiptCarriage.extend({
    disposition: z.literal('refused'),
    reason: ServerWorkKernelRefusalSchema,
  }),
]);

export function serverWorkDecisionEventId(requestId: string): string {
  return deriveEntityId('aud', [requestId, 'server-work-decision/v1']);
}

export function serverWorkAuditResource(intent: ServerWorkIntent): string {
  const { target } = intent;
  if ('callId' in target) return `call:${target.callId}`;
  if ('turnId' in target) return `turn:${target.turnId}`;
  return `thread:${target.threadId}`;
}

/** Reads the original complete kernel decision and its covering Audit. */
export function inspectServerWorkReceipt<Intent extends ServerWorkIntent>(
  db: CoreDb,
  input: Intent,
  completeHistory: boolean
): StorageReceiptLookup<ServerWorkReceipt<Intent>> {
  const parsed = ServerWorkKernelIntentSchema.safeParse(input);
  if (!parsed.success || input.requestId !== storageRequestId(input)) return { state: 'conflict' };
  const row = readKernelRequestRow(db, input.requestId);
  if (!row) return { state: completeHistory ? 'absent' : 'unknown' };
  try {
    const receipt = readRetainedV1(row, () =>
      retainedServerWorkReceiptSchema.parse(JSON.parse(row.responseJson ?? 'null'))
    );
    const eventId = serverWorkDecisionEventId(receipt.intent.requestId);
    const { intent, receiptDigest, ...outcome } = receipt;
    if (
      !matchesKernelRequestRow(row, intent, eventId) ||
      receiptDigest !== storageReceipt(intent, outcome).receiptDigest ||
      (receipt.disposition === 'applied' && receipt.result.decisionRef !== eventId)
    )
      return { state: 'unknown' };
    if (canonicalIdentifierName(intent) !== canonicalIdentifierName(parsed.data))
      return { state: 'conflict' };
    const eventRow = db.sqlite
      .prepare('SELECT * FROM audit_events WHERE audit_event_id=?')
      .get(eventId);
    if (!eventRow) return { state: 'unknown' };
    const event = auditEventFromRow(eventRow);
    if (
      event.workspaceId !== null ||
      event.requestId !== intent.requestId ||
      event.action !== `server-work.${intent.verb}` ||
      event.createdAt !== row.createdAt ||
      event.resource !== serverWorkAuditResource(intent) ||
      canonicalIdentifierName(event.actor) !== canonicalIdentifierName(intent.target.actor) ||
      event.outcome !== (receipt.disposition === 'applied' ? 'succeeded' : 'denied') ||
      event.errorCode !==
        (receipt.disposition === 'applied' ? null : `server_work_${receipt.reason}`)
    )
      return { state: 'unknown' };
    return { state: 'settled', receipt: receipt as ServerWorkReceipt<Intent> };
  } catch {
    return { state: 'unknown' };
  }
}

export function writeServerWorkReceipt<Intent extends ServerWorkIntent>(
  db: CoreDb,
  receipt: ServerWorkReceipt<Intent>,
  createdAt: string
): void {
  const original = retainedServerWorkReceiptSchema.parse(receipt);
  insertKernelRequest(
    db,
    original.intent,
    serverWorkDecisionEventId(original.intent.requestId),
    original,
    createdAt
  );
}

/** One row serializer on an actual scoped connection; command entry points retain authority, transaction and maintenance ownership. */
export function writeCommandRequestRecordInDb(
  db: CommandRequestDb,
  record: CommandRequestRecord
): void {
  const scope = parseStoredCommandScope(record.scope);
  const response = normalizeCommandRequestResponse(record.command, record.response);
  const previous = db.sqlite
    .prepare(`${commandRequestSelect(db)} WHERE request_key = ?`)
    .get(record.key) as CommandRequestRow | undefined;
  const previousResponseKind: string | undefined = previous?.responseKind;
  if (previousResponseKind === 'storage-receipt') throw new ControlProductPreconditionError();
  if (previous && db.scope !== 'app') readRetainedV1(previous, () => undefined);
  const values = commandRequestValues(record);
  if (
    previous?.responseJson &&
    previous.command === record.command &&
    previous.inputHash === record.inputHash &&
    previous.scopeJson === JSON.stringify(scope) &&
    previous.responseKind === response.kind &&
    previous.responseId === response.id
  ) {
    const retained =
      db.scope === 'app' ? decodeCommandRequestPayloadV1(previous) : mapCommandRequestRow(previous);
    if (JSON.stringify(retained.response) === JSON.stringify(response))
      values.response_json = previous.responseJson;
    else if (previous.preparationOpen) throw new ControlProductPreconditionError();
  } else if (previous?.preparationOpen) throw new ControlProductPreconditionError();
  const columns = Object.keys(values).filter(
    (column) => db.scope !== 'app' || column !== 'schema_version'
  ) as (keyof typeof values)[];
  db.sqlite
    .prepare(
      `INSERT OR REPLACE INTO idempotency_requests (${columns.join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})`
    )
    .run(...columns.map((column) => values[column]));
}

/**
 * Gets one active command idempotency request from its owning scoped database.
 *
 * Native product lookups do not prune; unrelated Main-owned families retain their existing expiry maintenance.
 *
 * @param dataRoot Data root that owns the databases.
 * @param scope Exact Core, User, or Workspace request owner.
 * @param key Stable command request key.
 * @param referenceTime Current ISO timestamp used for expiry.
 * @returns Stored active request, or null.
 * @throws Error when the scope has no exact Core, User, or Workspace owner.
 */
export function getCommandRequestRecord(
  dataRoot: string,
  scope: CommandRequestScope,
  key: string,
  referenceTime: string
): CommandRequestRecord | null {
  const owner = commandRequestOwner(scope);

  if (owner.scope === 'workspace' && !workspaceRecordExists(dataRoot, owner.workspaceId)) {
    return null;
  }
  if (owner.scope === 'app' && !workspaceRecordExists(dataRoot, owner.workspaceId)) {
    return null;
  }

  const path =
    owner.scope === 'core'
      ? coreDbPath(dataRoot)
      : owner.scope === 'user'
        ? userDbPath(dataRoot, owner.userId)
        : owner.scope === 'app'
          ? lightAppDbPath(dataRoot, owner.workspaceId, owner.appId)
          : workspaceDbPath(dataRoot, owner.workspaceId);

  if (!existsSync(path)) {
    return null;
  }

  if (owner.scope === 'workspace') assertScopeAdmitted(dataRoot, 'workspace', owner.workspaceId);
  if (owner.scope === 'workspace' && hasActiveWorkspaceMainReadHandle(path)) {
    const shared = getWorkspaceProductReadHandle(path, {
      kind: 'workspace',
      workspaceId: owner.workspaceId,
    });
    return getCommandRequestRecordFromDb(
      bindWorkspaceSqlite(shared.sqlite, dataRoot, owner.workspaceId),
      key,
      referenceTime
    );
  }
  // Every Core/Workspace/User observation uses the existing read-only owner, never a Main migration or pruning writer.
  const reader =
    owner.scope === 'core' || owner.scope === 'workspace'
      ? openControlStoreProductReadHandle(
          path,
          owner.scope === 'core'
            ? { kind: 'server' }
            : { kind: 'workspace', workspaceId: owner.workspaceId }
        )
      : undefined;
  const db =
    owner.scope === 'app'
      ? openExistingAppDb(dataRoot, owner.workspaceId, owner.appId)
      : owner.scope === 'user'
        ? openUserReadDb(dataRoot, owner.userId)
        : owner.scope === 'workspace'
          ? bindWorkspaceSqlite(reader!.sqlite, dataRoot, owner.workspaceId)
          : bindCoreSqlite(reader!.sqlite, dataRoot);

  try {
    return getCommandRequestRecordFromDb(db, key, referenceTime);
  } finally {
    if (reader) reader.close();
    else db.sqlite.close();
  }
}

/**
 * Reads whether the published Workspace has native canonical metadata, without a file-authority fallback or migration.
 *
 * @param dataRoot Data root that owns the Workspace.
 * @param workspaceId Workspace identity to inspect.
 * @returns Whether the current canonical record exists.
 */
function workspaceRecordExists(dataRoot: string, workspaceId: string): boolean {
  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const retiredPath = join(workspaceRoot, 'workspace.json');
  if (existsSync(retiredPath)) {
    throw new Error(`Unsupported canonical workspace file workspace.json: ${workspaceId}.`);
  }
  const path = workspaceDbPath(dataRoot, workspaceId);
  if (!existsSync(path)) return false;
  if (hasActiveWorkspaceMainReadHandle(path)) {
    return (
      getWorkspaceProductReadHandle(path, { kind: 'workspace', workspaceId }).get(
        'workspace',
        workspaceId
      ) !== undefined
    );
  }
  const reader = openControlStoreProductReadHandle(path, { kind: 'workspace', workspaceId });
  try {
    return reader.get('workspace', workspaceId) !== undefined;
  } finally {
    reader.close();
  }
}

/**
 * Reads one active command request through an already open scoped database.
 *
 * @param db Open database that owns the request scope.
 * @param key Stable command request key.
 * @param referenceTime Current ISO timestamp used for expiry.
 * @returns Stored active request, or null.
 */
export function getCommandRequestRecordFromDb(
  db: CommandRequestDb,
  key: string,
  referenceTime: string
): CommandRequestRecord | null {
  const row = db.sqlite
    .prepare(
      `${commandRequestSelect(db)} WHERE request_key = ? AND response_kind <> 'storage-receipt'`
    )
    .get(key) as CommandRequestRow | undefined;

  if (!row) {
    return null;
  }

  const record =
    db.scope === 'app' ? decodeCommandRequestPayloadV1(row) : mapCommandRequestRow(row);
  assertCommandRequestDbOwner(db, record.scope);
  if (!row.preparationOpen && record.expiresAt !== null && record.expiresAt <= referenceTime) {
    if (db.scope === 'app') {
      throw new KernelCommandError(
        'recovery_required',
        'The original request requires recovery and cannot be replayed.'
      );
    }
    return null;
  }
  return record;
}

/** Reads retained receipts on the caller's scoped connection without migration, pruning, or another write connection. */
export function readCommandRequestRecordsFromSqlite(
  sqlite: Database.Database
): CommandRequestRecord[] {
  // Ordinary callers retain the original single-selection cut on their supplied connection.
  return sqlite
    .transaction(() => {
      const records: CommandRequestRecord[] = [];
      for (const page of readCommandRequestRecordPagesFromSqlite(sqlite)) records.push(...page);
      return records;
    })
    .deferred();
}

/** Exact request-qualified receipts retain the original decoder, expiry and winner validation. */
export function readPendingCommandRequestRecords(
  sqlite: Database.Database,
  requestId: string
): CommandRequestRecord[] {
  return (
    sqlite
      .prepare(`${COMMAND_REQUEST_SELECT} WHERE coalesce(
    json_extract(scope_json,'$.approvalRequestId'),json_extract(scope_json,'$.userInputRequestId'),
    json_extract(scope_json,'$.pendingRequestId'))=?`)
      .all(requestId) as CommandRequestRow[]
  ).map(mapCommandRequestRow);
}

/** Decodes the complete original scoped receipt census in released native pages, without pruning. */
export function* readCommandRequestRecordPagesFromSqlite(
  sqlite: Database.Database
): Generator<readonly CommandRequestRecord[], void, void> {
  let afterKey: string | undefined;
  for (;;) {
    const rows = sqlite
      .prepare(
        `${COMMAND_REQUEST_SELECT} WHERE response_kind <> 'storage-receipt'${afterKey === undefined ? '' : ' AND request_key > ?'} ORDER BY request_key ASC LIMIT 128`
      )
      .all(...(afterKey === undefined ? [] : [afterKey])) as CommandRequestRow[];
    if (rows.length === 0) return;
    yield rows.map(mapCommandRequestRow);
    if (rows.length < 128) return;
    afterKey = rows.at(-1)!.key;
  }
}

/** Read-only inventory of command receipts, including expired rows. */
export type DurableCommandRequestRead =
  | { readonly records: readonly CommandRequestRecord[]; readonly status: 'readable' }
  | { readonly status: 'unreadable' };

/**
 * Reads every existing command receipt without pruning, migrating, or creating a database.
 *
 * Expired rows remain visible so cleanup cannot treat a pruned receipt as absent provenance.
 *
 * @param dataRoot Data root whose existing Core, User, and Workspace databases should be read.
 * @returns Receipt rows, or `unreadable` when a database or row cannot be read.
 */
export function readDurableCommandRequestRecords(dataRoot: string): DurableCommandRequestRead {
  try {
    const records: CommandRequestRecord[] = [];
    for (const { path, owner } of existingCommandRequestDatabases(dataRoot)) {
      const sqlite =
        owner.scope === 'user'
          ? openUserReadDb(dataRoot, owner.userId).sqlite
          : openControlStoreProductReadHandle(
              path,
              owner.scope === 'workspace'
                ? { kind: 'workspace', workspaceId: owner.workspaceId }
                : { kind: 'server' }
            ).sqlite;
      try {
        const table = sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get('idempotency_requests') as { name: string } | undefined;
        if (!table) {
          return { status: 'unreadable' };
        }
        const rows = sqlite
          .prepare(
            `${COMMAND_REQUEST_SELECT} WHERE response_kind <> 'storage-receipt' ORDER BY created_at ASC, request_key ASC`
          )
          .all() as CommandRequestRow[];
        for (const row of rows) {
          records.push(mapCommandRequestRow(row));
        }
      } finally {
        sqlite.close();
      }
    }
    records.sort(
      (left, right) =>
        compareCodeUnits(left.createdAt, right.createdAt) || compareCodeUnits(left.key, right.key)
    );
    return { records, status: 'readable' };
  } catch {
    return { status: 'unreadable' };
  }
}

/** Existing receipt file paired with its directory-owned scope; never retained or an admission grant. */
type ExistingCommandRequestDatabase = {
  readonly path: string;
  readonly owner: Exclude<CommandRequestOwner, { readonly scope: 'app' }>;
};

/**
 * Lists existing command receipt files with their physical scopes.
 *
 * @param dataRoot Data root to inspect.
 * @returns Existing Core, User, and Workspace database paths and scope identities.
 * @throws Error when a scanned directory contains a symbolic link.
 */
function existingCommandRequestDatabases(dataRoot: string): ExistingCommandRequestDatabase[] {
  const paths: ExistingCommandRequestDatabase[] = [];
  const corePath = coreDbPath(dataRoot);
  if (existsSync(corePath)) {
    paths.push({ path: corePath, owner: { scope: 'core' } });
  }
  const usersRoot = resolveDataRootPath(dataRoot, 'users');
  if (existsSync(usersRoot)) {
    for (const entry of readdirSync(usersRoot, { withFileTypes: true }).sort((left, right) =>
      compareCodeUnits(left.name, right.name)
    )) {
      if (entry.isSymbolicLink()) {
        throw new Error('Command receipt user directory is symbolic.');
      }
      if (!entry.isDirectory()) continue;
      const path = userDbPath(dataRoot, entry.name);
      if (existsSync(path)) paths.push({ path, owner: { scope: 'user', userId: entry.name } });
    }
  }
  const workspacesRoot = resolveDataRootPath(dataRoot, 'workspaces');
  if (existsSync(workspacesRoot)) {
    for (const entry of readdirSync(workspacesRoot, { withFileTypes: true }).sort((left, right) =>
      compareCodeUnits(left.name, right.name)
    )) {
      if (entry.isSymbolicLink()) {
        throw new Error('Command receipt workspace directory is symbolic.');
      }
      if (!entry.isDirectory() || entry.name === '.staging') continue;
      const path = workspaceDbPath(dataRoot, entry.name);
      if (existsSync(path))
        paths.push({ path, owner: { scope: 'workspace', workspaceId: entry.name } });
    }
  }
  return paths;
}

/**
 * Lists active User- and Workspace-owned command requests in deterministic order.
 *
 * @param dataRoot Data root that owns the databases.
 * @param referenceTime Current ISO timestamp used for expiry.
 * @param workspaceId Optional exact Workspace owner, excluding all other database opens.
 * @returns Active command request records.
 */
export function listCommandRequestRecords(
  dataRoot: string,
  referenceTime: string,
  workspaceId?: string
): CommandRequestRecord[] {
  if (workspaceId !== undefined) assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  const owners: CommandRequestOwner[] =
    workspaceId === undefined
      ? []
      : [{ scope: 'workspace', workspaceId: WorkspaceIdSchema.parse(workspaceId) }];
  const usersRoot = resolveDataRootPath(dataRoot, 'users');
  const workspacesRoot = resolveDataRootPath(dataRoot, 'workspaces');

  if (workspaceId === undefined && existsSync(usersRoot)) {
    for (const entry of readdirSync(usersRoot, { withFileTypes: true }).sort((left, right) =>
      compareCodeUnits(left.name, right.name)
    )) {
      if (entry.isDirectory() && existsSync(userDbPath(dataRoot, entry.name))) {
        owners.push({ scope: 'user', userId: entry.name });
      }
    }
  }

  if (workspaceId === undefined && existsSync(workspacesRoot)) {
    for (const entry of readdirSync(workspacesRoot, { withFileTypes: true }).sort((left, right) =>
      compareCodeUnits(left.name, right.name)
    )) {
      if (
        entry.isDirectory() &&
        entry.name !== '.staging' &&
        existsSync(workspaceDbPath(dataRoot, entry.name))
      ) {
        owners.push({ scope: 'workspace', workspaceId: entry.name });
      }
    }
  }

  const records = owners.flatMap((owner) => {
    if (owner.scope === 'workspace') assertScopeAdmitted(dataRoot, 'workspace', owner.workspaceId);
    if (owner.scope === 'user') assertScopeAdmitted(dataRoot, 'user', owner.userId);
    const reader =
      owner.scope === 'core' || owner.scope === 'workspace'
        ? openControlStoreProductReadHandle(
            owner.scope === 'core'
              ? coreDbPath(dataRoot)
              : workspaceDbPath(dataRoot, owner.workspaceId),
            owner.scope === 'core'
              ? { kind: 'server' }
              : { kind: 'workspace', workspaceId: owner.workspaceId }
          )
        : undefined;
    const db =
      owner.scope === 'user'
        ? openUserReadDb(dataRoot, owner.userId)
        : owner.scope === 'app'
          ? openExistingAppDb(dataRoot, owner.workspaceId, owner.appId)
          : owner.scope === 'workspace'
            ? bindWorkspaceSqlite(reader!.sqlite, dataRoot, owner.workspaceId)
            : bindCoreSqlite(reader!.sqlite, dataRoot);

    try {
      return (
        db.sqlite
          .prepare(
            `${commandRequestSelect(db)} WHERE response_kind <> 'storage-receipt' ORDER BY created_at ASC, request_key ASC`
          )
          .all() as CommandRequestRow[]
      ).flatMap((row) => {
        const record = mapCommandRequestRow(row);
        assertCommandRequestDbOwner(db, record.scope);
        return row.preparationOpen || record.expiresAt === null || record.expiresAt > referenceTime
          ? [record]
          : [];
      });
    } finally {
      if (reader) reader.close();
      else db.sqlite.close();
    }
  });

  return records.sort(
    (left, right) =>
      compareCodeUnits(left.createdAt, right.createdAt) || compareCodeUnits(left.key, right.key)
  );
}

/**
 * Verifies that one open database matches a command request's authoritative scope.
 *
 * @param db Open Core, User, or Workspace database.
 * @param scope Command request scope stored in or destined for that database.
 * @throws Error when the request scope selects a different durable owner.
 */
export function assertCommandRequestDbOwner(
  db: CommandRequestDb,
  scope: CommandRequestScope
): void {
  const owner = commandRequestOwner(scope);

  if (db.scope === 'core' && owner.scope === 'core') {
    return;
  }
  if (db.scope === 'user' && owner.scope === 'user' && owner.userId === db.userId) {
    return;
  }
  if (
    db.scope === 'workspace' &&
    owner.scope === 'workspace' &&
    owner.workspaceId === db.workspaceId
  ) {
    return;
  }
  if (
    db.scope === 'app' &&
    owner.scope === 'app' &&
    owner.workspaceId === db.workspaceId &&
    owner.appId === db.appId
  ) {
    return;
  }

  throw new Error('Command request scope does not match its owning database.');
}

/**
 * Maps one raw SQLite row to the public command request record.
 *
 * @param row Raw SQLite row.
 * @returns Command request record.
 */
export function mapCommandRequestRow(row: CommandRequestRow): CommandRequestRecord {
  return readRetainedV1(row, () => decodeCommandRequestPayloadV1(row));
}

/** Decodes the fixed receipt payload after its SQL row or native App format has been admitted. */
function decodeCommandRequestPayloadV1(row: CommandRequestRow): CommandRequestRecord {
  const scope = parseCommandScope(row.command, JSON.parse(row.scopeJson));
  if (row.expiresAt === null) {
    throw new Error('An ordinary command receipt has no expiry.');
  }
  return {
    key: row.key,
    command: row.command,
    requestId: row.requestId,
    scope,
    inputHash: row.inputHash,
    response: normalizeCommandRequestResponse(row.command, {
      kind: row.responseKind,
      id: row.responseId,
      ...(row.responseJson === null
        ? {}
        : readCommandResponseMetadata(row.command, row.responseJson)),
    }),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

const COMMAND_REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Builds a stable string key for one command idempotency scope.
 *
 * @param scope Non-secret command scope ids.
 * @returns Stable scope key.
 */
function commandRequestScopeKey(scope: CommandRequestScope): string {
  return Object.entries(scope)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

/**
 * Builds the internal map key for one command idempotency record.
 *
 * @param command Stable command name.
 * @param requestId Caller-provided idempotency id.
 * @param scope Non-secret command scope ids.
 * @returns Internal command request key.
 */
export function commandRequestKey(
  command: CommandRequestName,
  requestId: string,
  scope: CommandRequestScope
): string {
  return `${command}|${requestId}|${commandRequestScopeKey(scope)}`;
}

/**
 * Computes the default expiry timestamp for an idempotency record.
 *
 * @param createdAt Record creation timestamp.
 * @returns Expiry timestamp after the retention window.
 */
export function commandRequestExpiresAt(createdAt: string): string {
  return new Date(new Date(createdAt).getTime() + COMMAND_REQUEST_RETENTION_MS).toISOString();
}

/** Prepares one original Workspace receipt for its complete native tuple. */
export function prepareControlCommandRequestStatement(
  workspaceId: string,
  record: CommandRequestRecord
): Extract<ControlSqlStatement, { mode: 'run' }> {
  WorkspaceIdSchema.parse(workspaceId);
  const owner = commandRequestOwner(parseStoredCommandScope(record.scope));
  if (owner.scope !== 'workspace' || owner.workspaceId !== workspaceId)
    throw new Error('Native command receipt requires its exact Workspace owner.');
  const values = commandRequestValues(record);
  const columns = Object.keys(values);
  return {
    mode: 'run',
    sql: `INSERT INTO idempotency_requests (${columns.join(', ')})
          VALUES (${columns.map(() => '?').join(', ')})`,
    parameters: Object.values(values),
    expectChanges: 1,
  };
}

/** The native database owner prunes ordinary expired commands; permanent event joins and other physical owners remain untouched. */
export function pruneControlAdmissionReceipts(
  sqlite: Database.Database,
  owner: ControlProductOwner | { readonly kind: 'user'; readonly userId: string },
  referenceTime: string
): void {
  assertControlProductWriter(sqlite);
  z.string().datetime().parse(referenceTime);
  if (owner.kind === 'user') {
    sqlite
      .prepare(
        `DELETE FROM idempotency_requests WHERE schema_version=1 AND command_name!='core-write.receipt' AND expires_at IS NOT NULL AND expires_at<=? AND json_extract(scope_json,'$.userId')=? AND json_extract(scope_json,'$.coreId') IS NULL AND json_extract(scope_json,'$.workspaceId') IS NULL AND json_extract(scope_json,'$.appId') IS NULL`
      )
      .run(referenceTime, owner.userId);
    pruneSettledDecidingReceiptsInTx(sqlite, {
      ownerKind: 'user-idempotency-requests',
      nowIso: referenceTime,
      maxDeleteRows: 10_000,
    });
    return;
  }
  const scope =
    owner.kind === 'server'
      ? "json_extract(scope_json,'$.coreId')='server' AND json_extract(scope_json,'$.workspaceId') IS NULL"
      : `json_extract(scope_json,'$.workspaceId')=? AND json_extract(scope_json,'$.coreId') IS NULL AND NOT ${OPEN_PREPARATION}`;
  sqlite
    .prepare(
      `DELETE FROM idempotency_requests WHERE schema_version=1 AND command_name!='core-write.receipt' AND expires_at IS NOT NULL AND expires_at<=? AND ${scope} AND json_extract(scope_json,'$.userId') IS NULL AND json_extract(scope_json,'$.appId') IS NULL`
    )
    .run(referenceTime, ...(owner.kind === 'workspace' ? [owner.workspaceId] : []));
  pruneSettledDecidingReceiptsInTx(sqlite, {
    ownerKind:
      owner.kind === 'server' ? 'core-idempotency-requests' : 'workspace-idempotency-requests',
    nowIso: referenceTime,
    maxDeleteRows: 10_000,
  });
}

/** Inserts the deciding native admission receipt after its product tuple has been verified. */
export function insertNativeAdmissionReceipt(
  sqlite: Database.Database,
  receipt: {
    key: string;
    command: CommandRequestName;
    requestId: string;
    scope: CommandRequestScope;
    inputHash: string;
    createdAt: string;
    expiresAt: string | null;
  },
  response: CommandRequestResponse
): void {
  assertControlProductWriter(sqlite);
  sqlite
    .prepare(
      'INSERT INTO idempotency_requests (schema_version,request_key,command_name,request_id,scope_json,input_hash,response_kind,response_id,response_json,created_at,expires_at) VALUES (1,?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      receipt.key,
      receipt.command,
      receipt.requestId,
      JSON.stringify(receipt.scope),
      receipt.inputHash,
      response.kind,
      response.id,
      response.conversationMetadata === undefined
        ? null
        : JSON.stringify(response.conversationMetadata),
      receipt.createdAt,
      receipt.expiresAt
    );
}

/** Raw row shape stored in `idempotency_requests` for workspace-membership & admission owners. */
export interface StoredIdempotencyReceiptRow {
  readonly request_key: string;
  readonly command_name: string;
  readonly request_id: string;
  readonly scope_json: string;
  readonly input_hash: string;
  readonly response_kind: string;
  readonly response_id: string | null;
  readonly response_json: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

/** Reads one raw `idempotency_requests` row formatted for `mapCommandRequestRow`. */
export function readRawCommandRequestRowByKey(
  sqlite: Database.Database,
  requestKey: string
): Parameters<typeof mapCommandRequestRow>[0] | undefined {
  return sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion,request_key AS key,command_name AS command,request_id AS requestId,scope_json AS scopeJson,input_hash AS inputHash,response_kind AS responseKind,response_id AS responseId,response_json AS responseJson,created_at AS createdAt,expires_at AS expiresAt FROM idempotency_requests WHERE request_key=?'
    )
    .get(requestKey) as Parameters<typeof mapCommandRequestRow>[0] | undefined;
}

/** Checks whether an unexpired `idempotency_requests` row exists for `requestKey` at `referenceTime`. */
export function hasActiveCommandRequestRow(
  sqlite: Database.Database,
  requestKey: string,
  referenceTime: string
): boolean {
  return Boolean(
    sqlite
      .prepare('SELECT 1 FROM idempotency_requests WHERE request_key=? AND expires_at>?')
      .get(requestKey, referenceTime)
  );
}

/** Checks whether a permanent `storage-receipt` row exists for `requestKey`. */
export function hasStorageReceiptByKey(sqlite: Database.Database, requestKey: string): boolean {
  return Boolean(
    sqlite
      .prepare(
        "SELECT 1 FROM idempotency_requests WHERE request_key = ? AND response_kind = 'storage-receipt'"
      )
      .get(requestKey)
  );
}

/** Reads `input_hash` and `response_json` for a `storage-receipt` row by `requestKey`. */
export function readStorageReceiptByKey(
  sqlite: Database.Database,
  requestKey: string
): { readonly inputHash: string; readonly result: string } | undefined {
  return sqlite
    .prepare(
      'SELECT input_hash AS inputHash, response_json AS result FROM idempotency_requests WHERE request_key = ? AND response_kind = ?'
    )
    .get(requestKey, 'storage-receipt') as
    | { readonly inputHash: string; readonly result: string }
    | undefined;
}

/** Reads all `workspace.lifecycle-delete` receipt payloads matching `workspaceId` and `inputHash`. */
export function readWorkspaceDeleteStorageReceipts(
  sqlite: Database.Database,
  workspaceId: string,
  inputHash: string
): readonly string[] {
  return sqlite
    .prepare(
      "SELECT response_json FROM idempotency_requests WHERE command_name = 'workspace.lifecycle-delete' AND response_id = ? AND input_hash = ?"
    )
    .pluck()
    .all(workspaceId, inputHash) as string[];
}

/** Builds the SQL statement to verify or delete a restore-inventory receipt in a Core write batch. */
export function buildSettleRestoreInventoryReceiptStatement(input: {
  readonly requestKey: string;
  readonly inputHash: string;
  readonly requestId: string;
  readonly keepForRetirement: boolean;
}) {
  const predicate = `FROM idempotency_requests WHERE request_key = ? AND input_hash = ?
    AND json_extract(response_json, '$.requestId') = ?`;
  const parameters = [input.requestKey, input.inputHash, input.requestId];
  return input.keepForRetirement
    ? {
        mode: 'get' as const,
        sql: `SELECT 1 ${predicate}`,
        parameters,
        expectRow: 'present' as const,
      }
    : { mode: 'run' as const, sql: `DELETE ${predicate}`, parameters, expectChanges: 1 };
}

/** Builds the SQL statement listing non-restoring/non-deleted workspaces that still have a restore inventory receipt. */
export function buildPendingRestoreInventoryWorkspacesStatement(restoreInventoryCommand: string) {
  return {
    mode: 'get' as const,
    sql: `SELECT json_group_array(workspace_id) AS ids FROM workspace_registry
      WHERE lifecycle_state NOT IN ('restoring', 'deleted') AND EXISTS (
        SELECT 1 FROM idempotency_requests WHERE request_key = json_array(?, workspace_id, workspace_id))`,
    parameters: [restoreInventoryCommand],
  };
}

/** Builds the SQL statement updating a restore-inventory receipt's candidate payload. */
export function buildUpdateRestoreInventoryCandidateStatement(input: {
  readonly responseJson: string;
  readonly requestKey: string;
  readonly inputHash: string;
  readonly requestId: string;
}) {
  return {
    mode: 'run' as const,
    sql: `UPDATE idempotency_requests SET response_json = ?
      WHERE request_key = ? AND input_hash = ? AND json_extract(response_json, '$.requestId') = ?
        AND json_extract(response_json, '$.candidate') IS NULL`,
    parameters: [input.responseJson, input.requestKey, input.inputHash, input.requestId],
    expectChanges: 1,
  };
}

/** Builds the SQL statement inserting a workspace-lifecycle `storage-receipt` row. */
export function buildInsertWorkspaceStorageReceiptStatement(input: {
  readonly requestKey: string;
  readonly command: string;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseId: string;
  readonly responseJson: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}) {
  return {
    mode: 'run' as const,
    sql: `INSERT INTO idempotency_requests
            (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 'storage-receipt', ?, ?, ?, ?)`,
    parameters: [
      input.requestKey,
      input.command,
      input.requestId,
      input.scopeJson,
      input.inputHash,
      input.responseId,
      input.responseJson,
      input.createdAt,
      input.expiresAt,
    ],
    expectChanges: 1,
  };
}

/** Drizzle SQL predicate verifying no restore-inventory receipt exists for `requestKey`. */
export function notExistsIdempotencyReceiptSql(requestKey: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM idempotency_requests WHERE request_key = ${requestKey})`;
}

/** Inserts a `storage-receipt` row directly inside an active native recovery transaction. */
export function insertWorkspaceStorageReceiptRow(
  sqlite: Database.Database,
  input: {
    readonly requestKey: string;
    readonly command: string;
    readonly requestId: string;
    readonly scopeJson: string;
    readonly inputHash: string;
    readonly responseId: string;
    readonly responseJson: string;
    readonly createdAt: string;
    readonly expiresAt: string | null;
  }
): void {
  sqlite
    .prepare(`INSERT INTO idempotency_requests
    (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'storage-receipt', ?, ?, ?, ?)`)
    .run(
      input.requestKey,
      input.command,
      input.requestId,
      input.scopeJson,
      input.inputHash,
      input.responseId,
      input.responseJson,
      input.createdAt,
      input.expiresAt
    );
}

/** Reads one raw Workspace-owned receipt row by `request_key`. */
export function readRawIdempotencyReceiptRow(
  sqlite: Database.Database,
  key: string
): StoredIdempotencyReceiptRow | null {
  const row = sqlite
    .prepare(
      `SELECT request_key, command_name, request_id, scope_json, input_hash,
              response_kind, response_id, response_json, created_at, expires_at
       FROM idempotency_requests WHERE request_key = ?`
    )
    .get(key) as StoredIdempotencyReceiptRow | undefined;
  return row ?? null;
}

/** Inserts a raw Workspace-owned receipt row ignoring duplicate `request_key` conflicts. */
export function insertRawIdempotencyReceiptIgnoreConflict(
  sqlite: Database.Database,
  receipt: {
    readonly key: string;
    readonly command: string;
    readonly requestId: string;
    readonly scopeJson: string;
    readonly inputHash: string;
    readonly responseKind: string;
    readonly responseId: string;
    readonly responseJson?: string | null | undefined;
    readonly createdAt: string;
    readonly expiresAt: string | null;
  }
): void {
  sqlite
    .prepare(
      `INSERT INTO idempotency_requests (
        request_key, command_name, request_id, scope_json, input_hash,
        response_kind, response_id, response_json, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_key) DO NOTHING`
    )
    .run(
      receipt.key,
      receipt.command,
      receipt.requestId,
      receipt.scopeJson,
      receipt.inputHash,
      receipt.responseKind,
      receipt.responseId,
      receipt.responseJson ?? null,
      receipt.createdAt,
      receipt.expiresAt
    );
}

/** Iterates unexpired command receipts matching `commands` ordered by `request_key`. */
export function iterateUnexpiredCommandReceipts(
  source: Database.Database,
  commands: readonly string[],
  nowIso: string
): Iterable<StoredIdempotencyReceiptRow> {
  if (commands.length === 0) return [];
  const placeholders = commands.map(() => '?').join(', ');
  return source
    .prepare(
      `SELECT request_key, command_name, request_id, scope_json, input_hash,
              response_kind, response_id, response_json, created_at, expires_at
         FROM idempotency_requests WHERE command_name IN (${placeholders})
          AND expires_at > ? ORDER BY request_key`
    )
    .iterate(...commands, nowIso) as Iterable<StoredIdempotencyReceiptRow>;
}

/** Inserts one raw `idempotency_requests` row strictly (throws on conflict). */
export function insertRawIdempotencyReceiptRow(
  target: Database.Database,
  row: StoredIdempotencyReceiptRow
): void {
  target
    .prepare(
      `INSERT INTO idempotency_requests (
       request_key, command_name, request_id, scope_json, input_hash,
       response_kind, response_id, response_json, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      row.request_key,
      row.command_name,
      row.request_id,
      row.scope_json,
      row.input_hash,
      row.response_kind,
      row.response_id,
      row.response_json,
      row.created_at,
      row.expires_at
    );
}

/** Deletes all receipts matching `commands` from `sqlite`. */
export function deleteCommandReceiptsByNames(
  sqlite: Database.Database,
  commands: readonly string[]
): void {
  if (commands.length === 0) return;
  const placeholders = commands.map(() => '?').join(', ');
  sqlite
    .prepare(`DELETE FROM idempotency_requests WHERE command_name IN (${placeholders})`)
    .run(...commands);
}

/** Metadata-only lookahead bounds the unchanged canonical Pending command-receipt decoder. */
export function readNavigationPendingReceiptSizes(
  sqlite: Database.Database,
  requestId: string,
  maximumRows: number
): Array<{ bytes: number }> {
  if (!Number.isSafeInteger(maximumRows) || maximumRows < 0 || maximumRows > 64)
    throw new TypeError('Invalid navigation Pending receipt allowance.');
  return sqlite
    .prepare(`SELECT octet_length(request_key)+octet_length(command_name)+octet_length(request_id)
    +octet_length(scope_json)+octet_length(input_hash)+octet_length(response_kind)+octet_length(response_id)
    +coalesce(octet_length(response_json),0)+octet_length(created_at)+coalesce(octet_length(expires_at),0) AS bytes
    FROM idempotency_requests WHERE coalesce(json_extract(scope_json,'$.approvalRequestId'),
      json_extract(scope_json,'$.userInputRequestId'),json_extract(scope_json,'$.pendingRequestId'))=? LIMIT ?`)
    .all(requestId, maximumRows + 1) as Array<{ bytes: number }>;
}

/** Checks whether any `idempotency_requests` row references `turnId` directly or as downstream turn. */
export function hasTurnIdempotencyReceiptEffect(
  sqlite: Database.Database,
  turnId: string
): boolean {
  return Boolean(
    sqlite
      .prepare(
        `SELECT 1 FROM idempotency_requests WHERE response_id = @turn OR json_extract(response_json, '$.downstream.turnId') = @turn LIMIT 1`
      )
      .get({ turn: turnId })
  );
}

/** Reads `task.start` receipts whose `response_id` matches `turnId`. */
export function readTaskStartTurnReceipts(
  sqlite: Database.Database,
  turnId: string
): Array<{
  scopeJson: string;
  requestId: string;
  inputHash: string;
  expiresAt: string;
}> {
  return sqlite
    .prepare(
      `SELECT scope_json AS scopeJson, request_id AS requestId, input_hash AS inputHash,
        expires_at AS expiresAt
      FROM idempotency_requests
      WHERE command_name = 'task.start'
        AND response_kind = 'turn'
        AND response_id = ?`
    )
    .all(turnId) as Array<{
    scopeJson: string;
    requestId: string;
    inputHash: string;
    expiresAt: string;
  }>;
}

/** Reads `admit-turn` storage-receipt request IDs for a target `turnId`. */
export function readAdmitTurnStorageReceiptRequestIds(
  sqlite: Database.Database,
  turnId: string
): readonly string[] {
  return sqlite
    .prepare(`SELECT request_id FROM idempotency_requests
          WHERE command_name = 'admit-turn' AND response_kind = 'storage-receipt'
            AND json_extract(response_json, '$.intent.target.turnId') = ?`)
    .pluck()
    .all(turnId) as string[];
}

/** Reads `response_id` and `response_json` for all receipts with `request_id`. */
export function readReceiptResponsesByRequestId(
  sqlite: Database.Database,
  requestId: string | null
): Array<{ responseId: string; responseJson: string | null }> {
  return sqlite
    .prepare(
      'SELECT response_id AS responseId, response_json AS responseJson FROM idempotency_requests WHERE request_id = ?'
    )
    .all(requestId) as Array<{ responseId: string; responseJson: string | null }>;
}

/** Reads artifact review decision request IDs joined with their `artifact.review.decide` receipts. */
export function readArtifactReviewDecisionReceipts(
  sqlite: Database.Database,
  workspaceId: string,
  threadId: string,
  turnId: string,
  agentId: string
): Array<{ decisionRequestId: string }> {
  return sqlite
    .prepare(`SELECT review.decision_request_id AS decisionRequestId FROM artifact_reviews AS review
      JOIN idempotency_requests AS receipt ON receipt.request_id = review.decision_request_id
        AND receipt.command_name = 'artifact.review.decide' AND receipt.response_kind = 'artifact_review'
        AND receipt.response_id = review.review_id
      WHERE review.workspace_id = ? AND review.source_thread_id = ? AND review.follow_up_turn_id = ?
        AND review.source_agent_id = ?`)
    .all(workspaceId, threadId, turnId, agentId) as Array<{ decisionRequestId: string }>;
}

/** Reads `worker_environment.activate` receipt artifact IDs for `requestId` and `actorId`. */
export function readWorkerEnvironmentActivateReceiptArtifactIds(
  sqlite: Database.Database,
  requestId: string | null,
  actorId: string | null
): Array<{ artifactId: string }> {
  return sqlite
    .prepare(`SELECT response_id AS artifactId FROM idempotency_requests
        WHERE command_name = 'worker_environment.activate' AND request_id = ? AND response_kind = 'artifact'
        AND json_extract(scope_json, '$.actorId') = ?`)
    .all(requestId, actorId) as Array<{ artifactId: string }>;
}

/** Records the original Workspace deletion receipt alongside the owning Core lifecycle write. */
export function recordWorkspaceDeletionReceiptInDb(
  db: CoreDb,
  input: Extract<ControlWorkspaceDeletionInput, { stage: 'complete' }>
): string {
  const createdAt = new Date().toISOString();
  const scope = {
    coreId: 'server',
    actorId: input.actor.userId,
    targetWorkspaceId: input.workspaceId,
  };
  const key = commandRequestKey('workspace.delete', input.request.requestId, scope);
  recordControlCommandRequestRecordInDb(db, {
    key,
    command: 'workspace.delete',
    requestId: input.request.requestId,
    scope,
    inputHash: commandInputHash(input.request),
    response: { kind: 'workspace_deletion', id: input.request.requestId },
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  });
  return key;
}
