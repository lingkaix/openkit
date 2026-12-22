import { isEntityId, NanoHostPhysicalEpochSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { nanohostTarget } from '../storage/workspace-target.js';

export type HostLifecycleState = 'Online' | 'Unreachable' | 'Fenced';

const id = z.string();
const observed = { observedAt: z.string() };
const configured = { targetId: id, identityId: id, deploymentId: id, ...observed };

/** Closed original RuntimeTarget tuples, not physical authority or credential mutation. */
export const ControlRuntimeTargetInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allocate'), ...configured }).strict(),
  z
    .object({
      kind: z.literal('ready'),
      ...configured,
      connectionGeneration: z.number().int().nonnegative().safe(),
      predecessorFenced: z.boolean(),
      ready: z.boolean(),
      freshEmpty: z.boolean(),
      physicalEpoch: NanoHostPhysicalEpochSchema,
      receiptStoreId: z.string().regex(/^[0-9a-f]{64}$/),
      hostSequence: z.number().int().positive().safe().optional(),
      slotCount: z.union([z.literal(1), z.literal(2)]).optional(),
      liveSandboxes: z.array(id).optional(),
      liveMounts: z.array(id).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('close'),
      targetId: id,
      closedGeneration: z.number().int().nonnegative().safe(),
      authoritativeGeneration: z.number().int().nonnegative().safe().nullable(),
      ...observed,
    })
    .strict(),
  z.object({ kind: z.literal('restart'), ...observed }).strict(),
  z
    .object({
      kind: z.literal('lease-expired'),
      targetId: id,
      expectedPhysicalEpoch: NanoHostPhysicalEpochSchema.optional(),
      ...observed,
    })
    .strict(),
  z
    .object({
      kind: z.literal('fence'),
      targetId: id,
      physicalIsolationAttested: z.literal(true),
      credentialRotationAttested: z.literal(true),
      ...observed,
    })
    .strict(),
]);

/** Exact internal message for the current target owner. */
export type ControlRuntimeTargetInput = z.infer<typeof ControlRuntimeTargetInputSchema>;

/** Complete original current projection; an absent restart target stays absent. */
export const ControlRuntimeTargetResultSchema = z
  .object({
    targetId: id,
    identityId: id,
    deploymentId: id,
    connectionGeneration: z.number().int().nonnegative().safe(),
    predecessorFenced: z.boolean(),
    ready: z.boolean(),
    freshEmpty: z.boolean(),
    fenced: z.literal(true).optional(),
    physicalEpoch: NanoHostPhysicalEpochSchema.nullable(),
    receiptStoreId: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    observedAt: z.string(),
    slotCount: z.number().int().positive().safe(),
  })
  .nullable();

/** Original row after covering FULL acknowledgement. */
export type ControlRuntimeTargetResult = z.infer<typeof ControlRuntimeTargetResultSchema>;

/** Only known target refusals cross the trusted private error projection. */
export class RuntimeTargetRefusal extends Error {
  static readonly staleHostSequence = 'NanoHost readiness hostSequence is stale.';
}

/** Exact domain refusal, never a raw SQLite failure. */
export const ControlRuntimeTargetRefusalSchema = z
  .object({
    operation: z.literal('runtime-target'),
    code: z.literal('runtime_target_refused'),
    message: z.string(),
    status: z.literal(409),
  })
  .strict();

/** Expected cleanup exclusion while the original physical stop remains unproved. */
export class NanoHostCleanupFencePendingError extends Error {
  /** Preserves the existing refusal; this diagnostic marker supplies no cleanup or release proof. */
  public constructor(origin?: string) {
    super(
      origin === 'pre-witness'
        ? 'NanoHost pre-witness cleanup remains held. For manual recovery, take a cold backup of the Data Root and contact the release maintainer with the held cleanup record.'
        : origin === 'physical-stop-pending'
          ? 'NanoHost Sandbox stop remains pending.'
          : 'NanoHost unknown cleanup fence has no different fresh physical Epoch proof.'
    );
  }
}

/**
 * Expected hold while no current physical Epoch authorizes a NanoHost effect, for example before the
 * original peer is readmitted after a Core restart. It is not a refusal and carries no terminal outcome.
 */
export class NanoHostPhysicalAuthorityUnavailableError extends Error {
  public constructor() {
    super('NanoHost current physical Epoch authority is unavailable.');
  }
}

/**
 * Expected hold when a queued NanoHost Harness operation outlives its result outage budget. A transport
 * timeout proves neither execution nor non-execution, so it carries no terminal outcome (K8b).
 */
export class NanoHostHarnessOutageError extends Error {}

/** Durable configured NanoHost target projection returned to scheduler consumers. */
export interface NanoHostRuntimeTargetRecord {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Configured NanoHost IntegrationIdentity id. */
  readonly identityId: string;
  /** Deployment binding for the configured NanoHost. */
  readonly deploymentId: string;
  /** Current authoritative connection generation. */
  readonly connectionGeneration: number;
  /** Whether the prior connection has been fenced. */
  readonly predecessorFenced: boolean;
  /** Whether the current generation reports ready admission. */
  readonly ready: boolean;
  /** Whether the current generation proved a fresh empty Runtime Epoch. */
  readonly freshEmpty: boolean;
  /** Terminal Host fence, not a temporary lack of readiness. */
  readonly fenced?: true | undefined;
  /** Current authenticated physical-incarnation witness; null before first observation or when offline/fenced, retained while non-ready during Online post-restart reattachment. */
  readonly physicalEpoch: string | null;
  /** Durable pin of the first authenticated Host receipt store. */
  readonly receiptStoreId: string | null;
  /** Timestamp of the current readiness observation. */
  readonly observedAt: string;
  /** Admitted Host capacity; an older readiness announcement grants one slot. */
  readonly slotCount: number;
}

/** Input for recording current configured NanoHost readiness. */
export interface UpsertNanoHostRuntimeTargetInput {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Configured NanoHost IntegrationIdentity id. */
  readonly identityId: string;
  /** Deployment binding for the configured NanoHost. */
  readonly deploymentId: string;
  /** Authoritative connection generation. */
  readonly connectionGeneration: number;
  /** Whether the prior connection is fenced. */
  readonly predecessorFenced: boolean;
  /** Whether the current generation reports ready capacity. */
  readonly ready: boolean;
  /** Whether the current generation proved a fresh empty Runtime Epoch. */
  readonly freshEmpty: boolean;
  /** Authenticated physical-incarnation witness established by the coordinator. */
  readonly physicalEpoch: string;
  /** Authenticated receipt store on this connection. */
  readonly receiptStoreId: string;
  /** Observation timestamp. */
  readonly observedAt: string;
  /** Optional Host-reported monotonic readiness sequence. */
  readonly hostSequence?: number | undefined;
  /** Optional capacity carried with this readiness observation. */
  readonly slotCount?: 1 | 2 | undefined;
  /** Optional Host-reported live Sandbox locators for reattach reconciliation. */
  readonly liveSandboxes?: readonly string[] | undefined;
  /** Optional Host-reported live mount volume refs for reattach reconciliation. */
  readonly liveMounts?: readonly string[] | undefined;
}

/** Input for allocating the next durable NanoHost connection generation. */
export interface AllocateNanoHostRuntimeTargetConnectionGenerationInput {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Configured NanoHost IntegrationIdentity id. */
  readonly identityId: string;
  /** Deployment binding for the configured NanoHost. */
  readonly deploymentId: string;
  /** Allocation observation timestamp. */
  readonly observedAt: string;
}

/** Input for projecting one server-observed physical connection close. */
export interface RecordNanoHostRuntimeTargetConnectionCloseInput {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Generation carried by the physical connection that closed. */
  readonly closedGeneration: number;
  /** Remaining process-local authoritative generation after the close. */
  readonly authoritativeGeneration: number | null;
  /** Close observation timestamp. */
  readonly observedAt: string;
}

/** Minimal fencing coordinates for one configured NanoHost identity. */
export interface NanoHostFencingTarget {
  readonly targetId: string;
  readonly connectionGeneration: number;
}

/** Durable Host loss facts emitted inside a Host lifecycle transition. */
export interface NanoHostLossEvent {
  readonly targetId: string;
  readonly lostPhysicalEpoch: string | null;
  readonly observedAt: string;
  readonly survivingIncarnations?: readonly string[] | undefined;
}

type NanoHostRuntimeTargetDb = { readonly sqlite: Database.Database } | StorageReadTx;

interface NanoHostRuntimeTargetRow {
  readonly target_id: string;
  readonly identity_id: string;
  readonly deployment_id: string;
  readonly connection_generation: number;
  readonly predecessor_fenced: 0 | 1;
  readonly ready: 0 | 1;
  readonly fresh_empty: 0 | 1;
  readonly physical_epoch: string | null;
  readonly receipt_store_id: string | null;
  readonly observed_at: string;
  readonly slot_count: number;
  readonly lifecycle_state?: HostLifecycleState;
  readonly reattach_pending?: 0 | 1;
}

interface GetRuntimeTargetInput {
  readonly targetId?: string | undefined;
}

interface GetFencingTargetInput {
  readonly identityId: string;
}

interface GetPhysicalEpochInput {
  readonly deploymentId: string;
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
}

interface PhysicalEpochRow {
  readonly deploymentId: string;
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
  readonly closedUpToGeneration: number;
  readonly fencedByEpoch: string | null;
  readonly fenceProofRef: string | null;
}

const SELECT_TARGET_COLUMNS = `
  target_id, identity_id, deployment_id, connection_generation,
  predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
  slot_count, receipt_store_id, lifecycle_state, reattach_pending
`;

function assertObjectRecord(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Hosts',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Hosts',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function selectTargetInTx(
  tx: StorageReadTx,
  targetId?: string
): NanoHostRuntimeTargetRow | undefined {
  if (targetId !== undefined) {
    return tx.get<NanoHostRuntimeTargetRow>(
      `SELECT ${SELECT_TARGET_COLUMNS} FROM nanohost_runtime_targets WHERE target_id = ?`,
      targetId
    );
  }
  return tx.get<NanoHostRuntimeTargetRow>(
    `SELECT ${SELECT_TARGET_COLUMNS} FROM nanohost_runtime_targets LIMIT 1`
  );
}

/**
 * Sealed Hosts RuntimeTarget read operations registered in `storage-operations/hosts.ts`.
 *
 * Host lifecycle writes (`hosts.runtime-target.mutate`) attach here in Wave 2 once the shared
 * lifecycle runner exposes the `nanohost`-scoped `Host` subject binding; until then, mutations
 * fail closed without bypassing the runner.
 */
export const hostsRuntimeTargetStorageOperations = defineOwnerStorageOperations('Hosts', {
  get: {
    kind: 'read',
    op: 'hosts.runtime-target.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetRuntimeTargetInput => {
      const obj = assertObjectRecord(payload, 'hosts.runtime-target.get');
      const targetId =
        obj.targetId === undefined ? undefined : assertNonEmptyString(obj.targetId, 'targetId');
      return { targetId };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostRuntimeTargetRecord | null => {
      if (value === null) return null;
      return ControlRuntimeTargetResultSchema.parse(value);
    },
    handler: (ctx, input: GetRuntimeTargetInput): NanoHostRuntimeTargetRecord | null => {
      const row = selectTargetInTx(ctx.tx, input.targetId);
      return row ? mapNanoHostRuntimeTargetRow(row) : null;
    },
  },

  fencingTarget: {
    kind: 'read',
    op: 'hosts.fencing-target.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetFencingTargetInput => {
      const obj = assertObjectRecord(payload, 'hosts.fencing-target.get');
      return { identityId: assertNonEmptyString(obj.identityId, 'identityId') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostFencingTarget | null =>
      value === null ? null : (value as NanoHostFencingTarget),
    handler: (ctx, input: GetFencingTargetInput): NanoHostFencingTarget | null => {
      const row = ctx.tx.get<{
        readonly targetId: string;
        readonly connectionGeneration: number;
      }>(
        `SELECT target_id AS targetId, connection_generation AS connectionGeneration
         FROM nanohost_runtime_targets
         WHERE identity_id = ?
         LIMIT 1`,
        input.identityId
      );
      return row ?? null;
    },
  },

  physicalEpoch: {
    kind: 'read',
    op: 'hosts.physical-epoch.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetPhysicalEpochInput => {
      const obj = assertObjectRecord(payload, 'hosts.physical-epoch.get');
      return {
        deploymentId: assertNonEmptyString(obj.deploymentId, 'deploymentId'),
        runtimeTargetId: assertNonEmptyString(obj.runtimeTargetId, 'runtimeTargetId'),
        physicalEpoch: assertNonEmptyString(obj.physicalEpoch, 'physicalEpoch'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): PhysicalEpochRow | null =>
      value === null ? null : (value as PhysicalEpochRow),
    handler: (ctx, input: GetPhysicalEpochInput): PhysicalEpochRow | null => {
      const row = ctx.tx.get<PhysicalEpochRow>(
        `SELECT deployment_id AS deploymentId, runtime_target_id AS runtimeTargetId,
                physical_epoch AS physicalEpoch, closed_up_to_generation AS closedUpToGeneration,
                fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
         FROM nanohost_physical_epochs
         WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`,
        input.deploymentId,
        input.runtimeTargetId,
        input.physicalEpoch
      );
      return row ?? null;
    },
  },
});

/** Sealed operation tokens for Hosts RuntimeTarget storage. */
export const hostsRuntimeTargetStorageOps = hostsRuntimeTargetStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Reads one configured NanoHost RuntimeTarget off-Main. */
export async function readNanoHostRuntimeTargetOffMain(
  dataRoot: string,
  targetId?: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostRuntimeTargetRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsRuntimeTargetStorageOps.get,
    targetId === undefined ? {} : { targetId },
    options
  );
}

/** Reads fencing coordinates for one NanoHost identity off-Main. */
export async function readNanoHostFencingTargetOffMain(
  dataRoot: string,
  identityId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostFencingTarget | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsRuntimeTargetStorageOps.fencingTarget,
    { identityId },
    options
  );
}

/**
 * Fails closed until Wave 2 attaches the `Host` subject binding on the exclusive lifecycle runner.
 * Never writes `nanohost_runtime_targets` directly around the lifecycle runner.
 */
export async function mutateNanoHostRuntimeTargetOffMain(
  _dataRoot: string,
  input: ControlRuntimeTargetInput,
  _options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<ControlRuntimeTargetResult> {
  ControlRuntimeTargetInputSchema.parse(input);
  throw new OperationError(
    'host_lifecycle_binding_pending',
    'Host lifecycle runner binding is pending.',
    503
  );
}

/**
 * Reads one configured NanoHost RuntimeTarget inside an active transaction or test fixture.
 */
export function getNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  targetId: string
): NanoHostRuntimeTargetRecord | null {
  const row =
    'sqlite' in owner
      ? (owner.sqlite
          .prepare(
            `SELECT ${SELECT_TARGET_COLUMNS} FROM nanohost_runtime_targets WHERE target_id = ?`
          )
          .get(targetId) as NanoHostRuntimeTargetRow | undefined)
      : selectTargetInTx(owner, targetId);
  return row ? mapNanoHostRuntimeTargetRow(row) : null;
}

/** A nonempty manifest can grant carriage only on the already admitted physical Epoch. */
export function isNanoHostReadyObservation(
  input: Pick<
    UpsertNanoHostRuntimeTargetInput,
    'predecessorFenced' | 'ready' | 'freshEmpty' | 'liveSandboxes' | 'liveMounts'
  >,
  sameEpoch: boolean
): boolean {
  if (!input.predecessorFenced || !input.ready) return false;
  const { liveSandboxes, liveMounts } = input;
  if (!liveSandboxes || !liveMounts) return input.freshEmpty && !liveSandboxes && !liveMounts;
  if (!liveSandboxes.every((id) => isEntityId('sbxi', id))) return false;
  const empty = liveSandboxes.length === 0 && liveMounts.length === 0;
  return input.freshEmpty === empty && (empty || sameEpoch);
}

/** Maps one raw configured-target row to its public runtime projection. */
function mapNanoHostRuntimeTargetRow(row: NanoHostRuntimeTargetRow): NanoHostRuntimeTargetRecord {
  if (!Number.isSafeInteger(row.slot_count) || row.slot_count < 1) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget slot count must be a positive integer.');
  }
  const reattachHoldingEpoch = row.lifecycle_state === 'Online' && row.reattach_pending === 1;
  if (
    (row.ready === 1 && (!row.physical_epoch || !isEntityId('hepoch', row.physical_epoch))) ||
    (row.ready === 0 && row.physical_epoch !== null && !reattachHoldingEpoch) ||
    (row.receipt_store_id !== null && !/^[0-9a-f]{64}$/.test(row.receipt_store_id))
  ) {
    throw new RuntimeTargetRefusal(
      'NanoHost RuntimeTarget readiness and physical Epoch are inconsistent.'
    );
  }
  return {
    targetId: row.target_id,
    identityId: row.identity_id,
    deploymentId: row.deployment_id,
    connectionGeneration: row.connection_generation,
    predecessorFenced: row.predecessor_fenced === 1,
    ready: row.ready === 1,
    freshEmpty: row.fresh_empty === 1,
    ...(row.lifecycle_state === 'Fenced' ? { fenced: true as const } : {}),
    physicalEpoch: row.physical_epoch,
    receiptStoreId: row.receipt_store_id,
    observedAt: row.observed_at,
    slotCount: row.slot_count,
  };
}

/** Validates one live physical Epoch witness and rejects the reserved cutover marker. */
export function requireNanoHostPhysicalEpoch(value: string): string {
  if (!isEntityId('hepoch', value)) {
    throw new RuntimeTargetRefusal('NanoHost physical Epoch witness is invalid.');
  }
  return value;
}

/** Validates one immutable live origin or the sole cold-cutover provenance marker. */
export function requireStoredNanoHostPhysicalEpoch(value: string): string {
  if (value === 'pre-witness') return value;
  return requireNanoHostPhysicalEpoch(value);
}
