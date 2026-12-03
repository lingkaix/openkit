import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  allocateEntityId,
  compareCodeUnits,
  entityIdPattern,
  isEntityId,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';

import type Database from 'better-sqlite3';
import { z } from 'zod';
import { presentControlFacts } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import { NanoHostPhysicalEpochSchema } from './nanohost-physical-epoch.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';

type WorkerStorageBindingDb = { readonly sqlite: Database.Database };

/** Fixed image-derived layout admitted for one retained Worker storage association. */
export interface WorkerStorageLayout {
  readonly family: string | null;
  readonly version: string | null;
  readonly uid: number;
  readonly gid: number;
  readonly workingDirectory: string;
  readonly platform: {
    readonly architecture: string;
    readonly os: string;
  };
  readonly targets: readonly { readonly target: string }[];
}

/** One target-to-volume identity retained by the storage owner. */
export interface WorkerStorageTarget {
  /** Whether the current admitted image requests this retained target. */
  readonly active: boolean;
  readonly initialized: boolean;
  readonly target: string;
  readonly volumeRef: string;
}

/** Private Core-to-Native original create facts, not a provider receipt or retry grant. */
export interface WorkerStoragePlacementInput {
  readonly target: {
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly originHostEpochId: string;
  };
  readonly createAttemptId: string;
  readonly createOperationId: string;
  readonly createPayloadDigest: string;
  readonly createPrincipalRef: string;
  readonly createDeadline: string;
  readonly providerGatewayRef: string;
  readonly providerWorkspace: string;
  readonly providerMappingVersion: 1;
  readonly providerRequestUuid: string | null;
  readonly projection: {
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
    readonly sandboxCompatibilityKey: string;
    readonly imageDigest: string;
    readonly environmentClass: string;
    readonly maxOpenSessions: number;
    readonly maxHarnesses: number;
    readonly maxActiveTurns: number;
  };
}

/** Original-scope projection consumed by inspection, recovery and the NanoHost adapter. */
export interface WorkerStoragePlacementRecord {
  readonly schemaVersion: 1;
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly originHostEpochId: string;
  readonly storageRef: string;
  readonly writerGeneration: number;
  readonly providerGatewayRef: string;
  readonly providerWorkspace: string;
  readonly providerAddress: string;
  readonly providerMappingVersion: 1;
  readonly createAttemptId: string;
  readonly createOperationId: string;
  readonly createPayloadDigest: string;
  readonly createPrincipalRef: string;
  readonly createDeadline: string;
  readonly providerRequestUuid: string | null;
  readonly providerNativeId: string | null;
  readonly releaseProofRef: string | null;
}

/** Admitted Create result paired with its original placement and authenticated connection. */
export interface WorkerStorageCreateSuccess {
  readonly original: WorkerStoragePlacementRecord;
  readonly connectionGeneration: number;
  readonly result: {
    readonly sandboxId: string;
    readonly state: string;
    readonly providerNativeId: string;
    readonly storage: {
      readonly storageRef: string;
      readonly attachmentGeneration: number;
      readonly scopeDigest: string;
      readonly layoutDigest: string;
      readonly targets: readonly {
        readonly initialized: boolean;
        readonly target: string;
        readonly volumeRef: string;
      }[];
    };
  };
}

/** Pure storage command members frozen before reservation; not a retained row or authority. */
export interface WorkerStorageReservationProjection {
  readonly attachmentGeneration: number;
  readonly layoutDigest: string;
  readonly scopeDigest: string;
  readonly storageRef: string;
  readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
}

/** Historical contributor whose current audience gates whole-volume reuse. */
export interface WorkerStorageContributor {
  readonly attachmentGeneration: number;
  readonly contributorRef: string;
  readonly createdAt: string;
  readonly goalId: string | null;
  readonly purpose: 'work' | 'independent-review';
  readonly responsibleUserId: string;
  readonly storageRef: string;
  readonly taskId: string | null;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly workSlotRef: string;
}

/** Private storage association and current attachment certainty. */
export interface WorkerStorageBinding {
  readonly attachmentGeneration: number;
  readonly contributors: readonly WorkerStorageContributor[];
  readonly createdAt: string;
  readonly currentSandboxBindingRef: string | null;
  readonly deploymentId: string;
  readonly layout: WorkerStorageLayout;
  readonly layoutDigest: string;
  readonly purgedAt: string | null;
  readonly revision: number;
  readonly runtimeTargetId: string;
  /** Immutable Sandbox identity, allocated once with the retained association, not on wake. */
  readonly sandboxId: string;
  readonly scopeDigest: string;
  readonly state: 'idle' | 'reserved' | 'attached' | 'unknown' | 'purge-pending' | 'purged';
  readonly storageRef: string;
  readonly targets: readonly WorkerStorageTarget[];
  readonly updatedAt: string;
  readonly workspaceId: string;
}

/** Call-local Native acknowledgement; only this invocation's new original claim can attest first commit. */
export interface WorkerStorageReservationAcknowledgement {
  readonly binding: WorkerStorageBinding;
  readonly firstCommit: boolean;
}

/** Pure next-state plan: only `storage` belongs in the frozen Create command. */
export interface WorkerStorageReservationPlan {
  readonly storage: WorkerStorageReservationProjection;
  readonly layout: WorkerStorageLayout;
  readonly targets: readonly WorkerStorageTarget[];
}

/** Current owner check for one historical or proposed contributor. */
export type AuthorizeWorkerStorageContributor = (contributor: WorkerStorageContributor) => boolean;

/** Stable typed refusal from the private storage owner. */
export class WorkerStorageBindingError extends Error {
  public constructor(
    public readonly code:
      | 'authorization_denied'
      | 'cross_workspace_forbidden'
      | 'independent_review_conflict'
      | 'layout_conflict'
      | 'not_found'
      | 'occupied'
      | 'purge_blocked'
      | 'revision_conflict'
      | 'storage_fenced',
    message: string
  ) {
    super(message);
    this.name = 'WorkerStorageBindingError';
  }
}

/** Input shared by explicit selection and attachment reservation. */
export interface WorkerStorageSelectionInput {
  readonly adjudicatedThreadIds?: readonly string[];
  readonly authorizeContributor: AuthorizeWorkerStorageContributor;
  readonly expectedRevision: number;
  readonly goalId?: string | null;
  readonly layout: WorkerStorageLayout;
  readonly purpose: 'work' | 'independent-review';
  readonly responsibleUserId: string;
  readonly storageRef: string;
  readonly taskId?: string | null;
  readonly threadId: string;
  readonly workspaceId: string;
}

interface WorkerStorageBindingRow {
  schemaVersion: unknown;
  attachment_generation: number;
  created_at: string;
  current_sandbox_binding_ref: string | null;
  deployment_id: string;
  layout_digest: string;
  layout_family: string | null;
  layout_version: string | null;
  owner_gid: number;
  owner_uid: number;
  platform_architecture: string;
  platform_os: string;
  purged_at: string | null;
  revision: number;
  runtime_target_id: string;
  sandbox_id: string;
  scope_digest: string;
  state: WorkerStorageBinding['state'];
  storage_ref: string;
  targets_json: string;
  updated_at: string;
  working_directory: string;
  workspace_id: string;
}

interface WorkerStorageContributorRow {
  attachment_generation: number;
  contributor_ref: string;
  created_at: string;
  goal_id: string | null;
  purpose: WorkerStorageContributor['purpose'];
  responsible_user_id: string;
  storage_ref: string;
  task_id: string | null;
  thread_id: string;
  workspace_id: string;
  work_slot_ref: string;
}

/** Creates one empty private association before its first host materialization. */
export function createWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: {
    readonly storageRef?: string;
    readonly deploymentId: string;
    readonly layout: WorkerStorageLayout;
    readonly now?: string;
    readonly runtimeTargetId: string;
    readonly workspaceId: string;
  }
): WorkerStorageBinding {
  const deploymentId = requireIdentity(input.deploymentId, 'deployment');
  const runtimeTargetId = requireIdentity(input.runtimeTargetId, 'RuntimeTarget');
  const workspaceId = requireIdentity(input.workspaceId, 'Workspace');
  const layout = normalizeWorkerStorageLayout(input.layout);
  const target = owner.sqlite
    .prepare('SELECT deployment_id FROM nanohost_runtime_targets WHERE target_id = ?')
    .get(runtimeTargetId) as { deployment_id: string } | undefined;
  if (!target || target.deployment_id !== deploymentId) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage RuntimeTarget is unavailable.'
    );
  }
  const storageRef = input.storageRef ?? allocateEntityId('wst');
  const now = input.now ?? new Date().toISOString();
  const targets: WorkerStorageTarget[] = layout.targets.map(({ target: targetPath }) => ({
    active: true,
    initialized: false,
    target: targetPath,
    volumeRef: opaqueRef('wsv', `${storageRef}\0${targetPath}`),
  }));
  owner.sqlite
    .prepare(
      `INSERT INTO worker_storage_bindings (
         storage_ref, sandbox_id, runtime_target_id, deployment_id, workspace_id, scope_digest,
         layout_digest, layout_family, layout_version, platform_os, platform_architecture,
         owner_uid, owner_gid, working_directory, targets_json, revision,
         attachment_generation, state, created_at, updated_at, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'idle', ?, ?, ?)`
    )
    .run(
      storageRef,
      allocateEntityId('sbx'),
      runtimeTargetId,
      deploymentId,
      workspaceId,
      workerStorageScopeDigest(workspaceId),
      workerStorageLayoutDigest(layout),
      layout.family,
      layout.version,
      layout.platform.os,
      layout.platform.architecture,
      layout.uid,
      layout.gid,
      layout.workingDirectory,
      JSON.stringify(targets),
      now,
      now,
      writeRetainedV1({}).schemaVersion
    );
  return requireWorkerStorageBinding(owner, storageRef);
}

/** Caches the adapter-owned v1 address for exclusion; the adapter must independently check this mapping before contact. */
export function workerStorageProviderAddress(sandboxRuntimeId: string): string {
  if (!isEntityId('sbxi', sandboxRuntimeId))
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage incarnation identity is invalid.'
    );
  const bytes = createHash('sha256')
    .update('openkit/openshell-sandbox-name/v1\0', 'ascii')
    .update(sandboxRuntimeId, 'ascii')
    .digest()
    .subarray(0, 10);
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let address = 'nh-';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      address += alphabet[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return address;
}

const placementColumns = `schema_version AS schemaVersion, sandbox_runtime_id AS sandboxRuntimeId,
  runtime_target_id AS runtimeTargetId, origin_host_epoch_id AS originHostEpochId,
  storage_ref AS storageRef, writer_generation AS writerGeneration,
  provider_gateway_ref AS providerGatewayRef, provider_workspace AS providerWorkspace,
  provider_address AS providerAddress, provider_mapping_version AS providerMappingVersion,
  create_attempt_id AS createAttemptId, create_operation_id AS createOperationId,
  create_payload_digest AS createPayloadDigest, create_principal_ref AS createPrincipalRef,
  create_deadline AS createDeadline, provider_request_uuid AS providerRequestUuid,
  provider_native_id AS providerNativeId, release_proof_ref AS releaseProofRef`;

const placementIdentity = z.string().min(1);
const placementRevision = z.number().int().nonnegative().safe();
const placementDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const placementRequestUuid = z
  .string()
  .uuid()
  .refine((value) => value !== '00000000-0000-0000-0000-000000000000');
/** Exact authorized create handoff; connection authority is checked again inside the Native transaction. */
export const WorkerStoragePlacementInputSchema = z
  .object({
    target: z
      .object({
        identityId: placementIdentity,
        deploymentId: placementIdentity,
        connectionGeneration: placementRevision.positive(),
        originHostEpochId: NanoHostPhysicalEpochSchema,
      })
      .strict(),
    createAttemptId: z.string().regex(entityIdPattern('attempt')),
    createOperationId: placementIdentity,
    createPayloadDigest: placementDigest,
    createPrincipalRef: placementIdentity,
    createDeadline: z.string().datetime({ offset: true }),
    providerGatewayRef: placementIdentity,
    providerWorkspace: placementIdentity,
    providerMappingVersion: z.literal(1),
    providerRequestUuid: placementRequestUuid.nullable(),
    projection: z
      .object({
        sandboxBindingRef: placementIdentity,
        sandboxIntegrationBindingRef: placementIdentity,
        sandboxCompatibilityKey: placementDigest,
        imageDigest: placementDigest,
        environmentClass: placementIdentity,
        maxOpenSessions: placementRevision.min(2),
        maxHarnesses: placementRevision.min(2),
        maxActiveTurns: placementRevision.positive(),
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<WorkerStoragePlacementInput>;

export const WorkerStoragePlacementRecordSchema = z.object({
  schemaVersion: z.literal(1),
  sandboxRuntimeId: z.string().regex(entityIdPattern('sbxi')),
  runtimeTargetId: placementIdentity,
  originHostEpochId: NanoHostPhysicalEpochSchema,
  storageRef: z.string().regex(entityIdPattern('wst')),
  writerGeneration: placementRevision.positive(),
  providerGatewayRef: placementIdentity,
  providerWorkspace: placementIdentity,
  providerAddress: z.string().regex(/^nh-[a-z2-7]{16}$/),
  providerMappingVersion: z.literal(1),
  createAttemptId: z.string().regex(entityIdPattern('attempt')),
  createOperationId: placementIdentity,
  createPayloadDigest: placementDigest,
  createPrincipalRef: placementIdentity,
  createDeadline: z.string().datetime({ offset: true }),
  providerRequestUuid: placementRequestUuid.nullable(),
  providerNativeId: placementIdentity.nullable(),
  releaseProofRef: placementIdentity.nullable(),
}) satisfies z.ZodType<WorkerStoragePlacementRecord>;

/** Decodes one exact claim before treating any of its fields as authority. */
function decodePlacement(row: unknown): WorkerStoragePlacementRecord {
  const parsed = WorkerStoragePlacementRecordSchema.safeParse(row);
  if (
    !parsed.success ||
    parsed.data.providerAddress !== workerStorageProviderAddress(parsed.data.sandboxRuntimeId)
  )
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage placement record is invalid.'
    );
  return parsed.data;
}

/** Checks the writer generation on the decoded claim against its exact Volume association. */
function hasPlacementLineage(
  owner: WorkerStorageBindingDb,
  placement: WorkerStoragePlacementRecord
): boolean {
  const binding = getWorkerStorageBinding(owner, { storageRef: placement.storageRef });
  // Released history keeps its old generation; a held claim must still name the current writer.
  return (
    binding !== null &&
    Number.isSafeInteger(binding.attachmentGeneration) &&
    binding.attachmentGeneration >= placement.writerGeneration &&
    (placement.releaseProofRef !== null ||
      (binding.attachmentGeneration === placement.writerGeneration &&
        ['reserved', 'attached', 'unknown'].includes(binding.state)))
  );
}

/** Decodes the v1 claim and its retained Volume authority before recovery or provider inspection. */
function placementFromRow(
  owner: WorkerStorageBindingDb,
  row: unknown
): WorkerStoragePlacementRecord {
  const placement = decodePlacement(row);
  if (!hasPlacementLineage(owner, placement))
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage placement lineage is invalid.'
    );
  return placement;
}

/** Reads the original claim by its originating attempt or retained incarnation, never by current readiness or defaults. */
export function getWorkerStoragePlacement(
  owner: WorkerStorageBindingDb,
  key: { readonly createAttemptId: string } | { readonly sandboxRuntimeId: string }
): WorkerStoragePlacementRecord | null {
  const byAttempt = 'createAttemptId' in key;
  const value = requireIdentity(
    byAttempt ? key.createAttemptId : key.sandboxRuntimeId,
    'placement key'
  );
  const row = owner.sqlite
    .prepare(`SELECT ${placementColumns} FROM sandbox_runtime_records
    WHERE ${byAttempt ? 'create_attempt_id' : 'sandbox_runtime_id'} = ?`)
    .get(value);
  return row ? placementFromRow(owner, row) : null;
}

/** Selects an unreleased original within the admitted provider and Epoch, before decoding authority. */
export function readScopedHeldWorkerStoragePlacement(
  owner: WorkerStorageBindingDb,
  scope: Pick<
    WorkerStoragePlacementRecord,
    'providerGatewayRef' | 'providerWorkspace' | 'runtimeTargetId' | 'originHostEpochId'
  > &
    (
      | Pick<WorkerStoragePlacementRecord, 'providerAddress'>
      | Pick<WorkerStoragePlacementRecord, 'createOperationId' | 'createPrincipalRef'>
    )
):
  | { kind: 'found'; placement: WorkerStoragePlacementRecord }
  | { kind: 'absent' | 'ambiguous' | 'invalidLineage' } {
  return owner.sqlite
    .transaction(() => {
      const byAddress = 'providerAddress' in scope;
      const rows: unknown[] = owner.sqlite
        .prepare(`SELECT ${placementColumns}
      FROM sandbox_runtime_records WHERE provider_gateway_ref = ? AND provider_workspace = ?
      AND runtime_target_id = ? AND origin_host_epoch_id = ? AND release_proof_ref IS NULL
      AND ${byAddress ? 'provider_address = ?' : 'create_operation_id = ? AND create_principal_ref = ?'}
      LIMIT 2`)
        .all(
          scope.providerGatewayRef,
          scope.providerWorkspace,
          scope.runtimeTargetId,
          scope.originHostEpochId,
          ...(byAddress
            ? [scope.providerAddress]
            : [scope.createOperationId, scope.createPrincipalRef])
        );
      if (rows.length === 0) return { kind: 'absent' } as const;
      if (rows.length !== 1) return { kind: 'ambiguous' } as const;
      const placement = decodePlacement(rows[0]);
      // Decode and query failures propagate. Only a readable mismatch is a lineage decision.
      return hasPlacementLineage(owner, placement)
        ? ({ kind: 'found', placement } as const)
        : ({ kind: 'invalidLineage' } as const);
    })
    .deferred();
}

/** Returns every held claim in the original routed namespace, across epochs and mapping versions. */
export function listHeldWorkerStoragePlacements(
  owner: WorkerStorageBindingDb,
  scope: { readonly providerGatewayRef: string; readonly providerWorkspace: string }
): readonly WorkerStoragePlacementRecord[] {
  return (
    owner.sqlite
      .prepare(`SELECT ${placementColumns} FROM sandbox_runtime_records
    WHERE provider_gateway_ref = ? AND provider_workspace = ?
    ORDER BY sandbox_runtime_id`)
      .all(
        requireIdentity(scope.providerGatewayRef, 'provider Gateway'),
        requireIdentity(scope.providerWorkspace, 'provider Workspace')
      )
      // Decode before filtering: a malformed release marker cannot make an unknown original claim disappear.
      .map((row) => placementFromRow(owner, row))
      .filter((claim) => claim.releaseProofRef === null)
  );
}

/** Compares immutable create authority without treating later native-ID or release evidence as a new request. */
function samePlacementBinding(
  a: WorkerStoragePlacementRecord,
  b: WorkerStoragePlacementRecord
): boolean {
  const { providerNativeId: _nativeA, releaseProofRef: _proofA, ...originalA } = a;
  const { providerNativeId: _nativeB, releaseProofRef: _proofB, ...originalB } = b;
  return isDeepStrictEqual(originalA, originalB);
}

/** Applies matched original-object evidence once; this does not authorize another create, delete or writer release. */
export function bindWorkerStoragePlacementNativeId(
  owner: WorkerStorageBindingDb,
  input: { readonly original: WorkerStoragePlacementRecord; readonly providerNativeId: string }
): WorkerStoragePlacementRecord {
  const original = getWorkerStoragePlacement(owner, {
    sandboxRuntimeId: input.original.sandboxRuntimeId,
  });
  const nativeId = requireIdentity(input.providerNativeId, 'provider native object');
  if (
    !original ||
    !samePlacementBinding(original, input.original) ||
    (original.providerNativeId !== null && original.providerNativeId !== nativeId)
  )
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage original provider binding does not match.'
    );
  if (original.providerNativeId === null) {
    const changed = owner.sqlite
      .prepare(`UPDATE sandbox_runtime_records SET provider_native_id = ?
      WHERE sandbox_runtime_id = ? AND provider_native_id IS NULL`)
      .run(nativeId, original.sandboxRuntimeId);
    if (changed.changes !== 1) throw revisionConflict();
  }
  return getWorkerStoragePlacement(owner, { sandboxRuntimeId: original.sandboxRuntimeId })!;
}

/** Exact retained slot participation; a released row remains readable history. */
const WorkerStorageParticipantSchema = z.object({
  schemaVersion: z.literal(1),
  storageRef: z.string().regex(entityIdPattern('wst')),
  attachmentGeneration: z.number().int().safe().positive(),
  agentSessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  threadId: z.string().min(1),
  workSlotRef: z.string().min(1),
  contributorRef: z.string().min(1),
  admissionAttemptId: z.string().regex(entityIdPattern('attempt')),
  releaseProofRef: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});
/** Retained participant lineage, not a grant or a writer-release proof. */
export type WorkerStorageParticipant = Readonly<z.output<typeof WorkerStorageParticipantSchema>>;

/** Reads one exact participant, including retained history, never an arbitrary holder. */
export function getWorkerStorageParticipant(
  owner: WorkerStorageBindingDb,
  key:
    | { readonly admissionAttemptId: string }
    | Pick<WorkerStorageParticipant, 'storageRef' | 'attachmentGeneration' | 'agentSessionId'>
): WorkerStorageParticipant | null {
  const lookup =
    'admissionAttemptId' in key
      ? { predicate: 'p.admission_attempt_id = ?', values: [key.admissionAttemptId] }
      : {
          predicate: 'p.storage_ref = ? AND p.attachment_generation = ? AND p.agent_session_id = ?',
          values: [key.storageRef, key.attachmentGeneration, key.agentSessionId],
        };
  const row = owner.sqlite
    .prepare(`SELECT p.schema_version AS schemaVersion,
    p.storage_ref AS storageRef, p.attachment_generation AS attachmentGeneration,
    p.agent_session_id AS agentSessionId, p.workspace_id AS workspaceId, p.thread_id AS threadId,
    p.work_slot_ref AS workSlotRef, p.contributor_ref AS contributorRef,
    p.admission_attempt_id AS admissionAttemptId, p.release_proof_ref AS releaseProofRef,
    p.created_at AS createdAt,
    EXISTS(SELECT 1 FROM worker_storage_contributors c JOIN worker_storage_bindings b
      ON b.storage_ref = c.storage_ref WHERE c.contributor_ref = p.contributor_ref
      AND c.storage_ref = p.storage_ref AND c.attachment_generation = p.attachment_generation
      AND c.workspace_id = p.workspace_id AND c.thread_id = p.thread_id AND c.work_slot_ref = p.work_slot_ref
      AND b.workspace_id = p.workspace_id AND b.attachment_generation >= p.attachment_generation
      AND (p.release_proof_ref IS NOT NULL OR b.attachment_generation = p.attachment_generation)) AS validLineage
    FROM worker_storage_participants p WHERE ${lookup.predicate}`)
    .get(...lookup.values) as { validLineage: number } | undefined;
  if (!row) return null;
  const result = WorkerStorageParticipantSchema.safeParse(row);
  if (!result.success || row.validLineage !== 1)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage participant lineage is invalid.'
    );
  return result.data;
}

/** Verifies the acting participant's live slot in the caller's existing Native observation. */
export function getHeldWorkerStorageParticipant(
  owner: WorkerStorageBindingDb,
  binding: WorkerStorageBinding | null,
  actor: {
    readonly agentSessionId: string | null;
    readonly threadId: string;
    readonly workspaceId: string;
    readonly workSlotRef?: string;
  }
): WorkerStorageParticipant | null {
  if (!binding || !actor.agentSessionId) return null;
  const participant = getWorkerStorageParticipant(owner, {
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration,
    agentSessionId: actor.agentSessionId,
  });
  return participant &&
    participant.releaseProofRef === null &&
    participant.workspaceId === actor.workspaceId &&
    participant.threadId === actor.threadId &&
    (actor.workSlotRef === undefined || participant.workSlotRef === actor.workSlotRef)
    ? participant
    : null;
}

/** Checks for a sibling slot charge before actor-specific cleanup can address a Volume. */
export function hasOtherHeldWorkerStorageParticipants(
  owner: WorkerStorageBindingDb,
  participant: WorkerStorageParticipant
): boolean {
  return !!owner.sqlite
    .prepare(`SELECT 1 FROM worker_storage_participants
    WHERE storage_ref = ? AND attachment_generation = ? AND agent_session_id <> ?
      AND release_proof_ref IS NULL LIMIT 1`)
    .get(participant.storageRef, participant.attachmentGeneration, participant.agentSessionId);
}

/** Inserts one held participant; only the owner transaction can publish it with its contributor. */
function insertWorkerStorageParticipant(
  owner: WorkerStorageBindingDb,
  contributor: WorkerStorageContributor,
  input: { readonly agentSessionId: string; readonly admissionAttemptId: string },
  now: string
): void {
  if (!isEntityId('attempt', input.admissionAttemptId))
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage participant admission attempt is invalid.'
    );
  try {
    owner.sqlite
      .prepare(`INSERT INTO worker_storage_participants (
      storage_ref, attachment_generation, agent_session_id, workspace_id, thread_id, work_slot_ref,
      contributor_ref, admission_attempt_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        contributor.storageRef,
        contributor.attachmentGeneration,
        requireIdentity(input.agentSessionId, 'AgentSession'),
        contributor.workspaceId,
        contributor.threadId,
        contributor.workSlotRef,
        contributor.contributorRef,
        input.admissionAttemptId,
        now
      );
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'SQLITE_CONSTRAINT_UNIQUE' || error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY')
    )
      throw new WorkerStorageBindingError(
        'occupied',
        'Worker storage participant or slot is already held.'
      );
    throw error;
  }
}

/** Reserves claim, Volume CAS, contributor and participant in the caller's single admitted FULL transaction. */
type WorkerStoragePlacementReservationBase = {
  readonly adjudicatedThreadIds?: readonly string[] | undefined;
  readonly agentSessionId: string;
  readonly authorizedContributorRefs: readonly string[];
  readonly expectedRevision: number;
  readonly goalId?: string | null | undefined;
  readonly layout: WorkerStorageLayout;
  readonly now?: string | undefined;
  readonly placement: WorkerStoragePlacementInput;
  readonly purpose: 'work' | 'independent-review';
  readonly responsibleUserId: string;
  readonly reuseWorkSlotRef?: string | undefined;
  readonly runtimeTargetId: string;
  readonly storageRef: string;
  readonly taskId?: string | null | undefined;
  readonly threadId: string;
  readonly workspaceId: string;
};

type WorkerStoragePlacementReservationInput =
  | (WorkerStoragePlacementReservationBase & {
      readonly kind: 'create-and-reserve';
      readonly deploymentId: string;
    })
  | (WorkerStoragePlacementReservationBase & { readonly kind: 'reserve-existing' });

export function reserveWorkerStoragePlacement(
  owner: WorkerStorageBindingDb,
  input: WorkerStoragePlacementReservationInput,
  core?: CoreDb
): WorkerStorageReservationAcknowledgement {
  const intent = input.placement;
  // Recover the original ID before issuing another incarnation, including after an unknown commit reply.
  const original = getWorkerStoragePlacement(owner, { createAttemptId: intent.createAttemptId });
  if (original) {
    if (
      original.runtimeTargetId !== input.runtimeTargetId ||
      original.originHostEpochId !== intent.target.originHostEpochId ||
      original.providerGatewayRef !== intent.providerGatewayRef ||
      original.providerWorkspace !== intent.providerWorkspace ||
      original.providerMappingVersion !== intent.providerMappingVersion ||
      original.createOperationId !== intent.createOperationId ||
      original.createPayloadDigest !== intent.createPayloadDigest ||
      original.createPrincipalRef !== intent.createPrincipalRef ||
      original.createDeadline !== intent.createDeadline ||
      original.providerRequestUuid !== intent.providerRequestUuid ||
      (input.kind === 'reserve-existing' && original.storageRef !== input.storageRef)
    )
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage original create intent does not match.'
      );
    const binding = requireWorkerStorageBinding(owner, original.storageRef);
    const participant = getWorkerStorageParticipant(owner, {
      admissionAttemptId: original.createAttemptId,
    });
    if (!participant || participant.releaseProofRef !== null)
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage original participant is not held.'
      );
    // Only the held arm is handled here; released-predecessor recovery belongs to qualified retirement.
    if (original.releaseProofRef === null) {
      const projection = owner.sqlite
        .prepare(`SELECT sandbox_binding_ref AS sandboxBindingRef,
        sandbox_integration_binding_ref AS sandboxIntegrationBindingRef,
        sandbox_compatibility_key AS sandboxCompatibilityKey, image_digest AS imageDigest,
        environment_class AS environmentClass, max_open_sessions AS maxOpenSessions,
        max_harnesses AS maxHarnesses, max_active_turns AS maxActiveTurns
        FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(original.sandboxRuntimeId);
      if (
        participant.storageRef !== original.storageRef ||
        participant.attachmentGeneration !== original.writerGeneration ||
        participant.agentSessionId !== input.agentSessionId ||
        participant.threadId !== input.threadId ||
        binding.layoutDigest !==
          workerStorageLayoutDigest(normalizeWorkerStorageLayout(input.layout)) ||
        !isDeepStrictEqual(projection, intent.projection)
      )
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Worker storage held placement does not match the replay.'
        );
    }
    if (binding.workspaceId !== input.workspaceId)
      throw new WorkerStorageBindingError(
        'cross_workspace_forbidden',
        'Worker storage belongs to another Workspace.'
      );
    return { binding, firstCommit: false };
  }
  const target = getNanoHostRuntimeTarget(owner, input.runtimeTargetId);
  const now = Date.parse(input.now ?? new Date().toISOString());
  if (
    !target?.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    target.identityId !== intent.target.identityId ||
    target.deploymentId !== intent.target.deploymentId ||
    target.connectionGeneration !== intent.target.connectionGeneration ||
    target.physicalEpoch !== intent.target.originHostEpochId ||
    (input.kind === 'create-and-reserve' && input.deploymentId !== target.deploymentId) ||
    !Number.isFinite(now) ||
    Date.parse(intent.createDeadline) <= now
  )
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage original placement authority is not current.'
    );
  // Invalid release evidence cannot retire an exclusion, even for a new attempt in the same namespace.
  listHeldWorkerStoragePlacements(owner, intent);
  // The caller's serialized write transaction charges all held originals, across epochs and namespaces.
  const { held } = owner.sqlite
    .prepare(`SELECT count(*) AS held FROM sandbox_runtime_records
      WHERE runtime_target_id = ? AND release_proof_ref IS NULL`)
    .get(input.runtimeTargetId) as { held: number };
  // Retirement detaches bytes, but the earliest admitted owner still holds the Host slot
  // until the pinned Core attempt closes. A missing Core owner is not closure proof.
  const detached = owner.sqlite
    .prepare(`SELECT s.sandbox_runtime_id AS placement, p.admission_attempt_id AS attempt
      FROM sandbox_runtime_records s LEFT JOIN worker_storage_participants p
        ON p.storage_ref=s.storage_ref AND p.attachment_generation=s.writer_generation
      WHERE s.runtime_target_id=@target AND s.release_proof_ref IS NOT NULL
      UNION SELECT s.sandbox_runtime_id, b.attempt_id
      FROM sandbox_runtime_records s JOIN worker_backend_sessions b
        ON b.sandbox_binding_ref=s.sandbox_binding_ref
        AND b.runtime_target_id=s.runtime_target_id
        AND b.origin_physical_epoch=s.origin_host_epoch_id
      WHERE s.runtime_target_id=@target AND s.release_proof_ref IS NOT NULL`)
    .all({ target: input.runtimeTargetId }) as { placement: string; attempt: string | null }[];
  const phase = core?.sqlite
    .prepare('SELECT phase FROM scheduler_execution_attempts WHERE attempt_id=?')
    .pluck();
  const closing = new Set(
    detached
      .filter(({ attempt }) => !attempt || phase?.get(attempt) !== 'closed')
      .map(({ placement }) => placement)
  );
  if (held + closing.size >= target.slotCount)
    throw new WorkerStorageBindingError('occupied', 'Worker storage placement is already held.');
  const authorizeContributor = (contributor: { contributorRef: string }) =>
    input.authorizedContributorRefs.includes(contributor.contributorRef);
  if (input.kind === 'create-and-reserve')
    createWorkerStorageBinding(owner, presentControlFacts(input));
  const binding = reserveWorkerStorageAttachment(
    owner,
    presentControlFacts({ ...input, authorizeContributor })
  );
  if (binding.deploymentId !== target.deploymentId)
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage deployment does not match.'
    );
  const contributor = binding.contributors.find(
    ({ attachmentGeneration }) => attachmentGeneration === binding.attachmentGeneration
  );
  if (!contributor)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage reservation lacks its original contributor.'
    );
  const incarnation = allocateEntityId('sbxi');
  const projection = intent.projection;
  if (projection.sandboxBindingRef === projection.sandboxIntegrationBindingRef)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage carriage bindings must be distinct.'
    );
  try {
    owner.sqlite
      .prepare(`INSERT INTO sandbox_runtime_records (
      sandbox_runtime_id, runtime_target_id, origin_host_epoch_id, storage_ref, writer_generation,
      schema_version, provider_gateway_ref, provider_workspace, provider_address, provider_mapping_version,
      create_attempt_id, create_operation_id, create_payload_digest, create_principal_ref, create_deadline,
      provider_request_uuid, provider_native_id, release_proof_ref,
      sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
      environment_class, max_open_sessions, max_harnesses, max_active_turns,
      lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, NULL,
      ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'unknown', 'draining', 'unknown', ?, ?)`)
      .run(
        incarnation,
        input.runtimeTargetId,
        intent.target.originHostEpochId,
        binding.storageRef,
        binding.attachmentGeneration,
        intent.providerGatewayRef,
        intent.providerWorkspace,
        workerStorageProviderAddress(incarnation),
        intent.createAttemptId,
        intent.createOperationId,
        intent.createPayloadDigest,
        intent.createPrincipalRef,
        intent.createDeadline,
        intent.providerRequestUuid,
        projection.sandboxBindingRef,
        projection.sandboxIntegrationBindingRef,
        projection.sandboxCompatibilityKey,
        projection.imageDigest,
        projection.environmentClass,
        projection.maxOpenSessions,
        projection.maxHarnesses,
        projection.maxActiveTurns,
        binding.updatedAt,
        binding.updatedAt
      );
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'SQLITE_CONSTRAINT_UNIQUE'
    )
      throw new WorkerStorageBindingError('occupied', 'Worker storage placement is already held.');
    throw error;
  }
  insertWorkerStorageParticipant(
    owner,
    contributor,
    { agentSessionId: input.agentSessionId, admissionAttemptId: intent.createAttemptId },
    binding.updatedAt
  );
  // The covering FULL ACK must succeed before this invocation's provenance can be observed.
  // This fact is not retained and does not by itself grant delivery or replay authority.
  return { binding, firstCommit: true };
}

/** Reads one exact private association without performing audience admission. */
export function getWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: { readonly storageRef: string }
): WorkerStorageBinding | null {
  const storageRef = requireIdentity(input.storageRef, 'storage');
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE storage_ref = ?'
    )
    .get(storageRef) as WorkerStorageBindingRow | undefined;
  return row ? bindingFromRow(owner, row) : null;
}

/** Reads the sole association currently attached to one exact Sandbox binding. */
export function getWorkerStorageBindingForSandbox(
  owner: WorkerStorageBindingDb,
  input: { readonly sandboxBindingRef: string }
): WorkerStorageBinding | null {
  const sandboxBindingRef = requireIdentity(input.sandboxBindingRef, 'Sandbox binding');
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE current_sandbox_binding_ref = ?'
    )
    .get(sandboxBindingRef) as WorkerStorageBindingRow | undefined;
  return row ? bindingFromRow(owner, row) : null;
}

/** Lists only Workspace associations whose complete contributor audience remains current. */
export function listWorkerStorageBindings(
  owner: WorkerStorageBindingDb,
  input: {
    readonly authorizeContributor: AuthorizeWorkerStorageContributor;
    readonly workspaceId: string;
  }
): WorkerStorageBinding[] {
  const workspaceId = requireIdentity(input.workspaceId, 'Workspace');
  return (
    owner.sqlite
      .prepare(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE workspace_id = ? AND state <> 'purged'
         ORDER BY created_at, storage_ref`
      )
      .all(workspaceId) as WorkerStorageBindingRow[]
  )
    .map((row) => bindingFromRow(owner, row))
    .filter((binding) => binding.contributors.every(input.authorizeContributor));
}

/** Proves Workspace storage absence from the complete storage ledger, without audience filtering or Host discovery. */
export function isWorkspaceWorkerStorageProvedAbsent(
  owner: WorkerStorageBindingDb,
  workspaceId: string
): boolean {
  requireIdentity(workspaceId, 'Workspace');
  return owner.sqlite.transaction(() => {
    const rows = owner.sqlite
      .prepare(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE workspace_id = ?`
      )
      .all(workspaceId) as WorkerStorageBindingRow[];
    for (const row of rows) {
      const binding = bindingFromRow(owner, row);
      if (
        binding.state !== 'purged' ||
        binding.purgedAt === null ||
        !Number.isFinite(Date.parse(binding.purgedAt)) ||
        binding.currentSandboxBindingRef !== null ||
        owner.sqlite
          .prepare(`SELECT 1 FROM worker_storage_participants
          WHERE storage_ref = ? AND release_proof_ref IS NULL LIMIT 1`)
          .get(binding.storageRef)
      )
        return false;
    }
    // Orphaned or cross-Workspace lineage cannot make an incomplete census look empty.
    return !owner.sqlite
      .prepare(
        `SELECT 1 FROM worker_storage_contributors AS contributor
         LEFT JOIN worker_storage_bindings AS binding ON binding.storage_ref = contributor.storage_ref
         WHERE contributor.workspace_id = ?
           AND (binding.storage_ref IS NULL OR binding.workspace_id <> ?)
         UNION ALL
         SELECT 1 FROM worker_storage_participants AS participant
         LEFT JOIN worker_storage_bindings AS binding ON binding.storage_ref = participant.storage_ref
         WHERE participant.workspace_id = ?
           AND (binding.storage_ref IS NULL OR binding.workspace_id <> ?)
         LIMIT 1`
      )
      .get(workspaceId, workspaceId, workspaceId, workspaceId);
  })();
}

/** Rechecks and returns one explicitly selected idle association. */
export function selectWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageSelectionInput
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  assertSelectable(binding, input);
  return binding;
}

/** Original participant of a proved replacement, not authority to admit a successor. */
export type WorkerStorageReplacementPredecessor = Pick<
  WorkerStorageParticipant,
  | 'workspaceId'
  | 'threadId'
  | 'agentSessionId'
  | 'workSlotRef'
  | 'storageRef'
  | 'attachmentGeneration'
>;

/** Authorizes selection before replacement without changing the attachment or its hold. */
export function authorizeAttachedWorkerStorageReplacement(
  owner: WorkerStorageBindingDb,
  input: Omit<WorkerStorageSelectionInput, 'layout'> & {
    readonly agentSessionId: string;
    readonly reuseWorkSlotRef?: string;
    readonly sandboxBindingRef: string;
    readonly predecessor?: WorkerStorageReplacementPredecessor;
  }
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  assertAdmission(binding, { ...input, layout: binding.layout });
  if (binding.revision !== input.expectedRevision) throw revisionConflict();
  if (
    binding.state !== 'attached' ||
    binding.currentSandboxBindingRef !== requireIdentity(input.sandboxBindingRef, 'Sandbox binding')
  ) {
    throw new WorkerStorageBindingError(
      'occupied',
      'Worker storage is not attached to the Sandbox being replaced.'
    );
  }
  const agentSessionId = requireIdentity(input.agentSessionId, 'AgentSession');
  const participant = getWorkerStorageParticipant(owner, {
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration,
    agentSessionId,
  });
  if (participant?.releaseProofRef != null)
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage participant is retired.');
  const workSlotRef = resolveWorkerStorageWorkSlotRef(binding, input);
  const predecessor = input.predecessor;
  const original =
    predecessor &&
    predecessor.workspaceId === input.workspaceId &&
    predecessor.threadId === input.threadId &&
    predecessor.agentSessionId !== agentSessionId &&
    predecessor.storageRef === binding.storageRef &&
    predecessor.attachmentGeneration === binding.attachmentGeneration &&
    predecessor.workSlotRef === workSlotRef
      ? getHeldWorkerStorageParticipant(owner, binding, predecessor)
      : null;
  // Only the proved predecessor may remain held until this eviction joins its release.
  if (
    predecessor
      ? !original || hasOtherHeldWorkerStorageParticipants(owner, original)
      : owner.sqlite
          .prepare(`SELECT 1 FROM worker_storage_participants
          WHERE storage_ref = ? AND work_slot_ref = ? AND agent_session_id <> ?
            AND release_proof_ref IS NULL LIMIT 1`)
          .get(binding.storageRef, workSlotRef, agentSessionId)
  )
    throw new WorkerStorageBindingError(
      'occupied',
      'Worker storage work slot is held by another AgentSession.'
    );
  return binding;
}

/**
 * Projects the exact current storage command members without advancing generation. Compare this result field for field with frozen `P.storage` after FULL ACK or read-back. An equal projection grants no dispatch, retry or release authority.
 */
export function projectWorkerStorageResult(
  binding: Pick<
    WorkerStorageBinding,
    'storageRef' | 'attachmentGeneration' | 'layoutDigest' | 'scopeDigest' | 'targets'
  >
): WorkerStorageReservationProjection {
  return {
    attachmentGeneration: binding.attachmentGeneration,
    layoutDigest: binding.layoutDigest,
    scopeDigest: binding.scopeDigest,
    storageRef: binding.storageRef,
    targets: binding.targets
      .filter(({ active }) => active)
      .map(withoutInitialization)
      .sort((left, right) => compareCodeUnits(left.target, right.target)),
  };
}

/**
 * Plans the next reservation without allocation, writes or authority checks. Freeze only `storage` in the Create command. Native uses this same plan under its existing selection and revision/state CAS; `targets` also retains inactive Volumes.
 */
export function projectWorkerStorageReservation(
  binding: Pick<
    WorkerStorageBinding,
    'storageRef' | 'workspaceId' | 'attachmentGeneration' | 'targets'
  >,
  requestedLayout: WorkerStorageLayout
): WorkerStorageReservationPlan {
  if (
    !Number.isSafeInteger(binding.attachmentGeneration) ||
    binding.attachmentGeneration < 0 ||
    binding.attachmentGeneration >= Number.MAX_SAFE_INTEGER
  ) {
    throw new WorkerStorageBindingError(
      'revision_conflict',
      'Worker storage attachment generation is exhausted.'
    );
  }
  const storageRef = requireIdentity(binding.storageRef, 'storage');
  const layout = normalizeWorkerStorageLayout(requestedLayout);
  const targets = mergeWorkerStorageTargets(storageRef, binding.targets, layout);
  return {
    layout,
    targets,
    storage: projectWorkerStorageResult({
      attachmentGeneration: binding.attachmentGeneration + 1,
      layoutDigest: workerStorageLayoutDigest(layout),
      scopeDigest: workerStorageScopeDigest(binding.workspaceId),
      storageRef,
      targets,
    }),
  };
}

/** Reserves the sole attachment through one revision compare-and-set transaction. */
export function reserveWorkerStorageAttachment(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageSelectionInput & {
    readonly agentSessionId: string;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
    readonly runtimeTargetId: string;
  }
): WorkerStorageBinding {
  const now = input.now ?? new Date().toISOString();
  const transaction = owner.sqlite.transaction(() => {
    const binding = selectWorkerStorageBinding(owner, input);
    if (binding.runtimeTargetId !== requireIdentity(input.runtimeTargetId, 'RuntimeTarget')) {
      throw new WorkerStorageBindingError(
        'layout_conflict',
        'Worker storage belongs to a different RuntimeTarget.'
      );
    }
    const plan = projectWorkerStorageReservation(binding, input.layout);
    const generation = plan.storage.attachmentGeneration;
    const nextLayout = plan.layout;
    const nextTargets = plan.targets;
    const contributor = prepareWorkerStorageContributor(binding, input, now, generation);
    if (!input.authorizeContributor(contributor)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage contributor is not currently authorized.'
      );
    }
    const changed = owner.sqlite
      .prepare(
        `UPDATE worker_storage_bindings
         SET revision = revision + 1, attachment_generation = ?, state = 'reserved',
             scope_digest = ?, layout_digest = ?, layout_family = ?, layout_version = ?, platform_os = ?,
             platform_architecture = ?, owner_uid = ?, owner_gid = ?, working_directory = ?,
             targets_json = ?,
             current_sandbox_binding_ref = NULL, updated_at = ?
         WHERE storage_ref = ? AND revision = ? AND state = 'idle'`
      )
      .run(
        generation,
        plan.storage.scopeDigest,
        plan.storage.layoutDigest,
        nextLayout.family,
        nextLayout.version,
        nextLayout.platform.os,
        nextLayout.platform.architecture,
        nextLayout.uid,
        nextLayout.gid,
        nextLayout.workingDirectory,
        JSON.stringify(nextTargets),
        now,
        binding.storageRef,
        binding.revision
      );
    if (changed.changes !== 1) {
      throw new WorkerStorageBindingError(
        'revision_conflict',
        'Worker storage reservation changed concurrently.'
      );
    }
    insertContributor(owner, contributor);
  });
  transaction();
  return requireWorkerStorageBinding(owner, input.storageRef);
}

/** Admits one exact participant into an already attached generation without taking a second Volume writer. */
export function admitWorkerStorageContributor(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageSelectionInput & {
    readonly agentSessionId: string;
    readonly admissionAttemptId: string;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
  }
): WorkerStorageBinding {
  const now = input.now ?? new Date().toISOString();
  const transaction = owner.sqlite.transaction(() => {
    const binding = requireWorkerStorageBinding(owner, input.storageRef);
    assertAdmission(binding, input);
    if (binding.layoutDigest !== workerStorageLayoutDigest(input.layout)) {
      throw new WorkerStorageBindingError(
        'layout_conflict',
        'Attached Worker storage cannot change its active target set.'
      );
    }
    if (binding.revision !== input.expectedRevision) throw revisionConflict();
    if (binding.state !== 'attached') {
      throw new WorkerStorageBindingError('occupied', 'Worker storage is not attached.');
    }
    const claim = owner.sqlite
      .prepare(`SELECT ${placementColumns} FROM sandbox_runtime_records
      WHERE storage_ref = ? AND writer_generation = ? AND sandbox_binding_ref = ?
        AND release_proof_ref IS NULL`)
      .get(binding.storageRef, binding.attachmentGeneration, binding.currentSandboxBindingRef);
    if (!claim)
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage generation has no held placement.'
      );
    placementFromRow(owner, claim);
    const contributor = prepareWorkerStorageContributor(
      binding,
      input,
      now,
      binding.attachmentGeneration
    );
    if (!input.authorizeContributor(contributor)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage contributor is not currently authorized.'
      );
    }
    const existing = binding.contributors.find(
      ({ contributorRef }) => contributorRef === contributor.contributorRef
    );
    if (existing && existing.workSlotRef !== contributor.workSlotRef)
      throw new WorkerStorageBindingError(
        'layout_conflict',
        'Worker storage contributor cannot change its retained slot.'
      );
    const participant = getWorkerStorageParticipant(owner, {
      storageRef: binding.storageRef,
      attachmentGeneration: binding.attachmentGeneration,
      agentSessionId: input.agentSessionId,
    });
    if (participant?.releaseProofRef != null)
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage participant is retired.'
      );
    if (
      participant &&
      (participant.threadId !== input.threadId ||
        participant.workSlotRef !== contributor.workSlotRef)
    )
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage participant does not match its retained Thread and slot.'
      );
    if (existing && participant) return;
    if (!existing) insertContributor(owner, contributor);
    if (!participant) insertWorkerStorageParticipant(owner, existing ?? contributor, input, now);
    const changed = owner.sqlite
      .prepare(
        `UPDATE worker_storage_bindings SET revision = revision + 1, updated_at = ?
         WHERE storage_ref = ? AND revision = ? AND state = 'attached'`
      )
      .run(now, binding.storageRef, binding.revision);
    if (changed.changes !== 1) throw revisionConflict();
  });
  transaction();
  return requireWorkerStorageBinding(owner, input.storageRef);
}

/** Exact Volume activation; only the admitted original Create success can also open Sandbox admission. */
interface WorkerStorageActivation {
  readonly attachmentGeneration: number;
  readonly expectedRevision: number;
  readonly now?: string;
  readonly sandboxBindingRef: string;
  readonly storageRef: string;
  readonly targets: readonly WorkerStorageTarget[];
  readonly createSuccess?: WorkerStorageCreateSuccess;
}

/** Binds the observed object, activates the writer, and promotes the Sandbox in one Native savepoint. */
export function activateWorkerStorageAttachment(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageActivation
): WorkerStorageBinding {
  return owner.sqlite
    .transaction(() => activateWorkerStorageInTransaction(owner, input))
    .immediate();
}

/** Applies first activation or reads back an exact committed result while the original still serves. */
function activateWorkerStorageInTransaction(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageActivation
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  const success = input.createSuccess;
  const replay = success !== undefined && binding.state === 'attached';
  assertExactAttachment(
    binding,
    input.expectedRevision + Number(replay),
    input.attachmentGeneration,
    replay ? 'attached' : 'reserved'
  );
  const row = owner.sqlite
    .prepare(`SELECT ${placementColumns}, sandbox_binding_ref AS originalSandboxBindingRef,
      lifecycle_state AS lifecycle, health_state AS health, drain_state AS drain, cleanup_state AS cleanup
    FROM sandbox_runtime_records WHERE storage_ref = ? AND release_proof_ref IS NULL`)
    .get(binding.storageRef) as
    | {
        originalSandboxBindingRef: unknown;
        lifecycle: string;
        health: string;
        drain: string;
        cleanup: string;
      }
    | undefined;
  const claim = row ? placementFromRow(owner, row) : null;
  if (
    !row ||
    !claim ||
    claim.writerGeneration !== input.attachmentGeneration ||
    row.originalSandboxBindingRef !== input.sandboxBindingRef
  ) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage activation does not match its held original placement.'
    );
  }
  const targets = normalizeStoredTargets(input.targets);
  const activeTargets = binding.targets.filter((target) => target.active);
  if (
    targets.some((target) => !target.initialized) ||
    JSON.stringify(targets.map(withoutInitialization)) !==
      JSON.stringify(activeTargets.map(withoutInitialization))
  ) {
    throw new WorkerStorageBindingError(
      'layout_conflict',
      'Worker storage target initialization does not match the admitted layout.'
    );
  }
  if (success) {
    const { original, result, connectionGeneration } = success;
    if (
      original.sandboxRuntimeId !== claim.sandboxRuntimeId ||
      original.releaseProofRef !== null ||
      (original.providerNativeId !== null &&
        original.providerNativeId !== result.providerNativeId) ||
      result.sandboxId !== claim.providerAddress ||
      result.state !== claim.providerAddress ||
      result.storage.storageRef !== binding.storageRef ||
      result.storage.attachmentGeneration !== binding.attachmentGeneration ||
      result.storage.scopeDigest !== binding.scopeDigest ||
      result.storage.layoutDigest !== binding.layoutDigest ||
      !isDeepStrictEqual(
        normalizeStoredTargets(
          result.storage.targets.map((target) => ({ ...target, active: true }))
        ),
        targets
      )
    )
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage Create result does not match its original placement and layout.'
      );
    const target = getNanoHostRuntimeTarget(owner, claim.runtimeTargetId);
    if (
      !target?.ready ||
      !target.freshEmpty ||
      !target.predecessorFenced ||
      target.targetId !== binding.runtimeTargetId ||
      target.deploymentId !== binding.deploymentId ||
      target.physicalEpoch !== claim.originHostEpochId ||
      target.connectionGeneration !== connectionGeneration
    )
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage Create result authority is not current.'
      );
    const { held } = owner.sqlite
      .prepare(`SELECT count(*) AS held FROM sandbox_runtime_records
        WHERE runtime_target_id = ? AND release_proof_ref IS NULL`)
      .get(target.targetId) as { held: number };
    // The exact held original already owns one of these slots; promotion does not take another.
    if (held > target.slotCount)
      throw new WorkerStorageBindingError(
        'occupied',
        'Worker storage target has conflicting held placements.'
      );
    if (replay) {
      if (
        claim.providerNativeId !== result.providerNativeId ||
        binding.currentSandboxBindingRef !== input.sandboxBindingRef ||
        !isDeepStrictEqual(activeTargets, targets) ||
        row.lifecycle !== 'open' ||
        row.health !== 'ready' ||
        row.drain !== 'accepting' ||
        row.cleanup !== 'clean'
      )
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Worker storage committed Create no longer has its original serving attachment.'
        );
    }
    bindWorkerStoragePlacementNativeId(owner, {
      original,
      providerNativeId: result.providerNativeId,
    });
    if (replay) return binding;
  }
  const initializedByTarget = new Map(targets.map((target) => [target.target, target]));
  const retainedTargets = binding.targets.map((target) => {
    const initialized = initializedByTarget.get(target.target);
    return initialized ? { ...target, initialized: initialized.initialized } : target;
  });
  const now = input.now ?? new Date().toISOString();
  const changed = owner.sqlite
    .prepare(
      `UPDATE worker_storage_bindings
       SET revision = revision + 1, state = 'attached', current_sandbox_binding_ref = ?,
           targets_json = ?, updated_at = ?
       WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
         AND state = 'reserved'`
    )
    .run(
      requireIdentity(input.sandboxBindingRef, 'Sandbox binding'),
      JSON.stringify(retainedTargets),
      now,
      binding.storageRef,
      binding.revision,
      binding.attachmentGeneration
    );
  if (changed.changes !== 1) throw revisionConflict();
  if (success) {
    const promoted = owner.sqlite
      .prepare(`UPDATE sandbox_runtime_records
      SET health_state = 'ready', drain_state = 'accepting', cleanup_state = 'clean', updated_at = ?
      WHERE sandbox_runtime_id = ? AND lifecycle_state = 'open' AND health_state = 'unknown'
        AND drain_state = 'draining' AND cleanup_state = 'unknown'`)
      .run(now, claim.sandboxRuntimeId);
    if (promoted.changes !== 1)
      throw new WorkerStorageBindingError(
        'storage_fenced',
        'Worker storage original Sandbox no longer admits promotion.'
      );
  }
  return requireWorkerStorageBinding(owner, input.storageRef);
}

/** Refuses legacy cleanup until the qualified retirement handoff can verify the exact original writer. */
export function releaseWorkerStorageAttachment(
  owner: WorkerStorageBindingDb,
  input: {
    readonly attachmentGeneration: number;
    readonly cleanupProved: boolean;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  if (!input.cleanupProved) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage cleanup is not proved.');
  }
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  if (binding.state !== 'reserved' && binding.state !== 'attached' && binding.state !== 'unknown') {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is not releasable.');
  }
  assertExactAttachment(binding, input.expectedRevision, input.attachmentGeneration, binding.state);
  // P1-A4.7/A6.4 must supply the admitted retirement reader before this call can release.
  // Neither a cleanup Boolean, a nonempty reference nor a missing claim verifies that proof.
  throw new WorkerStorageBindingError(
    'storage_fenced',
    'Worker storage original placement requires qualified release proof.'
  );
}

/** Fences one association after an uncertain external attachment or detach result. */
export function markWorkerStorageAttachmentUnknown(
  owner: WorkerStorageBindingDb,
  input: {
    readonly attachmentGeneration: number;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  if (binding.state !== 'reserved' && binding.state !== 'attached') {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is not attachable.');
  }
  assertExactAttachment(binding, input.expectedRevision, input.attachmentGeneration, binding.state);
  const changed = owner.sqlite
    .prepare(
      `UPDATE worker_storage_bindings
       SET revision = revision + 1, state = 'unknown', updated_at = ?
       WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
         AND state = ?`
    )
    .run(
      input.now ?? new Date().toISOString(),
      binding.storageRef,
      binding.revision,
      binding.attachmentGeneration,
      binding.state
    );
  if (changed.changes !== 1) throw revisionConflict();
  return requireWorkerStorageBinding(owner, input.storageRef);
}

/** Reserves an idle unreferenced association for one explicit whole-ref purge. */
export function markWorkerStoragePurgePending(
  owner: WorkerStorageBindingDb,
  input: {
    readonly authorizePurge: () => boolean;
    readonly expectedRevision: number;
    readonly hasSurvivingReferences: () => boolean;
    readonly now?: string;
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  if (!input.authorizePurge()) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage purge is not authorized.'
    );
  }
  if (binding.revision !== input.expectedRevision) throw revisionConflict();
  if (binding.state !== 'idle' || input.hasSurvivingReferences()) {
    throw new WorkerStorageBindingError(
      'purge_blocked',
      'Worker storage still has an attachment or surviving reference.'
    );
  }
  const changed = owner.sqlite
    .prepare(
      `UPDATE worker_storage_bindings
       SET revision = revision + 1, state = 'purge-pending', updated_at = ?
       WHERE storage_ref = ? AND revision = ? AND state = 'idle'`
    )
    .run(input.now ?? new Date().toISOString(), binding.storageRef, binding.revision);
  if (changed.changes !== 1) throw revisionConflict();
  return requireWorkerStorageBinding(owner, input.storageRef);
}

/** Settles one exact purge result without widening an uncertain result to success. */
export function settleWorkerStoragePurge(
  owner: WorkerStorageBindingDb,
  input: {
    readonly expectedRevision: number;
    readonly now?: string;
    readonly outcome: 'purged' | 'retained' | 'unknown';
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  if (binding.revision !== input.expectedRevision || binding.state !== 'purge-pending') {
    throw revisionConflict();
  }
  const now = input.now ?? new Date().toISOString();
  const state =
    input.outcome === 'purged' ? 'purged' : input.outcome === 'retained' ? 'idle' : 'unknown';
  const changed = owner.sqlite
    .prepare(
      `UPDATE worker_storage_bindings
       SET revision = revision + 1, state = ?, purged_at = ?, updated_at = ?
       WHERE storage_ref = ? AND revision = ? AND state = 'purge-pending'`
    )
    .run(state, input.outcome === 'purged' ? now : null, now, binding.storageRef, binding.revision);
  if (changed.changes !== 1) throw revisionConflict();
  return requireWorkerStorageBinding(owner, input.storageRef);
}

/** Computes the exact host-verifiable canonical image storage-layout digest. */
export function workerStorageLayoutDigest(layoutInput: WorkerStorageLayout): string {
  const layout = normalizeWorkerStorageLayout(layoutInput);
  return sha256(
    JSON.stringify({
      family: layout.family,
      version: layout.version,
      uid: layout.uid,
      gid: layout.gid,
      workingDirectory: layout.workingDirectory,
      platform: {
        architecture: layout.platform.architecture,
        os: layout.platform.os,
      },
      targets: layout.targets,
    })
  );
}

/** Computes the opaque host scope identity without disclosing Workspace metadata. */
export function workerStorageScopeDigest(workspaceId: string): string {
  return sha256(JSON.stringify({ workspaceId: requireIdentity(workspaceId, 'Workspace') }));
}

/** Derives the default stable mutable-worktree slot for one Workspace Thread. */
export function workerStorageDefaultWorkSlotRef(workspaceId: string, threadId: string): string {
  return opaqueRef(
    'wsl',
    `${requireIdentity(workspaceId, 'Workspace')}\0${requireIdentity(threadId, 'Thread')}`
  );
}

/** Reads one required association. */
function requireWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  storageRef: string
): WorkerStorageBinding {
  const binding = getWorkerStorageBinding(owner, { storageRef });
  if (!binding) {
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  }
  return binding;
}

/** Applies all current deterministic reuse gates to one explicit choice. */
function assertSelectable(binding: WorkerStorageBinding, input: WorkerStorageSelectionInput): void {
  assertAdmission(binding, input);
  if (binding.revision !== input.expectedRevision) throw revisionConflict();
  if (
    binding.state === 'unknown' ||
    binding.state === 'purge-pending' ||
    binding.state === 'purged'
  ) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is fenced.');
  }
  if (binding.state !== 'idle') {
    throw new WorkerStorageBindingError('occupied', 'Worker storage already has an attachment.');
  }
}

/** Applies scope, layout, audience, and adjudication gates independent of occupancy. */
function assertAdmission(binding: WorkerStorageBinding, input: WorkerStorageSelectionInput): void {
  requireIdentity(input.responsibleUserId, 'responsible user');
  requireIdentity(input.threadId, 'Thread');
  if (binding.workspaceId !== requireIdentity(input.workspaceId, 'Workspace')) {
    throw new WorkerStorageBindingError(
      'cross_workspace_forbidden',
      'Worker storage cannot cross Workspaces.'
    );
  }
  if (!workerStorageLayoutsCompatible(binding.layout, input.layout)) {
    throw new WorkerStorageBindingError(
      'layout_conflict',
      'Worker storage layout is incompatible.'
    );
  }
  if (!binding.contributors.every(input.authorizeContributor)) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage contributor audience is no longer authorized.'
    );
  }
  // ponytail: until adjudication targets are server-derived, reviews reuse only review-only storage.
  const adjudicated = new Set(input.adjudicatedThreadIds ?? []);
  if (
    input.purpose === 'independent-review' &&
    binding.contributors.some(
      (contributor) => contributor.purpose === 'work' || adjudicated.has(contributor.threadId)
    )
  ) {
    throw new WorkerStorageBindingError(
      'independent_review_conflict',
      'Independent review cannot reuse contributor storage.'
    );
  }
}

/** Inserts one append-only contributor row. */
function insertContributor(
  owner: WorkerStorageBindingDb,
  contributor: WorkerStorageContributor
): void {
  owner.sqlite
    .prepare(
      `INSERT INTO worker_storage_contributors (
         contributor_ref, storage_ref, attachment_generation, workspace_id, responsible_user_id,
         thread_id, goal_id, task_id, purpose, work_slot_ref, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      contributor.contributorRef,
      contributor.storageRef,
      contributor.attachmentGeneration,
      contributor.workspaceId,
      contributor.responsibleUserId,
      contributor.threadId,
      contributor.goalId,
      contributor.taskId,
      contributor.purpose,
      contributor.workSlotRef,
      contributor.createdAt
    );
}

/** Selects an existing authorized slot or derives one stable private slot for a new Thread. */
export function resolveWorkerStorageWorkSlotRef(
  binding: Pick<WorkerStorageBinding, 'workspaceId' | 'contributors'>,
  input: Pick<WorkerStorageSelectionInput, 'threadId' | 'responsibleUserId'> & {
    readonly reuseWorkSlotRef?: string;
  }
): string {
  if (input.reuseWorkSlotRef) {
    const selected = requireIdentity(input.reuseWorkSlotRef, 'work slot');
    if (!binding.contributors.some((contributor) => contributor.workSlotRef === selected)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Selected Worker storage work slot is unavailable.'
      );
    }
    return selected;
  }
  const sameThread = [...binding.contributors]
    .reverse()
    .find(
      (contributor) =>
        contributor.threadId === input.threadId &&
        contributor.responsibleUserId === input.responsibleUserId
    );
  return (
    sameThread?.workSlotRef ?? workerStorageDefaultWorkSlotRef(binding.workspaceId, input.threadId)
  );
}

/** Projects one strict SQLite row and its append-only contributor rows. */
function bindingFromRow(
  owner: WorkerStorageBindingDb,
  row: WorkerStorageBindingRow
): WorkerStorageBinding {
  const targets = readRetainedV1(row, () =>
    normalizeStoredTargets(JSON.parse(row.targets_json) as unknown)
  );
  if (!isEntityId('sbx', row.sandbox_id)) {
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Worker storage Sandbox identity is invalid.'
    );
  }
  const layout: WorkerStorageLayout = normalizeWorkerStorageLayout({
    family: row.layout_family,
    version: row.layout_version,
    uid: row.owner_uid,
    gid: row.owner_gid,
    workingDirectory: row.working_directory,
    platform: { architecture: row.platform_architecture, os: row.platform_os },
    targets: targets.filter(({ active }) => active).map(({ target }) => ({ target })),
  });
  if (
    row.layout_digest !== workerStorageLayoutDigest(layout) ||
    row.scope_digest !== workerStorageScopeDigest(row.workspace_id)
  ) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage metadata is invalid.');
  }
  const contributors = (
    owner.sqlite
      .prepare(
        `SELECT * FROM worker_storage_contributors
         WHERE storage_ref = ? ORDER BY attachment_generation`
      )
      .all(row.storage_ref) as WorkerStorageContributorRow[]
  ).map(contributorFromRow);
  if (contributors.some((contributor) => contributor.workspaceId !== row.workspace_id)) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage lineage is invalid.');
  }
  return {
    attachmentGeneration: row.attachment_generation,
    contributors,
    createdAt: row.created_at,
    currentSandboxBindingRef: row.current_sandbox_binding_ref,
    deploymentId: row.deployment_id,
    layout,
    layoutDigest: row.layout_digest,
    purgedAt: row.purged_at,
    revision: row.revision,
    runtimeTargetId: row.runtime_target_id,
    sandboxId: row.sandbox_id,
    scopeDigest: row.scope_digest,
    state: row.state,
    storageRef: row.storage_ref,
    targets,
    updatedAt: row.updated_at,
    workspaceId: row.workspace_id,
  };
}

/** Projects one contributor row. */
function contributorFromRow(row: WorkerStorageContributorRow): WorkerStorageContributor {
  return {
    attachmentGeneration: row.attachment_generation,
    contributorRef: row.contributor_ref,
    createdAt: row.created_at,
    goalId: row.goal_id,
    purpose: row.purpose,
    responsibleUserId: row.responsible_user_id,
    storageRef: row.storage_ref,
    taskId: row.task_id,
    threadId: row.thread_id,
    workspaceId: row.workspace_id,
    workSlotRef: row.work_slot_ref,
  };
}

/** Validates and canonicalizes an image-derived storage layout. */
function normalizeWorkerStorageLayout(layout: WorkerStorageLayout): WorkerStorageLayout {
  const targets = layout.targets
    .map(({ target }) => ({ target: requireAbsolutePath(target, 'storage target') }))
    .sort((left, right) => compareCodeUnits(left.target, right.target));
  // Compare absolute directory identities without changing admitted target bytes.
  const targetPaths = new Set(targets.map(({ target }) => posix.resolve(target)));
  if (targets.length === 0 || targetPaths.size !== targets.length) {
    throw new WorkerStorageBindingError('layout_conflict', 'Worker storage targets are invalid.');
  }
  for (const { target } of targets) {
    // Punctuation can sort between a parent and child, so check every canonical ancestor.
    for (let parent = posix.dirname(target); parent !== '/'; parent = posix.dirname(parent)) {
      if (targetPaths.has(parent)) {
        throw new WorkerStorageBindingError('layout_conflict', 'Worker storage targets overlap.');
      }
    }
  }
  if (
    !Number.isSafeInteger(layout.uid) ||
    layout.uid < 0 ||
    !Number.isSafeInteger(layout.gid) ||
    layout.gid < 0
  ) {
    throw new WorkerStorageBindingError('layout_conflict', 'Worker storage ownership is invalid.');
  }
  return {
    family: layout.family === null ? null : requireIdentity(layout.family, 'storage family'),
    version: layout.version === null ? null : requireIdentity(layout.version, 'storage version'),
    uid: layout.uid,
    gid: layout.gid,
    workingDirectory: requireAbsolutePath(layout.workingDirectory, 'working directory'),
    platform: {
      architecture: requireIdentity(layout.platform.architecture, 'platform architecture'),
      os: requireIdentity(layout.platform.os, 'platform operating system'),
    },
    targets,
  };
}

/** Reads retained target facts without forwarding annotations or accepting unsupported required semantics. */
function normalizeStoredTargets(value: unknown): WorkerStorageTarget[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage targets are invalid.');
  }
  const targets = value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new WorkerStorageBindingError('storage_fenced', 'Worker storage target is invalid.');
    }
    const record = entry as Record<string, unknown>;
    if (
      (record.requiredFeatures !== undefined &&
        (!Array.isArray(record.requiredFeatures) || record.requiredFeatures.length !== 0)) ||
      typeof record.active !== 'boolean' ||
      typeof record.initialized !== 'boolean'
    ) {
      throw new WorkerStorageBindingError('storage_fenced', 'Worker storage target is invalid.');
    }
    return {
      active: record.active,
      initialized: record.initialized,
      target: requireAbsolutePath(record.target, 'storage target'),
      volumeRef: requireIdentity(record.volumeRef, 'volume'),
    };
  });
  targets.sort((left, right) => compareCodeUnits(left.target, right.target));
  return targets;
}

/** Returns whether an image can reuse the same physical target identities. */
function workerStorageLayoutsCompatible(
  currentInput: WorkerStorageLayout,
  requestedInput: WorkerStorageLayout
): boolean {
  const current = normalizeWorkerStorageLayout(currentInput);
  const requested = normalizeWorkerStorageLayout(requestedInput);
  return (
    current.family === requested.family &&
    current.version === requested.version &&
    current.uid === requested.uid &&
    current.gid === requested.gid &&
    current.workingDirectory === requested.workingDirectory &&
    current.platform.architecture === requested.platform.architecture &&
    current.platform.os === requested.platform.os
  );
}

/** Retains removed volume identities and initializes only newly admitted targets. */
function mergeWorkerStorageTargets(
  storageRef: string,
  current: readonly WorkerStorageTarget[],
  requestedLayout: WorkerStorageLayout
): WorkerStorageTarget[] {
  const currentByPath = new Map(current.map((target) => [target.target, target]));
  const requestedPaths = new Set(requestedLayout.targets.map((target) => target.target));
  const merged = current.map((target) => ({
    ...target,
    active: requestedPaths.has(target.target),
  }));
  for (const { target } of requestedLayout.targets) {
    if (!currentByPath.has(target)) {
      merged.push({
        active: true,
        initialized: false,
        target,
        volumeRef: opaqueRef('wsv', `${storageRef}\0${target}`),
      });
    }
  }
  return merged.sort((left, right) => compareCodeUnits(left.target, right.target));
}

/** Checks the complete exact attachment identity and expected CAS revision. */
function assertExactAttachment(
  binding: WorkerStorageBinding,
  expectedRevision: number,
  attachmentGeneration: number,
  state: 'reserved' | 'attached' | 'unknown'
): void {
  if (
    binding.revision !== expectedRevision ||
    binding.attachmentGeneration !== attachmentGeneration ||
    binding.state !== state
  ) {
    throw revisionConflict();
  }
}

/** Drops only the initialization fact for exact target identity comparison. */
function withoutInitialization(target: WorkerStorageTarget): { target: string; volumeRef: string } {
  return { target: target.target, volumeRef: target.volumeRef };
}

/** Requires one canonical absolute POSIX path. */
function requireAbsolutePath(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 2 ||
    value.length > 4096 ||
    !posix.isAbsolute(value) ||
    posix.normalize(value) !== value ||
    value === '/'
  ) {
    throw new WorkerStorageBindingError('layout_conflict', `Worker ${label} is invalid.`);
  }
  return value;
}

/** Requires one bounded non-empty identity. */
function requireIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new WorkerStorageBindingError('authorization_denied', `Worker ${label} is invalid.`);
  }
  return value;
}

/** Creates one opaque stable private reference. */
function opaqueRef(prefix: 'wsv' | 'wsl' | 'wsc', value: string): string {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
}

/** Computes one lowercase canonical SHA-256 digest. */
function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Returns the stable stale-state refusal. */
function revisionConflict(): WorkerStorageBindingError {
  return new WorkerStorageBindingError('revision_conflict', 'Worker storage revision changed.');
}

/** Derives the exact proposed contributor for the post-open authority check and native CAS. */
export function prepareWorkerStorageContributor(
  binding: Pick<WorkerStorageBinding, 'storageRef' | 'workspaceId' | 'contributors'>,
  input: Omit<WorkerStorageSelectionInput, 'storageRef' | 'expectedRevision'> & {
    readonly reuseWorkSlotRef?: string;
  },
  now: string,
  generation: number
): WorkerStorageContributor {
  return {
    attachmentGeneration: generation,
    contributorRef: opaqueRef(
      'wsc',
      `${binding.storageRef}\0${generation}\0${input.responsibleUserId}\0${input.threadId}\0${input.goalId ?? ''}\0${input.taskId ?? ''}\0${input.purpose}`
    ),
    createdAt: now,
    goalId: input.goalId ?? null,
    purpose: input.purpose,
    responsibleUserId: requireIdentity(input.responsibleUserId, 'responsible user'),
    storageRef: binding.storageRef,
    taskId: input.taskId ?? null,
    threadId: requireIdentity(input.threadId, 'Thread'),
    workspaceId: binding.workspaceId,
    workSlotRef: resolveWorkerStorageWorkSlotRef(binding, input),
  };
}

/** Exact active Scheduler facts; changed Core references refuse the existing purge admission. */
export function workerStorageSchedulerRows(db: CoreDb, storageRef: string, workspaceId: string) {
  return (
    db.sqlite
      .prepare(`SELECT queue_entry_id AS queueEntryId, status, turn_id AS turnId,
    worker_storage_choice_json AS choice FROM scheduler_admission_entries
    WHERE workspace_id = ?
      AND status IN ('queued','denied','admitted') ORDER BY queue_entry_id`)
      .all(workspaceId) as {
      queueEntryId: string;
      status: string;
      turnId: string;
      choice: string | null;
    }[]
  ).filter((row) => {
    if (row.choice === null) return false;
    const choice: unknown = JSON.parse(row.choice);
    return (
      typeof choice === 'object' &&
      choice !== null &&
      'kind' in choice &&
      choice.kind === 'selected' &&
      'storageRef' in choice &&
      choice.storageRef === storageRef
    );
  });
}
