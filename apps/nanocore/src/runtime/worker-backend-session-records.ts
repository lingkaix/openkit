/** Read-only backend-session projections and pure lineage helpers; all writes go through `storage/worker-backend-session-storage-ops.ts`. */
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { canonicalJsonText, isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { commandInputHash } from '../storage/control-store-input.js';
import type {
  WorkerBackendSessionState,
  WorkerBackendWorkspaceHandoffState,
} from '../storage/schema/index.js';
import {
  BackendSessionRefusal,
  type ControlBackendSessionInput,
  type ControlBackendSessionResult,
  mapWorkerBackendSessionRow,
  type WorkerBackendSessionRow,
  workerBackendSessionSelectSql,
} from '../storage/worker-backend-session-storage-ops.js';
import {
  type NanoHostCreatorSession,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';

export type { WorkerBackendSessionState } from '../storage/schema/index.js';
export { BackendSessionRefusal };

/** Structural execution grant carried by NanoHost placement and route verification. */
export interface ExecutionGrant {
  readonly backendId: string;
  readonly attemptId: string;
  readonly turnId: string;
  readonly operationId: string | null;
  readonly generation: string;
  readonly deadline: string | null;
  readonly inputRef: string | null;
  readonly bindingRef: string | null;
  readonly execution: {
    readonly owner:
      | { readonly kind: 'server' }
      | { readonly kind: 'workspace'; readonly workspaceId: string };
    readonly executionId: string;
  };
}

/** Admitted SQLite connection that holds the native session records. */
type WorkerBackendSessionDb = { readonly sqlite: Database.Database };
type NanoHostOriginalPlacement = NonNullable<ControlBackendSessionResult['originalPlacement']>;
type NanoHostOriginalReservationSelection = NonNullable<
  Extract<ControlBackendSessionInput, { kind: 'materializing' }>['originalReservation']
>;

/** Authored reference lineage retained by a durable backend anchor. */
export interface WorkerBackendReferenceLineage {
  readonly imageRef: string;
}

/** NanoHost build-result lineage retained by a durable backend anchor. */
export interface WorkerBackendBuildLineage {
  readonly buildArgumentsDigest: string;
  readonly buildContextDigest: string;
  readonly buildInputDigest: string;
  readonly resultingImageDigest: string;
}

/** Exact reference or NanoHost build-result lineage stored for one backend session. */
export type WorkerBackendLineage = WorkerBackendReferenceLineage | WorkerBackendBuildLineage;

/**
 * Projects resolved AEP image authority into the durable backend lineage input.
 */
export function workerBackendLineageFromRuntimeImage(
  image: AgentEnvironmentPackage['runtime']['image'],
  resultingImageDigest?: string
): RecordWorkerBackendSessionMaterializingInput['backendLineage'] {
  if (image.kind === 'reference') {
    return { imageRef: image.ref, kind: 'reference' };
  }
  if (!resultingImageDigest) {
    throw new BackendSessionRefusal(
      'NanoHost build result digest is required before backend anchoring.'
    );
  }
  return {
    buildArgumentsDigest: image.argumentsDigest,
    buildContextDigest: image.contextDigest,
    buildInputDigest: image.input.digest,
    kind: 'build',
    resultingImageDigest,
  };
}

/** Returns the effective immutable image identity from persisted backend lineage. */
export function workerBackendImageIdentity(lineage: WorkerBackendLineage): string {
  return 'imageRef' in lineage ? lineage.imageRef : lineage.resultingImageDigest;
}

/** Pre-effect identity owned by one execution attempt and RuntimeTarget. */
export interface WorkerBackendSessionIdentity {
  readonly launchId: string;
  readonly backendKind: string;
  readonly backendSessionId: string;
  readonly deploymentId: string;
  readonly packageSnapshotId: string;
  readonly runtimeTargetId: string;
  readonly stagingDirectoryRef: string;
  readonly transientProviderInstanceId: string | null;
}

/** Durable package-scoped physical backend session. */
export interface WorkerBackendSessionRecord {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly backendKind: string;
  readonly deploymentId: string;
  readonly backendVersion: string | null;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly backendLineage: WorkerBackendLineage;
  readonly originalPlacement?: NanoHostOriginalPlacement | undefined;
  readonly sandboxBindingRef: string;
  readonly backendSessionId: string;
  readonly stagingDirectoryRef: string;
  readonly transientProviderInstanceId: string | null;
  readonly workspaceHandoffState: WorkerBackendWorkspaceHandoffState;
  readonly state: WorkerBackendSessionState;
  readonly physicalCleanedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Input for recording the pre-effect backend identity. */
export interface RecordWorkerBackendSessionMaterializingInput {
  readonly identity: WorkerBackendSessionIdentity;
  readonly backendVersion: string | null;
  readonly backendLineage:
    | { readonly kind: 'reference'; readonly imageRef: string }
    | {
        readonly kind: 'build';
        readonly buildArgumentsDigest: string;
        readonly buildContextDigest: string;
        readonly buildInputDigest: string;
        readonly resultingImageDigest: string;
      };
  readonly lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  };
  readonly now?: () => string;
  readonly sandboxBindingRef: string;
  readonly originalReservation?: NanoHostOriginalReservationSelection | undefined;
}

/** Input for one compare-and-set backend session transition. */
export interface TransitionWorkerBackendSessionStateInput {
  readonly fromState: WorkerBackendSessionState;
  readonly attemptId: string;
  readonly now?: () => string;
  readonly toState: WorkerBackendSessionState;
}

/** Input for the atomic live-lease launch gate. */
export interface MarkWorkerBackendSessionLaunchingInput {
  readonly attemptId: string;
  readonly now?: () => string;
}

/** Input for publishing the complete workspace handoff marker. */
export interface MarkWorkerBackendWorkspaceHandoffCompleteInput {
  readonly attemptId: string;
  readonly now?: () => string;
}

/** Checks the physical scope already pinned by earlier materialization under this binding. */
export function matchesNanoHostSandboxBindingIncarnation(
  owner: WorkerBackendSessionDb,
  sandboxBindingRef: string,
  backendSessionId: string
): boolean {
  const incarnationId = nanoHostIncarnationIdFromBackendSessionId(backendSessionId);
  return !drizzle(owner.sqlite).get(sql`SELECT 1 FROM sandbox_runtime_records
    WHERE sandbox_binding_ref=${sandboxBindingRef} AND sandbox_runtime_id<>${incarnationId}
    UNION ALL SELECT 1 FROM worker_backend_sessions
    WHERE sandbox_binding_ref=${sandboxBindingRef} AND backend_session_id<>${incarnationId}
    LIMIT 1`);
}

type NanoHostSubmitGrant = ExecutionGrant & {
  readonly deadline: string;
  readonly inputRef: string;
  readonly bindingRef: string;
};

function isNanoHostSubmitGrant(grant: ExecutionGrant): grant is NanoHostSubmitGrant {
  return (
    grant.backendId === 'nanohost' &&
    grant.execution.owner.kind === 'server' &&
    grant.execution.executionId === grant.attemptId &&
    grant.deadline !== null &&
    grant.inputRef !== null &&
    grant.bindingRef !== null &&
    grant.operationId ===
      commandInputHash({
        attemptId: grant.attemptId,
        inputRef: grant.inputRef,
        operation: 'submit',
      })
  );
}

const routeHash = z.string().regex(/^[a-f0-9]{64}$/);
const workerRouteBindingV1 = z
  .strictObject({
    version: z.literal(1),
    operationId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    generation: z.string().regex(/^[1-9][0-9]*$/),
    deadline: z.iso.datetime({ precision: 3 }),
    control: routeHash,
    inference: routeHash,
    capability: routeHash,
    harnessInstanceId: z.string().min(1),
    harnessOperationId: routeHash,
    harnessSequence: z.number().int().nonnegative().safe(),
  })
  .refine((value) => new Set([value.control, value.inference, value.capability]).size === 3);

type WorkerRouteBinding = z.output<typeof workerRouteBindingV1>;

function readRetainedRouteBinding(
  owner: WorkerBackendSessionDb,
  attemptId: string
): WorkerRouteBinding | null {
  const json = owner.sqlite
    .prepare('SELECT worker_route_binding_json FROM worker_backend_sessions WHERE attempt_id = ?')
    .pluck()
    .get(attemptId);
  if (json == null) return null;
  if (typeof json !== 'string')
    throw new BackendSessionRefusal('Native Worker route binding is invalid.');
  const binding = workerRouteBindingV1.parse(JSON.parse(json));
  if (canonicalJsonText(binding) !== json)
    throw new BackendSessionRefusal('Native Worker route binding is not canonical.');
  return binding;
}

/** Inspect the exact historical hashes. Live route use still requires the current Core lease. */
export function readNanoHostWorkerRouteBinding(
  owner: WorkerBackendSessionDb,
  grant: ExecutionGrant
): WorkerRouteBinding | null {
  if (!isNanoHostSubmitGrant(grant)) return null;
  const session = getWorkerBackendSession(owner, grant.attemptId);
  if (
    !session ||
    session.turnId !== grant.turnId ||
    session.packageSnapshotId !== grant.inputRef ||
    session.sandboxBindingRef !== grant.bindingRef
  )
    return null;
  const binding = readRetainedRouteBinding(owner, grant.attemptId);
  return binding &&
    binding.operationId === grant.operationId &&
    binding.generation === grant.generation &&
    binding.deadline === grant.deadline
    ? binding
    : null;
}

/** Joins the original Core submission to its exact admitted Native route tuple. */
export function readNanoHostWorkerLease(
  owner: WorkerBackendSessionDb,
  grant: ExecutionGrant,
  lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly launchId: string;
  }
) {
  const session = getWorkerBackendSession(owner, grant.attemptId);
  if (
    !session ||
    session.workspaceId !== lineage.workspaceId ||
    session.threadId !== lineage.threadId ||
    session.launchId !== lineage.launchId
  )
    return null;
  const binding = readNanoHostWorkerRouteBinding(owner, grant);
  return binding ? { session, binding } : null;
}

/** Reads one durable backend session by execution attempt. */
export function getWorkerBackendSession(
  owner: WorkerBackendSessionDb,
  attemptId: string
): WorkerBackendSessionRecord | null {
  const row = owner.sqlite
    .prepare(`${workerBackendSessionSelectSql()} WHERE attempt_id = ?`)
    .get(attemptId) as WorkerBackendSessionRow | undefined;
  return row ? mapWorkerBackendSessionRow(row) : null;
}

/** Reads the exact retained session for a package snapshot using its unique index. */
export function getWorkerBackendSessionByPackage(
  owner: WorkerBackendSessionDb,
  packageSnapshotId: string
): WorkerBackendSessionRecord | null {
  const row = owner.sqlite
    .prepare(`${workerBackendSessionSelectSql()} WHERE package_snapshot_id = ?`)
    .get(packageSnapshotId) as WorkerBackendSessionRow | undefined;
  return row ? mapWorkerBackendSessionRow(row) : null;
}

/** Lists all durable backend sessions in stable lease order. */
export function listWorkerBackendSessions(
  owner: WorkerBackendSessionDb
): WorkerBackendSessionRecord[] {
  const rows = owner.sqlite
    .prepare(`${workerBackendSessionSelectSql()} ORDER BY attempt_id ASC`)
    .all() as WorkerBackendSessionRow[];
  return rows.map(mapWorkerBackendSessionRow);
}

/** Resolves the Compute-owned placement from the original creator, never from the current target. */
export function readNanoHostOriginalPlacement(owner: WorkerBackendSessionDb, placementRef: string) {
  const prefix = 'worker_backend_sessions:';
  if (!placementRef.startsWith(prefix))
    throw new BackendSessionRefusal('Original Sandbox placement reference is invalid.');
  const creator = getWorkerBackendSession(owner, placementRef.slice(prefix.length));
  if (!creator?.originalPlacement) return null;
  return {
    ...creator.originalPlacement,
    workspaceId: creator.workspaceId,
    originalCreatorAttemptId: creator.attemptId,
    originalPlacementRef: placementRef,
  };
}

/** Finds the sole M4 creator pin for an existing incarnation. A reuse attempt never creates a pin. */
export function readNanoHostOriginalPlacementForSandbox(
  owner: WorkerBackendSessionDb,
  input: {
    runtimeTargetId: string;
    originPhysicalEpoch: string;
    incarnationId: string;
  } & (
    | { workspaceId: string; sandboxBindingRef?: string }
    | { sandboxBindingRef: string; workspaceId?: string }
  )
): ReturnType<typeof readNanoHostOriginalPlacement> {
  if (!isEntityId('sbxi', input.incarnationId))
    throw new BackendSessionRefusal('Original Sandbox incarnation is invalid.');
  const rows = drizzle(owner.sqlite).all<{
    attempt_id: string;
  }>(sql`SELECT attempt_id FROM worker_backend_sessions
    WHERE backend_session_id = ${input.incarnationId}
      AND (${input.workspaceId ?? null} IS NULL OR workspace_id = ${input.workspaceId ?? null})
      AND (${input.sandboxBindingRef ?? null} IS NULL OR sandbox_binding_ref = ${input.sandboxBindingRef ?? null})
      AND runtime_target_id = ${input.runtimeTargetId} AND origin_physical_epoch = ${input.originPhysicalEpoch}
      AND original_placement_json IS NOT NULL LIMIT 2`);
  if (rows.length > 1) throw new BackendSessionRefusal('Original Sandbox placement is ambiguous.');
  return rows[0]
    ? readNanoHostOriginalPlacement(owner, `worker_backend_sessions:${rows[0].attempt_id}`)
    : null;
}

/** Resolves this member's exact physical creator without using its current runtime binding. */
export function readNanoHostCreatorForSession(
  owner: WorkerBackendSessionDb,
  session: WorkerBackendSessionRecord
): NanoHostCreatorSession | null {
  const placement = readNanoHostOriginalPlacementForSandbox(owner, {
    workspaceId: session.workspaceId,
    sandboxBindingRef: session.sandboxBindingRef,
    runtimeTargetId: session.runtimeTargetId,
    originPhysicalEpoch: session.originPhysicalEpoch,
    incarnationId: nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId),
  });
  if (!placement || placement.deploymentId !== session.deploymentId) return null;
  return getWorkerBackendSession(
    owner,
    placement.originalCreatorAttemptId
  ) as NanoHostCreatorSession | null;
}
