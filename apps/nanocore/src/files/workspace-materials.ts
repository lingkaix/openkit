import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ThreadMaterialView,
  WorkspaceMaterialRevisionSummary,
  WorkspaceMaterialRevisionView,
  WorkspaceMaterialView,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  ActorRefSchema,
  deriveEntityId,
  MaterialIdSchema,
  MaterialRevisionIdSchema,
  responsibleUserIdForActor,
  ThreadIdSchema,
  UserActorRefSchema,
} from '@openkit/protocol';
import {
  type ArtifactReviewRangeFeedback,
  type BindThreadMaterialRequest,
  BindThreadMaterialRequestSchema,
  type BindThreadMaterialResponse,
  BindThreadMaterialResponseSchema,
  CorrectMaterialRangeRequestSchema,
  type CreateWorkspaceMaterialRequest,
  CreateWorkspaceMaterialRequestSchema,
  type CreateWorkspaceMaterialResponse,
  CreateWorkspaceMaterialResponseSchema,
  type ExcludeThreadMaterialRequest,
  ExcludeThreadMaterialRequestSchema,
  type ExcludeThreadMaterialResponse,
  ExcludeThreadMaterialResponseSchema,
  JudgementRecordReaderSchema,
  JudgementRecordSchema,
  type RestoreThreadMaterialRequest,
  RestoreThreadMaterialRequestSchema,
  type RestoreThreadMaterialResponse,
  RestoreThreadMaterialResponseSchema,
  type SaveWorkspaceMaterialRevisionRequest,
  SaveWorkspaceMaterialRevisionRequestSchema,
  type SaveWorkspaceMaterialRevisionResponse,
  SaveWorkspaceMaterialRevisionResponseSchema,
  type UnbindThreadMaterialRequest,
  UnbindThreadMaterialRequestSchema,
  type UnbindThreadMaterialResponse,
  UnbindThreadMaterialResponseSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  compareWithEarlier,
  defineOwnerStorageOperations,
  type EarlierRequest,
  type ReceiptDescriptor,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import type { WorkspaceDb } from '../storage/db.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  appendMaterialJudgement,
  correctMaterialRange,
  readMaterialJudgement,
} from './material-range-corrections.js';

/** Confined read handle accepted by Material query helpers (worker `StorageReadTx` or legacy `WorkspaceDb`). */
export type MaterialReadDb =
  | WorkspaceDb
  | { readonly workspaceId: string; readonly tx: StorageReadTx };

/** Confined write handle accepted by Material mutation helpers (worker `StorageWriteTx` only). */
export type MaterialWriteDb = { readonly workspaceId: string; readonly tx: StorageWriteTx };

function assertMaterialWriteDb(db: MaterialWriteDb): MaterialWriteDb {
  if (!db || !('tx' in db) || typeof db.tx?.run !== 'function') {
    throw new Error('Material writes require the registered storage worker transaction.');
  }
  return db;
}

/** Executes one read-only single-row query against either a confined `StorageReadTx` or `WorkspaceDb`. */
export function materialTxGet<TRow = unknown>(
  db: MaterialReadDb,
  sql: string,
  ...params: unknown[]
): TRow | undefined {
  if ('tx' in db) return db.tx.get<TRow>(sql, ...params);
  return db.sqlite.prepare(sql).get(...params) as TRow | undefined;
}

/** Executes one read-only multi-row query against either a confined `StorageReadTx` or `WorkspaceDb`. */
function materialTxAll<TRow = unknown>(
  db: MaterialReadDb,
  sql: string,
  ...params: unknown[]
): TRow[] {
  if ('tx' in db) return db.tx.all<TRow>(sql, ...params);
  return db.sqlite.prepare(sql).all(...params) as TRow[];
}

/** Executes one write statement strictly against a confined worker `StorageWriteTx`. */
export function materialTxRun(
  db: MaterialWriteDb,
  sql: string,
  ...params: unknown[]
): { readonly changes: number } {
  return assertMaterialWriteDb(db).tx.run(sql, ...params);
}

/** Closed Material failure codes owned by S16. */
type WorkspaceMaterialErrorCode =
  | 'conflict'
  | 'recovery_required'
  | 'source_digest_mismatch'
  | 'stale';

/** Known Material refusals can cross the trusted native boundary without exposing SQL diagnostics. */
export class WorkspaceMaterialError extends Error {
  readonly status: 400 | 409;
  constructor(
    readonly code: WorkspaceMaterialErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkspaceMaterialError';
    this.status = code === 'source_digest_mismatch' ? 400 : 409;
  }
}

/** Material authority row with private request proof. */
type MaterialRow = WorkspaceMaterialView & { readonly lastMutationRequestId: string };

/** Immutable revision authority row with private request proof. */
type RevisionRow = Omit<WorkspaceMaterialRevisionView, 'judgements'> & {
  readonly createdByRequestId: string;
  readonly judgementsJson: string;
};

/**
 * Verifies a UTF-16 range against the exact immutable Material source.
 * @param workspaceDb Database that owns the original revision.
 * @param range Exact source identity, digest, offsets and original text.
 * @returns The verified original revision without normalization.
 * @throws A stale or recovery error when the source cannot support the range.
 */
export function assertWorkspaceMaterialRange(
  workspaceDb: MaterialReadDb,
  range: ArtifactReviewRangeFeedback
): WorkspaceMaterialRevisionView {
  const revision = getWorkspaceMaterialRevision(workspaceDb, range.materialId, range.revisionId);
  const content = revision.content;
  /** Source offsets count UTF-16 units and must not separate a surrogate pair. */
  const splitsPair = (offset: number) =>
    offset > 0 &&
    offset < content.length &&
    content.charCodeAt(offset - 1) >= 0xd800 &&
    content.charCodeAt(offset - 1) <= 0xdbff &&
    content.charCodeAt(offset) >= 0xdc00 &&
    content.charCodeAt(offset) <= 0xdfff;
  if (
    revision.contentDigest !== range.contentDigest ||
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.start >= range.end ||
    range.end > content.length ||
    splitsPair(range.start) ||
    splitsPair(range.end) ||
    content.slice(range.start, range.end) !== range.originalText
  ) {
    throw materialError('stale', 'The range does not match the exact original Material source.');
  }
  return revision;
}

/** Thread binding authority row. */
type BindingRow = {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly materialId: string;
  readonly bindingState: 'bound' | 'unbound';
  readonly latestQueuedRevisionId: string | null;
  readonly inclusionState: 'included' | 'excluded';
  readonly lastMutationRequestId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

/** Adds the accepted timestamp to one parsed command. */
type AcceptedCommand<T> = T & { readonly acceptedAt: string };

/** Adds one Material and Thread owner scope to a parsed command. */
type BindingCommand<T> = AcceptedCommand<T> & {
  readonly materialId: string;
  readonly threadId: string;
};

/** Accepted create command with authenticated scope. */
export type CreateWorkspaceMaterialInput = AcceptedCommand<CreateWorkspaceMaterialRequest> & {
  readonly actor: ActorRef;
};

/** Accepted save command with authenticated scope. */
export type SaveWorkspaceMaterialRevisionInput =
  AcceptedCommand<SaveWorkspaceMaterialRevisionRequest> & {
    readonly actor: ActorRef;
    readonly materialId: string;
  };

/** Accepted bind command with its composite owner identity. */
export type BindThreadMaterialInput = BindingCommand<BindThreadMaterialRequest>;

/** Accepted unbind command with its composite owner identity. */
export type UnbindThreadMaterialInput = BindingCommand<UnbindThreadMaterialRequest>;

/** Accepted exclusion command with its composite owner identity. */
export type ExcludeThreadMaterialInput = BindingCommand<ExcludeThreadMaterialRequest>;

/** Accepted restore command with its composite owner identity. */
export type RestoreThreadMaterialInput = BindingCommand<RestoreThreadMaterialRequest>;

/** Original command identity and fingerprint; durable receipts are owned by the shared storage worker. */
const MaterialReceiptSchema = z
  .object({
    key: z.string().min(1).optional(),
    command: z.enum([
      'material.create',
      'material.save',
      'material.bind',
      'material.unbind',
      'material.exclude',
      'material.restore',
      'material.range-correct',
      'evaluation.judgement-add',
    ]),
    requestId: z.string().min(1),
    scope: z.record(z.string(), z.string()),
    inputHash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    responseKind: z.enum([
      'material',
      'material_revision',
      'thread_material_binding',
      'evaluation_judgement',
    ]),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();
/** Accepted time belongs to the admitted command, never to public caller metadata. */
const acceptedFields = { acceptedAt: z.string().datetime() };
/** Each binding mutation names its exact composite owner. */
const bindingFields = { ...acceptedFields, materialId: MaterialIdSchema, threadId: ThreadIdSchema };
/** Human exact-range assessment excludes selection and the separate content-correction command. */
const materialRangeJudgement = JudgementRecordSchema.refine(
  (value) =>
    value.target.kind === 'material-range' && ['accept', 'reject', 'rate'].includes(value.kind)
);

/** Closed Material-family programs; queue consumption has verified binding proof and no manufactured receipt. */
export const ControlMaterialCommandInputSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('create'),
      input: CreateWorkspaceMaterialRequestSchema.extend({
        ...acceptedFields,
        actor: ActorRefSchema,
      }),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('save'),
      input: SaveWorkspaceMaterialRevisionRequestSchema.extend({
        ...acceptedFields,
        actor: ActorRefSchema,
        materialId: MaterialIdSchema,
      }),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('bind'),
      input: BindThreadMaterialRequestSchema.extend(bindingFields),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('unbind'),
      input: UnbindThreadMaterialRequestSchema.extend(bindingFields),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('exclude'),
      input: ExcludeThreadMaterialRequestSchema.extend(bindingFields),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('restore'),
      input: RestoreThreadMaterialRequestSchema.extend(bindingFields),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('range-judgement'),
      input: materialRangeJudgement,
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('range-correct'),
      input: CorrectMaterialRangeRequestSchema.extend({
        ...acceptedFields,
        actor: UserActorRefSchema,
      }),
      receipt: MaterialReceiptSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal('consume'),
      input: z
        .object({
          threadId: ThreadIdSchema,
          materialId: MaterialIdSchema,
          revisionId: MaterialRevisionIdSchema,
          bindingMutationRequestId: z.string().min(1),
        })
        .strict(),
    })
    .strict(),
]);
/** Structured-clone inputs for this single family's existing deciding bodies. */
export type ControlMaterialCommandInput = z.infer<typeof ControlMaterialCommandInputSchema>;

/** Accepted new Material revision content bound; this does not limit retained-source range text. */
export const CONTROL_MATERIAL_CONTENT_BYTES = 16_777_216;

/** A lone surrogate has no exact UTF-8 encoding; Node 24's check refuses it instead of substituting U+FFFD. */
function assertMaterialUtf8Text(content: string): void {
  if (!(content as string & { isWellFormed(): boolean }).isWellFormed())
    throw new OperationError(
      'invalid_request',
      'Material text must have an exact UTF-8 representation.',
      400
    );
}

/** Fully materialized results checked before the worker commits and again before resolving a caller. */
export const ControlMaterialCommandResultSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('create'),
    value: CreateWorkspaceMaterialResponseSchema,
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('save'),
    value: SaveWorkspaceMaterialRevisionResponseSchema,
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('bind'),
    value: BindThreadMaterialResponseSchema,
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('unbind'),
    value: UnbindThreadMaterialResponseSchema,
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('exclude'),
    value: ExcludeThreadMaterialResponseSchema,
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('restore'),
    value: RestoreThreadMaterialResponseSchema,
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('range-judgement'),
    value: z.object({ judgement: JudgementRecordSchema }),
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('range-correct'),
    value: z.object({ judgement: JudgementRecordSchema }),
    replayed: z.boolean(),
  }),
  z.object({
    mode: z.literal('consume'),
    value: z.object({ outcome: z.enum(['consumed', 'superseded']) }),
    replayed: z.boolean(),
  }),
]);
/** Result tied to the admitted mode, never a generic Work Resource record. */
export type ControlMaterialCommandResult = z.infer<typeof ControlMaterialCommandResultSchema>;

type IdempotentMaterialCommand = Exclude<ControlMaterialCommandInput, { mode: 'consume' }>;
type ConsumeMaterialCommand = Extract<ControlMaterialCommandInput, { mode: 'consume' }>;

interface MaterialCommandStoragePayload {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly command: IdempotentMaterialCommand;
}

interface MaterialConsumeStoragePayload {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly input: ConsumeMaterialCommand['input'];
}

/** Turns a refusal of the Material owner into the refusal of a storage operation. */
export function mapMaterialErrorToStorageRefusal(error: unknown, stage: string): never {
  if (error instanceof StorageOperationRefusalError) throw error;
  const code =
    error instanceof WorkspaceMaterialError || error instanceof OperationError
      ? error.code
      : undefined;
  let refusal: ApprovedStorageRefusalCode = 'conflict';
  let check = 'material';
  if (code === 'invalid_request') {
    refusal = 'invalid_request';
    check = 'material-input';
  } else if (code === 'source_digest_mismatch') {
    refusal = 'source_digest_mismatch';
    check = 'source-digest-mismatch';
  } else if (code === 'not_found') {
    refusal = 'not_found';
    check = 'material-not-found';
  } else if (code === 'stale') {
    refusal = 'stale';
    check = 'material-stale';
  } else if (code === 'recovery_required') {
    refusal = 'recovery_required';
    check = 'material-recovery';
  } else if (code === 'idempotency_key_conflict') {
    refusal = 'idempotency_key_conflict';
    check = 'material-idempotency';
  } else if (code === WORKSPACE_ACCESS_DENIED.code) {
    refusal = WORKSPACE_ACCESS_DENIED.code;
    check = 'material-access';
  } else if (code === 'conflict') {
    refusal = 'conflict';
    check = 'material-conflict';
  } else {
    throw error;
  }
  throw new StorageOperationRefusalError(
    refusal,
    { owner: 'Files', check, stage },
    { cause: error }
  );
}

function describeMaterialCommandReceipt(
  workspaceId: string,
  command: IdempotentMaterialCommand
): ReceiptDescriptor {
  const { receipt, input } = command;
  let expectedCommand: typeof receipt.command;
  let expectedKind: typeof receipt.responseKind;
  let expectedScope: Record<string, string> = { workspaceId };
  let semanticInput: Record<string, unknown>;
  let responseId: string;

  switch (command.mode) {
    case 'create':
      expectedCommand = 'material.create';
      expectedKind = 'material';
      semanticInput = {
        mode: command.mode,
        title: command.input.title,
        kind: command.input.kind,
        sensitivity: command.input.sensitivity,
      };
      responseId = deriveEntityId('mat', [
        'material.create',
        command.input.actor,
        workspaceId,
        command.input.requestId,
      ]);
      break;
    case 'save':
      expectedCommand = 'material.save';
      expectedKind = 'material_revision';
      expectedScope = { ...expectedScope, materialId: command.input.materialId };
      semanticInput = {
        mode: command.mode,
        expectedRevisionId: command.input.expectedRevisionId,
        contentDigest: command.input.contentDigest,
      };
      responseId = deriveEntityId('mrev', [
        'material.save',
        command.input.actor,
        workspaceId,
        command.input.materialId,
        command.input.requestId,
      ]);
      break;
    case 'bind':
    case 'unbind':
    case 'exclude':
    case 'restore': {
      expectedCommand = `material.${command.mode}`;
      expectedKind = 'thread_material_binding';
      const { materialId, threadId, acceptedAt: _, requestId: __, ...expected } = command.input;
      expectedScope = { ...expectedScope, threadId, materialId };
      semanticInput = { mode: command.mode, ...expected };
      responseId = materialId;
      break;
    }
    case 'range-judgement': {
      expectedCommand = 'evaluation.judgement-add';
      expectedKind = 'evaluation_judgement';
      const { kind, target, choice, note, extensions, actor } = command.input;
      semanticInput = {
        mode: command.mode,
        actor,
        judgement: { kind, target, choice, note, extensions },
      };
      responseId = receipt.requestId;
      break;
    }
    case 'range-correct': {
      expectedCommand = 'material.range-correct';
      expectedKind = 'evaluation_judgement';
      const { acceptedAt: _, ...expected } = command.input;
      semanticInput = { mode: command.mode, ...expected };
      responseId = receipt.requestId;
      break;
    }
  }

  if (
    receipt.command !== expectedCommand ||
    receipt.responseKind !== expectedKind ||
    receipt.requestId !== input.requestId ||
    !isDeepStrictEqual(receipt.scope, expectedScope) ||
    receipt.expiresAt <= receipt.createdAt ||
    ('workspaceId' in input && input.workspaceId !== workspaceId)
  ) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Files',
      check: 'material-receipt',
      stage: 'validate',
    });
  }

  return {
    requestId: `${expectedCommand}:${receipt.requestId}`,
    scope: expectedScope,
    semanticInput,
    responseKind: expectedKind,
    responseId,
  };
}

function assertThreadExistsInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
): void {
  const row = tx.get<{ readonly record_json: string }>(
    'SELECT record_json FROM control_threads WHERE id = ? AND workspace_id = ? LIMIT 1',
    threadId,
    workspaceId
  );
  if (!row) {
    throw materialError('stale', 'The requested Thread does not exist.');
  }
  const parsed = JSON.parse(row.record_json) as Parameters<typeof mayReadThreadRecord>[0];
  if (!mayReadThreadRecord(parsed, caller)) {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'Files',
      check: 'thread-visibility',
      stage: 'authorize',
    });
  }
}

function projectMaterialResult(
  tx: StorageReadTx,
  workspaceId: string,
  command: IdempotentMaterialCommand,
  responseId: string,
  caller: StorageCaller
): ControlMaterialCommandResult {
  const db: MaterialReadDb = { workspaceId, tx };
  try {
    if ('threadId' in command.input) {
      assertThreadExistsInTx(tx, workspaceId, command.input.threadId, caller);
    }
    switch (command.mode) {
      case 'create':
        getWorkspaceMaterial(db, responseId);
        return { mode: command.mode, value: { materialId: responseId }, replayed: false };
      case 'save': {
        const revision = findRevision(db, command.input.materialId, responseId);
        if (revision?.createdByRequestId !== command.receipt.requestId) {
          throw materialError(
            'recovery_required',
            'The Material save receipt has no matching revision owner.'
          );
        }
        getWorkspaceMaterialRevision(db, command.input.materialId, responseId);
        return {
          mode: command.mode,
          value: { materialId: command.input.materialId, revisionId: responseId },
          replayed: false,
        };
      }
      case 'bind':
      case 'unbind':
      case 'exclude':
      case 'restore': {
        const input = command.input;
        if (responseId !== input.materialId || !findBinding(db, input.threadId, input.materialId)) {
          throw materialError(
            'recovery_required',
            'The Material binding receipt has no matching owner.'
          );
        }
        getWorkspaceMaterial(db, input.materialId);
        const outcome =
          command.mode === 'bind'
            ? 'bound'
            : command.mode === 'unbind'
              ? 'unbound'
              : command.mode === 'exclude'
                ? 'excluded'
                : 'included';
        return ControlMaterialCommandResultSchema.parse({
          mode: command.mode,
          value: { materialId: input.materialId, threadId: input.threadId, outcome },
          replayed: false,
        });
      }
      case 'range-judgement':
      case 'range-correct': {
        if (command.input.target.kind !== 'material-range') {
          throw new OperationError(
            'invalid_request',
            'The judgement must target an exact Material range.',
            400
          );
        }
        const judgement = readMaterialJudgement(
          db,
          command.input.target,
          command.receipt.requestId
        );
        if (!judgement || responseId !== command.receipt.requestId) {
          throw materialError(
            'recovery_required',
            'The Material receipt has no matching judgement owner.'
          );
        }
        return { mode: command.mode, value: { judgement }, replayed: false };
      }
    }
  } catch (error: unknown) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Files', check: 'material-replay', stage: 'replay' },
      { cause: error }
    );
  }
}

/** The record that a Material answer names, in the terms of its receipt. */
function materialResultKey(result: ControlMaterialCommandResult): string | null {
  switch (result.mode) {
    case 'save':
      return result.value.revisionId;
    case 'range-judgement':
    case 'range-correct':
      return result.value.judgement.requestId;
    case 'consume':
      return null;
    default:
      return result.value.materialId;
  }
}

/** The Audit fields that identify one change of a Thread binding. */
function bindingChange(workspaceId: string, command: BindingChange) {
  const { threadId, materialId, requestId } = command.input;
  // The other commands say everything by their name.
  const revision = command.mode === 'exclude' ? `/${command.input.expectedQueuedRevisionId}` : '';
  return {
    workspaceId,
    threadId,
    requestId,
    action: `material.${command.mode}`,
    resource: `material:${materialId}${revision}`,
  };
}

type BindingChange = Extract<
  IdempotentMaterialCommand,
  { mode: 'bind' | 'unbind' | 'exclude' | 'restore' }
>;

/**
 * Finds what this request already did, when its receipt is gone. A Material, a revision and a
 * judgement never change what was asked for them. A binding changes back and forth, so its Audit
 * record is the proof: without it, a late resend could undo the change of another person.
 */
function findEarlierMaterialCommand(
  tx: StorageReadTx,
  workspaceId: string,
  command: IdempotentMaterialCommand
): EarlierRequest {
  const db: MaterialReadDb = { workspaceId, tx };
  const { responseId } = describeMaterialCommandReceipt(workspaceId, command);
  switch (command.mode) {
    case 'create': {
      const material = findMaterial(db, responseId);
      if (!material) return 'never-happened';
      const { title, kind, sensitivity } = command.input;
      return compareWithEarlier(
        responseId,
        { title: material.title, kind: material.kind, sensitivity: material.sensitivity },
        { title, kind, sensitivity }
      );
    }
    case 'save': {
      const revision = findRevision(db, command.input.materialId, responseId);
      if (!revision) return 'never-happened';
      const { expectedRevisionId, contentDigest } = command.input;
      return compareWithEarlier(
        responseId,
        [revision.parentRevisionId, revision.contentDigest],
        [expectedRevisionId, contentDigest]
      );
    }
    case 'bind':
    case 'unbind':
    case 'exclude':
    case 'restore': {
      const change = bindingChange(workspaceId, command);
      const material = `material:${responseId}`;
      const earlier = tx.get<{ resource: string }>(
        `SELECT resource FROM audit_events
         WHERE request_id = ? AND action = ? AND thread_id = ? AND substr(resource, 1, ?) = ?
         LIMIT 1`,
        change.requestId,
        change.action,
        change.threadId,
        material.length,
        material
      );
      return earlier
        ? compareWithEarlier(responseId, earlier.resource, change.resource)
        : 'never-happened';
    }
    case 'range-judgement':
    case 'range-correct': {
      const { target } = command.input;
      if (target.kind !== 'material-range') return 'never-happened';
      try {
        const earlier = readMaterialJudgement(db, target, command.receipt.requestId);
        if (!earlier) return 'never-happened';
        // A correction keeps its result, not the text that the person sent.
        if (command.mode === 'range-correct') return 'key-used';
        const asked = ({ kind, choice, note, extensions, actor }: typeof command.input) => ({
          kind,
          choice,
          note,
          extensions,
          actor,
        });
        return compareWithEarlier(
          responseId,
          asked(earlier as typeof command.input),
          asked(command.input)
        );
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'receipt');
      }
    }
  }
}

function requireWorkspaceReadField(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown> | null)?.[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Files',
      check: field,
      stage: 'validate',
    });
  }
  return value;
}

/** Files-owned off-Main Material storage operations registered on the shared storage worker. */
export const materialStorageOperations = defineOwnerStorageOperations('Files', {
  list: {
    kind: 'read',
    op: 'files.material.list',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceMaterialView[],
    handler: (ctx, input: { readonly workspaceId: string }) => {
      try {
        return listWorkspaceMaterials({ workspaceId: input.workspaceId, tx: ctx.tx });
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  read: {
    kind: 'read',
    op: 'files.material.read',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      materialId: requireWorkspaceReadField(payload, 'materialId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceMaterialView,
    handler: (ctx, input: { readonly workspaceId: string; readonly materialId: string }) => {
      try {
        return getWorkspaceMaterial(
          { workspaceId: input.workspaceId, tx: ctx.tx },
          input.materialId
        );
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  revisions: {
    kind: 'read',
    op: 'files.material.revisions',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      materialId: requireWorkspaceReadField(payload, 'materialId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceMaterialRevisionSummary[],
    handler: (ctx, input: { readonly workspaceId: string; readonly materialId: string }) => {
      try {
        return listWorkspaceMaterialRevisions(
          { workspaceId: input.workspaceId, tx: ctx.tx },
          input.materialId
        );
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  revisionRead: {
    kind: 'read',
    op: 'files.material.revision-read',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      materialId: requireWorkspaceReadField(payload, 'materialId'),
      revisionId: requireWorkspaceReadField(payload, 'revisionId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceMaterialRevisionView,
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly materialId: string;
        readonly revisionId: string;
      }
    ) => {
      try {
        return getWorkspaceMaterialRevision(
          { workspaceId: input.workspaceId, tx: ctx.tx },
          input.materialId,
          input.revisionId
        );
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  sensitivity: {
    kind: 'read',
    op: 'files.material.sensitivity',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      materialId: requireWorkspaceReadField(payload, 'materialId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceMaterialView['sensitivity'],
    handler: (ctx, input: { readonly workspaceId: string; readonly materialId: string }) => {
      try {
        return readWorkspaceMaterialSensitivity(
          { workspaceId: input.workspaceId, tx: ctx.tx },
          input.materialId
        );
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  threadRead: {
    kind: 'read',
    op: 'files.material.thread-read',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      threadId: requireWorkspaceReadField(payload, 'threadId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as BoundThreadMaterial | null,
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly caller: StorageCaller;
      }
    ) => {
      try {
        assertThreadExistsInTx(ctx.tx, input.workspaceId, input.threadId, input.caller);
        return getThreadMaterial({ workspaceId: input.workspaceId, tx: ctx.tx }, input.threadId);
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  queuedRead: {
    kind: 'read',
    op: 'files.material.queued-read',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceReadField(payload, 'workspaceId'),
      threadId: requireWorkspaceReadField(payload, 'threadId'),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as QueuedThreadMaterial | null,
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly caller: StorageCaller;
      }
    ) => {
      try {
        assertThreadExistsInTx(ctx.tx, input.workspaceId, input.threadId, input.caller);
        return getQueuedThreadMaterial(
          { workspaceId: input.workspaceId, tx: ctx.tx },
          input.threadId
        );
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'read');
      }
    },
  },
  command: {
    kind: 'write',
    op: 'files.material.command',
    families: ['workspace'],
    validateInput: (payload: unknown): MaterialCommandStoragePayload => {
      const workspaceId = requireWorkspaceReadField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ControlMaterialCommandInputSchema.safeParse(
        (payload as { command?: unknown } | null)?.command
      );
      if (!parsed.success || parsed.data.mode === 'consume') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'material-command',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, command: parsed.data };
    },
    bindSubject: (payload: MaterialCommandStoragePayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx, payload: MaterialCommandStoragePayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => ControlMaterialCommandResultSchema.parse(value),
    answer: {
      requested: (_ctx, payload: MaterialCommandStoragePayload) =>
        describeMaterialCommandReceipt(payload.workspaceId, payload.command).responseId,
      key: materialResultKey,
      project: (tx, payload: MaterialCommandStoragePayload) =>
        projectMaterialResult(
          tx,
          payload.workspaceId,
          payload.command,
          describeMaterialCommandReceipt(payload.workspaceId, payload.command).responseId,
          payload.caller
        ),
    },
    receipt: {
      mode: 'required',
      commandName: 'files.material.command',
      keyFromInput: (payload: MaterialCommandStoragePayload) =>
        describeMaterialCommandReceipt(payload.workspaceId, payload.command),
      authorizeReplay: (ctx, payload: MaterialCommandStoragePayload) =>
        authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
      checkPriorEffectOnMiss: (tx, payload: MaterialCommandStoragePayload) =>
        findEarlierMaterialCommand(tx, payload.workspaceId, payload.command),
    },
    handler: (ctx, payload: MaterialCommandStoragePayload): void => {
      const db: MaterialWriteDb = { workspaceId: payload.workspaceId, tx: ctx.tx };
      const { command } = payload;
      try {
        if ('threadId' in command.input) {
          assertThreadExistsInTx(
            ctx.tx,
            payload.workspaceId,
            command.input.threadId,
            payload.caller
          );
        }
        switch (command.mode) {
          case 'create':
            createWorkspaceMaterial(db, command.input);
            return;
          case 'save':
            saveWorkspaceMaterialRevision(db, command.input);
            return;
          case 'bind':
            bindThreadMaterial(db, command.input);
            break;
          case 'unbind':
            unbindThreadMaterial(db, command.input);
            break;
          case 'exclude':
            excludeThreadMaterial(db, command.input);
            break;
          case 'restore':
            restoreThreadMaterial(db, command.input);
            break;
          case 'range-judgement':
            appendMaterialJudgement(db, command.input);
            return;
          case 'range-correct':
            correctMaterialRange(db, command.input);
            return;
        }
        const { caller } = payload;
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            ...bindingChange(payload.workspaceId, command),
            ...(caller.kind === 'user' ? { actor: { kind: 'user', id: caller.userId } } : {}),
            category: 'command',
            outcome: 'succeeded',
            summary: 'Material binding of the Thread changed.',
            now: new Date(ctx.now),
          })
        );
      } catch (error: unknown) {
        mapMaterialErrorToStorageRefusal(error, 'execute');
      }
    },
  },
  consume: {
    kind: 'write',
    op: 'files.material.consume',
    families: ['workspace'],
    validateInput: (payload: unknown): MaterialConsumeStoragePayload => {
      const workspaceId = requireWorkspaceReadField(payload, 'workspaceId');
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = ControlMaterialCommandInputSchema.safeParse({
        mode: 'consume',
        input: (payload as { input?: unknown } | null)?.input,
      });
      if (!parsed.success || parsed.data.mode !== 'consume') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Files',
          check: 'material-consume',
          stage: 'validate',
        });
      }
      return { workspaceId, caller, input: parsed.data.input };
    },
    bindSubject: (payload: MaterialConsumeStoragePayload) => `workspace:${payload.workspaceId}`,
    authorize: (ctx, payload: MaterialConsumeStoragePayload) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => ControlMaterialCommandResultSchema.parse(value),
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, payload: MaterialConsumeStoragePayload): ControlMaterialCommandResult => {
      const db: MaterialWriteDb = { workspaceId: payload.workspaceId, tx: ctx.tx };
      try {
        assertThreadExistsInTx(ctx.tx, payload.workspaceId, payload.input.threadId, payload.caller);
        return {
          mode: 'consume',
          value: {
            outcome: consumeQueuedThreadMaterialRevision(
              db,
              payload.input.threadId,
              payload.input.materialId,
              payload.input.revisionId,
              payload.input.bindingMutationRequestId
            ),
          },
          replayed: false,
        };
      } catch (error: unknown) {
        return mapMaterialErrorToStorageRefusal(error, 'execute');
      }
    },
  },
});

/** Lists Materials off-Main on the shared storage worker. */
export async function listWorkspaceMaterialsAsync(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller
): Promise<WorkspaceMaterialView[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(target, materialStorageOperations.ops.list, {
    workspaceId,
    caller,
  });
}

/** Reads one Material off-Main on the shared storage worker. */
export async function getWorkspaceMaterialAsync(
  dataRoot: string,
  workspaceId: string,
  materialId: string,
  caller: StorageCaller
): Promise<WorkspaceMaterialView> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(target, materialStorageOperations.ops.read, {
    workspaceId,
    materialId,
    caller,
  });
}

/** Lists immutable Material revisions off-Main on the shared storage worker. */
export async function listWorkspaceMaterialRevisionsAsync(
  dataRoot: string,
  workspaceId: string,
  materialId: string,
  caller: StorageCaller
): Promise<WorkspaceMaterialRevisionSummary[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(
    target,
    materialStorageOperations.ops.revisions,
    { workspaceId, materialId, caller }
  );
}

/** Reads one exact Material revision off-Main on the shared storage worker. */
export async function getWorkspaceMaterialRevisionAsync(
  dataRoot: string,
  workspaceId: string,
  materialId: string,
  revisionId: string,
  caller: StorageCaller
): Promise<WorkspaceMaterialRevisionView> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(
    target,
    materialStorageOperations.ops.revisionRead,
    { workspaceId, materialId, revisionId, caller }
  );
}

/** Reads Material sensitivity off-Main without loading revision bytes. */
export async function readWorkspaceMaterialSensitivityAsync(
  dataRoot: string,
  workspaceId: string,
  materialId: string,
  caller: StorageCaller
): Promise<WorkspaceMaterialView['sensitivity']> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(
    target,
    materialStorageOperations.ops.sensitivity,
    { workspaceId, materialId, caller }
  );
}

/** Reads a Thread's singular bound Material off-Main on the shared storage worker. */
export async function getThreadMaterialAsync(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
): Promise<BoundThreadMaterial | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return await getCoreStorageClient(dataRoot).read(
    target,
    materialStorageOperations.ops.threadRead,
    { workspaceId, threadId, caller }
  );
}

/** Reads the Material revision that waits for the next Worker of a Thread, or null when none waits. */
export async function readQueuedThreadMaterial(
  { dataRoot, owner: { workspaceId }, caller, signal }: WorkspaceHistoryScope,
  threadId: string
): Promise<QueuedThreadMaterial | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    materialStorageOperations.ops.queuedRead,
    { workspaceId, threadId, caller },
    { signal }
  );
}

/** Executes one complete Material command and its durable receipt off-Main on the shared storage path. */
export async function executeControlMaterialCommand<T extends ControlMaterialCommandInput>(
  db: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  input: T,
  caller: StorageCaller = CORE_CALLER
): Promise<Extract<ControlMaterialCommandResult, { mode: T['mode'] }>> {
  const target = await workspaceTarget(db.dataRoot, db.workspaceId, { access: 'write' });
  const client = getCoreStorageClient(db.dataRoot);
  if (input.mode === 'consume') {
    const outcome = await client.write(target, materialStorageOperations.ops.consume, {
      workspaceId: db.workspaceId,
      caller,
      input: input.input,
    });
    return outcome.value as Extract<ControlMaterialCommandResult, { mode: T['mode'] }>;
  }
  const outcome = await client.write(target, materialStorageOperations.ops.command, {
    workspaceId: db.workspaceId,
    caller,
    command: input,
  });
  const result = outcome.value;
  if (result.mode !== input.mode) {
    throw new OperationError(
      'recovery_required',
      'The Material acknowledgement has a different command mode.',
      409
    );
  }
  return {
    ...result,
    replayed: outcome.replayed,
  } as Extract<ControlMaterialCommandResult, { mode: T['mode'] }>;
}

const MATERIAL_SELECT = `SELECT
  workspace_id AS workspaceId, material_id AS materialId, title, kind,
  current_revision_id AS currentRevisionId, sensitivity,
  last_mutation_request_id AS lastMutationRequestId,
  created_at AS createdAt, updated_at AS updatedAt
FROM workspace_materials`;

const REVISION_SELECT = `SELECT
  workspace_id AS workspaceId, material_id AS materialId, revision_id AS revisionId,
  parent_revision_id AS parentRevisionId, media_type AS mediaType,
  content_digest AS contentDigest, content, author_id AS authorId, judgements AS judgementsJson,
  created_by_request_id AS createdByRequestId, created_at AS createdAt
FROM workspace_material_revisions`;

const BINDING_SELECT = `SELECT
  workspace_id AS workspaceId, thread_id AS threadId, material_id AS materialId,
  binding_state AS bindingState, latest_queued_revision_id AS latestQueuedRevisionId,
  inclusion_state AS inclusionState, last_mutation_request_id AS lastMutationRequestId,
  created_at AS createdAt, updated_at AS updatedAt
FROM thread_material_bindings`;

/** Reads canonical sensitivity after Workspace admission without loading revision bytes. @param workspaceDb Authorized Workspace database. @param materialId Exact Material owner. @returns Stored sensitivity. @throws The owner's stale failure when metadata is absent. */
export function readWorkspaceMaterialSensitivity(
  workspaceDb: MaterialReadDb,
  materialId: string
): WorkspaceMaterialView['sensitivity'] {
  return requireMaterial(workspaceDb, materialId).sensitivity;
}

/** Lists Materials in stable order. @param workspaceDb Workspace database. @returns Closed views. @throws A recovery error for an invalid pointer. */
export function listWorkspaceMaterials(workspaceDb: MaterialReadDb): WorkspaceMaterialView[] {
  const rows = materialTxAll<MaterialRow>(
    workspaceDb,
    `${MATERIAL_SELECT} WHERE workspace_id = ? ORDER BY created_at, material_id`,
    workspaceDb.workspaceId
  );
  rows.forEach((row) => {
    assertMaterialPointer(workspaceDb, row);
  });
  return rows.map(toMaterialView);
}

/** Reads one Material. @param workspaceDb Workspace database. @param materialId Material id. @returns Closed view. @throws A stale or recovery error for absent or invalid authority. */
export function getWorkspaceMaterial(
  workspaceDb: MaterialReadDb,
  materialId: string
): WorkspaceMaterialView {
  const row = requireMaterial(workspaceDb, materialId);
  assertMaterialPointer(workspaceDb, row);
  return toMaterialView(row);
}

/** Lists immutable revisions in stable order. @param workspaceDb Workspace database. @param materialId Material id. @returns Closed summaries. @throws A stale or recovery error for absent or invalid authority. */
export function listWorkspaceMaterialRevisions(
  workspaceDb: MaterialReadDb,
  materialId: string
): WorkspaceMaterialRevisionSummary[] {
  requireMaterial(workspaceDb, materialId);
  const rows = materialTxAll<RevisionRow>(
    workspaceDb,
    `${REVISION_SELECT} WHERE workspace_id = ? AND material_id = ? ORDER BY created_at, revision_id`,
    workspaceDb.workspaceId,
    materialId
  );
  rows.forEach(assertRevisionContent);
  return rows.map(toRevisionSummary);
}

/** Reads an exact revision. @param workspaceDb Workspace database. @param materialId Material id. @param revisionId Revision id. @returns Closed content view. @throws A stale or recovery error for absent or invalid authority. */
export function getWorkspaceMaterialRevision(
  workspaceDb: MaterialReadDb,
  materialId: string,
  revisionId: string
): WorkspaceMaterialRevisionView {
  requireMaterial(workspaceDb, materialId);
  const row = findRevision(workspaceDb, materialId, revisionId);
  if (!row) {
    throw materialError('stale', 'The requested Material revision does not exist.');
  }
  assertRevisionContent(row);
  return toRevisionView(row);
}

/** What this owner keeps of the Material of a Thread. What its Workers got is on record with them. */
export type BoundThreadMaterial = Omit<
  ThreadMaterialView,
  'lastWorkerSeenRevisionId' | 'currentTurnRevisionId'
>;

/** Reads a Thread's singular Material. @param workspaceDb Workspace database. @param threadId Thread id. @returns Closed projection or null. @throws A recovery error for invalid binding lineage. */
export function getThreadMaterial(
  workspaceDb: MaterialReadDb,
  threadId: string
): BoundThreadMaterial | null {
  const binding = materialTxGet<BindingRow>(
    workspaceDb,
    `${BINDING_SELECT} WHERE workspace_id = ? AND thread_id = ? AND binding_state = 'bound'`,
    workspaceDb.workspaceId,
    threadId
  );
  if (!binding) {
    return null;
  }
  const material = findMaterial(workspaceDb, binding.materialId);
  if (!material) {
    throw materialError('recovery_required', 'The bound Material authority is missing.');
  }
  const currentRevision = material.currentRevisionId
    ? findRevision(workspaceDb, material.materialId, material.currentRevisionId)
    : undefined;
  if (material.currentRevisionId && !currentRevision) {
    throw materialError('recovery_required', 'The bound Material current revision is missing.');
  }
  if (currentRevision) {
    assertRevisionContent(currentRevision);
  }
  assertBindingQueue(workspaceDb, binding, material);
  return {
    workspaceId: workspaceDb.workspaceId,
    threadId,
    resource: toMaterialView(material),
    currentRevision: currentRevision ? toRevisionSummary(currentRevision) : null,
    inclusionState: binding.inclusionState,
    latestQueuedRevisionId: binding.latestQueuedRevisionId,
  };
}

/** The Material revision that waits for the next Worker of a Thread. */
export interface QueuedThreadMaterial {
  readonly materialId: string;
  readonly title: string;
  readonly sensitivity: WorkspaceMaterialView['sensitivity'];
  /** Whether a person keeps it from the Worker. */
  readonly inclusionState: ThreadMaterialView['inclusionState'];
  /** Names the choice of the person. A later choice has another one. */
  readonly bindingMutationRequestId: string;
  readonly revision: {
    readonly revisionId: string;
    readonly parentRevisionId: string | null;
    readonly mediaType: WorkspaceMaterialRevisionView['mediaType'];
    readonly contentDigest: string;
    readonly content: string;
  };
}

function getQueuedThreadMaterial(
  workspaceDb: MaterialReadDb,
  threadId: string
): QueuedThreadMaterial | null {
  const binding = materialTxGet<BindingRow>(
    workspaceDb,
    `${BINDING_SELECT} WHERE workspace_id = ? AND thread_id = ? AND binding_state = 'bound'`,
    workspaceDb.workspaceId,
    threadId
  );
  if (!binding) return null;
  const material = requireMaterial(workspaceDb, binding.materialId);
  const { materialId, title, sensitivity } = material;
  const revision = assertBindingQueue(workspaceDb, binding, material);
  if (!revision) return null;
  const { revisionId, parentRevisionId, mediaType, contentDigest, content } = revision;
  return {
    materialId,
    title,
    sensitivity,
    inclusionState: binding.inclusionState,
    bindingMutationRequestId: binding.lastMutationRequestId,
    revision: { revisionId, parentRevisionId, mediaType, contentDigest, content },
  };
}

/**
 * Clears one post-verification queue only when its revision and mutation proof still match.
 *
 * @param workspaceDb Workspace database.
 * @param threadId Thread that owned the verified selection.
 * @param materialId Material named by the verified selection.
 * @param revisionId Revision named by the verified selection.
 * @param bindingMutationRequestId Binding proof named by the verified selection.
 * @returns `consumed` for an exact or already-cleared queue, otherwise `superseded` for later intent.
 * @throws A recovery error when the named binding is missing or contradicts the same proof.
 */
function consumeQueuedThreadMaterialRevision(
  workspaceDb: MaterialWriteDb,
  threadId: string,
  materialId: string,
  revisionId: string,
  bindingMutationRequestId: string
): 'consumed' | 'superseded' {
  assertMaterialWriteDb(workspaceDb);
  const consumed = materialTxRun(
    workspaceDb,
    `UPDATE thread_material_bindings
      SET latest_queued_revision_id = NULL
      WHERE workspace_id = ? AND thread_id = ? AND material_id = ?
        AND binding_state = 'bound' AND inclusion_state = 'included'
        AND latest_queued_revision_id = ? AND last_mutation_request_id = ?`,
    workspaceDb.workspaceId,
    threadId,
    materialId,
    revisionId,
    bindingMutationRequestId
  );
  if (consumed.changes === 1) {
    return 'consumed';
  }
  const binding = findBinding(workspaceDb, threadId, materialId);
  if (!binding) {
    throw materialError('recovery_required', 'The verified Material binding is missing.');
  }
  if (binding.lastMutationRequestId !== bindingMutationRequestId) {
    return 'superseded';
  }
  if (
    binding.bindingState === 'bound' &&
    binding.inclusionState === 'included' &&
    binding.latestQueuedRevisionId === null
  ) {
    return 'consumed';
  }
  throw materialError('recovery_required', 'The verified Material binding is contradictory.');
}

/** Creates a deterministic Material inside the registered storage worker transaction. */
function createWorkspaceMaterial(
  workspaceDb: MaterialWriteDb,
  input: CreateWorkspaceMaterialInput
): CreateWorkspaceMaterialResponse {
  assertMaterialWriteDb(workspaceDb);
  const materialId = deriveEntityId('mat', [
    'material.create',
    input.actor,
    workspaceDb.workspaceId,
    input.requestId,
  ]);
  if (findMaterial(workspaceDb, materialId)) {
    throw materialError('recovery_required', 'The request-owned Material has no receipt.');
  }
  materialTxRun(
    workspaceDb,
    `INSERT INTO workspace_materials (
      workspace_id, material_id, title, kind, current_revision_id, sensitivity,
      last_mutation_request_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    workspaceDb.workspaceId,
    materialId,
    input.title,
    input.kind,
    input.sensitivity,
    input.requestId,
    input.acceptedAt,
    input.acceptedAt
  );
  return { materialId };
}

/** Saves an immutable revision and coalesces bound queues strictly inside a worker `StorageWriteTx`. */
export function saveWorkspaceMaterialRevision(
  workspaceDb: MaterialWriteDb,
  input: SaveWorkspaceMaterialRevisionInput
): SaveWorkspaceMaterialRevisionResponse {
  assertMaterialWriteDb(workspaceDb);
  const revisionId = deriveEntityId('mrev', [
    'material.save',
    input.actor,
    workspaceDb.workspaceId,
    input.materialId,
    input.requestId,
  ]);
  if (findRevision(workspaceDb, input.materialId, revisionId)) {
    throw materialError('recovery_required', 'The request-owned revision has no receipt.');
  }
  assertMaterialUtf8Text(input.content);
  if (Buffer.byteLength(input.content, 'utf8') > CONTROL_MATERIAL_CONTENT_BYTES)
    throw new OperationError(
      'invalid_request',
      'Material content exceeds 16,777,216 UTF-8 bytes.',
      400
    );
  if (contentDigest(input.content) !== input.contentDigest) {
    throw materialError('source_digest_mismatch', 'Material content does not match its digest.');
  }
  const material = findMaterial(workspaceDb, input.materialId);
  if (!material) {
    throw materialError('stale', 'The requested Material does not exist.');
  }
  assertMaterialPointer(workspaceDb, material);
  const bindings = materialTxAll<BindingRow>(
    workspaceDb,
    `${BINDING_SELECT} WHERE workspace_id = ? AND material_id = ? AND binding_state = 'bound'`,
    workspaceDb.workspaceId,
    input.materialId
  );
  bindings.forEach((binding) => {
    assertBindingQueue(workspaceDb, binding, material);
  });
  if (material.currentRevisionId !== input.expectedRevisionId) {
    throw materialError('conflict', 'The Material current revision does not match the request.');
  }
  materialTxRun(
    workspaceDb,
    `INSERT INTO workspace_material_revisions (
      workspace_id, material_id, revision_id, parent_revision_id, media_type,
      content_digest, content, author_id, created_by_request_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    workspaceDb.workspaceId,
    input.materialId,
    revisionId,
    input.expectedRevisionId,
    material.kind === 'markdown' ? 'text/markdown' : 'text/plain',
    input.contentDigest,
    input.content,
    responsibleUserIdForActor(input.actor),
    input.requestId,
    input.acceptedAt
  );
  const pointer = materialTxRun(
    workspaceDb,
    `UPDATE workspace_materials
      SET current_revision_id = ?, last_mutation_request_id = ?, updated_at = ?
      WHERE workspace_id = ? AND material_id = ? AND current_revision_id IS ?`,
    revisionId,
    input.requestId,
    input.acceptedAt,
    workspaceDb.workspaceId,
    input.materialId,
    input.expectedRevisionId
  );
  if (pointer.changes !== 1) {
    throw materialError('conflict', 'The Material current revision changed concurrently.');
  }
  materialTxRun(
    workspaceDb,
    `UPDATE thread_material_bindings
      SET latest_queued_revision_id = ?, last_mutation_request_id = ?, updated_at = ?
      WHERE workspace_id = ? AND material_id = ? AND binding_state = 'bound'`,
    revisionId,
    input.requestId,
    input.acceptedAt,
    workspaceDb.workspaceId,
    input.materialId
  );
  return { materialId: input.materialId, revisionId };
}

/**
 * Gives the base of a proposal to the next Worker of the Thread, for a person who asked for more work
 * on it. That Worker can then propose again. A base that is not current any more is a conflict.
 */
export function queueProposalBase(
  workspaceDb: MaterialWriteDb,
  input: {
    readonly threadId: string;
    readonly materialId: string;
    readonly baseRevisionId: string;
    readonly requestId: string;
    readonly acceptedAt: string;
  }
): void {
  assertMaterialWriteDb(workspaceDb);
  const material = requireMaterial(workspaceDb, input.materialId);
  assertMaterialPointer(workspaceDb, material);
  if (material.currentRevisionId !== input.baseRevisionId)
    throw materialError('conflict', 'The Material changed after this proposal was made.');
  materialTxRun(
    workspaceDb,
    `UPDATE thread_material_bindings
      SET latest_queued_revision_id = ?, last_mutation_request_id = ?, updated_at = ?
      WHERE workspace_id = ? AND thread_id = ? AND material_id = ? AND binding_state = 'bound'`,
    input.baseRevisionId,
    input.requestId,
    input.acceptedAt,
    workspaceDb.workspaceId,
    input.threadId,
    input.materialId
  );
}

/** Binds a Material under an exact precondition inside the registered storage worker transaction. */
function bindThreadMaterial(
  workspaceDb: MaterialWriteDb,
  input: BindThreadMaterialInput
): BindThreadMaterialResponse {
  assertMaterialWriteDb(workspaceDb);
  const material = requireMaterial(workspaceDb, input.materialId);
  assertMaterialPointer(workspaceDb, material);
  const existing = findBinding(workspaceDb, input.threadId, input.materialId);
  assertFreshBinding(existing, input.requestId);
  if (existing?.bindingState === 'bound') {
    throw materialError('conflict', 'The Material binding state does not match the request.');
  }
  const bound = materialTxGet<BindingRow>(
    workspaceDb,
    `${BINDING_SELECT} WHERE workspace_id = ? AND thread_id = ? AND binding_state = 'bound'`,
    workspaceDb.workspaceId,
    input.threadId
  );
  if (bound) {
    throw materialError('conflict', 'The Thread already has a bound Material.');
  }
  if (existing) {
    materialTxRun(
      workspaceDb,
      `UPDATE thread_material_bindings SET
        binding_state = 'bound', latest_queued_revision_id = ?, inclusion_state = 'included',
        last_mutation_request_id = ?, updated_at = ?
        WHERE workspace_id = ? AND thread_id = ? AND material_id = ? AND binding_state = 'unbound'`,
      material.currentRevisionId,
      input.requestId,
      input.acceptedAt,
      workspaceDb.workspaceId,
      input.threadId,
      input.materialId
    );
  } else {
    materialTxRun(
      workspaceDb,
      `INSERT INTO thread_material_bindings (
        workspace_id, thread_id, material_id, binding_state, latest_queued_revision_id,
        inclusion_state, last_mutation_request_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'bound', ?, 'included', ?, ?, ?)`,
      workspaceDb.workspaceId,
      input.threadId,
      input.materialId,
      material.currentRevisionId,
      input.requestId,
      input.acceptedAt,
      input.acceptedAt
    );
  }
  return { materialId: input.materialId, threadId: input.threadId, outcome: 'bound' as const };
}

/** Unbinds a Material while retaining history inside the registered storage worker transaction. */
function unbindThreadMaterial(
  workspaceDb: MaterialWriteDb,
  input: UnbindThreadMaterialInput
): UnbindThreadMaterialResponse {
  assertMaterialWriteDb(workspaceDb);
  const material = requireMaterial(workspaceDb, input.materialId);
  assertMaterialPointer(workspaceDb, material);
  const binding = findBinding(workspaceDb, input.threadId, input.materialId);
  assertFreshBinding(binding, input.requestId);
  if (binding) {
    assertBindingQueue(workspaceDb, binding, material);
  }
  if (!binding || binding.bindingState !== input.expectedBindingState) {
    throw materialError('conflict', 'The Material binding state does not match the request.');
  }
  materialTxRun(
    workspaceDb,
    `UPDATE thread_material_bindings SET
      binding_state = 'unbound', latest_queued_revision_id = NULL, inclusion_state = 'included',
      last_mutation_request_id = ?, updated_at = ?
      WHERE workspace_id = ? AND thread_id = ? AND material_id = ? AND binding_state = 'bound'`,
    input.requestId,
    input.acceptedAt,
    workspaceDb.workspaceId,
    input.threadId,
    input.materialId
  );
  return { materialId: input.materialId, threadId: input.threadId, outcome: 'unbound' as const };
}

/** Excludes an exact queued revision inside the registered storage worker transaction. */
function excludeThreadMaterial(
  workspaceDb: MaterialWriteDb,
  input: ExcludeThreadMaterialInput
): ExcludeThreadMaterialResponse {
  assertMaterialWriteDb(workspaceDb);
  const material = requireMaterial(workspaceDb, input.materialId);
  assertMaterialPointer(workspaceDb, material);
  const binding = findBinding(workspaceDb, input.threadId, input.materialId);
  assertFreshBinding(binding, input.requestId);
  if (binding) {
    assertBindingQueue(workspaceDb, binding, material);
  }
  if (
    !binding ||
    binding.bindingState !== input.expectedBindingState ||
    binding.inclusionState !== input.expectedInclusionState ||
    binding.latestQueuedRevisionId !== input.expectedQueuedRevisionId
  ) {
    throw materialError('conflict', 'The queued Material binding does not match the request.');
  }
  materialTxRun(
    workspaceDb,
    `UPDATE thread_material_bindings SET
      inclusion_state = 'excluded', last_mutation_request_id = ?, updated_at = ?
      WHERE workspace_id = ? AND thread_id = ? AND material_id = ?
        AND binding_state = 'bound' AND inclusion_state = 'included'
        AND latest_queued_revision_id = ?`,
    input.requestId,
    input.acceptedAt,
    workspaceDb.workspaceId,
    input.threadId,
    input.materialId,
    input.expectedQueuedRevisionId
  );
  return { materialId: input.materialId, threadId: input.threadId, outcome: 'excluded' as const };
}

/** Restores an excluded queue inside the registered storage worker transaction. */
function restoreThreadMaterial(
  workspaceDb: MaterialWriteDb,
  input: RestoreThreadMaterialInput
): RestoreThreadMaterialResponse {
  assertMaterialWriteDb(workspaceDb);
  const material = requireMaterial(workspaceDb, input.materialId);
  assertMaterialPointer(workspaceDb, material);
  const binding = findBinding(workspaceDb, input.threadId, input.materialId);
  assertFreshBinding(binding, input.requestId);
  if (binding) {
    assertBindingQueue(workspaceDb, binding, material);
  }
  if (
    !binding ||
    binding.bindingState !== input.expectedBindingState ||
    binding.inclusionState !== input.expectedInclusionState
  ) {
    throw materialError('conflict', 'The Material inclusion state does not match the request.');
  }
  materialTxRun(
    workspaceDb,
    `UPDATE thread_material_bindings SET
      inclusion_state = 'included', last_mutation_request_id = ?, updated_at = ?
      WHERE workspace_id = ? AND thread_id = ? AND material_id = ?
        AND binding_state = 'bound' AND inclusion_state = 'excluded'`,
    input.requestId,
    input.acceptedAt,
    workspaceDb.workspaceId,
    input.threadId,
    input.materialId
  );
  return { materialId: input.materialId, threadId: input.threadId, outcome: 'included' as const };
}

/** Finds one Material row. @param db Workspace database. @param id Material id. @returns Row or undefined. */
function findMaterial(db: MaterialReadDb, id: string): MaterialRow | undefined {
  return materialTxGet<MaterialRow>(
    db,
    `${MATERIAL_SELECT} WHERE workspace_id = ? AND material_id = ?`,
    db.workspaceId,
    id
  );
}

/** Requires one Material row. @param db Workspace database. @param id Material id. @returns Row. @throws A stale error when absent. */
function requireMaterial(db: MaterialReadDb, id: string): MaterialRow {
  const row = findMaterial(db, id);
  if (!row) {
    throw materialError('stale', 'The requested Material does not exist.');
  }
  return row;
}

/** Finds one revision row. @param db Workspace database. @param materialId Material id. @param revisionId Revision id. @returns Row or undefined. */
function findRevision(
  db: MaterialReadDb,
  materialId: string,
  revisionId: string
): RevisionRow | undefined {
  return materialTxGet<RevisionRow>(
    db,
    `${REVISION_SELECT} WHERE workspace_id = ? AND material_id = ? AND revision_id = ?`,
    db.workspaceId,
    materialId,
    revisionId
  );
}

/** Finds one binding row. @param db Workspace database. @param threadId Thread id. @param materialId Material id. @returns Row or undefined. */
function findBinding(
  db: MaterialReadDb,
  threadId: string,
  materialId: string
): BindingRow | undefined {
  return materialTxGet<BindingRow>(
    db,
    `${BINDING_SELECT} WHERE workspace_id = ? AND thread_id = ? AND material_id = ?`,
    db.workspaceId,
    threadId,
    materialId
  );
}

/** Rejects request-owned binding state without a receipt. @param row Existing binding. @param requestId Request id. @throws A recovery error for matching proof. */
function assertFreshBinding(row: BindingRow | undefined, requestId: string): void {
  if (row?.lastMutationRequestId === requestId) {
    throw materialError('recovery_required', 'The request-owned binding has no receipt.');
  }
}

/** Verifies a Material pointer. @param db Workspace database. @param row Material row. @throws A recovery error for invalid authority. */
function assertMaterialPointer(db: MaterialReadDb, row: MaterialRow): void {
  if (!row.currentRevisionId) {
    return;
  }
  const revision = findRevision(db, row.materialId, row.currentRevisionId);
  if (!revision) {
    throw materialError('recovery_required', 'The Material current revision is missing.');
  }
  assertRevisionContent(revision);
}

/** Verifies a queued revision. @param db Workspace database. @param row Binding row. @param material Owning Material. @returns Verified revision or undefined for an empty queue. @throws A recovery error for invalid authority. */
function assertBindingQueue(
  db: MaterialReadDb,
  row: BindingRow,
  material: MaterialRow
): RevisionRow | undefined {
  if (!row.latestQueuedRevisionId) {
    return undefined;
  }
  if (row.latestQueuedRevisionId !== material.currentRevisionId) {
    throw materialError('recovery_required', 'The bound Material queue is not current.');
  }
  const revision = findRevision(db, row.materialId, row.latestQueuedRevisionId);
  if (!revision) {
    throw materialError('recovery_required', 'The bound Material queue revision is missing.');
  }
  assertRevisionContent(revision);
  return revision;
}

/** Verifies stored revision bytes. @param row Revision row. @throws A recovery error for a digest mismatch. */
function assertRevisionContent(row: RevisionRow): void {
  if (contentDigest(row.content) !== row.contentDigest) {
    throw materialError('recovery_required', 'The stored Material revision digest is invalid.');
  }
}

/** Projects a closed Material view. @param row Authority row. @returns Public view. */
function toMaterialView(row: MaterialRow): WorkspaceMaterialView {
  return {
    workspaceId: row.workspaceId,
    materialId: row.materialId,
    title: row.title,
    kind: row.kind,
    currentRevisionId: row.currentRevisionId,
    sensitivity: row.sensitivity,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Projects a closed revision summary. @param row Authority row. @returns Public summary. */
function toRevisionSummary(row: RevisionRow): WorkspaceMaterialRevisionSummary {
  return {
    workspaceId: row.workspaceId,
    materialId: row.materialId,
    revisionId: row.revisionId,
    parentRevisionId: row.parentRevisionId,
    mediaType: row.mediaType,
    contentDigest: row.contentDigest,
    authorId: row.authorId,
    createdAt: row.createdAt,
  };
}

/** Projects a closed exact revision. @param row Authority row. @returns Public view. */
function toRevisionView(row: RevisionRow): WorkspaceMaterialRevisionView {
  return {
    ...toRevisionSummary(row),
    content: row.content,
    judgements: JudgementRecordReaderSchema.array().parse(JSON.parse(row.judgementsJson)),
  };
}

/** Computes the exact UTF-8 digest. @param content Canonical content. @returns SHA-256 digest. */
function contentDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** Creates one S16 error. @param code Stable code. @param message Failure summary. @returns Typed error. */
function materialError(
  code: WorkspaceMaterialErrorCode,
  message: string,
  options?: ErrorOptions
): Error & { readonly code: WorkspaceMaterialErrorCode; readonly status: 400 | 409 } {
  return new WorkspaceMaterialError(code, message, options);
}
