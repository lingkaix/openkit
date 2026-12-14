import { isMainThread } from 'node:worker_threads';
import type Database from 'better-sqlite3';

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
