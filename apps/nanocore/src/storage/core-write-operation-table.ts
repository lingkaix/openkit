import { isDeepStrictEqual } from 'node:util';
import {
  type CoreObjectName,
  type CoreOwnerModuleId,
  getCoreObjectContract,
  type LifecycleEdgeId,
  LifecycleGateError,
  type LifecycleGateErrorCode,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import { BootConfigError } from '../config/mode.js';
import {
  asReadOnlyTx,
  assertSynchronousValue,
  type ControlStoreBusyCheckpointProgress,
  type ControlStoreBusyDiagnostic,
  ControlStoreBusyError,
  type ControlStoreBusyLimitingCondition,
  ControlStoreNoSpaceError,
  type ControlStoreReadOptions,
  type ControlStoreWriteOptions,
  controlStoreBusyMessage,
  controlStoreDriverFailure,
  controlStoreFor,
  executeRunnerStatement,
  grownTurnStreams,
  markStorageTxAborted,
  type RejectAsync,
  runUnderRunnerReceiptDeleteBarrier,
  type StorageReadTx,
  type StorageScope,
  type StorageStatementRunResult,
  type StorageWriteTx,
  type SyncValue,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';
import {
  assertLifecycleEffects,
  declareLifecycleEffects,
  hasLifecycleObjectBinding,
  type LifecycleEffect,
} from './lifecycle-commit-p03.js';
import {
  type StorageErrorDiagnostic,
  StorageOperationRefusalError,
} from './storage-operation-refusal.js';
import { APPROVED_STORAGE_REFUSALS, type ApprovedStorageRefusalCode } from './storage-refusals.js';

export type { StorageReadTx, StorageScope, StorageWriteTx, SyncValue };

/** Default command-receipt retention window (7 days, A-PRT-102). */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const RUNNER_RECEIPT_DELETE_MAX_KEYS = 256;

/**
 * Deletes up to 256 explicitly verified expired `idempotency_requests` rows under the exclusive
 * runner receipt-delete barrier inside an active `ControlStore.write` transaction (S3 §4.5).
 * Lives in `core-write-operation-table.ts` as the single writer of `idempotency_requests`.
 */
export function executeRunnerIdempotencyReceiptDelete(
  tx: StorageWriteTx,
  nowIso: string,
  requestKeys: readonly string[]
): StorageStatementRunResult {
  if (
    typeof nowIso !== 'string' ||
    nowIso.length === 0 ||
    !Array.isArray(requestKeys) ||
    requestKeys.length === 0 ||
    requestKeys.length > RUNNER_RECEIPT_DELETE_MAX_KEYS
  ) {
    markStorageTxAborted(tx);
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  const uniqueKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of requestKeys) {
    if (typeof key !== 'string' || key.length === 0 || seen.has(key)) {
      markStorageTxAborted(tx);
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    seen.add(key);
    uniqueKeys.push(key);
  }
  const placeholders = uniqueKeys.map(() => '?').join(', ');
  const fixedSql = `DELETE FROM idempotency_requests
WHERE expires_at IS NOT NULL
  AND expires_at <= ?
  AND request_key IN (
    SELECT request_key
    FROM idempotency_requests
    WHERE expires_at IS NOT NULL
      AND expires_at <= ?
      AND request_key IN (${placeholders})
  )`;
  return runUnderRunnerReceiptDeleteBarrier(tx, (sqlite) =>
    sqlite.prepare(fixedSql).run(nowIso, nowIso, ...uniqueKeys)
  );
}

/** Closed metadata read back from `idempotency_requests` (never raw response snapshots). */
export interface StoredIdempotencyReceipt {
  readonly requestKey: string;
  readonly commandName: string;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

/**
 * The only commands whose receipts keep more than their identity. Each has a clause that names the
 * exact members: A-PRT-116 for the preparation, and the record of the first decision (A-PRT-105) for
 * the deletion, because a later settlement changes the Volume.
 */
const RECEIPTS_WITH_FACTS: ReadonlySet<string> = new Set([
  'worker_environment.prepare',
  'worker_environment.purge',
]);

/** Reads what a stored receipt keeps, or null when it proves nothing: absent, other or newer facts. */
export function findKeptFacts<T>(
  schema: z.ZodType<T>,
  tx: StorageReadTx,
  requestKey: string
): T | null {
  const row = tx.get<{ readonly version: number; readonly json: string | null }>(
    `SELECT schema_version AS version, response_json AS json
     FROM idempotency_requests WHERE request_key = ?`,
    requestKey
  );
  if (row?.version !== 1 || row.json === null) return null;
  try {
    return schema.safeParse(JSON.parse(row.json)).data ?? null;
  } catch {
    return null;
  }
}

/** Reads what a stored receipt keeps, and refuses a receipt that proves nothing. */
export function readKeptFacts<T>(
  schema: z.ZodType<T>,
  tx: StorageReadTx,
  requestKey: string,
  owner?: CoreOwnerModuleId
): T {
  const kept = findKeptFacts(schema, tx, requestKey);
  if (kept !== null) return kept;
  throw new StorageOperationRefusalError('recovery_required', {
    owner,
    check: 'receipt-facts',
    stage: 'replay',
  });
}

/** Authoritative receipt identity derived from a validated operation payload. */
export interface ReceiptDescriptor {
  readonly requestId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly responseKind: string;
  readonly responseId: string;
}

export {
  type StorageErrorDiagnostic,
  StorageOperationRefusalError,
} from './storage-operation-refusal.js';
export { APPROVED_STORAGE_REFUSALS, type ApprovedStorageRefusalCode };

/**
 * Mandatory current-authority decision returned synchronously by every registered operation's
 * `authorize` (and `receipt.authorizeReplay`) before any write handler runs or data is disclosed
 * (CR-STORAGE-INV-1222 #2, A2).
 */
export type StorageAuthorityDecision<TGrant = unknown> =
  | {
      readonly allowed: true;
      readonly grant: SyncValue<TGrant>;
    }
  | {
      readonly allowed: false;
      readonly refusal?: ApprovedStorageRefusalCode | undefined;
    };

/** The Workspace, person or NanoHost store whose database a Core operation reads as well. */
export type StorageRecordOwner =
  | { readonly scope: 'nanohost' }
  | {
      readonly scope: 'workspace';
      readonly workspaceId: string;
      readonly optional?: true | undefined;
    }
  | { readonly scope: 'user'; readonly userId: string };

/** One Workspace read view requested alongside a Core or Workspace operation. */
export interface WorkspaceViewRequest {
  readonly workspaceId: string;
  readonly expectedGeneration?: number | undefined;
}

/** Context supplied to every registered off-Main synchronous write handler. */
export interface StorageWriteContext {
  readonly tx: StorageWriteTx;
  readonly readTx: StorageReadTx;
  readonly dbKey: string;
  readonly scope: StorageScope;
  readonly generation: number | undefined;
  readonly now: string;
  /** Private publication directory, supplied only by the worker while creating an app. */
  readonly appStage?: string | undefined;
  readonly workspaceTx?: StorageReadTx | undefined;
  /** See `readsCore`. */
  readonly coreTx?: StorageReadTx | undefined;
  /** See `readsNanoHost`. */
  readonly nanohostTx?: StorageReadTx | undefined;
  /** True when `readsNanoHost: 'optional'` observed a lost or unreadable NanoHost store. */
  readonly nanohostUnavailable?: boolean | undefined;
  /** See `readsOwnerOf`. */
  readonly ownerTx?: StorageReadTx | undefined;
  /** See `readsWorkspacesOf`. Coincident target Workspace reuses `readTx`. */
  readonly workspaceViews?: ReadonlyMap<string, StorageReadTx> | undefined;
  readonly dataRoot?: string | undefined;
  /** Authoritative running Core mode supplied by the boot/storage-client owner, never caller payloads. */
  readonly coreMode?: 'local' | 'server' | undefined;
}

/** Context supplied to every registered off-Main synchronous read handler. */
export interface StorageReadContext {
  readonly tx: StorageReadTx;
  readonly dbKey: string;
  readonly scope: StorageScope;
  readonly generation: number | undefined;
  /** Transaction clock ISO timestamp (`ctx.now`) shared across write effects and handlers. */
  readonly now?: string | undefined;
  /** The active Workspace of a Light App, which holds the members that decide about its access. */
  readonly workspaceTx?: StorageReadTx | undefined;
  /** See `readsCore`. */
  readonly coreTx?: StorageReadTx | undefined;
  /** See `readsNanoHost`. */
  readonly nanohostTx?: StorageReadTx | undefined;
  /** True when `readsNanoHost: 'optional'` observed a lost or unreadable NanoHost store. */
  readonly nanohostUnavailable?: boolean | undefined;
  /** See `readsOwnerOf`. */
  readonly ownerTx?: StorageReadTx | undefined;
  /** See `readsWorkspacesOf`. Coincident target Workspace reuses `tx`. */
  readonly workspaceViews?: ReadonlyMap<string, StorageReadTx> | undefined;
  /** The data root that the storage worker serves. Prefer it to a path in the payload. */
  readonly dataRoot?: string | undefined;
  /** Authoritative running Core mode supplied by the boot/storage-client owner, never caller payloads. */
  readonly coreMode?: 'local' | 'server' | undefined;
}

/** Registered write receipt contract (CR-STORAGE-INV-1222 #2, #5): declared on the operation, never optional by missing table. */
export type StorageReceiptContract<TPayload = unknown, TReplayGrant = unknown> =
  | { readonly mode: 'none' }
  | {
      readonly mode: 'required';
      readonly commandName: string;
      /**
       * How long a repeat finds this receipt; 7 days when omitted. `null` keeps it forever, for a
       * sender that may repeat at any time. The receipt table allows that only for named commands.
       */
      readonly ttlMs?: number | null | undefined;
      readonly keyFromInput: RejectAsync<(payload: TPayload) => SyncValue<ReceiptDescriptor>>;
      /**
       * Facts of the first attempt that its receipt keeps, for the few commands with a clause that
       * allows it. Never content, a credential or an answer.
       */
      readonly kept?:
        | { readonly schema: z.ZodType; readonly of: (payload: TPayload) => unknown }
        | undefined;
      /**
       * Mandatory current replay read-authority decision (distinct from mutation permission, A2).
       * Runs inside the read-only view BEFORE revealing `idempotency_key_conflict` or projecting data.
       */
      readonly authorizeReplay: RejectAsync<
        (
          ctx: StorageReadContext,
          payload: TPayload,
          /** Null when the owner's records, not a receipt, prove the earlier request. */
          receipt: StoredIdempotencyReceipt | null
        ) => SyncValue<StorageAuthorityDecision<TReplayGrant>>
      >;
      /**
       * The input field with an id that the caller allocates anew for each attempt. It is not part of
       * what the request means. A repeat gets the id of the first attempt in this field, from the
       * receipt, so both answer with the same record.
       */
      readonly allocatedIdField?: (keyof TPayload & string) | undefined;
      /**
       * Looks in the owner's own records for an earlier request with this key, when no valid receipt
       * tells about one. The time that has passed proves nothing (A-PRT-104/105/106).
       *
       * Every path names its outcome, so a check that was not made never counts as a request that
       * never ran. A refusal that it throws is told only to a caller who may make the change.
       */
      readonly checkPriorEffectOnMiss: RejectAsync<
        (
          tx: StorageReadTx,
          payload: TPayload,
          expiredReceipt: StoredIdempotencyReceipt | null,
          /** The instant used to classify the receipt, before any owner reads. */
          nowMs: number
        ) => SyncValue<EarlierRequest>
      >;
    };

/** What the records of an owner prove about an earlier request with this key that has no receipt. */
export type EarlierRequest =
  /**
   * The records are complete and hold no such request, and a stale resend can neither undo a later
   * change nor repeat an effect. The request runs as a new one.
   */
  | 'never-happened'
  /** It may have had an effect that the records do not prove. Nobody runs it again. */
  | 'unknown'
  /**
   * It asked for the same, and it is done or accepted. The answer is the record that it names, as it
   * is now.
   */
  | { readonly repeats: string }
  /** It asked for something else, or nothing tells what it asked. The key is spent. */
  | 'key-used';

/**
 * Compares what an earlier request asked with what this one asks. Give it immutable facts of the
 * earlier request only, because a record can have changed since.
 */
export function compareWithEarlier(
  repeats: string,
  earlier: unknown,
  now: unknown
): EarlierRequest {
  return sha256CanonicalJson(earlier) === sha256CanonicalJson(now) ? { repeats } : 'key-used';
}

/**
 * The outcome for a command that leaves nothing behind but its receipt. An expired receipt shows
 * that the request was here once, and nothing shows what became of it.
 *
 * So the expired row is the identity of the request that its owner has to keep while a late repeat can
 * undo a later change (A-PRT-104). Nothing prunes these rows. Whoever adds pruning has to keep them.
 */
export const onlyReceiptTells = (expired: StoredIdempotencyReceipt | null): EarlierRequest =>
  expired ? 'unknown' : 'never-happened';

/** Where a write's answer comes from. `receipt` is the stored receipt of a receipted write. */
export interface StorageAnswerSource<TWritten = unknown> {
  /** What the handler returned. A receipted write has none: its first and repeated answers are equal. */
  readonly written: TWritten;
  readonly receipt: StoredIdempotencyReceipt | null;
  /** Read context of the write transaction, for projections that read sibling owner views. */
  readonly readCtx?: StorageReadContext | undefined;
}

/**
 * Binds what a write answers to what its request named.
 *
 * The operation table reads `requested` before the handler runs and compares it with `key` of the
 * finished answer. The handler takes part in neither, so its mistake is a refused write and never a
 * success that names another record.
 */
export interface StorageAnswerContract<TPayload = unknown, TWritten = unknown, TResult = unknown> {
  /** The record that the admitted request names, or null when it names none. */
  readonly requested: (ctx: StorageReadContext, payload: TPayload) => string | null;
  /** The record that an answer names, or null when it names none, for example a refusal. */
  readonly key: (result: TResult, payload: TPayload) => string | null;
  /**
   * Optional single top-level field attached by the operation table ONLY on a fresh receipted write
   * from the handler's return value (omitted on replay). Refused with an integrity fault if the
   * projected answer already contains this field.
   */
  readonly freshWriteField?: string | undefined;
  /**
   * Builds the answer from stored rows after the write. Required with a receipt, where it answers the
   * first and every repeated request, and with stateful lifecycle objects.
   */
  readonly project?:
    | ((tx: StorageReadTx, payload: TPayload, source: StorageAnswerSource<TWritten>) => TResult)
    | undefined;
}

/** Answer of a write that reports no record, such as a count, a flag or nothing. */
export const ANSWERS_NO_RECORD = {
  requested: () => null,
  key: () => null,
} as const satisfies StorageAnswerContract<never, never, never>;

/** Synchronous write callback; Promise / thenable results are excluded at compile time and runtime. */
export type StorageWriteHandler<TPayload = unknown, TResult = unknown, TGrant = unknown> = (
  ctx: StorageWriteContext,
  payload: TPayload,
  grant: TGrant
) => SyncValue<TResult>;

/** Synchronous read callback; Promise / thenable results are excluded at compile time and runtime. */
export type StorageReadHandler<TPayload = unknown, TResult = unknown, TGrant = unknown> = (
  ctx: StorageReadContext,
  payload: TPayload,
  grant: TGrant
) => SyncValue<TResult>;

/**
 * Objects of another owner that an operation may change together with its own, in one transaction.
 *
 * A Host that is lost or fenced decides at the same moment for everything that ran on it, and a second
 * transaction could be missing after a crash. Each change still goes through the binding, the guard
 * and the declared effects of the object's own owner; that owner exports the step that makes it.
 */
const COUPLED_OBJECTS: Readonly<Partial<Record<CoreOwnerModuleId, readonly CoreObjectName[]>>> = {
  Hosts: ['Sandbox', 'SandboxParticipant', 'Volume'],
  // The end of a call to a tool server of the team, and the Item that shows it in its Turn, are one fact.
  Gateway: ['Turn', 'Item'],
  // The end of a membership ends the requests that waited for that person. An archive and a restore end
  // all open work of the Workspace.
  Workspace: ['Gate', 'Turn', 'Item', 'Agent', 'Goal', 'Task'],
};

/** The Workspace that a database belongs to: its own database and those of its Light Apps. */
export function workspaceIdOf(dbKey: string): string | null {
  const [kind, id] = dbKey.split(':');
  return (kind === 'workspace' || kind === 'app') && id ? id : null;
}

/** Declared write operation spec bound to its deciding owner, authority decision, families, validators, receipt, and lifecycle objects. */
export interface StorageWriteSpec<
  TOp extends string = string,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
  TGrant = unknown,
  TReplayGrant = unknown,
  TWritten = TResult,
> {
  readonly kind: 'write';
  readonly op: TOp;
  readonly families: readonly [TScope, ...TScope[]];
  readonly lifecycleObjects?: readonly CoreObjectName[] | undefined;
  /** Allows a receipt-backed app write to initialize its own absent database. */
  readonly createsApp?: true | undefined;
  /**
   * Names the Workspace that must be frozen while a Core operation decides, so that the facts it
   * was given about that Workspace still hold. The worker checks its own freeze, not the caller.
   */
  readonly whileFrozen?: ((payload: TPayload) => string) | undefined;
  /**
   * Admits the write while its Workspace is archiving, to end work that is still open there. It has
   * no effect on a target that belongs to no Workspace.
   */
  readonly whileArchiving?: true | undefined;
  /** Lets the handler use `changeTables`. Only an app database has tables that change in use. */
  readonly changesTables?: true | undefined;
  /**
   * Gives a Workspace or NanoHost operation a view of the Core database as `coreTx`, for a deciding fact that
   * only Core stores, such as whether a User is active. One worker runs all storage work in turn, so
   * no Core write can come between that read and this commit. It is a read only: the two databases
   * still commit separately.
   */
  readonly readsCore?: true | undefined;
  /**
   * Gives a Core or Workspace operation a read-only view of the NanoHost store as `nanohostTx`, or
   * undefined when no NanoHost store was ever created.
   */
  readonly readsNanoHost?: true | 'optional' | undefined;
  /**
   * Gives a Core operation a view of one Workspace, person or NanoHost database as `ownerTx`, for a
   * deciding fact that only that owner stores, such as whether a grant is still active. It holds for
   * the same reason as `readsCore`: nothing can change that fact between the read and this commit, so
   * Core needs no copy of it. Null names no owner. There is no `ownerTx` then, and none either when
   * the Workspace has no active database or no NanoHost store was ever created; an operation that
   * needs the fact must refuse in these cases. A lost or damaged store refuses the operation itself.
   */
  readonly readsOwnerOf?: ((payload: TPayload) => StorageRecordOwner | null) | undefined;
  /**
   * Gives a Core or Workspace operation read-only views of the named active Workspaces in
   * `workspaceViews`, deduplicated and ordered by Workspace ID through commit. A request naming
   * the target Workspace itself reuses its own transaction read view. Missing, inactive, frozen,
   * or generation-mismatched Workspaces refuse before the operation starts.
   */
  readonly readsWorkspacesOf?: ((payload: TPayload) => readonly WorkspaceViewRequest[]) | undefined;
  /**
   * Optional synchronous final authority or expiry check run after handler, receipt write, and
   * answer projection, immediately before `COMMIT`. Throwing rolls back without committing.
   */
  readonly beforeCommit?:
    | RejectAsync<(ctx: StorageReadContext, payload: TPayload, grant: TGrant) => SyncValue<void>>
    | undefined;
  /**
   * The exact lifecycle subjects that this write changes, from the admitted payload and current rows.
   * Required with a stateful `lifecycleObjects`. It runs after authority and before the handler, so
   * the handler can neither choose another subject nor succeed without a required change.
   */
  readonly effects?:
    | RejectAsync<
        (ctx: StorageReadContext, payload: TPayload) => SyncValue<readonly LifecycleEffect[]>
      >
    | undefined;
  readonly validateInput: (payload: unknown) => SyncValue<TPayload>;
  readonly bindSubject: (payload: TPayload) => SyncValue<string>;
  readonly authorize: RejectAsync<
    (ctx: StorageReadContext, payload: TPayload) => SyncValue<StorageAuthorityDecision<TGrant>>
  >;
  readonly validateOutput: (value: unknown, grant?: TGrant | TReplayGrant) => SyncValue<TResult>;
  readonly answer: StorageAnswerContract<TPayload, TWritten, TResult>;
  readonly receipt: StorageReceiptContract<TPayload, TReplayGrant>;
  readonly handler: StorageWriteHandler<TPayload, TWritten, TGrant>;
}

/** Any declared operation spec within an owner bundle. */
export type AnyStorageOperationSpec =
  | {
      readonly kind: 'write';
      readonly op: string;
      readonly families: readonly [StorageScope, ...StorageScope[]];
      readonly lifecycleObjects?: readonly CoreObjectName[] | undefined;
      readonly whileFrozen?: ((payload: never) => string) | undefined;
      readonly whileArchiving?: true | undefined;
      readonly changesTables?: true | undefined;
      readonly createsApp?: true | undefined;
      readonly readsCore?: true | undefined;
      readonly readsNanoHost?: true | 'optional' | undefined;
      readonly readsOwnerOf?: ((payload: never) => StorageRecordOwner | null) | undefined;
      readonly readsWorkspacesOf?:
        | ((payload: never) => readonly WorkspaceViewRequest[])
        | undefined;
      readonly beforeCommit?:
        | ((ctx: StorageReadContext, payload: never, grant: never) => void)
        | undefined;
      readonly effects?: ((ctx: StorageReadContext, payload: never) => unknown) | undefined;
      readonly validateInput: (payload: unknown) => unknown;
      readonly bindSubject: (payload: never) => string;
      readonly authorize: (
        ctx: StorageReadContext,
        payload: never
      ) => StorageAuthorityDecision<unknown>;
      readonly validateOutput: (value: unknown, grant?: never) => unknown;
      readonly answer: {
        readonly requested: (ctx: StorageReadContext, payload: never) => string | null;
        readonly key: (result: never, payload: never) => string | null;
        readonly freshWriteField?: string | undefined;
        readonly project?:
          | ((tx: StorageReadTx, payload: never, source: StorageAnswerSource<never>) => unknown)
          | undefined;
      };
      readonly receipt:
        | { readonly mode: 'none' }
        | {
            readonly mode: 'required';
            readonly commandName: string;
            readonly ttlMs?: number | null | undefined;
            readonly keyFromInput: (payload: never) => ReceiptDescriptor;
            readonly kept?:
              | { readonly schema: z.ZodType; readonly of: (payload: never) => unknown }
              | undefined;
            readonly allocatedIdField?: string | undefined;
            readonly authorizeReplay: (
              ctx: StorageReadContext,
              payload: never,
              receipt: StoredIdempotencyReceipt | null
            ) => StorageAuthorityDecision<unknown>;
            readonly checkPriorEffectOnMiss: (
              tx: StorageReadTx,
              payload: never,
              expiredReceipt: StoredIdempotencyReceipt | null,
              nowMs: number
            ) => EarlierRequest;
          };
      readonly handler: (ctx: StorageWriteContext, payload: never, grant: never) => unknown;
    }
  | {
      readonly kind: 'read';
      readonly op: string;
      readonly families: readonly [StorageScope, ...StorageScope[]];
      readonly readsCore?: true | undefined;
      readonly readsNanoHost?: true | 'optional' | undefined;
      readonly readsOwnerOf?: ((payload: never) => StorageRecordOwner | null) | undefined;
      readonly validateInput: (payload: unknown) => unknown;
      readonly bindSubject: (payload: never) => string;
      readonly authorize: (
        ctx: StorageReadContext,
        payload: never
      ) => StorageAuthorityDecision<unknown>;
      readonly validateOutput: (value: unknown, grant: never) => unknown;
      readonly handler: (ctx: StorageReadContext, payload: never, grant: never) => unknown;
    };

/** Sealed compile-time & runtime token for invoking one registered write operation on Main. */
export interface StorageWriteOperationToken<
  TOp extends string = string,
  TOwner extends CoreOwnerModuleId = CoreOwnerModuleId,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'write';
  readonly op: TOp;
  readonly owner: TOwner;
  readonly families: readonly TScope[];
  readonly joinsBackupPause?: true;
  readonly __payload?: (payload: TPayload) => void;
  readonly __result?: () => SyncValue<TResult>;
}

/** Sealed compile-time & runtime token for invoking one registered read operation on Main. */
export interface StorageReadOperationToken<
  TOp extends string = string,
  TOwner extends CoreOwnerModuleId = CoreOwnerModuleId,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'read';
  readonly op: TOp;
  readonly owner: TOwner;
  readonly families: readonly TScope[];
  readonly __payload?: (payload: TPayload) => void;
  readonly __result?: () => SyncValue<TResult>;
}

type TokenForSpec<TOwner extends CoreOwnerModuleId, TSpec> = TSpec extends {
  readonly kind: 'write';
  readonly op: infer TOp extends string;
  readonly families: readonly (infer TScope extends StorageScope)[];
  readonly validateInput: (payload: unknown) => infer TPayload;
  readonly handler: (ctx: StorageWriteContext, payload: never, grant: never) => infer TWritten;
}
  ? StorageWriteOperationToken<
      TOp,
      TOwner,
      TScope,
      TPayload,
      TSpec extends { readonly answer: { readonly project: (...args: never[]) => infer TResult } }
        ? TResult
        : TWritten
    >
  : TSpec extends {
        readonly kind: 'read';
        readonly op: infer TOp extends string;
        readonly families: readonly (infer TScope extends StorageScope)[];
        readonly validateInput: (payload: unknown) => infer TPayload;
        readonly handler: (ctx: StorageReadContext, payload: never, grant: never) => infer TResult;
      }
    ? StorageReadOperationToken<TOp, TOwner, TScope, TPayload, TResult>
    : never;

interface RegisteredWriteEntry {
  readonly kind: 'write';
  readonly op: string;
  readonly owner: CoreOwnerModuleId;
  readonly families: ReadonlySet<StorageScope>;
  readonly readsCore?: true | undefined;
  readonly readsNanoHost?: true | 'optional' | undefined;
  readonly readsOwnerOf?: ((payload: unknown) => StorageRecordOwner | null) | undefined;
  readonly readsWorkspacesOf?: ((payload: unknown) => readonly WorkspaceViewRequest[]) | undefined;
  readonly beforeCommit?:
    | ((ctx: StorageReadContext, payload: unknown, grant: unknown) => void)
    | undefined;
  readonly lifecycleObjects?: readonly CoreObjectName[] | undefined;
  readonly whileFrozen?: ((payload: unknown) => string) | undefined;
  readonly whileArchiving?: true | undefined;
  readonly changesTables?: true | undefined;
  readonly createsApp?: true | undefined;
  readonly effects?:
    | ((ctx: StorageReadContext, payload: unknown) => readonly LifecycleEffect[])
    | undefined;
  readonly validateInput: (payload: unknown) => unknown;
  readonly bindSubject: (payload: unknown) => string;
  readonly authorize: (
    ctx: StorageReadContext,
    payload: unknown
  ) => StorageAuthorityDecision<unknown>;
  readonly validateOutput: (value: unknown, grant?: unknown) => unknown;
  readonly answer: StorageAnswerContract;
  readonly receipt: StorageReceiptContract;
  readonly handler: StorageWriteHandler<unknown, unknown, unknown>;
}

interface RegisteredReadEntry {
  readonly kind: 'read';
  readonly op: string;
  readonly owner: CoreOwnerModuleId;
  readonly families: ReadonlySet<StorageScope>;
  readonly readsCore?: true | undefined;
  readonly readsNanoHost?: true | 'optional' | undefined;
  readonly readsOwnerOf?: ((payload: unknown) => StorageRecordOwner | null) | undefined;
  readonly validateInput: (payload: unknown) => unknown;
  readonly bindSubject: (payload: unknown) => string;
  readonly authorize: (
    ctx: StorageReadContext,
    payload: unknown
  ) => StorageAuthorityDecision<unknown>;
  readonly validateOutput: (value: unknown, grant: unknown) => unknown;
  readonly handler: StorageReadHandler<unknown, unknown, unknown>;
}

type RegisteredEntry = RegisteredWriteEntry | RegisteredReadEntry;

const BUNDLE_ENTRIES = Symbol('OwnerStorageOperationBundle.entries');
const REGISTRY_WRITES = Symbol('StorageOperationRegistry.writes');
const REGISTRY_READS = Symbol('StorageOperationRegistry.reads');

/**
 * Sealed owner bundle exported through a module port and assembled once by the Entry worker
 * composition file (`storage-worker-entry.ts`). Exposes no raw handler lookup.
 */
export interface OwnerStorageOperationBundle<
  TOwner extends CoreOwnerModuleId = CoreOwnerModuleId,
  TOps extends Record<string, AnyStorageOperationSpec> = Record<string, AnyStorageOperationSpec>,
> {
  readonly owner: TOwner;
  readonly ops: { readonly [K in keyof TOps]: TokenForSpec<TOwner, TOps[K]> };
  readonly [BUNDLE_ENTRIES]: readonly RegisteredEntry[];
}

/** Opaque sealed registry passed to `wireStorageWorker`. Exposes no handler lookup or mutation. */
export interface StorageOperationRegistry {
  readonly [REGISTRY_WRITES]: ReadonlyMap<string, RegisteredWriteEntry>;
  readonly [REGISTRY_READS]: ReadonlyMap<string, RegisteredReadEntry>;
  readonly operationNames: readonly string[];
  /** Closed map of receipted writes that declare a fresh-write-only answer field (`op -> field`). */
  readonly receiptedFreshWriteFields: Readonly<Record<string, string>>;
}

type SyncSpecGuard<TSpec> = TSpec extends {
  readonly handler: (...args: never[]) => PromiseLike<unknown>;
}
  ? { readonly __error: 'Storage operation handlers must be synchronous (no Promise return).' }
  : TSpec extends { readonly authorize: (...args: never[]) => PromiseLike<unknown> }
    ? { readonly __error: 'authorize must be synchronous.' }
    : TSpec extends { readonly validateInput: (...args: never[]) => PromiseLike<unknown> }
      ? { readonly __error: 'validateInput must be synchronous.' }
      : TSpec extends { readonly bindSubject: (...args: never[]) => PromiseLike<unknown> }
        ? { readonly __error: 'bindSubject must be synchronous.' }
        : TSpec extends { readonly validateOutput: (...args: never[]) => PromiseLike<unknown> }
          ? { readonly __error: 'validateOutput must be synchronous.' }
          : TSpec extends {
                readonly receipt: {
                  readonly mode: 'required';
                  readonly authorizeReplay: (...args: never[]) => PromiseLike<unknown>;
                };
              }
            ? { readonly __error: 'authorizeReplay must be synchronous.' }
            : TSpec extends {
                  readonly answer: {
                    readonly project: (...args: never[]) => PromiseLike<unknown>;
                  };
                }
              ? { readonly __error: 'answer.project must be synchronous.' }
              : TSpec extends {
                    readonly receipt: {
                      readonly mode: 'required';
                      readonly checkPriorEffectOnMiss: (...args: never[]) => PromiseLike<unknown>;
                    };
                  }
                ? { readonly __error: 'checkPriorEffectOnMiss must be synchronous.' }
                : TSpec extends {
                      readonly beforeCommit: (...args: never[]) => PromiseLike<unknown>;
                    }
                  ? { readonly __error: 'beforeCommit must be synchronous.' }
                  : TSpec;

function isAsyncFunction(fn: unknown): boolean {
  return typeof fn === 'function' && fn.constructor?.name === 'AsyncFunction';
}

function assertSyncFunction(fn: unknown, label: string): void {
  if (typeof fn !== 'function' || isAsyncFunction(fn)) {
    throw new Error(`Storage operation ${label} must be a synchronous function.`);
  }
}

/**
 * Defines one owner's typed off-Main storage operations, binding every operation name to its
 * deciding owner module, allowed database families, runtime validators, receipt contract, and
 * synchronous callbacks (CR-STORAGE-INV-1222 #2, #3, #5).
 */
export function defineOwnerStorageOperations<
  const TOwner extends CoreOwnerModuleId,
  const TOps extends Record<string, AnyStorageOperationSpec>,
>(
  owner: TOwner,
  specs: TOps & { [K in keyof TOps]: SyncSpecGuard<TOps[K]> }
): OwnerStorageOperationBundle<TOwner, TOps> {
  const entries: RegisteredEntry[] = [];
  const ops: Record<string, unknown> = {};
  const seenOps = new Set<string>();

  for (const [key, spec] of Object.entries(specs)) {
    if (!spec.op || spec.op.trim().length === 0) {
      throw new Error(`Storage operation "${key}" for owner ${owner} has an empty op name.`);
    }
    if (seenOps.has(spec.op)) {
      throw new Error(`Duplicate storage operation "${spec.op}" in owner ${owner}.`);
    }
    if (!Array.isArray(spec.families) || spec.families.length === 0) {
      throw new Error(`Storage operation "${spec.op}" must declare at least one database family.`);
    }
    assertSyncFunction(spec.handler, `"${spec.op}" handler`);
    assertSyncFunction(spec.validateInput, `"${spec.op}" validateInput`);
    assertSyncFunction(spec.bindSubject, `"${spec.op}" bindSubject`);
    assertSyncFunction(spec.authorize, `"${spec.op}" authorize`);
    assertSyncFunction(spec.validateOutput, `"${spec.op}" validateOutput`);

    seenOps.add(spec.op);
    const familiesFrozen = Object.freeze([...spec.families]);
    const familySet = new Set<StorageScope>(familiesFrozen);

    if (
      'createsApp' in spec &&
      spec.createsApp !== undefined &&
      (spec.createsApp !== true ||
        spec.kind !== 'write' ||
        spec.families.length !== 1 ||
        spec.families[0] !== 'app' ||
        spec.receipt.mode !== 'required')
    )
      throw new Error(
        `Storage operation "${spec.op}" may create an app only as a receipt-backed app write.`
      );
    const isVaultDecision =
      owner === 'Vault' &&
      [
        'vault.claim',
        'vault.material.read',
        'vault.share.create',
        'vault.share.list',
        'vault.grant.create',
        'vault.grant.narrow',
      ].includes(spec.op);
    const grantCommand =
      owner === 'Vault' &&
      spec.kind === 'write' &&
      spec.receipt.mode === 'required' &&
      spec.op === 'vault.grant.create-command';
    if (
      spec.readsCore &&
      !isVaultDecision &&
      !grantCommand &&
      !(owner === 'Vault' && spec.kind === 'write' && spec.op === 'vault.reference.advance') &&
      (spec.families.length !== 1 || !['workspace', 'nanohost', 'user'].includes(spec.families[0]))
    ) {
      throw new Error(
        `Only a Workspace, User, or NanoHost operation reads Core as well, not "${spec.op}".`
      );
    }
    if (
      spec.readsNanoHost &&
      (spec.families.length !== 1 || !['workspace', 'core'].includes(spec.families[0]))
    ) {
      throw new Error(
        `Only a Core or Workspace operation reads NanoHost as well, not "${spec.op}".`
      );
    }
    if (
      spec.readsOwnerOf &&
      !isVaultDecision &&
      !grantCommand &&
      (spec.families.length !== 1 || spec.families[0] !== 'core')
    ) {
      throw new Error(`Only a Core operation reads a record owner as well, not "${spec.op}".`);
    }
    if (spec.kind === 'write' && spec.readsWorkspacesOf) {
      assertSyncFunction(spec.readsWorkspacesOf, `"${spec.op}" readsWorkspacesOf`);
      if (!spec.families.every((family) => family === 'core' || family === 'workspace')) {
        throw new Error(
          `Only a Core or Workspace operation reads additional Workspaces, not "${spec.op}".`
        );
      }
    }
    if (spec.kind === 'write') {
      if (spec.beforeCommit !== undefined) {
        assertSyncFunction(spec.beforeCommit, `"${spec.op}" beforeCommit`);
      }
      assertSyncFunction(spec.answer?.requested, `"${spec.op}" answer.requested`);
      assertSyncFunction(spec.answer.key, `"${spec.op}" answer.key`);
      if (spec.answer.project || spec.receipt.mode === 'required') {
        assertSyncFunction(spec.answer.project, `"${spec.op}" answer.project`);
      }
      if (spec.answer.freshWriteField !== undefined) {
        if (spec.receipt.mode !== 'required') {
          throw new Error(
            `Storage write "${spec.op}" may declare answer.freshWriteField only with a required receipt.`
          );
        }
        if (
          typeof spec.answer.freshWriteField !== 'string' ||
          spec.answer.freshWriteField.trim().length === 0
        ) {
          throw new Error(
            `Storage write "${spec.op}" answer.freshWriteField must be a non-empty string.`
          );
        }
      }
      if (spec.changesTables && (spec.families.length !== 1 || spec.families[0] !== 'app'))
        throw new Error(`Storage write "${spec.op}" may change tables of an app database only.`);
      if (spec.whileFrozen && (spec.families.length !== 1 || spec.families[0] !== 'core'))
        throw new Error(
          `Only a Core operation decides about a frozen Workspace, not "${spec.op}".`
        );
      if (spec.whileArchiving && !spec.families.some((it) => it === 'workspace' || it === 'app'))
        throw new Error(`Only a Workspace has an archiving state, so "${spec.op}" needs one.`);
      if (spec.lifecycleObjects) {
        for (const object of spec.lifecycleObjects) {
          const contract = getCoreObjectContract(object);
          if (contract.ownerModule !== owner && !COUPLED_OBJECTS[owner]?.includes(object)) {
            throw new Error(
              `Storage write "${spec.op}" owned by ${owner} cannot declare lifecycle object "${object}" (owned by ${contract.ownerModule}).`
            );
          }
          if (contract.states.length > 0 && !hasLifecycleObjectBinding(object)) {
            throw new Error(
              `Storage write "${spec.op}" cannot declare lifecycle object "${object}" without an enforceable subject binding.`
            );
          }
          if (contract.states.length > 0) {
            assertSyncFunction(spec.effects, `"${spec.op}" effects`);
            if (spec.answer !== ANSWERS_NO_RECORD) {
              assertSyncFunction(spec.answer.project, `"${spec.op}" answer.project`);
            }
          }
        }
      }
      if (spec.receipt.mode === 'required') {
        if (!spec.receipt.commandName || spec.receipt.commandName.trim().length === 0) {
          throw new Error(`Storage write "${spec.op}" receipt requires a commandName.`);
        }
        if (spec.receipt.kept && !RECEIPTS_WITH_FACTS.has(spec.receipt.commandName)) {
          throw new Error(`The receipt of storage write "${spec.op}" may keep no facts.`);
        }
        assertSyncFunction(spec.receipt.keyFromInput, `"${spec.op}" receipt.keyFromInput`);
        assertSyncFunction(spec.receipt.authorizeReplay, `"${spec.op}" receipt.authorizeReplay`);
        assertSyncFunction(
          spec.receipt.checkPriorEffectOnMiss,
          `"${spec.op}" receipt.checkPriorEffectOnMiss`
        );
      }
      entries.push({
        kind: 'write',
        op: spec.op,
        owner,
        families: familySet,
        ...(spec.readsCore ? { readsCore: true as const } : {}),
        ...(spec.readsNanoHost ? { readsNanoHost: spec.readsNanoHost } : {}),
        ...(spec.readsOwnerOf
          ? { readsOwnerOf: spec.readsOwnerOf as RegisteredWriteEntry['readsOwnerOf'] }
          : {}),
        ...(spec.readsWorkspacesOf
          ? {
              readsWorkspacesOf:
                spec.readsWorkspacesOf as RegisteredWriteEntry['readsWorkspacesOf'],
            }
          : {}),
        ...(spec.beforeCommit
          ? { beforeCommit: spec.beforeCommit as RegisteredWriteEntry['beforeCommit'] }
          : {}),
        ...(spec.lifecycleObjects
          ? { lifecycleObjects: Object.freeze([...spec.lifecycleObjects]) }
          : {}),
        ...(spec.whileFrozen
          ? { whileFrozen: spec.whileFrozen as RegisteredWriteEntry['whileFrozen'] }
          : {}),
        ...(spec.whileArchiving ? { whileArchiving: true as const } : {}),
        ...(spec.changesTables ? { changesTables: true as const } : {}),
        ...(spec.createsApp ? { createsApp: true as const } : {}),
        ...(spec.effects ? { effects: spec.effects as RegisteredWriteEntry['effects'] } : {}),
        validateInput: spec.validateInput,
        bindSubject: spec.bindSubject as (payload: unknown) => string,
        authorize: spec.authorize as (
          ctx: StorageReadContext,
          payload: unknown
        ) => StorageAuthorityDecision<unknown>,
        validateOutput: spec.validateOutput as (value: unknown, grant?: unknown) => unknown,
        answer: spec.answer as unknown as StorageAnswerContract,
        receipt: spec.receipt as StorageReceiptContract,
        handler: spec.handler as StorageWriteHandler<unknown, unknown, unknown>,
      });
      ops[key] = Object.freeze({
        kind: 'write',
        op: spec.op,
        owner,
        families: familiesFrozen,
        ...(spec.beforeCommit ? { joinsBackupPause: true } : {}),
      });
    } else {
      entries.push({
        kind: 'read',
        op: spec.op,
        owner,
        families: familySet,
        ...(spec.readsCore ? { readsCore: true as const } : {}),
        ...(spec.readsNanoHost ? { readsNanoHost: spec.readsNanoHost } : {}),
        ...(spec.readsOwnerOf
          ? { readsOwnerOf: spec.readsOwnerOf as RegisteredWriteEntry['readsOwnerOf'] }
          : {}),
        validateInput: spec.validateInput,
        bindSubject: spec.bindSubject as (payload: unknown) => string,
        authorize: spec.authorize as (
          ctx: StorageReadContext,
          payload: unknown
        ) => StorageAuthorityDecision<unknown>,
        validateOutput: spec.validateOutput as (value: unknown, grant: unknown) => unknown,
        handler: spec.handler as StorageReadHandler<unknown, unknown, unknown>,
      });
      ops[key] = Object.freeze({
        kind: 'read',
        op: spec.op,
        owner,
        families: familiesFrozen,
      });
    }
  }

  return Object.freeze({
    owner,
    ops: Object.freeze(ops) as { readonly [K in keyof TOps]: TokenForSpec<TOwner, TOps[K]> },
    [BUNDLE_ENTRIES]: Object.freeze(entries),
  });
}

/** Minimum sealed bundle input accepted by `createStorageOperationRegistry`. */
export interface SealedStorageOperationBundle {
  readonly owner: CoreOwnerModuleId;
  readonly [BUNDLE_ENTRIES]: readonly RegisteredEntry[];
}

/**
 * Assembles all owner bundles into ONE sealed, immutable worker dispatch registry.
 * Fails closed on duplicate operation names across owners.
 */
export function createStorageOperationRegistry(
  bundles: readonly SealedStorageOperationBundle[]
): StorageOperationRegistry {
  const writes = new Map<string, RegisteredWriteEntry>();
  const reads = new Map<string, RegisteredReadEntry>();
  const names: string[] = [];
  const freshWriteFields: Record<string, string> = {};

  for (const bundle of bundles) {
    for (const entry of bundle[BUNDLE_ENTRIES]) {
      if (writes.has(entry.op) || reads.has(entry.op)) {
        throw new Error(`Storage operation "${entry.op}" is already registered.`);
      }
      names.push(entry.op);
      if (entry.kind === 'write') {
        writes.set(entry.op, entry);
        if (entry.answer.freshWriteField !== undefined) {
          freshWriteFields[entry.op] = entry.answer.freshWriteField;
        }
      } else {
        reads.set(entry.op, entry);
      }
    }
  }

  return Object.freeze({
    [REGISTRY_WRITES]: writes,
    [REGISTRY_READS]: reads,
    operationNames: Object.freeze(names),
    receiptedFreshWriteFields: Object.freeze(freshWriteFields),
  });
}

/**
 * Structured error payload round-tripped across the off-Main worker thread boundary.
 *
 * Domain refusals share ONE generic `OperationRefusal` variant carrying ONLY approved refusal codes
 * and fixed catalog messages, with closed `(owner, check, stage)` diagnostics — never arbitrary
 * `error.message` text, raw SQL, file paths, or native handles (CR-STORAGE-INV-1222 #2, A3).
 */
export type SerializedStorageError =
  | {
      readonly kind: 'OperationRefusal';
      readonly operation: string;
      readonly code: ApprovedStorageRefusalCode;
      readonly message: string;
      readonly status: number;
      readonly diagnostic?: StorageErrorDiagnostic | undefined;
    }
  | {
      readonly kind: 'LifecycleGateError';
      readonly ownerModule: CoreOwnerModuleId;
      readonly object: CoreObjectName;
      readonly code: LifecycleGateErrorCode;
      readonly message: string;
      readonly edgeId?: LifecycleEdgeId | undefined;
    }
  | {
      readonly kind: 'ControlStoreBusyError';
      readonly message: string;
      readonly diagnostic?: ControlStoreBusyDiagnostic | undefined;
    }
  | {
      readonly kind: 'ControlStoreNoSpaceError';
      readonly message: string;
    }
  | {
      readonly kind: 'ControlStoreWorkerError';
      readonly code: ControlWorkerFailureCode;
      readonly commit: 'not-committed' | 'unknown';
      readonly message: string;
      readonly diagnostic?: StorageErrorDiagnostic | undefined;
    };

/** Canonical deterministic key for one `idempotency_requests` row. */
export function storageIdempotencyKey(
  commandName: string,
  requestId: string,
  scope: Readonly<Record<string, unknown>>
): string {
  return sha256CanonicalJson({ commandName, requestId, scope });
}

interface DerivedReceiptMetadata {
  readonly commandName: string;
  readonly requestId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly scopeJson: string;
  readonly requestKey: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly ttlMs: number | null;
  readonly keptJson: string | null;
}

/** Pre-validated write invocation produced BEFORE opening any SQLite file (CR-STORAGE-INV-1222 #2). */
export interface PreparedStorageWriteRequest {
  readonly kind: 'write';
  readonly entry: RegisteredWriteEntry;
  readonly payload: unknown;
  readonly receipt?: DerivedReceiptMetadata | undefined;
}

/** Pre-validated read invocation produced BEFORE opening any SQLite file (CR-STORAGE-INV-1222 #2). */
export interface PreparedStorageReadRequest {
  readonly kind: 'read';
  readonly entry: RegisteredReadEntry;
  readonly payload: unknown;
}

function hashRequestInput(owner: CoreOwnerModuleId, input: unknown): string {
  try {
    return sha256CanonicalJson(input);
  } catch (error: unknown) {
    if (!hasBrokenText(input)) throw error;
    throw new StorageOperationRefusalError(
      'invalid_request',
      { owner, check: 'text', stage: 'validate' },
      { cause: error }
    );
  }
}

/** Finds text with half of a character, which JSON can carry but no owner can store. */
function hasBrokenText(value: unknown): boolean {
  if (typeof value === 'string')
    return !(value as string & { isWellFormed(): boolean }).isWellFormed();
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, item]) => hasBrokenText(key) || hasBrokenText(item));
}

function validateAndDeriveReceipt(
  entry: RegisteredWriteEntry,
  validatedPayload: unknown
): DerivedReceiptMetadata | undefined {
  if (entry.receipt.mode === 'none') return undefined;
  const descriptor = entry.receipt.keyFromInput(validatedPayload);
  assertSynchronousValue(descriptor);
  if (
    !descriptor ||
    typeof descriptor !== 'object' ||
    typeof descriptor.requestId !== 'string' ||
    descriptor.requestId.trim().length === 0 ||
    typeof descriptor.responseKind !== 'string' ||
    descriptor.responseKind.trim().length === 0 ||
    typeof descriptor.responseId !== 'string' ||
    descriptor.responseId.trim().length === 0 ||
    !descriptor.scope ||
    typeof descriptor.scope !== 'object' ||
    Array.isArray(descriptor.scope)
  ) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const commandName = entry.receipt.commandName;
  const requestKey = storageIdempotencyKey(commandName, descriptor.requestId, descriptor.scope);
  const inputHash = hashRequestInput(entry.owner, descriptor.semanticInput);
  const scopeJson = JSON.stringify(descriptor.scope);
  const { kept, ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS } = entry.receipt;
  const keptJson = kept ? JSON.stringify(kept.schema.parse(kept.of(validatedPayload))) : null;

  return {
    commandName,
    requestId: descriptor.requestId,
    scope: descriptor.scope,
    scopeJson,
    requestKey,
    inputHash,
    responseKind: descriptor.responseKind,
    responseId: descriptor.responseId,
    ttlMs,
    keptJson,
  };
}

/**
 * Resolves the sealed registry entry and validates mode, family, payload, subject binding, and
 * receipt contract BEFORE opening any SQLite file (CR-STORAGE-INV-1222 #2).
 */
export function prepareRegisteredStorageRequest(
  registry: StorageOperationRegistry,
  kind: 'write',
  op: string,
  scope: StorageScope,
  dbKey: string,
  payload: unknown
): PreparedStorageWriteRequest;
export function prepareRegisteredStorageRequest(
  registry: StorageOperationRegistry,
  kind: 'read',
  op: string,
  scope: StorageScope,
  dbKey: string,
  payload: unknown
): PreparedStorageReadRequest;
export function prepareRegisteredStorageRequest(
  registry: StorageOperationRegistry,
  kind: 'write' | 'read',
  op: string,
  scope: StorageScope,
  dbKey: string,
  payload: unknown
): PreparedStorageWriteRequest | PreparedStorageReadRequest {
  if (kind === 'write') {
    const entry = registry[REGISTRY_WRITES].get(op);
    if (!entry || !entry.families.has(scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const validatedPayload = entry.validateInput(payload);
    assertSynchronousValue(validatedPayload);
    const expectedDbKey = entry.bindSubject(validatedPayload);
    assertSynchronousValue(expectedDbKey);
    if (typeof expectedDbKey !== 'string' || expectedDbKey !== dbKey) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const receipt = validateAndDeriveReceipt(entry, validatedPayload);
    return { kind: 'write', entry, payload: validatedPayload, receipt };
  }

  const entry = registry[REGISTRY_READS].get(op);
  if (!entry || !entry.families.has(scope)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const validatedPayload = entry.validateInput(payload);
  assertSynchronousValue(validatedPayload);
  const expectedDbKey = entry.bindSubject(validatedPayload);
  assertSynchronousValue(expectedDbKey);
  if (typeof expectedDbKey !== 'string' || expectedDbKey !== dbKey) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  return { kind: 'read', entry, payload: validatedPayload };
}

function assertStructuredCloneable<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new ControlStoreWorkerError(
      'invalid-request',
      'not-committed',
      undefined,
      undefined,
      null,
      {
        cause: error,
      }
    );
  }
}

function requireIdempotencyRequestsTable(tx: StorageReadTx): void {
  const present =
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_requests'`) !==
    undefined;
  if (!present) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
}

function enforceAuthorityDecision<TGrant>(
  decision: StorageAuthorityDecision<TGrant>,
  owner: CoreOwnerModuleId,
  stage: 'authorize' | 'authorize-replay'
): TGrant {
  assertSynchronousValue(decision);
  if (!decision || typeof decision !== 'object' || typeof decision.allowed !== 'boolean') {
    throw new StorageOperationRefusalError('forbidden', { owner, check: 'authority', stage });
  }
  if (!decision.allowed) {
    const code: ApprovedStorageRefusalCode =
      decision.refusal && decision.refusal in APPROVED_STORAGE_REFUSALS
        ? decision.refusal
        : 'forbidden';
    throw new StorageOperationRefusalError(code, { owner, check: 'authority', stage });
  }
  assertSynchronousValue(decision.grant);
  return decision.grant;
}

/**
 * Validates retained receipt identity, locator, and expiry metadata against the derived receipt
 * contract before treating a row as live or expired (CR-STORAGE-INV-1222 #5, A6).
 *
 * Refuses an expiry that the operation does not declare: a missing one or another period for a
 * receipt that ends, and any at all for a receipt that is kept forever. Refuses any stored `command_name`, `request_id`, `scope_json` or `response_kind`
 * mismatch against the derived receipt. The record that it names is compared after the input, because
 * a changed input can name another one.
 */
function classifyStoredReceipt(
  existing: StoredIdempotencyReceipt,
  derived: DerivedReceiptMetadata,
  nowMs: number,
  owner: CoreOwnerModuleId
): 'live' | 'expired' {
  let storedScopeHash: string;
  try {
    const parsedScope = JSON.parse(existing.scopeJson) as unknown;
    if (!parsedScope || typeof parsedScope !== 'object' || Array.isArray(parsedScope)) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner,
        check: 'receipt-scope',
        stage: 'replay',
      });
    }
    storedScopeHash = sha256CanonicalJson(parsedScope);
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner, check: 'receipt-scope', stage: 'replay' },
      { cause: error }
    );
  }
  const derivedScopeHash = sha256CanonicalJson(derived.scope);
  if (
    existing.commandName !== derived.commandName ||
    existing.requestId !== derived.requestId ||
    storedScopeHash !== derivedScopeHash ||
    existing.responseKind !== derived.responseKind
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner,
      check: 'receipt-identity',
      stage: 'replay',
    });
  }

  if (derived.ttlMs === null) {
    if (existing.expiresAt === null) return 'live';
    throw new StorageOperationRefusalError('recovery_required', {
      owner,
      check: 'receipt-expiry-invalid',
      stage: 'replay',
    });
  }
  if (existing.expiresAt === null) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner,
      check: 'receipt-expiry-missing',
      stage: 'replay',
    });
  }
  const createdAtMs = Date.parse(existing.createdAt);
  const expiresAtMs = Date.parse(existing.expiresAt);
  if (
    !Number.isFinite(createdAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs - createdAtMs !== derived.ttlMs
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner,
      check: 'receipt-expiry-invalid',
      stage: 'replay',
    });
  }
  return expiresAtMs > nowMs ? 'live' : 'expired';
}

const ENTITY_ID_IN_ANSWER =
  /^[a-z]{2,8}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Finds a record id anywhere in an answer that claims to name no record. */
function holdsEntityId(value: unknown): boolean {
  if (typeof value === 'string') return ENTITY_ID_IN_ANSWER.test(value);
  if (!value || typeof value !== 'object' || value instanceof Date) return false;
  return Object.values(value).some(holdsEntityId);
}

/** Reads the record that a request names, before anything is written. */
function readRequestedKey(
  entry: RegisteredWriteEntry,
  readCtx: StorageReadContext,
  payload: unknown,
  responseId: string | undefined
): string | null {
  const requested = entry.answer.requested(readCtx, payload);
  assertSynchronousValue(requested);
  // A receipt names its record too, and both must mean the same one.
  if (responseId !== undefined && requested !== responseId) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
  return requested;
}

/** Builds the answer of one write and refuses it unless it names the requested record. */
function buildAnswer(
  entry: RegisteredWriteEntry,
  readTx: StorageReadTx,
  readCtx: StorageReadContext,
  payload: unknown,
  requested: string | null,
  source: StorageAnswerSource,
  grant: unknown,
  freshFieldValue?: unknown
): unknown {
  const projected = entry.answer.project
    ? entry.answer.project(readTx, payload, { ...source, readCtx })
    : source.written;
  assertSynchronousValue(projected);
  let value = projected;
  const freshField = entry.answer.freshWriteField;
  if (freshField !== undefined && freshFieldValue !== undefined) {
    if (typeof projected !== 'object' || projected === null || Array.isArray(projected)) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    if (Object.hasOwn(projected, freshField)) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    value = { ...(projected as Record<string, unknown>), [freshField]: freshFieldValue };
  }
  const validated = entry.validateOutput(value, grant);
  assertSynchronousValue(validated);
  const cloned = assertStructuredCloneable(validated);
  const key = entry.answer.key(cloned, payload);
  const bound =
    key === null ? source.receipt === null && !holdsEntityId(cloned) : key === requested;
  if (!bound) throw new ControlStoreWorkerError('integrity', 'not-committed');
  return cloned;
}

function readStoredReceipt(
  tx: StorageReadTx,
  requestKey: string
): StoredIdempotencyReceipt | undefined {
  return tx.get<StoredIdempotencyReceipt>(
    `SELECT request_key AS requestKey, command_name AS commandName, request_id AS requestId,
            scope_json AS scopeJson, input_hash AS inputHash, response_kind AS responseKind,
            response_id AS responseId, created_at AS createdAt, expires_at AS expiresAt
     FROM idempotency_requests
     WHERE request_key = ?`,
    requestKey
  );
}

/** Transfer only the closed receipt verified by the Server rotation owner on this stopped source. */
export function transferServerVaultReceipt(
  staged: StorageWriteTx,
  source: StorageReadTx,
  receipt: StoredIdempotencyReceipt
): void {
  if (
    (receipt.commandName !== 'vault.reference.create' &&
      receipt.commandName !== 'vault.server-mcp-secret-rotate') ||
    receipt.responseKind !== 'vault-reference' ||
    !isDeepStrictEqual(readStoredReceipt(source, receipt.requestKey), receipt)
  )
    throw new Error('Server Vault restore: invalid receipt evidence.');
  const result = executeRunnerStatement(
    staged,
    [{ table: 'idempotency_requests', action: 'INSERT' }],
    `INSERT OR ABORT INTO idempotency_requests (
      request_key, command_name, request_id, scope_json, input_hash,
      response_kind, response_id, response_json, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    [
      receipt.requestKey,
      receipt.commandName,
      receipt.requestId,
      receipt.scopeJson,
      receipt.inputHash,
      receipt.responseKind,
      receipt.responseId,
      receipt.createdAt,
      receipt.expiresAt,
    ]
  );
  if (
    result.changes !== 1 ||
    !isDeepStrictEqual(readStoredReceipt(staged, receipt.requestKey), receipt)
  )
    throw new Error('Server Vault restore: receipt transfer failed.');
}

/**
 * Asks the owner about an earlier request with the same key. A refusal is held back, because the
 * caller's authority has to be decided before anybody learns about it.
 */
function findEarlierRequest(
  entry: RegisteredWriteEntry,
  readTx: StorageReadTx,
  input: unknown,
  expired: StoredIdempotencyReceipt | null,
  nowMs: number
):
  | { readonly none: true }
  | { readonly found: Exclude<EarlierRequest, 'never-happened' | 'unknown'> }
  | { readonly refusal: unknown } {
  if (entry.receipt.mode !== 'required') return { none: true };
  let found: unknown;
  try {
    found = entry.receipt.checkPriorEffectOnMiss(readTx, input, expired, nowMs);
  } catch (refusal) {
    return { refusal };
  }
  assertSynchronousValue(found);
  if (found === 'never-happened') return { none: true };
  if (found === 'unknown' || found === undefined)
    return {
      refusal: new StorageOperationRefusalError('recovery_required', {
        owner: entry.owner,
        check: 'earlier-request',
        stage: 'replay',
      }),
    };
  const known =
    found === 'key-used' ||
    (typeof found === 'object' && typeof (found as { repeats?: unknown }).repeats === 'string');
  if (!known) throw new ControlStoreWorkerError('integrity', 'not-committed');
  return { found: found as Exclude<EarlierRequest, 'never-happened' | 'unknown'> };
}

/** Runs one admitted handler between fixing its lifecycle effects and proving them. */
function runWriteHandler(
  entry: RegisteredWriteEntry,
  ctx: StorageWriteContext,
  readCtx: StorageReadContext,
  payload: unknown,
  grant: unknown
) {
  let pendingRequest = false;
  if (entry.effects) {
    const effects = entry.effects(readCtx, payload);
    assertSynchronousValue(effects);
    declareLifecycleEffects(ctx.tx, effects);
    pendingRequest = effects.some(
      (effect) => effect.object === 'Gate' && effect.endsIn.includes('Pending')
    );
  }
  const written = entry.handler(ctx, payload, grant);
  assertSynchronousValue(written);
  assertLifecycleEffects(ctx.tx);
  return { written, pendingRequest };
}

/**
 * Executes one registered write transaction inside `ControlStore.write`, enforcing all six
 * CR-STORAGE-INV-1222 invariants inside the single transaction owner:
 * - pre-validated operation, subject, and receipt contract
 * - mandatory current authority decision (`authorize` for writes, `authorizeReplay` for replays)
 *   before any mutation, conflict disclosure, or data disclosure (A2)
 * - confined `StorageWriteTx` / `StorageReadTx` participant views (zero raw DB/tx control)
 * - mandatory `idempotency_requests` presence (zero silent skip), identity/locator/expiry checks
 *   (A6), closed metadata only (`response_json` holds declared facts or NULL), and 7-day expiry
 * - current-owner replay projection and prior-effect check on miss/expiry
 * - synchronous output validation and pre-commit structured-clone verification.
 */
export function executeRegisteredStorageWrite<TResult = unknown>(
  registry: StorageOperationRegistry,
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  generation: number | undefined,
  op: string,
  payload: unknown,
  options?: ControlStoreWriteOptions &
    Pick<
      StorageWriteContext,
      | 'workspaceTx'
      | 'coreTx'
      | 'nanohostTx'
      | 'nanohostUnavailable'
      | 'ownerTx'
      | 'workspaceViews'
      | 'dataRoot'
      | 'coreMode'
      | 'appStage'
    > & {
      /** Decides everything up to the handler, and answers only a repeat. */
      readonly replayOnly?: boolean | undefined;
      /** Target Workspace ID also requested in `readsWorkspacesOf`; bound to this tx's `readTx`. */
      readonly includeSelfWorkspaceView?: string | undefined;
    },
  prepared?: PreparedStorageWriteRequest
): {
  readonly replayed: boolean;
  readonly value: TResult;
  /** Turns whose event stream grew. A caller wakes their live readers after the commit. */
  readonly grownTurnStreams?: readonly string[];
  /** A hint to reread attention, never an assertion that the request is still waiting. */
  readonly pendingRequest?: boolean;
} {
  const ready =
    prepared ?? prepareRegisteredStorageRequest(registry, 'write', op, scope, dbKey, payload);
  const { entry } = ready;
  let input = ready.payload;

  const store = controlStoreFor(sqlite);
  let preCommitCheck: (() => void) | undefined;
  const externalWorkspaceViews = options?.workspaceViews
    ? [...options.workspaceViews.values()]
    : [];
  return store.write(
    (tx) => {
      const readTx = asReadOnlyTx(tx);
      const now = new Date().toISOString();
      const nowMs = Date.parse(now);
      const { workspaceTx, coreTx, nanohostTx, nanohostUnavailable, ownerTx, dataRoot, coreMode } =
        options ?? {};
      let workspaceViews = options?.workspaceViews;
      if (options?.includeSelfWorkspaceView) {
        const merged = new Map(workspaceViews ?? []);
        merged.set(options.includeSelfWorkspaceView, readTx);
        workspaceViews = merged;
      }
      const readCtx: StorageReadContext = {
        tx: readTx,
        dbKey,
        scope,
        generation,
        now,
        workspaceTx,
        coreTx,
        nanohostTx,
        nanohostUnavailable,
        ownerTx,
        workspaceViews,
        dataRoot,
        coreMode,
      };
      const ctx: StorageWriteContext = {
        tx,
        readTx,
        dbKey,
        scope,
        generation,
        now,
        workspaceTx,
        coreTx,
        nanohostTx,
        nanohostUnavailable,
        ownerTx,
        workspaceViews,
        dataRoot,
        coreMode,
        appStage: options?.appStage,
      };

      if (entry.receipt.mode === 'required') {
        const derived = ready.receipt!;
        requireIdempotencyRequestsTable(readTx);

        const existing = readStoredReceipt(readTx, derived.requestKey);

        if (existing) {
          // A repeat names the record of the first attempt. Once its receipt has expired, this attempt
          // is a new one and keeps the id that it allocated itself.
          const { allocatedIdField } = entry.receipt;
          const responseId = allocatedIdField ? existing.responseId : derived.responseId;
          if (classifyStoredReceipt(existing, derived, nowMs, entry.owner) === 'live') {
            if (allocatedIdField) input = { ...(input as object), [allocatedIdField]: responseId };
            // Decide current replay read authority BEFORE revealing conflict or projecting data (A2).
            const replayGrant = enforceAuthorityDecision(
              entry.receipt.authorizeReplay(readCtx, input, existing),
              entry.owner,
              'authorize-replay'
            );
            if (existing.inputHash !== derived.inputHash) {
              throw new StorageOperationRefusalError('idempotency_key_conflict', {
                owner: entry.owner,
                check: 'receipt-input-hash',
                stage: 'replay',
              });
            }
            if (existing.responseId !== responseId) {
              throw new StorageOperationRefusalError('recovery_required', {
                owner: entry.owner,
                check: 'receipt-identity',
                stage: 'replay',
              });
            }
            const { kept } = entry.receipt;
            if (kept) readKeptFacts(kept.schema, readTx, existing.requestKey, entry.owner);
            const value = buildAnswer(
              entry,
              readTx,
              readCtx,
              input,
              readRequestedKey(entry, readCtx, input, responseId),
              { written: undefined, receipt: existing },
              replayGrant
            );
            return { replayed: true, value: value as TResult };
          }
        }

        // Without a valid receipt, the records of the owner decide whether this request ran before.
        const earlier = findEarlierRequest(entry, readTx, input, existing ?? null, nowMs);
        if ('found' in earlier) {
          // Current read authority decides first here too, before anything about the earlier one shows.
          const { found } = earlier;
          const { allocatedIdField } = entry.receipt;
          if (allocatedIdField && found !== 'key-used')
            input = { ...(input as object), [allocatedIdField]: found.repeats };
          const replayGrant = enforceAuthorityDecision(
            entry.receipt.authorizeReplay(readCtx, input, null),
            entry.owner,
            'authorize-replay'
          );
          if (found === 'key-used') {
            throw new StorageOperationRefusalError('idempotency_key_conflict', {
              owner: entry.owner,
              check: 'earlier-request',
              stage: 'replay',
            });
          }
          const value = buildAnswer(
            entry,
            readTx,
            readCtx,
            input,
            readRequestedKey(entry, readCtx, input, found.repeats),
            { written: undefined, receipt: null },
            replayGrant
          );
          return { replayed: true, value: value as TResult };
        }

        // Fresh or expired receipt: enforce current mutation authority BEFORE the handler (A2).
        const writeGrant = enforceAuthorityDecision(
          entry.authorize(readCtx, input),
          entry.owner,
          'authorize'
        );

        // A published app is never an empty target, even if its metadata or receipt was lost.
        if (entry.createsApp && !ctx.appStage)
          throw new StorageOperationRefusalError('recovery_required');

        // An unknown outcome is told only to a caller who may make the change.
        if ('refusal' in earlier) throw earlier.refusal;
        if (options?.replayOnly) return { replayed: false, value: undefined as TResult };

        const requested = readRequestedKey(entry, readCtx, input, derived.responseId);
        const { written, pendingRequest } = runWriteHandler(entry, ctx, readCtx, input, writeGrant);

        const expiresAt =
          derived.ttlMs === null ? null : new Date(nowMs + derived.ttlMs).toISOString();
        let writtenChanges: number;
        if (existing) {
          // Expired receipt with verified absence of prior effect: replace closed metadata row via runner permit.
          writtenChanges = executeRunnerStatement(
            tx,
            [{ table: 'idempotency_requests', action: 'UPDATE' }],
            `UPDATE OR ABORT idempotency_requests
             SET command_name = ?, request_id = ?, scope_json = ?, input_hash = ?,
                 response_kind = ?, response_id = ?, response_json = ?,
                 created_at = ?, expires_at = ?
             WHERE request_key = ?`,
            [
              derived.commandName,
              derived.requestId,
              derived.scopeJson,
              derived.inputHash,
              derived.responseKind,
              derived.responseId,
              derived.keptJson,
              now,
              expiresAt,
              derived.requestKey,
            ]
          ).changes;
        } else {
          // Store ONLY closed receipt metadata, with the declared facts; never raw snapshots or secrets.
          // The receipt table of an app has no format column; where one exists, its default is this format.
          writtenChanges = executeRunnerStatement(
            tx,
            [{ table: 'idempotency_requests', action: 'INSERT' }],
            `INSERT OR ABORT INTO idempotency_requests (
               request_key, command_name, request_id, scope_json, input_hash,
               response_kind, response_id, response_json, created_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              derived.requestKey,
              derived.commandName,
              derived.requestId,
              derived.scopeJson,
              derived.inputHash,
              derived.responseKind,
              derived.responseId,
              derived.keptJson,
              now,
              expiresAt,
            ]
          ).changes;
        }
        if (writtenChanges !== 1) {
          markStorageTxAborted(tx);
          throw new ControlStoreWorkerError('constraint', 'not-committed');
        }
        // The first answer comes from the same rows, through the same projection, as every later one.
        // Only an operation that explicitly declares `answer.freshWriteField` attaches that one
        // fresh-write-only field from the handler's return value (decision 20261225-receipted_write_first_answer_field).
        const receipt = readStoredReceipt(readTx, derived.requestKey) ?? null;
        if (!receipt) throw new ControlStoreWorkerError('integrity', 'not-committed');
        const value = buildAnswer(
          entry,
          readTx,
          readCtx,
          input,
          requested,
          { written: undefined, receipt },
          writeGrant,
          entry.answer.freshWriteField !== undefined ? written : undefined
        );
        if (entry.beforeCommit) {
          const check = entry.beforeCommit;
          preCommitCheck = () => {
            assertSynchronousValue(check(readCtx, input, writeGrant));
          };
        }
        return {
          replayed: false,
          value: value as TResult,
          grownTurnStreams: grownTurnStreams(tx),
          ...(pendingRequest && { pendingRequest }),
        };
      }

      // Non-receipt write: enforce current authority BEFORE handler runs (A2).
      const writeGrant = enforceAuthorityDecision(
        entry.authorize(readCtx, input),
        entry.owner,
        'authorize'
      );
      const requested = readRequestedKey(entry, readCtx, input, undefined);
      const { written, pendingRequest } = runWriteHandler(entry, ctx, readCtx, input, writeGrant);
      const value = buildAnswer(
        entry,
        readTx,
        readCtx,
        input,
        requested,
        { written, receipt: null },
        writeGrant
      );
      if (entry.beforeCommit) {
        const check = entry.beforeCommit;
        preCommitCheck = () => {
          assertSynchronousValue(check(readCtx, input, writeGrant));
        };
      }
      return {
        replayed: false,
        value: value as TResult,
        grownTurnStreams: grownTurnStreams(tx),
        ...(pendingRequest && { pendingRequest }),
      };
    },
    {
      ...options,
      beforeCommit:
        entry.beforeCommit || options?.beforeCommit
          ? () => {
              if (options?.beforeCommit) assertSynchronousValue(options.beforeCommit());
              preCommitCheck?.();
            }
          : undefined,
      dependsOn: [
        options?.workspaceTx,
        options?.coreTx,
        options?.nanohostTx,
        options?.ownerTx,
        ...externalWorkspaceViews,
      ],
      binding: {
        ownerModule: entry.owner,
        scope,
        ...(entry.lifecycleObjects ? { allowedObjects: entry.lifecycleObjects } : {}),
        ...(entry.changesTables ? { changesTables: true } : {}),
      },
    }
  );
}

/**
 * Executes one registered bounded synchronous read inside `ControlStore.read` with a read-only view,
 * mandatory current authority decision, and caller-bound output validation (CR-STORAGE-INV-1222 #2, A2).
 */
export function executeRegisteredStorageRead<TResult = unknown>(
  registry: StorageOperationRegistry,
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  generation: number | undefined,
  op: string,
  payload: unknown,
  options?: ControlStoreReadOptions &
    Pick<
      StorageReadContext,
      | 'workspaceTx'
      | 'coreTx'
      | 'nanohostTx'
      | 'nanohostUnavailable'
      | 'ownerTx'
      | 'dataRoot'
      | 'coreMode'
    >,
  prepared?: PreparedStorageReadRequest
): TResult {
  const ready =
    prepared ?? prepareRegisteredStorageRequest(registry, 'read', op, scope, dbKey, payload);
  const { entry } = ready;
  const store = controlStoreFor(sqlite);
  return store.read(
    (tx) => {
      const readCtx: StorageReadContext = {
        tx,
        dbKey,
        scope,
        generation,
        now: new Date().toISOString(),
        workspaceTx: options?.workspaceTx,
        coreTx: options?.coreTx,
        nanohostTx: options?.nanohostTx,
        nanohostUnavailable: options?.nanohostUnavailable,
        ownerTx: options?.ownerTx,
        dataRoot: options?.dataRoot,
        coreMode: options?.coreMode,
      };
      const readGrant = enforceAuthorityDecision(
        entry.authorize(readCtx, ready.payload),
        entry.owner,
        'authorize'
      );
      const rawValue = entry.handler(readCtx, ready.payload, readGrant);
      assertSynchronousValue(rawValue);
      const validated = entry.validateOutput(rawValue, readGrant);
      assertSynchronousValue(validated);
      return assertStructuredCloneable(validated) as SyncValue<TResult>;
    },
    {
      ...options,
      dependsOn: [options?.workspaceTx, options?.coreTx, options?.nanohostTx, options?.ownerTx],
    }
  ) as TResult;
}

const SAFE_DIAGNOSTIC_TOKEN = /^[a-z][a-z0-9_-]{0,47}$/;
const SAFE_OPERATION_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;

function sanitizeOperationName(operation: string): string {
  return SAFE_OPERATION_NAME.test(operation) ? operation : 'storage';
}

const LIFECYCLE_GATE_SAFE_MESSAGES: Readonly<Record<LifecycleGateErrorCode, string>> = {
  invalid_original_key: 'Lifecycle original key is invalid.',
  owner_mismatch: 'Lifecycle owner mismatch.',
  object_mismatch: 'Lifecycle object mismatch.',
  state_mismatch: 'Lifecycle state precondition failed.',
  terminal_state_immutable: 'Lifecycle terminal state is immutable.',
  missing_version_evidence: 'Lifecycle version evidence is missing.',
  revision_conflict: 'Lifecycle revision conflict.',
  generation_conflict: 'Lifecycle generation conflict.',
  authority_denied: 'Lifecycle authority denied.',
};

const BOOT_CONFIG_WORKER_CODES = new Set<ControlWorkerFailureCode>([
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
]);

function sanitizeDiagnostic(
  diagnostic: StorageErrorDiagnostic | undefined
): StorageErrorDiagnostic | undefined {
  if (!diagnostic) return undefined;
  const check =
    typeof diagnostic.check === 'string' && SAFE_DIAGNOSTIC_TOKEN.test(diagnostic.check)
      ? diagnostic.check
      : undefined;
  const stage =
    typeof diagnostic.stage === 'string' && SAFE_DIAGNOSTIC_TOKEN.test(diagnostic.stage)
      ? diagnostic.stage
      : undefined;
  const owner = diagnostic.owner;
  if (!owner && !check && !stage) return undefined;
  return {
    ...(owner ? { owner } : {}),
    ...(check ? { check } : {}),
    ...(stage ? { stage } : {}),
  };
}

/** One step in a stack: the name of the function, if it has one, and its place in the code of Core. */
const CODE_LOCATION =
  /^ {4}at (?:([\w$.<> ]+) \()?.*\/nanocore\/(?:dist|src)\/([\w./-]+:\d+):\d+\)?$/gm;

/** The nearest steps in the code of Core that led to an error. Names, files and lines hold no data. */
function codeLocations(error: unknown): readonly string[] {
  const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';
  return Array.from(stack.matchAll(CODE_LOCATION), ([, name, place]) =>
    name ? `${name} ${place}` : String(place)
  ).slice(0, 5);
}

const BUSY_MODES = new Set<ControlStoreBusyDiagnostic['mode']>(['read', 'write', 'unknown']);
const BUSY_CONDITIONS = new Set<ControlStoreBusyLimitingCondition>([
  'read_budget_exceeded',
  'wal_pressure_bytes',
  'wal_pressure_age',
  'deadline_exceeded',
  'sqlite_lock_busy',
  'unknown',
]);

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Strips any non-closed or unexpected fields so ControlStoreBusyError diagnostics stay content-free. */
function sanitizeBusyDiagnostic(
  diagnostic: ControlStoreBusyDiagnostic | undefined,
  operation: string | undefined
): ControlStoreBusyDiagnostic {
  const safeOp = operation ? sanitizeOperationName(operation) : undefined;
  const mode = diagnostic && BUSY_MODES.has(diagnostic.mode) ? diagnostic.mode : 'unknown';
  const limitingCondition =
    diagnostic && BUSY_CONDITIONS.has(diagnostic.limitingCondition)
      ? diagnostic.limitingCondition
      : 'unknown';
  const actualValue = finiteNonNegative(diagnostic?.actualValue);
  const configuredBound = finiteNonNegative(diagnostic?.configuredBound);
  const rawProgress = diagnostic?.checkpointProgress;
  let checkpointProgress: ControlStoreBusyCheckpointProgress = { available: false };
  if (rawProgress && rawProgress.available === true) {
    const walBytes = finiteNonNegative(rawProgress.walBytes);
    const walAgeMs = finiteNonNegative(rawProgress.walAgeMs);
    if (walBytes !== null && walAgeMs !== null) {
      checkpointProgress = {
        available: true,
        walBytes,
        walAgeMs,
        busy: typeof rawProgress.busy === 'boolean' ? rawProgress.busy : null,
        loggedFrames: finiteNonNegative(rawProgress.loggedFrames),
        copiedFrames: finiteNonNegative(rawProgress.copiedFrames),
      };
    }
  }
  return {
    ...(safeOp ? { operation: safeOp } : {}),
    mode,
    limitingCondition,
    actualValue,
    configuredBound,
    checkpointProgress,
  };
}

function isApprovedRefusalCode(code: unknown): code is ApprovedStorageRefusalCode {
  return typeof code === 'string' && Object.hasOwn(APPROVED_STORAGE_REFUSALS, code);
}

/**
 * Encodes a worker-side error into a structured-clone-safe payload containing ONLY fixed approved
 * refusal codes/messages and closed `(owner, check, stage)` diagnostics — NEVER arbitrary
 * `error.message` text, raw SQL, file paths, native handles, stack traces, or untrusted input
 * (CR-STORAGE-INV-1222 #2, A3). An error that is no refusal is a fault, and says where in the code of
 * Core it came from, because nothing else would tell its cause.
 */
export function serializeStorageError(
  error: unknown,
  operation = 'storage',
  diagnostic?: StorageErrorDiagnostic
): SerializedStorageError {
  const safeDiag = sanitizeDiagnostic(diagnostic);
  const fault = (found = safeDiag): StorageErrorDiagnostic => ({
    ...found,
    at: codeLocations(error),
  });

  if (error instanceof StorageOperationRefusalError) {
    const entry = APPROVED_STORAGE_REFUSALS[error.code];
    const mergedDiag = sanitizeDiagnostic(error.diagnostic ?? diagnostic);
    return {
      kind: 'OperationRefusal',
      operation: sanitizeOperationName(operation),
      code: error.code,
      message: entry.message,
      status: entry.status,
      ...(mergedDiag ? { diagnostic: mergedDiag } : {}),
    };
  }
  if (error instanceof LifecycleGateError) {
    return {
      kind: 'LifecycleGateError',
      ownerModule: error.ownerModule,
      object: error.object,
      code: error.code,
      message: LIFECYCLE_GATE_SAFE_MESSAGES[error.code] ?? 'Lifecycle precondition failed.',
      ...(error.edgeId === undefined ? {} : { edgeId: error.edgeId }),
    };
  }
  if (error instanceof ControlStoreBusyError) {
    const busyDiag = sanitizeBusyDiagnostic(error.diagnostic, operation);
    return {
      kind: 'ControlStoreBusyError',
      message: controlStoreBusyMessage(busyDiag.limitingCondition),
      diagnostic: busyDiag,
    };
  }
  if (error instanceof ControlStoreNoSpaceError) {
    return {
      kind: 'ControlStoreNoSpaceError',
      message: 'Control database storage capacity is unavailable.',
    };
  }
  if (error instanceof BootConfigError) {
    const code: ControlWorkerFailureCode = BOOT_CONFIG_WORKER_CODES.has(
      error.code as ControlWorkerFailureCode
    )
      ? (error.code as ControlWorkerFailureCode)
      : 'migration_failed';
    return {
      kind: 'ControlStoreWorkerError',
      code,
      commit: 'not-committed',
      message: 'Control database writer operation failed.',
      diagnostic: fault(safeDiag ?? { check: 'disk-admission', stage: 'open' }),
    };
  }
  if (error instanceof ControlStoreWorkerError) {
    if (
      error.commit === 'not-committed' &&
      error.domain &&
      isApprovedRefusalCode(error.domain.code)
    ) {
      const approved = APPROVED_STORAGE_REFUSALS[error.domain.code];
      return {
        kind: 'OperationRefusal',
        operation: sanitizeOperationName(error.domain.operation),
        code: error.domain.code,
        message: approved.message,
        status: approved.status,
        ...(safeDiag ? { diagnostic: safeDiag } : {}),
      };
    }
    return {
      kind: 'ControlStoreWorkerError',
      code: error.code,
      commit: error.commit,
      message: 'Control database writer operation failed.',
      diagnostic: fault({ ...safeDiag, ...sanitizeDiagnostic(error.diagnostic) }),
    };
  }
  // Map SQLite lifecycle-barrier aborts and raw driver/unexpected errors strictly to closed worker codes.
  if (
    error instanceof Error &&
    typeof error.message === 'string' &&
    (error.message.startsWith('LIFECYCLE_BARRIER:') || error.message.startsWith('LIFECYCLE_GUARD:'))
  ) {
    return {
      kind: 'ControlStoreWorkerError',
      code: 'constraint',
      commit: 'not-committed',
      message: 'Control database writer operation failed.',
      diagnostic: fault(safeDiag ?? { check: 'lifecycle-barrier', stage: 'apply' }),
    };
  }
  const driverCode = controlStoreDriverFailure(error);
  if (driverCode instanceof ControlStoreBusyError) {
    const busyDiag = sanitizeBusyDiagnostic(driverCode.diagnostic, operation);
    return {
      kind: 'ControlStoreBusyError',
      message: controlStoreBusyMessage(busyDiag.limitingCondition),
      diagnostic: busyDiag,
    };
  }
  if (driverCode instanceof ControlStoreNoSpaceError) {
    return {
      kind: 'ControlStoreNoSpaceError',
      message: 'Control database storage capacity is unavailable.',
    };
  }
  let mappedCode: ControlWorkerFailureCode = 'sql-failed';
  if (typeof driverCode === 'string') {
    if (/^SQLITE_CONSTRAINT(_|$)/.test(driverCode)) mappedCode = 'constraint';
    else if (/^SQLITE_(CORRUPT|NOTADB|FORMAT)(_|$)/.test(driverCode)) mappedCode = 'integrity';
    else if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(driverCode)) mappedCode = 'busy';
    else if (driverCode === 'SQLITE_FULL' || driverCode === 'ENOSPC') mappedCode = 'no-space';
  }
  return {
    kind: 'ControlStoreWorkerError',
    code: mappedCode,
    commit: 'not-committed',
    message: 'Control database writer operation failed.',
    diagnostic: fault(),
  };
}

export type OperationRefusalMapper = (
  refusal: Extract<SerializedStorageError, { kind: 'OperationRefusal' }>
) => Error;

/** Reconstructs the typed error on the Main thread from a serialized worker error payload. */
export function deserializeStorageError(
  wire: SerializedStorageError,
  mapRefusal?: OperationRefusalMapper
): Error {
  switch (wire.kind) {
    case 'OperationRefusal':
      if (mapRefusal) return mapRefusal(wire);
      return new ControlStoreWorkerError('precondition', 'not-committed', {
        operation: wire.operation,
        code: wire.code,
        message: wire.message,
        status: wire.status,
      });
    case 'LifecycleGateError':
      return new LifecycleGateError(
        wire.ownerModule,
        wire.object,
        wire.code,
        wire.message,
        wire.edgeId
      );
    case 'ControlStoreBusyError':
      return new ControlStoreBusyError({
        diagnostic: wire.diagnostic
          ? sanitizeBusyDiagnostic(wire.diagnostic, wire.diagnostic.operation)
          : undefined,
      });
    case 'ControlStoreNoSpaceError':
      return new ControlStoreNoSpaceError(undefined);
    case 'ControlStoreWorkerError':
      return new ControlStoreWorkerError(wire.code, wire.commit, undefined, undefined, undefined, {
        diagnostic: wire.diagnostic,
      });
  }
}
