import { OperationError } from '../operation-error.js';
import type { AppDb } from '../storage/app-db.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { UserScope } from '../storage/user-memory-records.js';

export { IdempotencyKeyConflictError } from '../operation-error.js';
export { commandInputHash } from '../storage/control-store-input.js';
export { storageIdempotencyKey } from '../storage/core-write-operation-table.js';

export type CommandRequestName = string;
export type CommandRequestResponseKind = string;

export interface CommandRequestScope {
  readonly actorId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly userId?: string | undefined;
  readonly appId?: string | undefined;
  readonly [key: string]: unknown;
}

export interface ConversationCommandReceiptMetadata {
  readonly receivingWorkspaceId: string;
  readonly receivingThreadId: string;
  readonly resultKind: string;
  readonly status: number;
  readonly downstream?: { readonly kind: string; readonly turnId: string } | undefined;
}

export interface CommandRequestRecord {
  readonly key: string;
  readonly command: CommandRequestName;
  readonly requestId: string;
  readonly scope: CommandRequestScope;
  readonly inputHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly response: {
    readonly kind: CommandRequestResponseKind;
    readonly id: string;
    readonly conversationMetadata?: ConversationCommandReceiptMetadata | undefined;
  };
}

/** Minimal store seam accepted by unmigrated idempotent-command callers during migration. */
export interface IdempotentCommandStoreLike {
  getDataRoot(): string | null;
  listCommandRequests(workspaceId: string): readonly CommandRequestRecord[];
  getCommandRequest(
    command: CommandRequestName,
    requestId: string,
    scope: CommandRequestScope,
    db?: CoreDb | WorkspaceDb | AppDb
  ): CommandRequestRecord | null;
  recordCommandRequest(record: CommandRequestRecord): void;
}

/** Retained receipt metadata type for unmigrated callers; the operation table owns all receipt storage. */
export type IdempotentCommandReceipt = Readonly<
  Omit<CommandRequestRecord, 'response' | 'expiresAt'> & {
    responseKind: CommandRequestResponseKind;
    expiresAt: string;
  }
>;

/** In-flight command state shape retained for unmigrated callers during migration. */
export interface InflightIdempotentCommand {
  /** Hash of canonical command input. */
  readonly inputHash: string;
  /** Shared command result promise. */
  readonly promise: Promise<unknown>;
}

/** Exact lineage used to locate one Worker Turn owned by `conversation.submit`. */
export interface ConversationWorkerReceiptLineage {
  /** Responsible product user. */
  readonly actorId: string;
  /** Workspace receiving the Worker Turn. */
  readonly workspaceId: string;
  /** Thread receiving the Worker Turn. */
  readonly receivingThreadId: string;
  /** Original conversation command request. */
  readonly requestId: string;
  /** Canonical conversation command input hash retained by the Worker checkpoint. */
  readonly requestInputHash: string;
  /** Worker Turn owned by the receipt. */
  readonly turnId: string;
}

/**
 * Finds the unique conversation receipt that owns one selected Worker Turn.
 */
export function findExactConversationWorkerOwnerReceipt(
  store: IdempotentCommandStoreLike,
  lineage: ConversationWorkerReceiptLineage
): CommandRequestRecord | null {
  const matches = store.listCommandRequests(lineage.workspaceId).filter((receipt) => {
    const metadata = receipt.response.conversationMetadata;
    return (
      receipt.command === 'conversation.submit' &&
      receipt.requestId === lineage.requestId &&
      receipt.inputHash === lineage.requestInputHash &&
      receipt.scope.actorId === lineage.actorId &&
      receipt.scope.workspaceId === lineage.workspaceId &&
      receipt.response.kind === 'turn' &&
      receipt.response.id === lineage.turnId &&
      metadata?.receivingWorkspaceId === lineage.workspaceId &&
      metadata.receivingThreadId === lineage.receivingThreadId &&
      metadata.resultKind === 'worker-turn' &&
      metadata.status === 202 &&
      metadata.downstream?.kind === 'task' &&
      metadata.downstream.turnId === lineage.turnId
    );
  });
  return matches.length === 1 ? matches[0]! : null;
}

/** Options accepted by the retired Main-thread idempotency wrapper. */
export interface IdempotentCommandOptions<T> {
  readonly store: IdempotentCommandStoreLike;
  readonly inflightCommands: WeakMap<object, Map<string, InflightIdempotentCommand>>;
  readonly command: CommandRequestName;
  readonly requestId: string;
  readonly scope: CommandRequestScope;
  readonly input: unknown;
  readonly responseKind: CommandRequestResponseKind;
  readonly conversationResponseMetadata?: (result: T) => ConversationCommandReceiptMetadata;
  readonly replay: (record: CommandRequestRecord) => Promise<T> | T;
  readonly responseId: (result: T) => string;
  readonly execute: (receipt: IdempotentCommandReceipt) => Promise<T> | T;
  readonly receiptDb?: UserScope | CoreDb;
  readonly recheckAdmission?: (() => Promise<void>) | undefined;
  readonly workspaceDb?: WorkspaceDb;
  readonly appDb?: AppDb;
}

/**
 * Retired Main-thread receipt wrapper.
 *
 * The operation table (`storage/core-write-operation-table.ts`) is the single owner of receipt
 * identity (`storageIdempotencyKey`), storage, expiry, replay, and conflict detection. This
 * wrapper refuses fail-closed before running `execute` so no second receipt identity or duplicate
 * execution path exists.
 */
export async function runIdempotentCommand<T>(_options: IdempotentCommandOptions<T>): Promise<T> {
  throw new OperationError(
    'idempotent_command_retired',
    'Legacy idempotent-command wrapper is retired; declare receipt on the registered storage operation.',
    503
  );
}
