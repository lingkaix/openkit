import { Buffer } from 'node:buffer';
import { type WorkOwner, WorkOwnerSchema, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
} from './core-write-operation-table.js';
import { CORE_CALLER, type StorageCaller } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

/** Immutable reference to one staged work input or Turn user-message Item. */
export const WorkInputRefSchema = z.strictObject({
  owner: WorkOwnerSchema,
  inputId: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Immutable reference to one staged work input or Turn user-message Item. */
export type WorkInputRef = z.infer<typeof WorkInputRefSchema>;

/** Scope identifying one staged Workspace queue input row. */
export interface WorkspaceQueueInputScope {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly originalInvocationId: string;
}

/** Staged input bytes decoded with their original invocation identity. */
export interface WorkspaceWorkInputRecord {
  readonly inputId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly originalInvocationId: string;
  readonly digest: string;
  readonly text: string;
}

interface WorkspaceWorkInputRow {
  readonly input_id: string;
  readonly thread_id: string;
  readonly turn_id: string;
  readonly invocation_id: string;
  readonly input_digest: string;
  readonly input_bytes: Buffer | Uint8Array;
  readonly schema_version: number;
}

interface StageWorkInputPayload {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly originalInvocationId: string;
  readonly input: WorkInputRef;
  readonly text: string;
}

interface ReadWorkInputPayload {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly input: WorkInputRef;
}

interface FindWorkInputPayload {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly inputId: string;
  readonly originalInvocationId: string;
}

function assertObject(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function decodeInputRow(
  row: WorkspaceWorkInputRow,
  expectedScope: { readonly threadId: string; readonly turnId: string },
  expectedDigest?: string
): WorkspaceWorkInputRecord | null {
  if (row.schema_version !== 1) return null;
  if (row.thread_id !== expectedScope.threadId || row.turn_id !== expectedScope.turnId) return null;
  const bytes = Buffer.isBuffer(row.input_bytes) ? row.input_bytes : Buffer.from(row.input_bytes);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const digest = sha256Hex(text);
  if (digest !== row.input_digest) return null;
  if (expectedDigest !== undefined && digest !== expectedDigest) return null;
  return {
    inputId: row.input_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    originalInvocationId: row.invocation_id,
    digest,
    text,
  };
}

/** Reads and verifies one staged input row inside a confined `StorageReadTx`. */
export function readWorkspaceWorkInputInTx(
  tx: StorageReadTx,
  scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  input: WorkInputRef
): WorkspaceWorkInputRecord | null {
  if (input.owner.kind !== 'workspace' || input.owner.workspaceId !== scope.workspaceId) {
    return null;
  }
  const row = tx.get<WorkspaceWorkInputRow>(
    `SELECT input_id, thread_id, turn_id, invocation_id, input_digest, input_bytes, schema_version
     FROM workspace_work_inputs
     WHERE input_id = ?`,
    input.inputId
  );
  if (!row) return null;
  try {
    return decodeInputRow(row, scope, input.digest);
  } catch {
    return null;
  }
}

/** Finds a staged input reference by scope and original invocation inside a confined `StorageReadTx`. */
export function findWorkspaceWorkInputRefInTx(
  tx: StorageReadTx,
  scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  selector: { readonly inputId: string; readonly originalInvocationId: string }
): WorkInputRef | null {
  const row = tx.get<WorkspaceWorkInputRow>(
    `SELECT input_id, thread_id, turn_id, invocation_id, input_digest, input_bytes, schema_version
     FROM workspace_work_inputs
     WHERE input_id = ?`,
    selector.inputId
  );
  if (!row || row.invocation_id !== selector.originalInvocationId) return null;
  try {
    const decoded = decodeInputRow(row, scope);
    if (!decoded) return null;
    return {
      owner: { kind: 'workspace', workspaceId: scope.workspaceId },
      inputId: decoded.inputId,
      digest: decoded.digest,
    };
  } catch {
    return null;
  }
}

/** Sealed Execution operations for `workspace_work_inputs` on `workspace.sqlite`. */
export const workspaceWorkInputsStorageOperations = defineOwnerStorageOperations('Execution', {
  stage: {
    kind: 'write',
    op: 'execution.work-input.stage',
    families: ['workspace'],
    validateInput: (payload: unknown): StageWorkInputPayload => {
      const obj = assertObject(payload, 'execution.work-input.stage');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      const threadId = assertNonEmptyString(obj.threadId, 'threadId');
      const turnId = assertNonEmptyString(obj.turnId, 'turnId');
      const originalInvocationId = assertNonEmptyString(
        obj.originalInvocationId,
        'originalInvocationId'
      );
      const parsedRef = WorkInputRefSchema.safeParse(obj.input);
      if (
        !parsedRef.success ||
        parsedRef.data.owner.kind !== 'workspace' ||
        parsedRef.data.owner.workspaceId !== workspaceId ||
        typeof obj.text !== 'string'
      ) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'input',
          stage: 'validate',
        });
      }
      if (sha256Hex(obj.text) !== parsedRef.data.digest) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'digest',
          stage: 'validate',
        });
      }
      return {
        workspaceId,
        threadId,
        turnId,
        originalInvocationId,
        input: parsedRef.data,
        text: obj.text,
      };
    },
    bindSubject: (p: StageWorkInputPayload) => `workspace:${p.workspaceId}`,
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkInputRef => WorkInputRefSchema.parse(value),
    answer: {
      requested: (_ctx, p: StageWorkInputPayload) => p.input.inputId,
      key: (ref: WorkInputRef) => ref.inputId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, p: StageWorkInputPayload): WorkInputRef => {
      const bytes = Buffer.from(p.text, 'utf8');
      const existing = ctx.readTx.get<WorkspaceWorkInputRow>(
        `SELECT input_id, thread_id, turn_id, invocation_id, input_digest, input_bytes, schema_version
         FROM workspace_work_inputs
         WHERE input_id = ?`,
        p.input.inputId
      );
      if (existing) {
        const existingBytes = Buffer.isBuffer(existing.input_bytes)
          ? existing.input_bytes
          : Buffer.from(existing.input_bytes);
        if (
          existing.thread_id === p.threadId &&
          existing.turn_id === p.turnId &&
          existing.invocation_id === p.originalInvocationId &&
          existing.input_digest === p.input.digest &&
          existingBytes.equals(bytes) &&
          existing.schema_version === 1
        ) {
          return p.input;
        }
        throw new StorageOperationRefusalError('work_input_conflict', {
          owner: 'Execution',
          check: 'stage-conflict',
          stage: 'execute',
        });
      }
      ctx.tx.run(
        `INSERT INTO workspace_work_inputs (
           input_id, thread_id, turn_id, invocation_id, input_digest, input_bytes, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        p.input.inputId,
        p.threadId,
        p.turnId,
        p.originalInvocationId,
        p.input.digest,
        bytes,
        writeRetainedV1({}).schemaVersion
      );
      return p.input;
    },
  },

  get: {
    kind: 'read',
    op: 'execution.work-input.get',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadWorkInputPayload => {
      const obj = assertObject(payload, 'execution.work-input.get');
      const workspaceId = assertNonEmptyString(obj.workspaceId, 'workspaceId');
      const threadId = assertNonEmptyString(obj.threadId, 'threadId');
      const turnId = assertNonEmptyString(obj.turnId, 'turnId');
      const parsedRef = WorkInputRefSchema.safeParse(obj.input);
      if (!parsedRef.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'input',
          stage: 'validate',
        });
      }
      return { workspaceId, threadId, turnId, input: parsedRef.data };
    },
    bindSubject: (p: ReadWorkInputPayload) => `workspace:${p.workspaceId}`,
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkspaceWorkInputRecord | null =>
      value as WorkspaceWorkInputRecord | null,
    handler: (ctx, p: ReadWorkInputPayload): WorkspaceWorkInputRecord | null =>
      readWorkspaceWorkInputInTx(ctx.tx, p, p.input),
  },

  find: {
    kind: 'read',
    op: 'execution.work-input.find',
    families: ['workspace'],
    validateInput: (payload: unknown): FindWorkInputPayload => {
      const obj = assertObject(payload, 'execution.work-input.find');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        inputId: assertNonEmptyString(obj.inputId, 'inputId'),
        originalInvocationId: assertNonEmptyString(
          obj.originalInvocationId,
          'originalInvocationId'
        ),
      };
    },
    bindSubject: (p: FindWorkInputPayload) => `workspace:${p.workspaceId}`,
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkInputRef | null =>
      value === null ? null : WorkInputRefSchema.parse(value),
    handler: (ctx, p: FindWorkInputPayload): WorkInputRef | null =>
      findWorkspaceWorkInputRefInTx(ctx.tx, p, p),
  },
});

/** Sealed operation tokens for Workspace work-input storage. */
export const workspaceWorkInputsStorageOps = workspaceWorkInputsStorageOperations.ops;

/** Stages original immutable work input bytes off-Main in the Workspace database. */
export async function stageWorkspaceWorkInputOffMain(
  dataRoot: string,
  input: StageWorkInputPayload
): Promise<WorkInputRef> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    workspaceWorkInputsStorageOps.stage,
    input
  );
  return value;
}

/** Reads and verifies one staged work input off-Main from the Workspace database. */
export async function readWorkspaceWorkInputOffMain(
  dataRoot: string,
  scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  input: WorkInputRef
): Promise<WorkspaceWorkInputRecord | null> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, workspaceWorkInputsStorageOps.get, {
    ...scope,
    input,
  });
}

/** Finds a staged work input reference off-Main by scope and original invocation ID. */
export async function findWorkspaceWorkInputRefOffMain(
  dataRoot: string,
  scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  selector: { readonly inputId: string; readonly originalInvocationId: string }
): Promise<WorkInputRef | null> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, workspaceWorkInputsStorageOps.find, {
    ...scope,
    ...selector,
  });
}

export type { WorkOwner };
