import { lstatSync, realpathSync } from 'node:fs';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import {
  readDecidingReceiptAsEvidence,
  readDecidingReceiptRow,
  readReceiptPruneHorizon,
} from './core-write-receipts.js';
import type { VerifiedReadOpening } from './nanohost-core-reads.js';
import { readRetainedTargetState, readTarget } from './nanohost-epoch-invalidation.js';

function verifyPhysicalFileIdentity(path: string, expectedIdentity: string): boolean {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
    return false;
  }
  if (`${stat.dev}:${stat.ino}` !== expectedIdentity) {
    return false;
  }
  try {
    return realpathSync(path) === path;
  } catch {
    return false;
  }
}

/**
 * Product original-key readback executor (W8, D1-W8, X6, `01:15Z SUP-ANSWER`, Ruling 4a).
 * Runs strictly off-Main inside the bounded read worker. Compares original durable key + digest
 * against deciding receipts first, then `receipt_prune_horizon`, never guessing from domain rows.
 */
export function executeProductReadback(
  opening: VerifiedReadOpening,
  input: {
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
    readonly frozenCommand?: unknown;
    readonly expectedProductDigest?: string | undefined;
    readonly writerRealEndObserved?: boolean | undefined;
    readonly attemptStartedAtMs?: number | undefined;
    readonly c2bDelegate?: (
      sqlite: Database.Database,
      originalKey: CoreWriteOriginalKey,
      inputDigest: string
    ) => CoreWriteReadbackEvidence;
  }
): CoreWriteReadbackEvidence {
  const { originalKey, inputDigest } = input;
  const writerRealEndObserved = input.writerRealEndObserved ?? false;
  const attemptStartedAtMs = input.attemptStartedAtMs;
  if (typeof inputDigest !== 'string' || inputDigest.trim().length === 0) {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'incomplete-history',
    };
  }
  if (!verifyPhysicalFileIdentity(opening.path, opening.identity)) {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'reattach-failed',
    };
  }
  let sqlite: Database.Database;
  try {
    sqlite = new Database(opening.path, { readonly: true, fileMustExist: true, timeout: 1_000 });
  } catch {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'reattach-failed',
    };
  }
  try {
    sqlite.pragma('query_only = ON');
    sqlite.exec('BEGIN DEFERRED');
    try {
      if (input.c2bDelegate) {
        return input.c2bDelegate(sqlite, originalKey, inputDigest);
      }
      const orm = drizzle(sqlite);
      const hasTable = (table: string): boolean =>
        orm.get(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`) !==
        undefined;

      // Ruling 4a (SUP-W1-READBACK-1214) Step 1: exact deciding receipt is final evidence
      // (same digest = committed; different digest = input-conflict), never second-guessed from domain tables.
      const hasIdempotencyRequests = hasTable('idempotency_requests');
      const hasNativeOriginalCommits = hasTable('lifecycle_original_commits');
      if (hasIdempotencyRequests) {
        const receiptEvidence = readDecidingReceiptAsEvidence(
          sqlite,
          'core-idempotency-requests',
          originalKey,
          inputDigest
        );
        if (receiptEvidence !== null) {
          return receiptEvidence;
        }
      }
      if (hasNativeOriginalCommits) {
        const nativeEvidence = readDecidingReceiptAsEvidence(
          sqlite,
          'nanohost-native-original-owner',
          originalKey,
          inputDigest
        );
        if (nativeEvidence !== null) {
          return nativeEvidence;
        }
      }

      // Ruling 4a Step 2: no receipt exists; consult receipt_prune_horizon BEFORE writer/attempt liveness.
      const pruneHorizon = readReceiptPruneHorizon(sqlite);
      if (
        pruneHorizon !== null &&
        pruneHorizon.pruneGeneration > 0 &&
        (attemptStartedAtMs === undefined || attemptStartedAtMs <= pruneHorizon.prunedThroughMs)
      ) {
        return { kind: 'still-unknown', originalKey, reason: 'pruned-history' };
      }

      if (!hasIdempotencyRequests && !hasNativeOriginalCommits) {
        return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
      }

      if (!writerRealEndObserved) {
        return { kind: 'still-unknown', originalKey, reason: 'attempt-running' };
      }

      return { kind: 'proved-not-committed', originalKey, inputDigest, historyComplete: true };
    } finally {
      if (sqlite.inTransaction) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Best-effort read rollback.
        }
      }
    }
  } catch {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'incomplete-history',
    };
  } finally {
    sqlite.close();
  }
}

/**
 * W8 / A-P5 product readback for NanoHost Native extension SQLite records (worker-only).
 * Reads strictly from Native's existing receipt owner (`lifecycle_original_commits`) and
 * `nanohost_runtime_targets.lastTransition`, never guessing from mutable domain rows.
 */
export function readbackNanoHostNativeByOriginalKey(
  nativeSqlite: Database.Database,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly expectedDigest?: string | undefined;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const key = originalKey.key;
  const expectedDigest = options?.expectedDigest ?? options?.inputDigest;
  const reportDigest = expectedDigest ?? '';
  const hasTable = (name: string): boolean =>
    nativeSqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined;

  if (options !== undefined) {
    const receiptEvidence = readDecidingReceiptAsEvidence(
      nativeSqlite,
      'nanohost-native-original-owner',
      originalKey,
      expectedDigest
    );
    if (receiptEvidence !== null) {
      return receiptEvidence;
    }
  } else {
    const receipt = readDecidingReceiptRow(
      nativeSqlite,
      'nanohost-native-original-owner',
      originalKey
    );
    if (receipt !== null) {
      return {
        kind: 'committed',
        originalKey,
        inputDigest: receipt.inputDigest,
        historyComplete: true,
        ...(receipt.revision !== null ? { revision: receipt.revision } : {}),
        receiptRef: receipt.requestKey,
        stages: [...receipt.stages],
      };
    }
  }

  if (
    (originalKey.kind === 'business-key' ||
      originalKey.kind === 'transport-occurrence' ||
      originalKey.kind === 'receipt') &&
    hasTable('nanohost_runtime_targets')
  ) {
    const target = readTarget(nativeSqlite, originalKey.scope);
    const retained = readRetainedTargetState(target?.epochFence);
    if (retained?.lastTransition?.occurrenceId === key) {
      if (
        expectedDigest !== undefined &&
        expectedDigest.length > 0 &&
        retained.lastTransition.originalDigest !== expectedDigest
      ) {
        return {
          kind: 'input-conflict',
          originalKey,
          expectedDigest,
          observedDigest: retained.lastTransition.originalDigest,
        };
      }
      return {
        kind: 'committed',
        originalKey,
        inputDigest: reportDigest || retained.lastTransition.originalDigest,
        historyComplete: true,
        revision: target?.generation,
        receiptRef: `runtime-target:${originalKey.scope}:${key}`,
        stages: [{ stage: 'nanohost-native-sql', disposition: 'committed', originalKey }],
      };
    }
  }

  if (options?.writerRealEndObserved === true) {
    return {
      kind: 'proved-not-committed',
      originalKey,
      inputDigest: reportDigest,
      historyComplete: true,
    };
  }
  return {
    kind: 'still-unknown',
    originalKey,
    reason: 'attempt-running',
  };
}
