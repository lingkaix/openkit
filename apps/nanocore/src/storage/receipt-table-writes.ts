import { createHash } from 'node:crypto';
import {
  AuditEventIdSchema,
  type CoreOwnerModuleId,
  canonicalIdentifierName,
  deriveEntityId,
  PolicyDigestV1Schema,
  readRetainedV1,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  assertCommandRequestDbOwner,
  type CommandRequestDbHandle,
  type CommandRequestName,
  type CommandRequestRecord,
  type CommandRequestResponse,
  type CommandRequestRow,
  type CommandRequestScope,
  commandRequestExpiresAt,
  commandRequestKey,
  commandRequestOwner,
  commandRequestValues,
  decodeCommandRequestPayloadV1,
  mapCommandRequestRow,
  normalizeCommandRequestResponse,
  parseStoredCommandScope,
  type StoredIdempotencyReceiptRow,
} from './command-request-codecs.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
  type ControlReceiptWriters,
  type ControlWriteReceiptAction,
} from './control-product-writer.js';
import { commandInputHash } from './control-store-input.js';
import { type StorageOccurrence, storageReceipt, storageRequestId } from './storage-owner.js';

const permanentKernelScope = '{"coreId":"server"}';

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

const COMMAND_REQUEST_SELECT = APP_COMMAND_REQUEST_SELECT.replace(
  'SELECT\n',
  'SELECT\n  schema_version AS schemaVersion,\n'
);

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

function commandRequestSelect(db: CommandRequestDbHandle): string {
  if (db.scope === 'workspace') return WORKSPACE_RECEIPT_SELECT;
  return db.scope === 'app' ? APP_COMMAND_REQUEST_SELECT : COMMAND_REQUEST_SELECT;
}

type CoreDbHandle = { readonly scope: 'core'; readonly sqlite: Database.Database };
type CoreOrWorkspaceOrUserDbHandle =
  | CoreDbHandle
  | {
      readonly scope: 'workspace';
      readonly workspaceId: string;
      readonly sqlite: Database.Database;
    }
  | { readonly scope: 'user'; readonly userId: string; readonly sqlite: Database.Database };
type AppDbHandle = {
  readonly scope: 'app';
  readonly workspaceId: string;
  readonly appId: string;
  readonly sqlite: Database.Database;
};
type ProductOwnerHandle =
  | { readonly kind: 'server' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'user'; readonly userId: string };

/**
 * Stores an App command only on its actual native worker connection.
 *
 * @param db Native App database that owns the request scope.
 * @param record Complete command request record.
 */
export function recordCommandRequestRecordInDb(
  db: AppDbHandle,
  record: CommandRequestRecord
): void {
  if (db.scope !== 'app')
    throw new Error('Native admission receipts belong to the database worker.');
  assertControlProductWriter(db.sqlite);
  assertCommandRequestDbOwner(db, record.scope);
  writeCommandRequestRecordInDb(db, record);
}

/** Writes the original receipt in its complete native tuple and prunes ordinary expiry only on that physical owner. */
export function recordControlCommandRequestRecordInDb(
  db: CoreOrWorkspaceOrUserDbHandle,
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

export function insertKernelRequest(
  db: CoreDbHandle,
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

const epochInvalidationSchema = z
  .object({
    deploymentId: z.string().min(1),
    sourceOwner: z.literal('nanohost'),
    verb: z.literal('fence-vault-epoch'),
    occurrenceKey: z.string().min(1),
    requestId: z.string().min(1),
    inputDigest: z.string().min(1),
    expectedGeneration: z.string().min(1).nullable(),
    target: z.strictObject({
      runtimeTargetId: z.string().min(1),
      physicalEpoch: z.string().min(1),
      holderReceiptIds: z.array(z.string().min(1)),
    }),
  })
  .strict();

const retainedEpochReceiptSchema = z.strictObject({
  intent: epochInvalidationSchema,
  disposition: z.literal('applied'),
  result: z.strictObject({
    fencedHolderReceiptIds: z.array(z.string().min(1)),
  }),
  receiptDigest: PolicyDigestV1Schema,
});

function parseEpochFenceIntent(input: unknown) {
  const parsed = epochInvalidationSchema.safeParse(input);
  if (!parsed.success || parsed.data.expectedGeneration === null) return null;
  const candidate = parsed.data;
  const expected = {
    deploymentId: candidate.deploymentId,
    sourceOwner: 'nanohost' as const,
    verb: 'fence-vault-epoch' as const,
    occurrenceKey: canonicalIdentifierName([
      candidate.target.runtimeTargetId,
      candidate.target.physicalEpoch,
      candidate.expectedGeneration,
    ]),
  };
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

type EpochInvalidationHandle = StorageOccurrence<'nanohost', 'fence-vault-epoch'> & {
  readonly requestId: string;
  readonly inputDigest: string;
  readonly expectedGeneration: string | null;
  readonly target: {
    readonly runtimeTargetId: string;
    readonly physicalEpoch: string;
    readonly holderReceiptIds: readonly string[];
  };
};

/** Closes predecessor admission under the exact occurrence before publishing its census. */
export function insertNanoHostEpochFenceReservation(
  db: CoreDbHandle,
  input: EpochInvalidationHandle
): void {
  assertControlProductWriter(db.sqlite);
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

export function writeNanoHostEpochFenceReceipt<TIntent extends EpochInvalidationHandle>(
  db: CoreDbHandle,
  intent: TIntent
): {
  readonly intent: TIntent;
  readonly disposition: 'applied';
  readonly result: { readonly fencedHolderReceiptIds: readonly string[] };
  readonly receiptDigest: string;
} {
  const built = {
    ...storageReceipt(intent, {
      disposition: 'applied' as const,
      result: { fencedHolderReceiptIds: intent.target.holderReceiptIds },
    }),
    intent,
  };
  retainedEpochReceiptSchema.parse(built);
  assertControlProductWriter(db.sqlite);
  const changed = db.sqlite
    .prepare(`UPDATE idempotency_requests SET response_json=?
    WHERE request_key=? AND response_kind='storage-receipt' AND response_json=?`)
    .run(
      canonicalIdentifierName(built),
      intent.requestId,
      canonicalIdentifierName({ state: 'reserved', intent })
    );
  if (changed.changes !== 1) throw new Error('NanoHost Epoch fence lost its original reservation.');
  return built;
}

const retainedPairingReceiptSchema = z
  .object({
    intent: z
      .object({
        verb: z.string().min(1),
        requestId: z.string().min(1),
        inputDigest: z.string().min(1),
        target: z.object({ eventId: AuditEventIdSchema }).passthrough(),
      })
      .passthrough(),
    disposition: z.literal('applied'),
    result: z.strictObject({ eventId: AuditEventIdSchema }),
    receiptDigest: PolicyDigestV1Schema,
  })
  .strict();

/** Writes the original permanent pairing receipt in the native Audit transaction. */
export function writePairingAuditReceipt<
  TIntent extends StorageOccurrence<string, string> & {
    readonly requestId: string;
    readonly inputDigest: string;
    readonly target: { readonly eventId: string };
  },
>(
  db: CoreDbHandle,
  intent: TIntent,
  createdAt: string
): {
  readonly intent: TIntent;
  readonly disposition: 'applied';
  readonly result: { readonly eventId: string };
  readonly receiptDigest: string;
} {
  assertControlProductWriter(db.sqlite);
  const built = {
    ...storageReceipt(intent, {
      disposition: 'applied' as const,
      result: { eventId: intent.target.eventId },
    }),
    intent,
  };
  retainedPairingReceiptSchema.parse(built);
  insertKernelRequest(db, intent, built.result.eventId, built, createdAt);
  return built;
}

type ChannelEnvelopeHandle = StorageOccurrence<string, string> & {
  readonly requestId: string;
  readonly inputDigest: string;
};
type ChannelOriginHandle<TEnvelope extends ChannelEnvelopeHandle = ChannelEnvelopeHandle> = {
  readonly envelope: TEnvelope;
};
type RetainedChannelRequest<
  TEnvelope extends ChannelEnvelopeHandle = ChannelEnvelopeHandle,
  TOrigin extends ChannelOriginHandle<TEnvelope> = ChannelOriginHandle<TEnvelope>,
  TReceipt extends { readonly intent: TEnvelope } = { readonly intent: TEnvelope },
> =
  | { readonly state: 'reserved'; readonly envelope: TEnvelope }
  | { readonly state: 'origin-bound'; readonly origin: TOrigin }
  | { readonly state: 'settled'; readonly origin: TOrigin | null; readonly receipt: TReceipt };

function envelopeOfChannelRequest<TEnvelope extends ChannelEnvelopeHandle>(
  state: RetainedChannelRequest<
    TEnvelope,
    ChannelOriginHandle<TEnvelope>,
    { readonly intent: TEnvelope }
  >
): TEnvelope {
  if (state.state === 'reserved') return state.envelope;
  if (state.state === 'origin-bound') return state.origin.envelope;
  return state.receipt.intent;
}

/** Allocates one permanent reservation for the first authenticated occurrence. */
export function insertChannelInboundReservation<TEnvelope extends ChannelEnvelopeHandle>(
  db: CoreDbHandle,
  envelope: TEnvelope,
  createdAt: string
): void {
  assertControlProductWriter(db.sqlite);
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
export function replaceChannelInboundStage<
  TEnvelope extends ChannelEnvelopeHandle,
  TOrigin extends ChannelOriginHandle<TEnvelope>,
  TReceipt extends { readonly intent: TEnvelope },
>(
  db: CoreDbHandle,
  original: RetainedChannelRequest<TEnvelope, TOrigin, TReceipt>,
  next: RetainedChannelRequest<TEnvelope, TOrigin, TReceipt>
): void {
  assertControlProductWriter(db.sqlite);
  const envelope = envelopeOfChannelRequest(original);
  const changed = db.sqlite
    .prepare(`UPDATE idempotency_requests
    SET response_json = ?
    WHERE request_key = ? AND response_kind = 'storage-receipt' AND response_json = ?`)
    .run(canonicalIdentifierName(next), envelope.requestId, canonicalIdentifierName(original));
  if (changed.changes !== 1) throw new Error('Channel occurrence lost its original stage.');
}

/** Commits the outcome at the original permanent key and preserves its bound origin. */
export function writeChannelInboundSettlement<
  TEnvelope extends ChannelEnvelopeHandle,
  TOrigin extends ChannelOriginHandle<TEnvelope>,
  TOutcome extends object,
>(
  db: CoreDbHandle,
  original:
    | { readonly state: 'reserved'; readonly envelope: TEnvelope }
    | { readonly state: 'origin-bound'; readonly origin: TOrigin },
  outcome: TOutcome
): {
  readonly intent: TEnvelope;
  readonly disposition: 'applied';
  readonly result: TOutcome;
  readonly receiptDigest: string;
} {
  assertControlProductWriter(db.sqlite);
  const envelope = envelopeOfChannelRequest(original);
  const receipt = {
    ...storageReceipt(envelope, { disposition: 'applied' as const, result: outcome }),
    intent: envelope,
  };
  replaceChannelInboundStage(db, original, {
    state: 'settled',
    origin: original.state === 'origin-bound' ? original.origin : null,
    receipt,
  });
  return receipt;
}

const serverWorkIntentHandleSchema = z
  .object({
    verb: z.string().min(1),
    requestId: z.string().min(1),
    inputDigest: z.string().min(1),
  })
  .passthrough();
const serverWorkReceiptCarriage = z.strictObject({
  intent: serverWorkIntentHandleSchema,
  receiptDigest: PolicyDigestV1Schema,
});
const retainedServerWorkReceiptSchema = z.discriminatedUnion('disposition', [
  serverWorkReceiptCarriage.extend({
    disposition: z.literal('applied'),
    result: z.strictObject({ decisionRef: AuditEventIdSchema }),
  }),
  serverWorkReceiptCarriage.extend({
    disposition: z.literal('refused'),
    reason: z.string().min(1),
  }),
]);

export function writeServerWorkReceipt(
  db: CoreDbHandle,
  receipt: unknown,
  createdAt: string
): void {
  assertControlProductWriter(db.sqlite);
  const original = retainedServerWorkReceiptSchema.parse(receipt);
  insertKernelRequest(
    db,
    original.intent,
    deriveEntityId('aud', [original.intent.requestId, 'server-work-decision/v1']),
    original,
    createdAt
  );
}

/** One row serializer on an actual scoped connection; command entry points retain authority, transaction and maintenance ownership. */
export function writeCommandRequestRecordInDb(
  db: CommandRequestDbHandle,
  record: CommandRequestRecord
): void {
  assertControlProductWriter(db.sqlite);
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

/** Inserts one original Workspace command receipt strictly inside the active worker transaction. */
export function insertWorkspaceCommandRequestRowInTx(
  sqlite: Database.Database,
  workspaceId: string,
  record: CommandRequestRecord
): void {
  assertControlProductWriter(sqlite);
  WorkspaceIdSchema.parse(workspaceId);
  const owner = commandRequestOwner(parseStoredCommandScope(record.scope));
  if (owner.scope !== 'workspace' || owner.workspaceId !== workspaceId)
    throw new Error('Native command receipt requires its exact Workspace owner.');
  const values = commandRequestValues(record);
  const columns = Object.keys(values);
  const changed = sqlite
    .prepare(
      `INSERT INTO idempotency_requests (${columns.join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})`
    )
    .run(...Object.values(values));
  if (changed.changes !== 1) throw new ControlProductPreconditionError();
}

/** The native database owner prunes ordinary expired commands; permanent event joins and other physical owners remain untouched. */
export function pruneControlAdmissionReceipts(
  sqlite: Database.Database,
  owner: ProductOwnerHandle,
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
  assertControlProductWriter(sqlite);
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

/** Executes typed worker-owned receipt mutations alongside a Core/Workspace write transaction (Ruling 2 & 11). */
export function applyControlWriteReceiptActionInTx(
  sqlite: Database.Database,
  scope: 'core' | 'workspace' | 'user' | undefined,
  action: ControlWriteReceiptAction
): void {
  assertControlProductWriter(sqlite);
  if (action.kind === 'workspace-command-receipt') {
    if (scope !== 'workspace') throw new ControlProductPreconditionError();
    insertWorkspaceCommandRequestRowInTx(
      sqlite,
      action.workspaceId,
      action.record as CommandRequestRecord
    );
    return;
  }
  if (scope !== 'core') throw new ControlProductPreconditionError();
  if (action.insert) {
    insertWorkspaceStorageReceiptRow(sqlite, action.insert);
  }
  if (action.settleInventory) {
    const { requestKey, inputHash, requestId, keepForRetirement } = action.settleInventory;
    const predicate = `FROM idempotency_requests WHERE request_key = ? AND input_hash = ?
      AND json_extract(response_json, '$.requestId') = ?`;
    if (keepForRetirement) {
      const present = sqlite.prepare(`SELECT 1 ${predicate}`).get(requestKey, inputHash, requestId);
      if (present === undefined) throw new ControlProductPreconditionError();
    } else {
      const changed = sqlite.prepare(`DELETE ${predicate}`).run(requestKey, inputHash, requestId);
      if (changed.changes !== 1) throw new ControlProductPreconditionError();
    }
  }
  if (action.updateInventory) {
    const { responseJson, requestKey, inputHash, requestId } = action.updateInventory;
    const changed = sqlite
      .prepare(`UPDATE idempotency_requests SET response_json = ?
        WHERE request_key = ? AND input_hash = ? AND json_extract(response_json, '$.requestId') = ?
          AND json_extract(response_json, '$.candidate') IS NULL`)
      .run(responseJson, requestKey, inputHash, requestId);
    if (changed.changes !== 1) throw new ControlProductPreconditionError();
  }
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
  assertControlProductWriter(sqlite);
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

/** Inserts one raw `idempotency_requests` row strictly (throws on conflict). */
export function insertRawIdempotencyReceiptRow(
  target: Database.Database,
  row: StoredIdempotencyReceiptRow
): void {
  assertControlProductWriter(target);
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
  assertControlProductWriter(sqlite);
  if (commands.length === 0) return;
  const placeholders = commands.map(() => '?').join(', ');
  sqlite
    .prepare(`DELETE FROM idempotency_requests WHERE command_name IN (${placeholders})`)
    .run(...commands);
}

/** Records the original Workspace deletion receipt alongside the owning Core lifecycle write. */
export function recordWorkspaceDeletionReceiptInDb(
  db: CoreDbHandle,
  input: {
    readonly actor: { readonly userId: string };
    readonly workspaceId: string;
    readonly request: { readonly requestId: string } & Record<string, unknown>;
  }
): string {
  assertControlProductWriter(db.sqlite);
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

interface DurableOriginalCommitWriteInput {
  readonly originalKey: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly objectName: string;
  readonly edgeId?: string | null;
  readonly requestId?: string | null;
  readonly committedState: string;
  readonly intent: unknown;
  readonly receiptDigest?: string;
  readonly committedAt: string;
}

interface DurableOriginalCommitWriteRow {
  readonly originalKey: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly objectName: string;
  readonly edgeId: string | null;
  readonly requestId: string | null;
  readonly committedState: string;
  readonly intentJson: string;
  readonly receiptDigest: string;
  readonly committedAt: string;
}

type SingleFileTxDecision<TEvidence, TResult> =
  | { readonly kind: 'idempotent'; readonly value: TResult }
  | { readonly kind: 'proceed'; readonly evidence: TEvidence };

function digestOriginalCommit(intentJson: string, receiptDigest?: string): string {
  if (receiptDigest && receiptDigest.length > 0) return receiptDigest;
  return `sha256:${createHash('sha256').update(intentJson).digest('hex')}`;
}

/** Persists the durable original intent + receipt digest inside the active single-file transaction (S-1). */
export function recordDurableOriginalCommitInTransaction(
  sqlite: Database.Database,
  input: DurableOriginalCommitWriteInput
): void {
  assertControlProductWriter(sqlite);
  const intentJson = JSON.stringify(input.intent);
  const digest = digestOriginalCommit(intentJson, input.receiptDigest);
  const existing = sqlite
    .prepare(
      `SELECT original_key AS originalKey, owner_module AS ownerModule, object_name AS objectName,
              edge_id AS edgeId, request_id AS requestId, committed_state AS committedState,
              intent_json AS intentJson, receipt_digest AS receiptDigest, committed_at AS committedAt
       FROM lifecycle_original_commits WHERE original_key = ?`
    )
    .get(input.originalKey) as DurableOriginalCommitWriteRow | undefined;
  if (existing) {
    if (
      existing.ownerModule === input.ownerModule &&
      existing.objectName === input.objectName &&
      existing.committedState === input.committedState &&
      existing.intentJson === intentJson &&
      existing.receiptDigest === digest
    ) {
      return;
    }
    throw new Error(
      `Durable original commit key ${input.originalKey} conflicts with an existing commit.`
    );
  }
  sqlite
    .prepare(
      `INSERT INTO lifecycle_original_commits (
         original_key, owner_module, object_name, edge_id, request_id,
         committed_state, intent_json, receipt_digest, committed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.originalKey,
      input.ownerModule,
      input.objectName,
      input.edgeId ?? null,
      input.requestId ?? null,
      input.committedState,
      intentJson,
      digest,
      input.committedAt
    );
}

/**
 * P03 single-file SQLite commit executor.
 * Ensures evidence read, fail-closed P01 gate verification, and durable state + original intent/receipt
 * write happen atomically inside one single-file FULL SQLite transaction (S-1).
 */
export function commitInSingleFileTransaction<TEvidence, TResult>(
  sqlite: Database.Database,
  readEvidence: (sqlite: Database.Database) => SingleFileTxDecision<TEvidence, TResult>,
  verifyGate: (evidence: TEvidence) => void,
  commitDurableState: (sqlite: Database.Database, evidence: TEvidence) => TResult,
  recordOriginalCommit?: (
    evidence: TEvidence,
    result: TResult
  ) => DurableOriginalCommitWriteInput | null | undefined
): TResult {
  const run = (): TResult => {
    assertControlProductWriter(sqlite);
    const decision = readEvidence(sqlite);
    if (decision.kind === 'idempotent') {
      return decision.value;
    }
    verifyGate(decision.evidence);
    const result = commitDurableState(sqlite, decision.evidence);
    if (recordOriginalCommit) {
      const record = recordOriginalCommit(decision.evidence, result);
      if (record) {
        recordDurableOriginalCommitInTransaction(sqlite, record);
      }
    }
    return result;
  };
  if (sqlite.inTransaction) {
    return run();
  }
  return sqlite.transaction(run)();
}

/** Frozen worker-only receipt writer capability passed into domain apply handlers (W1 Rule b2). */
export const CONTROL_RECEIPT_WRITERS: ControlReceiptWriters = Object.freeze({
  recordControlCommandRequestRecordInDb,
  writeCommandRequestRecordInDb,
  recordDurableOriginalCommitInTransaction,
  commitInSingleFileTransaction,
});
