import { createHash } from 'node:crypto';
import type { CommitOutcome, CoreOwnerModuleId, OriginalKeyReadback } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  openWorkspaceGenerationSqliteForWorker,
  readWorkspaceLifecycle,
  serverStoragePath,
  type WorkspaceDb,
} from './db.js';

export {
  ControlStoreWorkerError,
  openWorkspaceGenerationSqliteForWorker,
  readWorkspaceLifecycle,
  serverStoragePath,
  type WorkspaceDb,
};

/** Durable original-key commit record written atomically inside the deciding P03 transaction (S-1). */
export interface DurableOriginalCommitInput {
  readonly originalKey: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly objectName: string;
  readonly edgeId?: string | null;
  readonly requestId?: string | null;
  readonly committedState: string;
  readonly intent: Readonly<Record<string, unknown>>;
  readonly receiptDigest?: string;
  readonly committedAt: string;
}

export interface DurableOriginalCommitRecord {
  readonly originalKey: string;
  readonly ownerModule: string;
  readonly objectName: string;
  readonly edgeId: string | null;
  readonly requestId: string | null;
  readonly committedState: string;
  readonly intentJson: string;
  readonly receiptDigest: string;
  readonly committedAt: string;
}

function digestOriginalCommit(intentJson: string, receiptDigest?: string): string {
  if (receiptDigest && receiptDigest.length > 0) return receiptDigest;
  return `sha256:${createHash('sha256').update(intentJson).digest('hex')}`;
}

/** Ensures the single-file durable original commit table exists on any Core/Workspace/NanoHost DB. */
function ensureOriginalCommitLedger(sqlite: Database.Database): void {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS lifecycle_original_commits (
       original_key TEXT PRIMARY KEY NOT NULL,
       owner_module TEXT NOT NULL,
       object_name TEXT NOT NULL,
       edge_id TEXT,
       request_id TEXT,
       committed_state TEXT NOT NULL,
       intent_json TEXT NOT NULL,
       receipt_digest TEXT NOT NULL,
       committed_at TEXT NOT NULL
     );
     CREATE INDEX IF NOT EXISTS lifecycle_original_commits_request_idx
       ON lifecycle_original_commits (request_id);`
  );
}

/** Persists the durable original intent + receipt digest inside the active single-file transaction (S-1). */
export function recordDurableOriginalCommitInTransaction(
  sqlite: Database.Database,
  input: DurableOriginalCommitInput
): void {
  ensureOriginalCommitLedger(sqlite);
  const intentJson = JSON.stringify(input.intent);
  const digest = digestOriginalCommit(intentJson, input.receiptDigest);
  const existing = sqlite
    .prepare(
      `SELECT original_key AS originalKey, owner_module AS ownerModule, object_name AS objectName,
              edge_id AS edgeId, request_id AS requestId, committed_state AS committedState,
              intent_json AS intentJson, receipt_digest AS receiptDigest, committed_at AS committedAt
       FROM lifecycle_original_commits WHERE original_key = ?`
    )
    .get(input.originalKey) as DurableOriginalCommitRecord | undefined;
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

/** Reads an exact key, or the greatest decimal-suffixed key in an inclusive common-prefix range. */
export function readDurableOriginalCommitByKey(
  sqlite: Database.Database,
  originalKey: string,
  throughKey = originalKey
): DurableOriginalCommitRecord | null {
  try {
    const row = sqlite
      .prepare(
        `SELECT original_key AS originalKey, owner_module AS ownerModule, object_name AS objectName,
                edge_id AS edgeId, request_id AS requestId, committed_state AS committedState,
                intent_json AS intentJson, receipt_digest AS receiptDigest, committed_at AS committedAt
         FROM lifecycle_original_commits WHERE original_key BETWEEN ? AND ?
         ORDER BY length(original_key) DESC, original_key DESC LIMIT 1`
      )
      .get(originalKey, throughKey) as DurableOriginalCommitRecord | undefined;
    return row ?? null;
  } catch (error) {
    if (
      error instanceof Error &&
      /no such table: lifecycle_original_commits/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
}

/** Looks up the durable original commit record by request_id (replaces process-local maps, S-1). */
export function readDurableOriginalCommitByRequestId(
  sqlite: Database.Database,
  requestId: string
): DurableOriginalCommitRecord | null {
  try {
    const row = sqlite
      .prepare(
        `SELECT original_key AS originalKey, owner_module AS ownerModule, object_name AS objectName,
                edge_id AS edgeId, request_id AS requestId, committed_state AS committedState,
                intent_json AS intentJson, receipt_digest AS receiptDigest, committed_at AS committedAt
         FROM lifecycle_original_commits
         WHERE request_id = ?
         ORDER BY CASE
           WHEN original_key LIKE 'create-settle:%' OR original_key LIKE 'stop-complete:%' THEN 0
           WHEN edge_id IS NOT NULL THEN 1
           ELSE 2
         END ASC, committed_at DESC
         LIMIT 1`
      )
      .get(requestId) as DurableOriginalCommitRecord | undefined;
    return row ?? null;
  } catch (error) {
    if (
      error instanceof Error &&
      /no such table: lifecycle_original_commits/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
}

/** Error raised when a P03 registered mutation reply was lost and original-key readback could not verify absence. */
export class LifecycleCommitUnknownError extends Error {
  public constructor(
    public readonly originalKey: string,
    public readonly reason: string
  ) {
    super(`Durable commit outcome for ${originalKey} is unknown (${reason}).`);
    this.name = 'LifecycleCommitUnknownError';
  }
}

export type SingleFileTransactionDecision<TEvidence, TResult> =
  | { readonly kind: 'idempotent'; readonly value: TResult }
  | { readonly kind: 'proceed'; readonly evidence: TEvidence };

/**
 * P03 single-file SQLite commit executor.
 * Ensures evidence read, fail-closed P01 gate verification, and durable state + original intent/receipt
 * write happen atomically inside one single-file FULL SQLite transaction (S-1).
 */
export function commitInSingleFileTransaction<TEvidence, TResult>(
  sqlite: Database.Database,
  readEvidence: (sqlite: Database.Database) => SingleFileTransactionDecision<TEvidence, TResult>,
  verifyGate: (evidence: TEvidence) => void,
  commitDurableState: (sqlite: Database.Database, evidence: TEvidence) => TResult,
  recordOriginalCommit?: (
    evidence: TEvidence,
    result: TResult
  ) => DurableOriginalCommitInput | null | undefined
): TResult {
  const run = (): TResult => {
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

export interface RegisteredCommitWithReadbackOptions<TCommitted, TEffectResult = void> {
  readonly originalKey: string;
  /** Posts the registered P03 Worker mutation. */
  readonly postRegisteredMutation: () => Promise<TCommitted>;
  /** Reads back by original key on an unknown post outcome (never classifying an unknown post as pre-commit failure). */
  readonly readBackByOriginalKey: (
    originalKey: string
  ) => Promise<OriginalKeyReadback<TCommitted>> | OriginalKeyReadback<TCommitted>;
  /** Optional custom predicate for unknown post errors; defaults to ControlStoreWorkerError with commit === 'unknown'. */
  readonly isUnknownCommitError?: (error: unknown) => boolean;
  /** Dispatches external side effects strictly after durable commit is acknowledged or recovered by readback. */
  readonly afterCommitEffect?: (
    committed: TCommitted,
    recoveredByReadback: boolean
  ) => Promise<TEffectResult>;
}

export function isControlWorkerCommitUnknown(error: unknown): boolean {
  return error instanceof ControlStoreWorkerError && error.commit === 'unknown';
}

/**
 * P03 registered mutation post + original-key readback path.
 * Pre-post refusals propagate directly; lost/unknown Worker replies read back by original key before returning.
 */
export async function executeRegisteredCommitWithReadback<TCommitted, TEffectResult = void>(
  options: RegisteredCommitWithReadbackOptions<TCommitted, TEffectResult>
): Promise<CommitOutcome<TCommitted, TEffectResult>> {
  const isUnknown = options.isUnknownCommitError ?? isControlWorkerCommitUnknown;
  let committed: TCommitted;
  let recoveredByReadback = false;

  try {
    committed = await options.postRegisteredMutation();
  } catch (postError) {
    if (!isUnknown(postError)) {
      throw postError;
    }
    let readback: OriginalKeyReadback<TCommitted>;
    try {
      readback = await options.readBackByOriginalKey(options.originalKey);
    } catch (readError) {
      return {
        status: 'held_unknown',
        originalKey: options.originalKey,
        reason: readError instanceof Error ? readError.message : 'original_key_readback_failed',
      };
    }
    if (readback.kind === 'committed') {
      committed = readback.value;
      recoveredByReadback = true;
    } else if (readback.kind === 'verified_absent') {
      return {
        status: 'not_committed',
        originalKey: options.originalKey,
      };
    } else if (readback.kind === 'read_failed') {
      return {
        status: 'held_unknown',
        originalKey: options.originalKey,
        reason: `read_failed:${readback.reason}`,
      };
    } else {
      return {
        status: 'held_unknown',
        originalKey: options.originalKey,
        reason: `unknown:${readback.holdExit}`,
      };
    }
  }

  if (options.afterCommitEffect) {
    const effectResult = await options.afterCommitEffect(committed, recoveredByReadback);
    return {
      status: 'committed',
      recoveredByReadback,
      committed,
      effectResult,
    };
  }

  return {
    status: 'committed',
    recoveredByReadback,
    committed,
  };
}

export interface HostLossTransactionEvent {
  readonly db: Database.Database;
  readonly targetId: string;
  readonly lostPhysicalEpoch: string | null;
  readonly observedAt: string;
  readonly survivingSandboxLocators?: readonly string[] | undefined;
}

type HostLossCommitHook = (event: HostLossTransactionEvent) => void;

const registeredHostLossHooks = new Map<CoreOwnerModuleId, HostLossCommitHook>();

/** Registers one owner's atomic Host-loss handler inside Database (P03); refuses silent overwrite. */
export function registerHostLossCommitHook(
  ownerModule: CoreOwnerModuleId,
  hook: HostLossCommitHook
): void {
  const existing = registeredHostLossHooks.get(ownerModule);
  if (existing && existing !== hook) {
    throw new Error(`Host-loss commit hook for owner ${ownerModule} is already registered.`);
  }
  registeredHostLossHooks.set(ownerModule, hook);
}

/** Dispatches atomic Host-loss notifications inside the active P03 single-file transaction. */
export function notifyHostLossInTransaction(event: HostLossTransactionEvent): void {
  for (const hook of registeredHostLossHooks.values()) {
    hook(event);
  }
}
