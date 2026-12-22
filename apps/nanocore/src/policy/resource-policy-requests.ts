import { WorkspaceResourcePolicyChangeSchema as ResourcePolicyChangeSchema } from '@openkit/app-api-schemas';
import {
  parseWorkspacePolicyDocument,
  type WorkspaceConfigSchema,
  workspacePolicyRecipient,
} from '@openkit/config-schema';
import {
  AccessTokenIdSchema,
  AuthenticationSessionIdSchema,
  LaunchIdSchema,
  responsibleUserIdForActor,
  type Thread,
  ThreadIdSchema,
  type Turn,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  currentWorkerLineageWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible, type ThreadVisibilityReadPort } from '../auth/thread-visibility.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { createGate, type PendingRequestRecord, preflightPendingRequest } from '../runtime/gate.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';

export { WorkspaceResourcePolicyChangeSchema as ResourcePolicyChangeSchema } from '@openkit/app-api-schemas';

/** Captured non-secret credential or Worker lineage, rechecked by its existing current authority owners. */
const ResourcePolicyRequestOriginSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('public'),
      actor: z
        .object({
          userId: UserIdSchema,
          kind: z.enum(['local', 'session', 'token']),
          sessionId: AuthenticationSessionIdSchema.optional(),
          tokenId: AccessTokenIdSchema.optional(),
          tokenScope: OpenKitAccessTokenScopeSchema.optional(),
          tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
          adminTokenId: AccessTokenIdSchema.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('worker'),
      lineage: z
        .object({
          workspaceId: WorkspaceIdSchema,
          threadId: ThreadIdSchema,
          turnId: TurnIdSchema,
          launchId: LaunchIdSchema,
          packageSnapshotId: z.string().min(1),
        })
        .strict(),
    })
    .strict(),
]);

/** Closed captured intent reused before Pending allocation and during later requester checks. */
export const ResourcePolicyRequestIntentSchema = z
  .object({
    operation: z.literal('workspace.resource-access-change'),
    origin: ResourcePolicyRequestOriginSchema,
    change: ResourcePolicyChangeSchema,
  })
  .strict();

/** Minimal read store port for resource Policy request validation and creation. */
export interface ResourcePolicyStorePort extends ThreadVisibilityReadPort {
  getTurnById(turnId: string): Turn;
  getTurnLineage(turn: Turn): { readonly launchId?: string | null | undefined } | null | undefined;
  listThreadTurns(workspaceId: string, threadId: string): readonly Pick<Turn, 'status'>[];
}

/** Reuses the current configuration and Gate owners, without a separate grant store or runner. */
export interface ResourcePolicyRequestDependencies {
  readonly coreDb: CoreDb;
  readonly store: ResourcePolicyStorePort;
  readonly workspaceDb: Pick<WorkspaceDb, 'sqlite'>;
  readonly manager: RuntimeConfigManager;
  readonly files: RuntimeConfigFileService;
}

/** Input for raising one resource-policy approval Gate. */
export interface RaiseResourcePolicyGateInput {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly requestItemId: string;
  readonly requesterKind: PendingRequestRecord['requesterKind'];
  readonly responsibleUserId: string;
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
  readonly now: string;
}

interface RawPendingRequestRow {
  readonly request_id: string;
  readonly workspace_id: string;
  readonly thread_id: string;
  readonly raising_turn_id: string;
  readonly request_item_id: string;
  readonly kind: 'approval' | 'user-input';
  readonly requester_kind: PendingRequestRecord['requesterKind'];
  readonly agent_id: string | null;
  readonly launch_id: string | null;
  readonly responsible_user_id: string;
  readonly state: PendingRequestRecord['state'];
  readonly resolution: PendingRequestRecord['resolution'];
  readonly deciding_actor_kind: PendingRequestRecord['decidingActorKind'];
  readonly deciding_actor_id: string | null;
  readonly deciding_actor_context_json: string | null;
  readonly decided_at: string | null;
  readonly answer_map_json: string | null;
  readonly ending: PendingRequestRecord['ending'];
  readonly invalidating_event: string | null;
  readonly ending_actor_kind: PendingRequestRecord['endingActorKind'];
  readonly ending_actor_id: string | null;
  readonly ended_at: string | null;
  readonly server_id: string | null;
  readonly catalog_revision: string | null;
  readonly schema_snapshot_id: string | null;
  readonly tool_name: string | null;
  readonly canonical_arguments_json: string | null;
  readonly arguments_digest: string | null;
  readonly package_digest: string | null;
  readonly policy_decision_id: string | null;
  readonly approval_kind: PendingRequestRecord['approvalKind'];
  readonly title: string | null;
  readonly description: string | null;
  readonly questions_json: string | null;
  readonly governed_intent_json: string | null;
  readonly expires_at: string | null;
  readonly claim: PendingRequestRecord['claim'];
  readonly execution_call_id: string | null;
  readonly disposition: PendingRequestRecord['disposition'];
  readonly disposition_reason: string | null;
  readonly delivery: PendingRequestRecord['delivery'];
  readonly created_at: string;
  readonly updated_at: string;
}

/** Projects one `pending_requests` row into the canonical `PendingRequestRecord` shape. */
export function readPendingRequestRowFromSqlite(
  sqlite: WorkspaceDb['sqlite'],
  requestId: string
): PendingRequestRecord | null {
  const row = sqlite
    .prepare('SELECT * FROM pending_requests WHERE request_id = ?')
    .get(requestId) as RawPendingRequestRow | undefined;
  if (!row) return null;
  return {
    requestId: row.request_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    raisingTurnId: row.raising_turn_id,
    requestItemId: row.request_item_id,
    kind: row.kind,
    requesterKind: row.requester_kind,
    agentId: row.agent_id,
    launchId: row.launch_id,
    responsibleUserId: row.responsible_user_id,
    state: row.state,
    resolution: row.resolution,
    decidingActorKind: row.deciding_actor_kind,
    decidingActorId: row.deciding_actor_id,
    decidingActorContext: row.deciding_actor_context_json
      ? (JSON.parse(row.deciding_actor_context_json) as Readonly<Record<string, unknown>>)
      : null,
    decidedAt: row.decided_at,
    answerMap: row.answer_map_json
      ? (JSON.parse(row.answer_map_json) as Readonly<Record<string, unknown>>)
      : null,
    ending: row.ending,
    invalidatingEvent: row.invalidating_event,
    endingActorKind: row.ending_actor_kind,
    endingActorId: row.ending_actor_id,
    endedAt: row.ended_at,
    serverId: row.server_id,
    catalogRevision: row.catalog_revision,
    schemaSnapshotId: row.schema_snapshot_id,
    toolName: row.tool_name,
    canonicalArgumentsJson: row.canonical_arguments_json,
    argumentsDigest: row.arguments_digest,
    packageDigest: row.package_digest,
    policyDecisionId: row.policy_decision_id,
    approvalKind: row.approval_kind,
    title: row.title,
    description: row.description,
    questions: row.questions_json ? (JSON.parse(row.questions_json) as readonly unknown[]) : null,
    governedIntent: row.governed_intent_json
      ? (JSON.parse(row.governed_intent_json) as Readonly<Record<string, unknown>>)
      : null,
    expiresAt: row.expires_at,
    claim: row.claim,
    executionCallId: row.execution_call_id,
    disposition: row.disposition,
    dispositionReason: row.disposition_reason,
    delivery: row.delivery,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Selects only this governed intent; other requests retain their existing command owners. */
export function isResourcePolicyRequest(record: PendingRequestRecord): boolean {
  return (
    record.kind === 'approval' &&
    record.serverId === null &&
    record.governedIntent?.operation === 'workspace.resource-access-change'
  );
}

/** Captures caller-selected terms without resolving the requested resource or disclosing its metadata. */
export async function raiseResourcePolicyRequest(
  dependencies: Pick<ResourcePolicyRequestDependencies, 'coreDb' | 'store' | 'workspaceDb'>,
  input: RaiseResourcePolicyGateInput,
  change: z.input<typeof ResourcePolicyChangeSchema>,
  origin: z.input<typeof ResourcePolicyRequestOriginSchema>
): Promise<PendingRequestRecord> {
  const governedIntent = ResourcePolicyRequestIntentSchema.parse({
    operation: 'workspace.resource-access-change',
    change,
    origin,
  });
  const approval = {
    kind: 'permission' as const,
    title: 'Workspace resource access change',
    description:
      'Review the captured family, resource, target rights and configuration revision. Approval alone changes no assignment.',
  };
  const prior = readPendingRequestRowFromSqlite(dependencies.workspaceDb.sqlite, input.requestId);
  if (prior) {
    preflightPendingRequest({
      requestId: input.requestId,
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      kind: 'approval',
      responsibleUserId: input.responsibleUserId,
    });
    return prior;
  }
  const turnRow = dependencies.workspaceDb.sqlite
    .prepare('SELECT revision FROM control_turns WHERE id = ?')
    .get(input.raisingTurnId) as { readonly revision: number } | undefined;
  if (!turnRow) {
    throw new PendingRequestCommandError(
      'resource_policy_unavailable',
      'Resource Policy Gate creation requires an active raising Turn.',
      503
    );
  }
  const target = await workspaceTarget(dependencies.coreDb.dataRoot, input.workspaceId, {
    access: 'write',
  });
  const created = await createGate(dependencies.coreDb.dataRoot, target, {
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    raisingTurnId: input.raisingTurnId,
    requestItemId: input.requestItemId,
    kind: 'approval',
    requesterKind: input.requesterKind,
    responsibleUserId: input.responsibleUserId,
    expectedGeneration: target.generation,
    expectedTurnRevision: turnRow.revision,
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    ...(input.launchId !== undefined ? { launchId: input.launchId } : {}),
    approval,
    governedIntent,
    now: input.now,
  });
  return created;
}

/** Rechecks the original credential or trusted Worker responsibility without replaying its original Turn. */
export function isResourcePolicyRequesterCurrent(
  dependencies: Pick<ResourcePolicyRequestDependencies, 'coreDb' | 'store' | 'manager'>,
  record: PendingRequestRecord
): boolean {
  if (!isResourcePolicyRequest(record)) return false;
  try {
    const { origin } = ResourcePolicyRequestIntentSchema.parse(record.governedIntent);
    if (origin.kind === 'public') {
      const actor: Actor = {
        kind: origin.actor.kind,
        userId: origin.actor.userId,
        ...(origin.actor.sessionId ? { sessionId: origin.actor.sessionId } : {}),
        ...(origin.actor.tokenId ? { tokenId: origin.actor.tokenId } : {}),
        ...(origin.actor.tokenScope ? { tokenScope: origin.actor.tokenScope } : {}),
        ...(origin.actor.tokenWorkspaceIds
          ? { tokenWorkspaceIds: origin.actor.tokenWorkspaceIds }
          : {}),
        ...(origin.actor.adminTokenId ? { adminTokenId: origin.actor.adminTokenId } : {}),
      };
      if (
        actor.kind === 'session' &&
        actor.adminTokenId &&
        requireCurrentDeploymentAdmin(dependencies.coreDb, actor).tokenId !== actor.adminTokenId
      )
        return false;
      return (
        isThreadIdVisible(
          dependencies.store,
          record.workspaceId,
          record.threadId,
          actor.userId,
          isCurrentDeploymentAdministrator(dependencies.coreDb, actor),
          'workspace.write'
        ) &&
        actor.userId === record.responsibleUserId &&
        authorizeWorkspace(dependencies.coreDb, actor, record.workspaceId, {
          policyOperation: 'workspace.read',
          mutating: false,
        }) !== null
      );
    }
    const turn = dependencies.store.getTurnById(origin.lineage.turnId);
    return (
      workspaceIdForOwner(turn.owner) === record.workspaceId &&
      turn.threadId === record.threadId &&
      turn.id === record.raisingTurnId &&
      turn.agentId === record.agentId &&
      dependencies.store.getTurnLineage(turn)?.launchId === record.launchId &&
      record.launchId === origin.lineage.launchId &&
      responsibleUserIdForActor(turn.triggerActor) === record.responsibleUserId &&
      !!turn.agentId &&
      !!record.launchId &&
      isThreadIdVisible(
        dependencies.store,
        record.workspaceId,
        record.threadId,
        record.responsibleUserId,
        false,
        'workspace.write',
        {
          kind: 'agent',
          userId: record.responsibleUserId,
          agentId: turn.agentId,
          processId: record.launchId,
        }
      ) &&
      dependencies.manager.current().agentManifests.some((agent) => agent.id === turn.agentId) &&
      currentWorkerLineageWorkspaceAuthority(
        dependencies.coreDb,
        { ...origin.lineage, triggerActor: turn.triggerActor },
        'workspace.read',
        true
      ) !== null
    );
  } catch {
    return false;
  }
}

function isAdministratorCredentialCurrent(
  dependencies: ResourcePolicyRequestDependencies,
  actor: Actor
): boolean {
  if (actor.kind !== 'session' || !actor.adminTokenId) return true;
  try {
    return requireCurrentDeploymentAdmin(dependencies.coreDb, actor).tokenId === actor.adminTokenId;
  } catch {
    return false;
  }
}

/** Rechecks current Workspace Policy administration, requester responsibility and canonical target facts; a missing credential is denied. */
export function checkResourcePolicyCommandIntent(
  dependencies: ResourcePolicyRequestDependencies,
  record: PendingRequestRecord,
  actor: Actor | null
): void {
  if (!isResourcePolicyRequest(record)) return;
  if (!actor || !isAdministratorCredentialCurrent(dependencies, actor)) {
    throw new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'The deciding credential is no longer current.',
      403
    );
  }
  if (
    !authorizeWorkspace(dependencies.coreDb, actor, record.workspaceId, {
      policyOperation: 'workspace.configure',
      mutating: true,
    }) ||
    !isResourcePolicyRequesterCurrent(dependencies, record)
  ) {
    throw new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'Current Workspace Policy authority is required.',
      403
    );
  }
  const { change } = ResourcePolicyRequestIntentSchema.parse(record.governedIntent);
  let thread: Thread;
  try {
    thread = dependencies.store.getThread(record.workspaceId, change.resource.id);
  } catch (cause) {
    throw new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'The requested resource is unavailable.',
      403,
      { cause }
    );
  }
  if (
    thread.visibility !== 'workspace' ||
    workspaceIdForOwner(thread.owner) !== record.workspaceId
  ) {
    throw new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'The requested resource is unavailable.',
      403
    );
  }
  if (change.replacement) parseWorkspacePolicyDocument(record.workspaceId, change.replacement);
  for (const statement of change.replacement?.statements ?? []) {
    const subject = workspacePolicyRecipient(statement);
    if (!subject) continue;
    if (
      !resolveWorkspaceMembershipRelation(
        dependencies.coreDb,
        record.workspaceId,
        subject.userId
      ) ||
      (subject.kind === 'agent' &&
        !dependencies.manager
          .current()
          .agentManifests.some((manifest) => manifest.id === subject.agentId))
    ) {
      throw new PendingRequestCommandError(
        WORKSPACE_ACCESS_DENIED.code,
        'A current allocation target is unavailable.',
        403
      );
    }
  }
  const file = dependencies.files.readFile(`workspaces/${record.workspaceId}/workspace.jsonc`);
  if (file.file.revision !== change.expectedRevision) {
    throw new PendingRequestCommandError(
      'config_revision_conflict',
      'Workspace configuration changed.',
      409
    );
  }
}

/**
 * Applies one unused approved intent under distinct current confirmation.
 *
 * Claiming and settling a `pending_requests` command intent requires Gate's protected lifecycle
 * claim/finish operations from History. Until those operations land on the shared storage path,
 * refuse fail-closed rather than writing `pending_requests` outside the runner or returning false
 * success.
 */
export async function applyResourcePolicyRequest(
  _dependencies: ResourcePolicyRequestDependencies,
  _input: {
    readonly requestId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly actor: Actor;
    readonly confirmation: string;
  }
): Promise<{
  readonly saved: Awaited<ReturnType<ResourcePolicyRequestDependencies['files']['updateFile']>>;
  readonly reload: Awaited<ReturnType<ResourcePolicyRequestDependencies['manager']['reload']>>;
}> {
  throw new PendingRequestCommandError(
    'resource_policy_unavailable',
    'Resource Policy approval claim/finish operation is not wired on Gate yet.',
    503
  );
}

// Keep WorkspaceConfigSchema referenced for schema validation once Gate claim/finish lands.
export type ResourcePolicyWorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;
