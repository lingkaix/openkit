/** The shape shared by worker handlers. Each owner supplies its own input and result. */
type FileHandlers = Record<string, (input: never, signal: AbortSignal) => unknown>;

type Effect<Input> = boolean | ((input: Input) => boolean);
declare const result: unique symbol;

/** Main needs only the wire name and the effect. The handler supplies the result type. */
export interface FileOperation<Input, Output> {
  readonly kind: string;
  readonly mutating: Effect<Input>;
  readonly [result]: Output;
}

export type FileInput<Op> = Op extends FileOperation<infer Input, unknown> ? Input : never;

type OwnerFileOperations<H extends FileHandlers> = {
  readonly [K in keyof H]: FileOperation<Parameters<H[K]>[0], Awaited<ReturnType<H[K]>>> & {
    readonly kind: K;
  };
};

/** Require one effect per handler without loading any worker implementation on Main. */
export function defineOwnerFileOperations<H extends FileHandlers>(
  effects: { [K in keyof H]: Effect<Parameters<H[K]>[0]> }
): OwnerFileOperations<H> {
  return Object.fromEntries(
    Object.entries(effects).map(([kind, mutating]) => [kind, { kind, mutating }])
  ) as OwnerFileOperations<H>;
}

/** Derive each wire request from the handlers present at the worker join. */
export type FileRequest<H extends FileHandlers> = H extends FileHandlers
  ? { [K in keyof H]: { readonly id: number; readonly kind: K } & Parameters<H[K]>[0] }[keyof H]
  : never;

/** Cooperative cancellation signal sent from Main to abort an in-flight worker task. */
export interface FileWorkerCancelMessage {
  readonly kind: 'cancel-task';
  readonly targetId: number;
}

export type FileWorkerErrorCode =
  | 'restore_choice_changed'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'idempotency_key_conflict'
  | 'recovery_required'
  | 'storage_capacity_unavailable'
  | 'io_error';

export type FileWorkerReply =
  | {
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: FileWorkerErrorCode;
      readonly message: string;
    }
  /** Nothing changed: the database is in use. The asking thread gets the typed error again. */
  | { readonly id: number; readonly ok: false; readonly code: 'storage_busy' };
