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

/** The trigger for an outcome-only Worker Turn in the retained delivery protocol. */
export const PENDING_WORKER_TRIGGER_INPUT = 'Receive pending request outcomes.';

const OUTCOME_DELIVERY_BOUND = 32;

const FrozenPendingInputManifestSchema = z
  .array(z.strictObject({ inputId: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{64}$/) }))
  .min(1)
  .max(OUTCOME_DELIVERY_BOUND);

/** Minimal Workspace Task projection inspected while waiting for terminal Task settlement. */
export interface WorkspaceTaskSettlementSnapshot {
  readonly taskId: string;
  readonly state: 'Blocked' | 'Active' | 'Stopping' | 'Completed' | 'Failed' | 'Cancelled' | string;
  readonly terminalReceiptKey: string | null;
  readonly terminalReason: string | null;
  readonly cleanup_unresolved?: boolean | undefined;
}

/** Frozen pending delivery member decoded inside a Workspace read transaction. */
export interface FrozenSchedulerInputMember {
  readonly input: WorkInputRef;
  readonly text: string;
}

interface ReadFrozenForTurnPayload {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

interface ReadDispatchInputPayload {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly queueEntryId: string;
  readonly requestId: string | null;
  readonly inputRef: WorkInputRef;
}

interface ReadTaskForTurnPayload {
  readonly workspaceId: string;
  readonly turnId: string;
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
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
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

/** Reads every original frozen member inside an active confined `StorageReadTx`. */
export function readFrozenSchedulerInputInTx(
  tx: StorageReadTx,
  scope: Omit<WorkspaceQueueInputScope, 'originalInvocationId'>,
  manifestRef: WorkInputRef
): readonly FrozenSchedulerInputMember[] | null {
  if (manifestRef.inputId !== scope.turnId) return null;
  try {
    const manifest = readWorkspaceWorkInputInTx(tx, scope, manifestRef);
    if (!manifest || manifest.originalInvocationId !== scope.turnId) return null;
    const members = FrozenPendingInputManifestSchema.parse(JSON.parse(manifest.text));
    const seen = new Set<string>();
    const selected: FrozenSchedulerInputMember[] = [];
    for (const { inputId, digest } of members) {
      if (inputId === manifestRef.inputId || seen.has(inputId)) return null;
      seen.add(inputId);
      const input: WorkInputRef = { owner: manifestRef.owner, inputId, digest };
      const member = readWorkspaceWorkInputInTx(tx, scope, input);
      if (!member || member.originalInvocationId !== manifest.originalInvocationId) return null;
      selected.push({ input, text: member.text });
    }
    return selected;
  } catch {
    return null;
  }
}

function readFrozenForTurnInTx(
  tx: StorageReadTx,
  scope: ReadFrozenForTurnPayload
): readonly FrozenSchedulerInputMember[] | null {
  const manifestRef = findWorkspaceWorkInputRefInTx(tx, scope, {
    inputId: scope.turnId,
    originalInvocationId: scope.turnId,
  });
  if (manifestRef) return readFrozenSchedulerInputInTx(tx, scope, manifestRef);
  const pending = tx.get(
    'SELECT 1 FROM pending_requests WHERE workspace_id = ? AND thread_id = ? AND delivery_turn_id = ? LIMIT 1',
    scope.workspaceId,
    scope.threadId,
    scope.turnId
  );
  return pending ? null : [];
}

function readTaskSettlementForTurnInTx(
  tx: StorageReadTx,
  workspaceId: string,
  turnId: string,
  generation: number | undefined
): WorkspaceTaskSettlementSnapshot | null {
  const turnRow = tx.get<{ readonly record_json: string }>(
    'SELECT record_json FROM control_turns WHERE id = ?',
    turnId
  );
  if (!turnRow) return null;
  let parsedTurn: unknown;
  try {
    parsedTurn = JSON.parse(turnRow.record_json);
  } catch {
    return null;
  }
  if (!parsedTurn || typeof parsedTurn !== 'object' || Array.isArray(parsedTurn)) return null;
  const binding = (parsedTurn as { readonly agentScope?: unknown }).agentScope;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return null;
  const { scopeKey, scopeThreadId } = binding as {
    readonly scopeKey?: unknown;
    readonly scopeThreadId?: unknown;
  };
  if (
    typeof scopeKey !== 'string' ||
    scopeKey.length === 0 ||
    typeof scopeThreadId !== 'string' ||
    scopeThreadId.length === 0
  ) {
    return null;
  }
  let parsedKey: unknown;
  try {
    parsedKey = JSON.parse(scopeKey);
  } catch {
    return null;
  }
  if (!Array.isArray(parsedKey) || parsedKey.length !== 4) return null;
  const [keyWorkspaceId, keyGeneration, keyKind, keyRef] = parsedKey;
  if (
    keyWorkspaceId !== workspaceId ||
    typeof keyGeneration !== 'number' ||
    !Number.isSafeInteger(keyGeneration) ||
    (generation !== undefined && keyGeneration !== generation) ||
    keyKind !== 'task' ||
    typeof keyRef !== 'string' ||
    keyRef.length === 0
  ) {
    return null;
  }
  const threadRow = tx.get<{
    readonly agent_scopes_json: string;
    readonly task_instances_json: string;
  }>(
    `SELECT agent_scopes_json, task_instances_json
     FROM control_threads
     WHERE id = ? AND workspace_id = ?`,
    scopeThreadId,
    workspaceId
  );
  if (!threadRow) return null;
  let agentScopes: unknown;
  let taskInstances: unknown;
  try {
    agentScopes = JSON.parse(threadRow.agent_scopes_json);
    taskInstances = JSON.parse(threadRow.task_instances_json);
  } catch {
    return null;
  }
  if (
    !agentScopes ||
    typeof agentScopes !== 'object' ||
    Array.isArray(agentScopes) ||
    !taskInstances ||
    typeof taskInstances !== 'object' ||
    Array.isArray(taskInstances)
  ) {
    return null;
  }
  const scopeFact = (agentScopes as Record<string, unknown>)[scopeKey];
  if (!scopeFact || typeof scopeFact !== 'object' || Array.isArray(scopeFact)) return null;
  const scopeRecord = scopeFact as { readonly scope_kind?: unknown; readonly scope_ref?: unknown };
  if (scopeRecord.scope_kind !== 'task' || scopeRecord.scope_ref !== keyRef) return null;

  const taskRaw = (taskInstances as Record<string, unknown>)[keyRef];
  if (!taskRaw || typeof taskRaw !== 'object' || Array.isArray(taskRaw)) return null;
  const task = taskRaw as {
    readonly taskId?: unknown;
    readonly workspaceId?: unknown;
    readonly threadId?: unknown;
    readonly agentScopeKey?: unknown;
    readonly state?: unknown;
    readonly terminalReceiptKey?: unknown;
    readonly terminalReason?: unknown;
    readonly cleanup_unresolved?: unknown;
  };
  if (
    task.taskId !== keyRef ||
    task.workspaceId !== workspaceId ||
    task.threadId !== scopeThreadId ||
    task.agentScopeKey !== scopeKey ||
    typeof task.state !== 'string' ||
    task.state.length === 0 ||
    (task.terminalReceiptKey !== null && typeof task.terminalReceiptKey !== 'string') ||
    (task.terminalReason !== null && typeof task.terminalReason !== 'string') ||
    (task.cleanup_unresolved !== undefined && typeof task.cleanup_unresolved !== 'boolean')
  ) {
    return null;
  }
  return {
    taskId: task.taskId,
    state: task.state,
    terminalReceiptKey: task.terminalReceiptKey,
    terminalReason: task.terminalReason,
    ...(task.cleanup_unresolved !== undefined
      ? { cleanup_unresolved: task.cleanup_unresolved }
      : {}),
  };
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

  readFrozenForTurn: {
    kind: 'read',
    op: 'execution.work-input.read-frozen-for-turn',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadFrozenForTurnPayload => {
      const obj = assertObject(payload, 'execution.work-input.read-frozen-for-turn');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: (p: ReadFrozenForTurnPayload) => `workspace:${p.workspaceId}`,
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): readonly FrozenSchedulerInputMember[] | null =>
      value as readonly FrozenSchedulerInputMember[] | null,
    handler: (ctx, p: ReadFrozenForTurnPayload): readonly FrozenSchedulerInputMember[] | null =>
      readFrozenForTurnInTx(ctx.tx, p),
  },

  readDispatchInput: {
    kind: 'read',
    op: 'execution.work-input.read-dispatch-input',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadDispatchInputPayload => {
      const obj = assertObject(payload, 'execution.work-input.read-dispatch-input');
      const parsedRef = WorkInputRefSchema.safeParse(obj.inputRef);
      if (!parsedRef.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'inputRef',
          stage: 'validate',
        });
      }
      const requestId = obj.requestId;
      if (requestId !== null && (typeof requestId !== 'string' || requestId.trim().length === 0)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Execution',
          check: 'requestId',
          stage: 'validate',
        });
      }
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        threadId: assertNonEmptyString(obj.threadId, 'threadId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
        queueEntryId: assertNonEmptyString(obj.queueEntryId, 'queueEntryId'),
        requestId,
        inputRef: parsedRef.data,
      };
    },
    bindSubject: (p: ReadDispatchInputPayload) => `workspace:${p.workspaceId}`,
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): string | null =>
      value === null ? null : typeof value === 'string' ? value : null,
    handler: (ctx, p: ReadDispatchInputPayload): string | null => {
      if (p.inputRef.inputId === p.turnId) {
        return readFrozenSchedulerInputInTx(ctx.tx, p, p.inputRef)
          ? PENDING_WORKER_TRIGGER_INPUT
          : null;
      }
      if (readFrozenForTurnInTx(ctx.tx, p) === null) return null;
      const staged = readWorkspaceWorkInputInTx(ctx.tx, p, p.inputRef);
      return staged?.originalInvocationId === (p.requestId ?? p.queueEntryId) ? staged.text : null;
    },
  },

  readTaskForTurn: {
    kind: 'read',
    op: 'execution.task.read-for-turn',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadTaskForTurnPayload => {
      const obj = assertObject(payload, 'execution.task.read-for-turn');
      return {
        workspaceId: assertNonEmptyString(obj.workspaceId, 'workspaceId'),
        turnId: assertNonEmptyString(obj.turnId, 'turnId'),
      };
    },
    bindSubject: (p: ReadTaskForTurnPayload) => `workspace:${p.workspaceId}`,
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkspaceTaskSettlementSnapshot | null =>
      value as WorkspaceTaskSettlementSnapshot | null,
    handler: (ctx, p: ReadTaskForTurnPayload): WorkspaceTaskSettlementSnapshot | null =>
      readTaskSettlementForTurnInTx(ctx.tx, p.workspaceId, p.turnId, ctx.generation),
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

/** Resolves any frozen pending delivery batch for a Turn off-Main in the storage worker. */
export async function readFrozenSchedulerInputForTurnOffMain(
  dataRoot: string,
  scope: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
): Promise<readonly FrozenSchedulerInputMember[] | null> {
  const target = await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(
    target,
    workspaceWorkInputsStorageOps.readFrozenForTurn,
    scope
  );
}

/** Reads and verifies the staged scheduler dispatch input text off-Main in the storage worker. */
export async function readScheduledAdmissionTextOffMain(
  dataRoot: string,
  input: ReadDispatchInputPayload
): Promise<string | null> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(
    target,
    workspaceWorkInputsStorageOps.readDispatchInput,
    input
  );
}

/** Reads the original Task settlement snapshot bound to one Workspace Turn off-Main. */
export async function readWorkspaceTaskSettlementForTurnOffMain(
  dataRoot: string,
  workspaceId: string,
  turnId: string
): Promise<WorkspaceTaskSettlementSnapshot | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(
    target,
    workspaceWorkInputsStorageOps.readTaskForTurn,
    { workspaceId, turnId }
  );
}

export type { WorkOwner };
