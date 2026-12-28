import { WorkspaceResourcePolicyChangeSchema as ResourcePolicyChangeSchema } from '@openkit/app-api-schemas';
import {
  parseWorkspacePolicyDocument,
  WorkspaceConfigSchema,
  workspacePolicyRecipient,
} from '@openkit/config-schema';
import {
  AccessTokenIdSchema,
  AuthenticationSessionIdSchema,
  LaunchIdSchema,
  type PolicyDocumentV1,
  responsibleUserIdForActor,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { parse } from 'jsonc-parser';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
} from '../auth/workspace-membership-context.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type ConfigurationRevisionService,
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/index.js';
import type { CoreMode } from '../config/mode.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { AsyncRuntimeConfigFileService } from '../config/runtime-config-files.js';
import { runApprovedCommand } from '../history/approved-commands.js';
import {
  createGate,
  type GateReadCaller,
  getGate,
  type PendingRequestRecord,
  preflightPendingRequest,
} from '../history/gate.js';
import { PendingRequestCommandError } from '../history/pending-request-error.js';
import { mayUseThread, policyAuthorFacts } from '../history/thread-access.js';
import { getThreadAudience, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { OperationError } from '../operation-error-core.js';
import { findSchedulerAdmissionForTurnOffMain } from '../runtime/scheduler-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { authorizeWorkspace, requireCurrentDeploymentAdmin } from './operation-authorizer.js';
import { policyRevisionKind } from './policy-revision-kind.js';
import { toStoragePolicyActor } from './policy-storage.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
} from './worker-lineage-authorizer.js';

export { WorkspaceResourcePolicyChangeSchema as ResourcePolicyChangeSchema } from '@openkit/app-api-schemas';

const ResourcePolicyActorSchema = z
  .object({
    userId: UserIdSchema,
    kind: z.enum(['local', 'session', 'token']),
    sessionId: AuthenticationSessionIdSchema.optional(),
    tokenId: AccessTokenIdSchema.optional(),
    tokenScope: OpenKitAccessTokenScopeSchema.optional(),
    tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
    adminTokenId: AccessTokenIdSchema.optional(),
  })
  .strict();

/** Captured non-secret credential or Worker lineage, rechecked by its existing current authority owners. */
const ResourcePolicyRequestOriginSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('public'),
      actor: ResourcePolicyActorSchema,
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

/** Reuses the current off-Main revision, configuration, and Gate owners, without a separate grant store or runner. */
export interface ResourcePolicyRequestDependencies {
  readonly dataRoot: string;
  readonly mode?: CoreMode | undefined;
  readonly revisions?: ConfigurationRevisionService | undefined;
  readonly manager: RuntimeConfigManager;
  readonly files: Pick<AsyncRuntimeConfigFileService, 'readFile' | 'updateFile'>;
  readonly readWorkerAdmission?:
    | ((lineage: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
        readonly packageSnapshotId: string;
      }) => Promise<SchedulerAdmissionAuthorityRecord | null>)
    | undefined;
}

let defaultResourceRevisionService: ConfigurationRevisionService | null = null;
function resolveResourceRevisionService(
  provided?: ConfigurationRevisionService
): ConfigurationRevisionService {
  if (provided) return provided;
  if (!defaultResourceRevisionService) {
    defaultResourceRevisionService = createConfigurationRevisionService(
      createConfigurationRevisionRegistry([policyRevisionKind])
    );
  }
  return defaultResourceRevisionService;
}

/**
 * Reads the authoritative Workspace Policy head from Workspace SQLite. When the Workspace DB is
 * freshly created and has no `policy_heads` row and no legacy `workspace.jsonc` mediation block,
 * initializes the initial `'shipped-defaults'` revision idempotently. Refuses un-upgraded legacy
 * `workspace.jsonc` Policy mediation fail-closed.
 */
export async function readWorkspacePolicyHeadForResourceRequest(
  dependencies: Pick<ResourcePolicyRequestDependencies, 'dataRoot' | 'revisions' | 'files'>,
  workspaceId: string,
  options?: { readonly initializeIfEmpty?: boolean | undefined }
): Promise<{ readonly headRevisionId: string; readonly document: PolicyDocumentV1 }> {
  const revisions = resolveResourceRevisionService(dependencies.revisions);
  const scope = { kind: 'workspace' as const, workspaceId };
  try {
    const head = await revisions.readHead<PolicyDocumentV1>(
      dependencies.dataRoot,
      'policy',
      scope,
      CORE_CALLER
    );
    return {
      headRevisionId: head.headRevisionId,
      document: parseWorkspacePolicyDocument(workspaceId, head.revision.document),
    };
  } catch (error) {
    const isRecoveryRequired =
      (error instanceof StorageOperationRefusalError || error instanceof OperationError) &&
      error.code === 'recovery_required';
    if (!isRecoveryRequired || !options?.initializeIfEmpty) {
      throw error;
    }
    const file = await dependencies.files.readFile(`workspaces/${workspaceId}/workspace.jsonc`);
    const config = WorkspaceConfigSchema.parse(parse(file.content));
    if (config.workspace.policy?.mediation !== undefined) {
      throw new PendingRequestCommandError(
        'policy_upgrade_required',
        'Workspace Policy requires offline conversion from legacy workspace.jsonc before mutation.',
        409,
        { cause: error }
      );
    }
    await revisions.initialize(dependencies.dataRoot, 'policy', scope, {
      origin: 'shipped-defaults',
      sourceFormat: 'shipped-template-v1',
      sourceDigest: policyDigest(['openkit-policy-defaults-v1', 'workspace', workspaceId]),
      sourceReason: 'Initialize fresh Workspace Policy head with shipped empty defaults.',
    });
    const head = await revisions.readHead<PolicyDocumentV1>(
      dependencies.dataRoot,
      'policy',
      scope,
      CORE_CALLER
    );
    return {
      headRevisionId: head.headRevisionId,
      document: parseWorkspacePolicyDocument(workspaceId, head.revision.document),
    };
  }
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

/** Result of applying one approved Workspace resource Policy change. */
export interface AppliedResourcePolicyChange {
  readonly approvalRequestId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly savedRevision: string | null;
  readonly reloadStatus: Awaited<ReturnType<RuntimeConfigManager['reload']>>['status'];
}

/** Selects only this governed intent; other requests retain their existing command owners. */
export function isResourcePolicyRequest(record: PendingRequestRecord): boolean {
  return (
    record.kind === 'approval' &&
    record.serverId === null &&
    record.governedIntent?.operation === 'workspace.resource-access-change'
  );
}

/** Parses the non-secret deciding credential recorded on a Gate, failing closed when absent. */
export function parseDecidingActorFromGate(record: PendingRequestRecord): Actor {
  const decidingUserId = record.decidingActorId;
  const raw = record.decidingActorContext;
  if (!decidingUserId || !raw || typeof raw !== 'object') {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The deciding credential cannot be verified.',
      409
    );
  }
  const candidate = {
    userId: raw.userId,
    kind: raw.kind,
    ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
    ...(raw.tokenId !== undefined ? { tokenId: raw.tokenId } : {}),
    ...(raw.tokenScope !== undefined ? { tokenScope: raw.tokenScope } : {}),
    ...(raw.tokenWorkspaceIds !== undefined ? { tokenWorkspaceIds: raw.tokenWorkspaceIds } : {}),
    ...(raw.adminTokenId !== undefined ? { adminTokenId: raw.adminTokenId } : {}),
  };
  const parsed = ResourcePolicyActorSchema.safeParse(candidate);
  if (!parsed.success || parsed.data.userId !== decidingUserId) {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The deciding credential cannot be verified.',
      409
    );
  }
  return parsed.data as Actor;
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

function isAdministratorCredentialCurrent(dataRoot: string, actor: Actor): boolean {
  if (actor.kind !== 'session' || !actor.adminTokenId) return true;
  try {
    return requireCurrentDeploymentAdmin({ dataRoot }, actor).tokenId === actor.adminTokenId;
  } catch {
    return false;
  }
}

function isActiveWorkspaceMemberInSnapshot(
  dataRoot: string,
  workspaceId: string,
  userId: string
): boolean {
  const authority = resolveWorkspaceAuthoritySnapshot(dataRoot);
  if (!authority?.users[userId]?.active) return false;
  const workspaceFact = authority.workspaces[workspaceId];
  if (
    !workspaceFact ||
    workspaceFact.lifecycleState !== 'active' ||
    workspaceFact.generation === null
  )
    return false;
  const snapshot = resolveWorkspaceMembershipSnapshot(
    dataRoot,
    workspaceId,
    workspaceFact.generation
  );
  if (!snapshot) return false;
  const ownerActive = snapshot.members.some(
    (member) => member.user_id === workspaceFact.ownerUserId && member.status === 'active'
  );
  if (!ownerActive) return false;
  return snapshot.members.some((member) => member.user_id === userId && member.status === 'active');
}

/**
 * Validates that a single-Thread resource access request neither alters any existing Workspace
 * Policy group (compared by member set, order-insensitive, even if unused by this Thread) nor
 * introduces a new group ID that the requested Thread's statements do not reference.
 */
export function validateWorkspaceResourcePolicyGroups(
  current: PolicyDocumentV1,
  replacement: PolicyDocumentV1 | null | undefined
): void {
  const replacementGroups = replacement?.groups ?? [];
  if (replacementGroups.length === 0) return;
  const currentById = new Map(
    (current.groups ?? []).map((group) => [group.id, new Set(group.members)])
  );
  const referencedGroupIds = new Set<string>();
  for (const statement of replacement?.statements ?? []) {
    for (const subject of statement.scope.subjects) {
      if (subject.kind === 'group') referencedGroupIds.add(subject.id);
    }
  }
  for (const group of replacementGroups) {
    const existingMembers = currentById.get(group.id);
    if (existingMembers !== undefined) {
      const incomingMembers = new Set(group.members);
      const sameMembers =
        existingMembers.size === incomingMembers.size &&
        [...existingMembers].every((memberId) => incomingMembers.has(memberId));
      if (!sameMembers) {
        throw new PendingRequestCommandError(
          WORKSPACE_ACCESS_DENIED.code,
          'A Thread access request cannot modify the members of an existing Policy group.',
          403
        );
      }
      continue;
    }
    if (!referencedGroupIds.has(group.id)) {
      throw new PendingRequestCommandError(
        'invalid_request',
        'A Thread access request can add a new Policy group only when its statements reference that group.',
        400
      );
    }
  }
}

/**
 * Rechecks current Workspace Policy administration, requester responsibility, target Thread,
 * recipient active memberships, and configuration revision off Main.
 *
 * Refuses any record that is not a Workspace resource Policy request so a map lookup never
 * counts an unrelated request as approved.
 */
export async function checkResourcePolicyCommandIntentAsync(
  dependencies: ResourcePolicyRequestDependencies,
  record: PendingRequestRecord,
  actor: Actor | null
): Promise<void> {
  if (!isResourcePolicyRequest(record)) {
    throw new PendingRequestCommandError(
      'invalid_request',
      'The pending request is not a Workspace resource Policy request.',
      400
    );
  }
  if (!actor) {
    throw new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'The deciding credential is no longer current.',
      403
    );
  }

  const { dataRoot, manager } = dependencies;
  const { origin, change } = ResourcePolicyRequestIntentSchema.parse(record.governedIntent);
  const history = workspaceHistory(dataRoot, record.workspaceId, CORE_CALLER);

  const [targetAudience, raisingAudience, workerTurn, workerAdmission] = await Promise.all([
    getThreadAudience(history, change.resource.id),
    getThreadAudience(history, record.threadId),
    origin.kind === 'worker'
      ? getTurnMetadata(history, origin.lineage.turnId).catch(() => null)
      : Promise.resolve(null),
    origin.kind === 'worker'
      ? (dependencies.readWorkerAdmission
          ? dependencies.readWorkerAdmission(origin.lineage)
          : findSchedulerAdmissionForTurnOffMain(dataRoot, {
              workspaceId: origin.lineage.workspaceId,
              threadId: origin.lineage.threadId,
              turnId: origin.lineage.turnId,
            })
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (
    !targetAudience ||
    targetAudience.thread.visibility !== 'workspace' ||
    workspaceIdForOwner(targetAudience.thread.owner) !== record.workspaceId
  ) {
    throw new PendingRequestCommandError(
      WORKSPACE_ACCESS_DENIED.code,
      'The requested resource is unavailable.',
      403
    );
  }

  const recipientUserIds =
    change.replacement?.statements.flatMap((statement) => {
      if (statement.kind !== 'permission' || statement.effect !== 'allow') return [];
      const subject = workspacePolicyRecipient(statement);
      if (!subject || subject.kind === 'group') return [];
      return [subject.userId];
    }) ?? [];

  const policyAuthors = policyAuthorFacts({ runtimeConfig: manager }, record.workspaceId);
  const involvedUserIds = [
    ...new Set([
      actor.userId,
      record.responsibleUserId,
      ...(origin.kind === 'public' ? [origin.actor.userId] : []),
      ...recipientUserIds,
      ...(policyAuthors.extraUserIds ?? []),
    ]),
  ];
  const extraTokenIds = [
    ...new Set([
      ...(actor.tokenId ? [actor.tokenId] : []),
      ...(actor.adminTokenId ? [actor.adminTokenId] : []),
      ...(origin.kind === 'public' && origin.actor.tokenId ? [origin.actor.tokenId] : []),
      ...(origin.kind === 'public' && origin.actor.adminTokenId ? [origin.actor.adminTokenId] : []),
      ...(workerAdmission?.credentialRef?.kind === 'token'
        ? [workerAdmission.credentialRef.id]
        : []),
      ...(workerAdmission?.serverAdminTokenId ? [workerAdmission.serverAdminTokenId] : []),
    ]),
  ];
  const includeAdminTokensForUserIds = [
    ...new Set([
      actor.userId,
      record.responsibleUserId,
      ...(origin.kind === 'public' ? [origin.actor.userId] : []),
      ...(policyAuthors.includeAdminTokensForUserIds ?? []),
    ]),
  ];
  const authorityOwner = { dataRoot, runtimeConfig: manager };

  await withWorkerWorkspaceMembership(
    authorityOwner,
    {
      mode: 'workspace',
      workspaceId: record.workspaceId,
      actor,
      memberUserIds: involvedUserIds,
      extraUserIds: involvedUserIds,
      ...(extraTokenIds.length > 0 ? { extraTokenIds } : {}),
      includeAdminTokensForUserIds,
    },
    async () => {
      if (!isAdministratorCredentialCurrent(dataRoot, actor)) {
        throw new PendingRequestCommandError(
          WORKSPACE_ACCESS_DENIED.code,
          'The deciding credential is no longer current.',
          403
        );
      }
      if (
        !authorizeWorkspace({ dataRoot }, actor, record.workspaceId, {
          policyOperation: 'workspace.configure',
          mutating: true,
        })
      ) {
        throw new PendingRequestCommandError(
          WORKSPACE_ACCESS_DENIED.code,
          'Current Workspace Policy authority is required.',
          403
        );
      }

      const threadOwner = { dataRoot, runtimeConfig: manager };
      let requesterCurrent = false;
      if (raisingAudience) {
        if (origin.kind === 'public') {
          const originActor: Actor = {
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
          const verifyPublicOrigin = () =>
            isAdministratorCredentialCurrent(dataRoot, originActor) &&
            originActor.userId === record.responsibleUserId &&
            authorizeWorkspace({ dataRoot }, originActor, record.workspaceId, {
              policyOperation: 'workspace.read',
              mutating: false,
            }) !== null &&
            mayUseThread(
              threadOwner,
              {
                kind: 'public',
                actor: originActor,
              },
              record.workspaceId,
              raisingAudience,
              'workspace.write'
            );
          const samePresentedCredential =
            originActor.kind === actor.kind &&
            originActor.userId === actor.userId &&
            originActor.sessionId === actor.sessionId &&
            originActor.tokenId === actor.tokenId &&
            originActor.adminTokenId === actor.adminTokenId;
          requesterCurrent = samePresentedCredential
            ? verifyPublicOrigin()
            : await withWorkerWorkspaceMembership(
                authorityOwner,
                {
                  mode: 'workspace',
                  workspaceId: record.workspaceId,
                  actor: originActor,
                  memberUserIds: [
                    ...new Set([originActor.userId, ...(policyAuthors.extraUserIds ?? [])]),
                  ],
                  extraUserIds: [
                    ...new Set([originActor.userId, ...(policyAuthors.extraUserIds ?? [])]),
                  ],
                  ...(originActor.tokenId || originActor.adminTokenId
                    ? {
                        extraTokenIds: [
                          ...(originActor.tokenId ? [originActor.tokenId] : []),
                          ...(originActor.adminTokenId ? [originActor.adminTokenId] : []),
                        ],
                      }
                    : {}),
                  includeAdminTokensForUserIds: [
                    ...new Set([
                      originActor.userId,
                      ...(policyAuthors.includeAdminTokensForUserIds ?? []),
                    ]),
                  ],
                },
                verifyPublicOrigin
              );
        } else if (workerTurn) {
          const agentId = workerTurn.agentId ?? null;
          const launchId = record.launchId ?? null;
          requesterCurrent =
            workspaceIdForOwner(workerTurn.owner) === record.workspaceId &&
            workerTurn.threadId === record.threadId &&
            workerTurn.id === record.raisingTurnId &&
            agentId === record.agentId &&
            launchId === origin.lineage.launchId &&
            responsibleUserIdForActor(workerTurn.triggerActor) === record.responsibleUserId &&
            Boolean(agentId) &&
            Boolean(launchId) &&
            mayUseThread(
              threadOwner,
              {
                kind: 'worker',
                actor: workerTurn.triggerActor,
                lineage: origin.lineage,
                requestId: record.requestId,
                bindings: {},
              },
              record.workspaceId,
              raisingAudience,
              'workspace.write',
              agentId ? { agentId } : null
            ) &&
            manager.current().agentManifests.some((agent) => agent.id === agentId) &&
            currentWorkerLineageWorkspaceAuthority(
              { dataRoot },
              workerAdmission,
              workerTurn.triggerActor,
              'workspace.read',
              true
            ) !== null;
        }
      }

      if (!requesterCurrent) {
        throw new PendingRequestCommandError(
          WORKSPACE_ACCESS_DENIED.code,
          'Current Workspace Policy authority is required.',
          403
        );
      }

      if (change.replacement) parseWorkspacePolicyDocument(record.workspaceId, change.replacement);
      for (const statement of change.replacement?.statements ?? []) {
        // Active-member checks apply only to access-granting `allow` statements, never to
        // restrictions (`prohibit`), which must remain able to target departed or inactive people.
        if (statement.kind !== 'permission' || statement.effect !== 'allow') continue;
        const subject = workspacePolicyRecipient(statement);
        if (!subject || subject.kind === 'group') continue;
        if (
          !isActiveWorkspaceMemberInSnapshot(dataRoot, record.workspaceId, subject.userId) ||
          (subject.kind === 'agent' &&
            !manager.current().agentManifests.some((manifest) => manifest.id === subject.agentId))
        ) {
          throw new PendingRequestCommandError(
            WORKSPACE_ACCESS_DENIED.code,
            'A current allocation target is unavailable.',
            403
          );
        }
      }

      const head = await readWorkspacePolicyHeadForResourceRequest(
        dependencies,
        record.workspaceId
      );
      if (head.headRevisionId !== change.expectedRevision) {
        throw new PendingRequestCommandError(
          'config_revision_conflict',
          'Workspace configuration changed.',
          409
        );
      }
      validateWorkspaceResourcePolicyGroups(head.document, change.replacement);
    }
  );
}

/**
 * Applies one unused approved Workspace resource Policy intent under distinct current confirmation
 * via Gate's single at-most-once `runApprovedCommand` claim/finish lifecycle.
 */
export async function applyResourcePolicyRequest(
  dependencies: ResourcePolicyRequestDependencies,
  input: {
    readonly requestId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly actor: Actor;
    readonly confirmation: string;
    readonly recheckAdmission?: (() => Promise<void>) | undefined;
  }
): Promise<AppliedResourcePolicyChange> {
  if (input.confirmation !== 'APPLY WORKSPACE RESOURCE POLICY') {
    throw new PendingRequestCommandError(
      'resource_policy_confirmation_required',
      'An unused approval and distinct confirmation are required.',
      409
    );
  }
  const { dataRoot } = dependencies;
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  const prior = await getGate(dataRoot, target, input.requestId, {
    actorId: input.actor.userId,
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'resource-policy',
    },
  });
  if (!prior || prior.workspaceId !== input.workspaceId || prior.threadId !== input.threadId) {
    throw new PendingRequestCommandError(
      'pending_request_not_found',
      'Pending request not found.',
      404
    );
  }

  const history = workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER);
  const outcome = await runApprovedCommand(
    history,
    { requestId: input.requestId, operation: 'workspace.resource-access-change' },
    async (claimedRequest, effect) => {
      if (claimedRequest.threadId !== input.threadId) {
        throw new PendingRequestCommandError(
          'pending_request_not_found',
          'Pending request not found.',
          404
        );
      }
      const decidingActor = parseDecidingActorFromGate(claimedRequest);
      await checkResourcePolicyCommandIntentAsync(dependencies, claimedRequest, input.actor);
      await checkResourcePolicyCommandIntentAsync(dependencies, claimedRequest, decidingActor);
      await input.recheckAdmission?.();

      const { change } = ResourcePolicyRequestIntentSchema.parse(claimedRequest.governedIntent);
      const head = await readWorkspacePolicyHeadForResourceRequest(
        dependencies,
        claimedRequest.workspaceId
      );
      if (head.headRevisionId !== change.expectedRevision) {
        throw new PendingRequestCommandError(
          'config_revision_conflict',
          'Workspace configuration changed.',
          409
        );
      }
      const current = head.document;
      validateWorkspaceResourcePolicyGroups(current, change.replacement);
      const statements = current.statements.filter(
        (statement) =>
          !statement.scope.resources.some(
            (resource) =>
              resource.kind === 'container' &&
              resource.container.kind === 'thread' &&
              resource.container.id === change.resource.id
          )
      );
      const authoredAt = new Date().toISOString();
      for (const statement of change.replacement?.statements ?? []) {
        statements.push({
          ...statement,
          author: { kind: 'human', id: input.actor.userId },
          authority: { kind: 'human', userId: input.actor.userId },
          authoredAt,
        });
      }
      const mergedGroups = new Map((current.groups ?? []).map((group) => [group.id, group]));
      for (const group of change.replacement?.groups ?? []) {
        if (!mergedGroups.has(group.id)) {
          mergedGroups.set(group.id, group);
        }
      }
      const nextGroups = [...mergedGroups.values()];
      const document = parseWorkspacePolicyDocument(claimedRequest.workspaceId, {
        schemaVersion: 1,
        ...(nextGroups.length > 0 ? { groups: nextGroups } : {}),
        statements,
      });

      const revisions = resolveResourceRevisionService(dependencies.revisions);
      const published = await effect(async () => {
        return await revisions.publish(
          dataRoot,
          'policy',
          { kind: 'workspace', workspaceId: claimedRequest.workspaceId },
          {
            requestId: input.requestId,
            expectedHeadRevisionId: change.expectedRevision,
            proposed: document,
            rationale: `Apply approved Workspace resource access change for ${change.resource.family}:${change.resource.id}.`,
            proposer: { kind: 'human', id: input.actor.userId },
            actor: toStoragePolicyActor(input.actor),
            decidingActor: toStoragePolicyActor(decidingActor),
            serverMode: dependencies.mode === 'server' || input.actor.kind !== 'local',
            approvalRequestId: input.requestId,
            humanConfirmation: input.confirmation,
            threadId: input.threadId,
          },
          CORE_CALLER
        );
      });
      return {
        savedRevision: published.revisionId,
        reloadStatus: 'applied' as const,
      };
    }
  );

  return {
    approvalRequestId: input.requestId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    savedRevision: outcome.savedRevision,
    reloadStatus: outcome.reloadStatus,
  };
}
