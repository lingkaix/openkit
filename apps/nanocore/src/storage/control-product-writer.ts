import { isMainThread } from 'node:worker_threads';
import type { CoreOwnerModuleId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import type { CommandRequestDbHandle, CommandRequestRecord } from './command-request-codecs.js';

/** Refuses direct main-thread use of native product writers without disabling unrelated legacy writable handles. */
export function assertControlProductWriter(sqlite: Database.Database): void {
  if (isMainThread || !sqlite.inTransaction || sqlite.readonly)
    throw new ControlProductPreconditionError();
}

/** A rejected tuple, including stale revision or missing native dependency; no caller-supplied diagnostics escape. */
export class ControlProductPreconditionError extends Error {
  constructor() {
    super('Control product transition precondition failed.');
  }
}

export type ControlReceiptDbHandle = Exclude<CommandRequestDbHandle, { readonly scope: 'app' }>;

export interface ControlDurableOriginalCommitInput {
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

export type ControlSingleFileTxDecision<TEvidence, TResult> =
  | { readonly kind: 'idempotent'; readonly value: TResult }
  | { readonly kind: 'proceed'; readonly evidence: TEvidence };

/** Worker-only receipt write callbacks passed from `control-store-worker.ts` into domain apply functions (W1 Rule b2). */
export interface ControlReceiptWriters {
  readonly recordControlCommandRequestRecordInDb: (
    db: ControlReceiptDbHandle,
    record: CommandRequestRecord
  ) => void;
  readonly writeCommandRequestRecordInDb: (
    db: CommandRequestDbHandle,
    record: CommandRequestRecord
  ) => void;
  readonly recordDurableOriginalCommitInTransaction: (
    sqlite: Database.Database,
    input: ControlDurableOriginalCommitInput
  ) => void;
  readonly commitInSingleFileTransaction: <TEvidence, TResult>(
    sqlite: Database.Database,
    readEvidence: (sqlite: Database.Database) => ControlSingleFileTxDecision<TEvidence, TResult>,
    verifyGate: (evidence: TEvidence) => void,
    commitDurableState: (sqlite: Database.Database, evidence: TEvidence) => TResult,
    recordOriginalCommit?: (
      evidence: TEvidence,
      result: TResult
    ) => ControlDurableOriginalCommitInput | null | undefined
  ) => TResult;
}

/** Worker-only admission applier callback passed from `control-store-worker.ts` without importing `control-store-admission.ts` from Main-reachable modules (W1 Rule b2). */
export type ControlAdmissionApplier = (...args: readonly any[]) => unknown;

/** Worker-only Workspace Agent stop capability injected from `work-lifecycle-native.ts` into Goal and Terminal apply handlers (W1 Rule b2). */
export interface ScopedAgentStopOwner {
  readonly stopAgent: (
    sqlite: Database.Database,
    input: {
      readonly workspaceId: string;
      readonly scopeKey: string;
      readonly threadId: string;
      readonly originalKey: string;
      readonly reason: string;
      readonly timestamp: string;
    }
  ) => void;
}

/** Typed receipt write/update/delete action executed strictly inside the database worker transaction (Ruling 2 & 11). */
export type ControlWriteReceiptAction =
  | {
      readonly kind: 'workspace-command-receipt';
      readonly workspaceId: string;
      readonly record: {
        readonly key: string;
        readonly command: string;
        readonly requestId: string;
        readonly scope: Readonly<Record<string, string | undefined>>;
        readonly inputHash: string;
        readonly response: {
          readonly kind: string;
          readonly id: string;
          readonly credentialRef?: unknown;
          readonly conversationMetadata?: unknown;
        };
        readonly createdAt: string;
        readonly expiresAt: string | null;
      };
    }
  | {
      readonly kind: 'workspace-lifecycle-receipts';
      readonly insert?: {
        readonly requestKey: string;
        readonly command: string;
        readonly requestId: string;
        readonly scopeJson: string;
        readonly inputHash: string;
        readonly responseId: string;
        readonly responseJson: string;
        readonly createdAt: string;
        readonly expiresAt: string | null;
      };
      readonly settleInventory?: {
        readonly requestKey: string;
        readonly inputHash: string;
        readonly requestId: string;
        readonly keepForRetirement: boolean;
      };
      readonly updateInventory?: {
        readonly responseJson: string;
        readonly requestKey: string;
        readonly inputHash: string;
        readonly requestId: string;
      };
    };
