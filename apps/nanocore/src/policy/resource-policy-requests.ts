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
  isCurrentDeploymentAdministrator,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible, type ThreadVisibilityReadPort } from '../auth/thread-visibility.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  createGate,
  type GateReadCaller,
  getGate,
  type PendingRequestRecord,
  preflightPendingRequest,
} from '../runtime/gate.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import type { CoreDb } from '../storage/db.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
} from './worker-lineage-authorizer.js';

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
  readonly manager: RuntimeConfigManager;
  readonly files: RuntimeConfigFileService;
  readonly readWorkerAdmission?:
    | ((lineage: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
        readonly packageSnapshotId: string;
      }) => SchedulerAdmissionAuthorityRecord | null)
    | undefined;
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
  dependencies: { readonly dataRoot: string; readonly gateCaller?: GateReadCaller },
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
  const target = await workspaceTarget(dependencies.dataRoot, input.workspaceId, {
    access: 'write',
  });
  const caller: GateReadCaller = dependencies.gateCaller ?? {
    actorId: input.responsibleUserId,
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'resource-policy',
    },
  };
  const prior = await getGate(dependencies.dataRoot, target, input.requestId, caller);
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
  const created = await createGate(dependencies.dataRoot, target, {
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    raisingTurnId: input.raisingTurnId,
    requestItemId: input.requestItemId,
    kind: 'approval',
    requesterKind: input.requesterKind,
    responsibleUserId: input.responsibleUserId,
    expectedGeneration: target.generation,
    expectedTurnRevision: 1,
    blocking: false,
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
  dependencies: Pick<
    ResourcePolicyRequestDependencies,
    'coreDb' | 'store' | 'manager' | 'readWorkerAdmission'
  >,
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
        dependencies.readWorkerAdmission?.(origin.lineage) ?? null,
        turn.triggerActor,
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
