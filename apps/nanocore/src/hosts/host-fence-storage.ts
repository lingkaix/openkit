import {
  ActorRefSchema,
  AuditAuthenticationSchema,
  deriveEntityId,
  RequestIdSchema,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { isCurrentDeploymentAdministratorInTx, presentControlFacts } from '../auth/identity-tx.js';
import { countUncollectedWorkers } from '../files/workspace-snapshot-chain.js';
import { pruneSettledWorkerControlStateInTx } from '../runtime/worker-control-storage-ops.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  compareWithEarlier,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';
import { coreTarget } from '../storage/workspace-target.js';
import { FENCE_OUTCOME_ACTION, FENCE_REQUEST_ACTION, hostResource } from './host-fence-records.js';
import { fenceHostInTx, type HostLifecycleState, hostFenceEffects } from './nanohost-lifecycle.js';
import { endHostCredentialsInTx } from './nanohost-transport-storage-ops.js';

/*
 * The decision of an administrator that a Host never comes back.
 *
 * It takes three commits. The Core store gets the request. The store of the Host gets the decision with
 * all of its effects, and only for the one request that is open. The Core store then gets the outcome,
 * which Core reads from the state of the Host. Core can end between two of them: the outcome is written
 * later from the same facts, and no one has to send anything again.
 */

const storageCaller = z.unknown().transform(parseStorageCaller);

function refuse(code: ApprovedStorageRefusalCode, check: string, stage: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'Hosts', check, stage });
}

function parse<T extends z.ZodType>(schema: T, payload: unknown, check: string): z.output<T> {
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : refuse('invalid_request', check, 'validate');
}

/** Only Core itself asks. The administrator is checked where the request is written. */
const authorizeCore = (
  _ctx: StorageReadContext,
  { caller }: { readonly caller: StorageCaller }
): StorageAuthorityDecision<StorageCaller> =>
  caller.kind === 'core'
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };

// --- What the store of the Host knows ----------------------------------------------------------------

export interface HostFenceFacts {
  readonly state: HostLifecycleState;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  /** All of them, because Core heard from the Host also with one that is withdrawn now. */
  readonly tokens: readonly {
    readonly tokenId: string;
    readonly status: 'active' | 'expired' | 'rotated' | 'revoked';
    readonly expiresAt: string;
    readonly revokedAt: string | null;
    readonly rotationOverlapExpiresAt: string | null;
    readonly lastUsedAt: string | null;
  }[];
  readonly sandboxes: readonly {
    readonly sandboxId: string;
    readonly state: string;
    readonly membershipRevision: number;
  }[];
  readonly storages: readonly {
    readonly storageRef: string;
    readonly workspaceId: string;
    readonly state: 'idle' | 'attached' | 'purge-pending';
    readonly revision: number;
    readonly threadIds: readonly string[];
  }[];
  /** Covers all of it, so that a decision on an older view does not apply. */
  readonly hostRevision: string;
}

/** Local writer records for one deployment read inside one NanoHost transaction (`A-FLT-74`). */
export interface HostDeploymentWriterSnapshot {
  readonly deploymentId: string;
  readonly identities: readonly {
    readonly identityId: string;
    readonly deploymentId: string;
    readonly status: string;
    readonly createdAt: string;
    readonly decommissionedAt: string | null;
  }[];
  readonly targets: readonly {
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly lifecycleState: HostLifecycleState;
    readonly connectionGeneration: number;
    readonly ready: boolean;
    readonly physicalEpoch: string | null;
    readonly receiptStoreId: string | null;
    readonly observedAt: string;
  }[];
  readonly tokens: readonly {
    readonly tokenId: string;
    readonly ownerNanoHostIdentityId: string;
    readonly deploymentId: string;
    readonly status: 'active' | 'expired' | 'rotated' | 'revoked';
    readonly expiresAt: string;
    readonly revokedAt: string | null;
    readonly lastUsedAt: string | null;
  }[];
  readonly epochs: readonly {
    readonly deploymentId: string;
    readonly runtimeTargetId: string;
    readonly physicalEpoch: string;
    readonly closedUpToGeneration: number;
    readonly fencedByEpoch: string | null;
    readonly fenceProofRef: string | null;
  }[];
  readonly openSandboxes: readonly {
    readonly sandboxRuntimeId: string;
    readonly runtimeTargetId: string;
    readonly originPhysicalEpoch: string;
    readonly lifecycleState: string;
    readonly cleanupState: string;
    readonly membershipRevision: number;
    readonly stopRequestId: string | null;
  }[];
  readonly activeParticipants: readonly {
    readonly participantId: string;
    readonly sandboxIncarnation: string;
    readonly runtimeTargetId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
    readonly storageRef: string | null;
    readonly attachmentGeneration: number | null;
    readonly state: string;
  }[];
  readonly retainedVolumes: readonly {
    readonly storageRef: string;
    readonly workspaceId: string;
    readonly runtimeTargetId: string;
    readonly state: string;
    readonly attachmentGeneration: number;
    readonly currentSandboxBindingRef: string | null;
    readonly hostStoreId: string | null;
    readonly writerHold: boolean;
  }[];
}

const DeploymentWritersInputSchema = z.strictObject({
  caller: storageCaller,
  deploymentId: z.string().min(1),
});
type DeploymentWritersInput = z.output<typeof DeploymentWritersInputSchema>;

function readDeploymentWriterSnapshot(
  tx: StorageReadTx,
  deploymentId: string
): HostDeploymentWriterSnapshot {
  const identities = tx.all<HostDeploymentWriterSnapshot['identities'][number]>(
    `SELECT identity_id AS identityId, deployment_id AS deploymentId, status,
            created_at AS createdAt, decommissioned_at AS decommissionedAt
     FROM nanohost_integration_identities
     WHERE deployment_id = ?
     ORDER BY identity_id`,
    deploymentId
  );
  const targets = tx
    .all<{
      readonly targetId: string;
      readonly identityId: string;
      readonly deploymentId: string;
      readonly lifecycleState: HostLifecycleState;
      readonly connectionGeneration: number;
      readonly ready: 0 | 1;
      readonly physicalEpoch: string | null;
      readonly receiptStoreId: string | null;
      readonly observedAt: string;
    }>(
      `SELECT target_id AS targetId, identity_id AS identityId, deployment_id AS deploymentId,
              lifecycle_state AS lifecycleState, connection_generation AS connectionGeneration,
              ready, physical_epoch AS physicalEpoch, receipt_store_id AS receiptStoreId,
              observed_at AS observedAt
       FROM nanohost_runtime_targets
       WHERE deployment_id = ?
       ORDER BY target_id`,
      deploymentId
    )
    .map((row) => ({ ...row, ready: row.ready === 1 }));
  const tokens = tx.all<HostDeploymentWriterSnapshot['tokens'][number]>(
    `SELECT token_id AS tokenId, owner_nanohost_identity_id AS ownerNanoHostIdentityId,
            deployment_id AS deploymentId, status, expires_at AS expiresAt,
            revoked_at AS revokedAt, last_used_at AS lastUsedAt
     FROM nanohost_transport_tokens
     WHERE deployment_id = ?
     ORDER BY token_id`,
    deploymentId
  );
  const epochs = tx.all<HostDeploymentWriterSnapshot['epochs'][number]>(
    `SELECT deployment_id AS deploymentId, runtime_target_id AS runtimeTargetId,
            physical_epoch AS physicalEpoch, closed_up_to_generation AS closedUpToGeneration,
            fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
     FROM nanohost_physical_epochs
     WHERE deployment_id = ? AND physical_epoch <> '__pre_epoch_closure__'
     ORDER BY runtime_target_id, physical_epoch`,
    deploymentId
  );
  const openSandboxes = tx.all<HostDeploymentWriterSnapshot['openSandboxes'][number]>(
    `SELECT s.sandbox_runtime_id AS sandboxRuntimeId, s.runtime_target_id AS runtimeTargetId,
            s.origin_physical_epoch AS originPhysicalEpoch, s.lifecycle_state AS lifecycleState,
            s.cleanup_state AS cleanupState, s.membership_revision AS membershipRevision,
            s.stop_request_id AS stopRequestId
     FROM sandbox_runtime_records s
     JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
     WHERE t.deployment_id = ? AND s.lifecycle_state <> 'stopped'
     ORDER BY s.runtime_target_id, s.sandbox_runtime_id`,
    deploymentId
  );
  const activeParticipants = tx.all<HostDeploymentWriterSnapshot['activeParticipants'][number]>(
    `SELECT p.participant_id AS participantId, p.sandbox_incarnation AS sandboxIncarnation,
            s.runtime_target_id AS runtimeTargetId, p.workspace_id AS workspaceId,
            p.thread_id AS threadId, p.turn_id AS turnId, p.attempt_id AS attemptId,
            p.storage_ref AS storageRef, p.attachment_generation AS attachmentGeneration,
            p.state
     FROM sandbox_participants p
     JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
     JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
     WHERE t.deployment_id = ? AND p.state <> 'disposed'
     ORDER BY s.runtime_target_id, p.sandbox_incarnation, p.participant_id`,
    deploymentId
  );
  const retainedVolumes = tx
    .all<{
      readonly storageRef: string;
      readonly workspaceId: string;
      readonly runtimeTargetId: string;
      readonly state: string;
      readonly attachmentGeneration: number;
      readonly currentSandboxBindingRef: string | null;
      readonly hostStoreId: string | null;
      readonly writerHold: 0 | 1;
    }>(
      `SELECT storage_ref AS storageRef, workspace_id AS workspaceId,
              runtime_target_id AS runtimeTargetId, state,
              attachment_generation AS attachmentGeneration,
              current_sandbox_binding_ref AS currentSandboxBindingRef,
              host_store_id AS hostStoreId,
              writer_hold AS writerHold
       FROM worker_storage_bindings
       WHERE deployment_id = ? AND state <> 'purged'
       ORDER BY runtime_target_id, storage_ref`,
      deploymentId
    )
    .map((row) => ({ ...row, writerHold: row.writerHold === 1 }));
  return {
    deploymentId,
    identities,
    targets,
    tokens,
    epochs,
    openSandboxes,
    activeParticipants,
    retainedVolumes,
  };
}

function readHostFacts(tx: StorageReadTx, hostId: string): HostFenceFacts | null {
  const host = tx.get<
    Pick<HostFenceFacts, 'state' | 'identityId' | 'deploymentId' | 'connectionGeneration'>
  >(
    `SELECT lifecycle_state AS state, identity_id AS identityId, deployment_id AS deploymentId,
            connection_generation AS connectionGeneration
     FROM nanohost_runtime_targets WHERE target_id = ?`,
    hostId
  );
  if (!host) return null;
  const tokens = tx.all<HostFenceFacts['tokens'][number]>(
    `SELECT token_id AS tokenId, status, expires_at AS expiresAt, revoked_at AS revokedAt,
            rotation_overlap_expires_at AS rotationOverlapExpiresAt, last_used_at AS lastUsedAt
     FROM nanohost_transport_tokens
     WHERE owner_nanohost_identity_id = ?
     ORDER BY token_id`,
    host.identityId
  );
  const sandboxes = tx.all<HostFenceFacts['sandboxes'][number]>(
    `SELECT sandbox_runtime_id AS sandboxId, lifecycle_state AS state,
            membership_revision AS membershipRevision
     FROM sandbox_runtime_records
     WHERE runtime_target_id = ? AND lifecycle_state <> 'stopped'
     ORDER BY sandbox_runtime_id`,
    hostId
  );
  const storages = tx
    .all<Omit<HostFenceFacts['storages'][number], 'threadIds'>>(
      `SELECT storage_ref AS storageRef, workspace_id AS workspaceId, state, revision
       FROM worker_storage_bindings
       WHERE runtime_target_id = ?
         AND (state IN ('attached', 'purge-pending') OR (state = 'idle' AND host_store_id IS NOT NULL))
       ORDER BY storage_ref`,
      hostId
    )
    .map((storage) => ({
      ...storage,
      threadIds: tx
        .all<{ readonly threadId: string }>(
          `SELECT DISTINCT thread_id AS threadId FROM worker_storage_contributors
           WHERE storage_ref = ? ORDER BY thread_id`,
          storage.storageRef
        )
        .map(({ threadId }) => threadId),
    }));
  const facts = { ...host, tokens, sandboxes, storages };
  return { ...facts, hostRevision: sha256CanonicalJson(facts) };
}

// --- The request and its outcome ---------------------------------------------------------------------

/** How much of each kind the decision ends. */
const CountsSchema = z.strictObject({
  turns: z.number().int().nonnegative(),
  sandboxes: z.number().int().nonnegative(),
  threadStorages: z.number().int().nonnegative(),
  storagesInRemoval: z.number().int().nonnegative(),
  transportTokens: z.number().int().nonnegative(),
});

const FenceRequestInputSchema = z.strictObject({
  /** The credential of the person who decides. The Core owner checks what it allows at this moment. */
  credential: ControlCoreSharingActorSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  authentication: AuditAuthenticationSchema.nullable(),
  hostId: z.string().min(1),
  expectedRevision: z.number().int().positive(),
  /** What Main saw for the revision that the person read. Null only to find an earlier request. */
  seen: z.strictObject({ hostRevision: z.string().min(1), ends: CountsSchema }).nullable(),
});
export type FenceRequestInput = z.output<typeof FenceRequestInputSchema>;

/** What the Audit event of a request keeps. It answers each repeat, because the live rows go on. */
const FenceRequestRecordSchema = z.object({
  schemaVersion: z.literal(1),
  hostId: z.string().min(1),
  /** The digest of everything that the request decides. */
  requested: z.string().min(1),
  /** What the store of the Host said. The decision needs the same. */
  hostRevision: z.string().min(1),
  /** What the decision would end. Only its outcome says whether it ended. */
  ends: CountsSchema.strip(),
});
type FenceRequestRecord = z.output<typeof FenceRequestRecordSchema>;

/** One request to fence a Host, with its outcome when it has one. */
export interface FenceRequest {
  readonly auditEventId: string;
  readonly hostId: string;
  readonly ends: z.output<typeof CountsSchema>;
  readonly outcome: {
    readonly auditEventId: string;
    readonly state: 'succeeded' | 'failed';
    readonly code: string | null;
    readonly at: string;
  } | null;
}

const requestAuditId = (requestId: string): string =>
  deriveEntityId('aud', [FENCE_REQUEST_ACTION, requestId]);
const outcomeAuditId = (requestEventId: string): string =>
  deriveEntityId('aud', [FENCE_OUTCOME_ACTION, requestEventId]);

const decisionOf = ({ actor, hostId, expectedRevision }: FenceRequestInput) => ({
  actor,
  hostId,
  expectedRevision,
  machineCannotRunAgain: true,
});
const requestedBy = (input: FenceRequestInput) => sha256CanonicalJson(decisionOf(input));

interface RequestRow {
  readonly auditEventId: string;
  readonly version: number;
  readonly resource: string | null;
  readonly actor: string | null;
  readonly authentication: string | null;
  readonly requestId: string | null;
  readonly summary: string;
}

const REQUEST_COLUMNS = `audit_event_id AS auditEventId, schema_version AS version, resource,
  actor_json AS actor, authentication_json AS authentication, request_id AS requestId, summary`;

const readRequestRow = (tx: StorageReadTx, auditEventId: string): RequestRow | undefined =>
  tx.get<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM audit_events WHERE audit_event_id = ? AND action = ?`,
    auditEventId,
    FENCE_REQUEST_ACTION
  );

/** What a request says, and who sent it. */
function recordOf({ version, resource, summary, ...row }: RequestRow) {
  try {
    const record = FenceRequestRecordSchema.parse(JSON.parse(summary));
    if (version === 1 && resource === hostResource(record.hostId))
      return {
        ...record,
        actor: ActorRefSchema.parse(JSON.parse(row.actor ?? 'null')),
        authentication:
          row.authentication === null
            ? null
            : AuditAuthenticationSchema.parse(JSON.parse(row.authentication)),
      };
  } catch {
    // Below, together with a row that another release wrote or that names two Hosts.
  }
  return refuse('recovery_required', 'host-fence.record', 'load');
}

const OutcomeSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('succeeded'), code: z.null() }),
  z.object({ state: z.literal('failed'), code: z.string().min(1) }),
]);

function readOutcome(
  tx: StorageReadTx,
  { auditEventId: requestEventId, resource }: RequestRow
): FenceRequest['outcome'] {
  const auditEventId = outcomeAuditId(requestEventId);
  const row = tx.get<{
    readonly version: number;
    readonly action: string;
    readonly resource: string | null;
    readonly state: string;
    readonly code: string | null;
    readonly at: string;
  }>(
    `SELECT schema_version AS version, action, resource, outcome AS state, error_code AS code,
            occurred_at AS at
     FROM audit_events WHERE audit_event_id = ?`,
    auditEventId
  );
  if (!row) return null;
  const outcome = OutcomeSchema.safeParse(row);
  if (
    !outcome.success ||
    row.version !== 1 ||
    row.action !== FENCE_OUTCOME_ACTION ||
    row.resource !== resource
  )
    return refuse('recovery_required', 'host-fence.outcome', 'load');
  return { auditEventId, ...outcome.data, at: row.at };
}

/** The requests without an outcome, of one Host or of all of them. A Host has at most one. */
const openRequests = (tx: StorageReadTx, hostId: string | null): RequestRow[] =>
  tx
    .all<RequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM audit_events
       WHERE action = ? AND (? IS NULL OR resource = ?)
       ORDER BY created_at, audit_event_id`,
      FENCE_REQUEST_ACTION,
      hostId,
      hostId === null ? null : hostResource(hostId)
    )
    .filter((request) => readOutcome(tx, request) === null);

/** Writes the outcome of a request in the name of the person who sent it. */
function appendOutcome(
  tx: StorageWriteTx,
  request: RequestRow,
  notDoneBecause: string | null,
  now: string
): void {
  const { hostId, actor, authentication } = recordOf(request);
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      auditEventId: outcomeAuditId(request.auditEventId),
      requestId: request.requestId,
      actor,
      ...(authentication ? { authentication } : {}),
      category: 'system',
      action: FENCE_OUTCOME_ACTION,
      resource: hostResource(hostId),
      outcome: notDoneBecause === null ? 'succeeded' : 'failed',
      errorCode: notDoneBecause,
      severity: 'warning',
      summary: JSON.stringify({ hostId, request: request.auditEventId }),
      now: new Date(now),
    })
  );
}

/** Only a person who administers the deployment at this moment decides, and reads the decision again. */
function authorizeAdministrator(
  { tx }: StorageReadContext,
  { credential }: FenceRequestInput
): StorageAuthorityDecision<{ readonly userId: string }> {
  const actor = presentControlFacts(credential);
  return isCurrentDeploymentAdministratorInTx(tx, actor)
    ? { allowed: true, grant: { userId: actor.userId } }
    : { allowed: false, refusal: 'forbidden' };
}

const SettleInputSchema = z.strictObject({
  caller: storageCaller,
  /** Null settles the requests of every Host. */
  hostId: z.string().min(1).nullable(),
  /** Why nothing can come of an open request any more. Null while its decision may still run. */
  notDoneBecause: z.string().min(1).nullable(),
  /** The one request that this reason is about. Without it, the reason holds for each open request. */
  requestEventId: z.string().min(1).optional(),
});
type SettleInput = z.output<typeof SettleInputSchema>;

const DecideInputSchema = z.strictObject({
  caller: storageCaller,
  hostId: z.string().min(1),
  requestEventId: z.string().min(1),
});
type DecideInput = z.output<typeof DecideInputSchema>;

/** Storage operations for the decision that a Host never comes back. */
export const hostFenceStorageOperations = defineOwnerStorageOperations('Hosts', {
  facts: {
    kind: 'read',
    op: 'hosts.fence.facts',
    families: ['nanohost'],
    validateInput: (payload: unknown) =>
      parse(z.strictObject({ caller: storageCaller, hostId: z.string().min(1) }), payload, 'facts'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as HostFenceFacts | null,
    handler: ({ tx }: StorageReadContext, { hostId }: { readonly hostId: string }) =>
      readHostFacts(tx, hostId),
  },

  /** How many earlier Workers left files in each storage that no Core has. */
  uncollected: {
    kind: 'read',
    op: 'hosts.fence.uncollected',
    families: ['workspace'],
    validateInput: (payload: unknown) =>
      parse(
        z.strictObject({
          caller: storageCaller,
          workspaceId: z.string().min(1),
          storageRefs: z.array(z.string().min(1)),
        }),
        payload,
        'uncollected'
      ),
    bindSubject: ({ workspaceId }: { readonly workspaceId: string }) => `workspace:${workspaceId}`,
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as Readonly<Record<string, number>>,
    handler: (
      { tx }: StorageReadContext,
      { workspaceId, storageRefs }: { readonly workspaceId: string; readonly storageRefs: string[] }
    ): Readonly<Record<string, number>> =>
      Object.fromEntries(
        storageRefs.map((storageRef) => [
          storageRef,
          countUncollectedWorkers(tx, { workspaceId, storageRef }),
        ])
      ),
  },

  request: {
    kind: 'write',
    op: 'hosts.fence.request',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' as const }),
    validateInput: (payload: unknown): FenceRequestInput => {
      const input = parse(FenceRequestInputSchema, payload, 'host-fence');
      if (responsibleUserIdForActor(input.actor) !== input.credential.userId)
        refuse('invalid_request', 'host-fence.actor', 'validate');
      return input;
    },
    bindSubject: () => 'core',
    authorize: authorizeAdministrator,
    validateOutput: (value: unknown) => value as FenceRequest,
    answer: {
      requested: (_ctx: StorageReadContext, { requestId }: FenceRequestInput) =>
        requestAuditId(requestId),
      key: ({ auditEventId }: FenceRequest) => auditEventId,
      project: (tx: StorageReadTx, input: FenceRequestInput): FenceRequest => {
        const auditEventId = requestAuditId(input.requestId);
        const row =
          readRequestRow(tx, auditEventId) ??
          refuse('recovery_required', 'host-fence.audit', 'load');
        const { hostId, requested, ends } = recordOf(row);
        if (requested !== requestedBy(input))
          refuse('recovery_required', 'host-fence.request', 'load');
        return { auditEventId, hostId, ends, outcome: readOutcome(tx, row) };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'nanohost.fence',
      keyFromInput: (input: FenceRequestInput) => ({
        requestId: input.requestId,
        scope: { kind: 'server' },
        semanticInput: decisionOf(input),
        responseKind: 'audit-event',
        responseId: requestAuditId(input.requestId),
      }),
      authorizeReplay: authorizeAdministrator,
      // The Audit event is written with the request, and it is kept longer than the receipt.
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: FenceRequestInput,
        expired: StoredIdempotencyReceipt | null
      ) => {
        const earlier = readRequestRow(tx, requestAuditId(input.requestId));
        if (earlier) {
          return compareWithEarlier(
            earlier.auditEventId,
            recordOf(earlier).requested,
            requestedBy(input)
          );
        }
        // The Audit event commits atomically and outlives receipt pruning.
        return expired ? 'unknown' : 'never-happened';
      },
    },
    handler: (ctx: StorageWriteContext, input: FenceRequestInput): void => {
      const { hostId, requestId, expectedRevision, actor, authentication, seen } = input;
      const host = ctx.ownerTx && readHostFacts(ctx.ownerTx, hostId);
      if (!host) refuse('not_found', 'host-fence.host', 'load');
      if (host.state === 'Fenced') refuse('nanohost_fenced', 'host-fence.fenced', 'load');
      if (seen?.hostRevision !== host.hostRevision)
        refuse('revision_conflict', 'host-fence.revision', 'load');
      // The Host is not fenced, so nothing came of an earlier request, and nothing can any more.
      for (const earlier of openRequests(ctx.readTx, hostId))
        appendOutcome(ctx.tx, earlier, 'nanohost_fence_superseded', ctx.now);
      const record: FenceRequestRecord = {
        schemaVersion: 1,
        hostId,
        requested: requestedBy(input),
        hostRevision: seen.hostRevision,
        ends: seen.ends,
      };
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          auditEventId: requestAuditId(requestId),
          requestId,
          actor,
          ...(authentication ? { authentication } : {}),
          category: 'system',
          action: FENCE_REQUEST_ACTION,
          resource: hostResource(hostId),
          resourceRevision: expectedRevision,
          outcome: 'unknown',
          severity: 'warning',
          summary: JSON.stringify(record),
          now: new Date(ctx.now),
        })
      );
    },
  },

  /** Fences the Host for the request that is open, when the Host is still as the person saw it. */
  decide: {
    kind: 'write',
    op: 'hosts.fence.decide',
    families: ['nanohost'],
    readsCore: true,
    lifecycleObjects: ['Host', 'Sandbox', 'SandboxParticipant', 'Volume'],
    effects: ({ tx }: StorageReadContext, { hostId }: DecideInput) => hostFenceEffects(tx, hostId),
    validateInput: (payload: unknown): DecideInput =>
      parse(DecideInputSchema, payload, 'host-fence.decide'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as { readonly hostId: string },
    answer: {
      requested: (_ctx: StorageReadContext, { hostId }: DecideInput) => hostId,
      key: ({ hostId }: { readonly hostId: string }) => hostId,
      project: (_tx: StorageReadTx, { hostId }: DecideInput) => ({ hostId }),
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, { hostId, requestEventId }: DecideInput): void => {
      if (!ctx.coreTx) refuse('recovery_required', 'host-fence.core', 'load');
      const host =
        readHostFacts(ctx.readTx, hostId) ?? refuse('not_found', 'host-fence.host', 'load');
      // Only an open request can fence, so a Host that is fenced here was fenced by this one.
      if (host.state === 'Fenced') return;
      const request = openRequests(ctx.coreTx, hostId).find(
        ({ auditEventId }) => auditEventId === requestEventId
      );
      if (!request || recordOf(request).hostRevision !== host.hostRevision)
        refuse('revision_conflict', 'host-fence.revision', 'load');
      endHostCredentialsInTx(ctx.tx, host, ctx.now);
      fenceHostInTx(ctx, hostId);
      // Bounded cleanup of settled H control rows whose superseding epoch fence proof is retained (S3 §4.5).
      pruneSettledWorkerControlStateInTx(ctx.tx);
    },
  },

  /** Reads every NanoHost identity, target, epoch, open Sandbox, participant, and retained Volume for a deployment. */
  deploymentWriters: {
    kind: 'read',
    op: 'hosts.fence.deployment-writers',
    families: ['nanohost'],
    validateInput: (payload: unknown): DeploymentWritersInput =>
      parse(DeploymentWritersInputSchema, payload, 'host-fence.deployment-writers'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as HostDeploymentWriterSnapshot,
    handler: (ctx, { deploymentId }: DeploymentWritersInput): HostDeploymentWriterSnapshot =>
      readDeploymentWriterSnapshot(ctx.tx, deploymentId),
  },

  /** Writes the outcome of the open requests, as far as the state of the Host tells it. */
  settle: {
    kind: 'write',
    op: 'hosts.fence.settle',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' as const }),
    validateInput: (payload: unknown): SettleInput =>
      parse(SettleInputSchema, payload, 'host-fence.settle'),
    bindSubject: () => 'core',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      { hostId, notDoneBecause, requestEventId }: SettleInput
    ): null => {
      for (const request of openRequests(ctx.readTx, hostId)) {
        const host = ctx.ownerTx?.get<{ readonly state: HostLifecycleState }>(
          'SELECT lifecycle_state AS state FROM nanohost_runtime_targets WHERE target_id = ?',
          recordOf(request).hostId
        );
        if (host?.state === 'Fenced') appendOutcome(ctx.tx, request, null, ctx.now);
        else if (
          notDoneBecause !== null &&
          (requestEventId ?? request.auditEventId) === request.auditEventId
        )
          appendOutcome(ctx.tx, request, notDoneBecause, ctx.now);
      }
      return null;
    },
  },
});

/** Writes the outcome of the open requests to fence a Host, as far as the state of the Host tells it. */
export async function settleHostFencesOffMain(
  dataRoot: string,
  input: Omit<SettleInput, 'caller'>,
  signal?: AbortSignal
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    hostFenceStorageOperations.ops.settle,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}
