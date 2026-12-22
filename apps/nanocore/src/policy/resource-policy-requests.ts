import { WorkspaceResourcePolicyChangeSchema as ResourcePolicyChangeSchema } from '@openkit/app-api-schemas';
import { verifyObjectFactGate, workspaceIdForOwner } from '@openkit/protocol';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { isThreadIdVisible } from '../auth/thread-visibility.js';

export { WorkspaceResourcePolicyChangeSchema as ResourcePolicyChangeSchema } from '@openkit/app-api-schemas';

import {
  parseWorkspacePolicyDocument,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
  workspacePolicyRecipient,
} from '@openkit/config-schema';
import {
  AccessTokenIdSchema,
  AuthenticationSessionIdSchema,
  LaunchIdSchema,
  responsibleUserIdForActor,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  currentWorkerLineageWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { FsStore } from '../lib/store.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import {
  raiseRecordedPendingRequest,
  requireUsableRecord,
} from '../runtime/pending-request-flow.js';
import {
  type PendingRequestRecord,
  preflightPendingRequest,
  type RaisePendingRequestInput,
} from '../runtime/pending-requests.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';
import { EMPTY_POLICY_DOCUMENT } from './statements.js';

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

/** Reuses the current configuration and Pending Request owners, without a grant store or runner. */
export interface ResourcePolicyRequestDependencies {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly workspaceDb: Pick<WorkspaceDb, 'sqlite'>;
  readonly manager: RuntimeConfigManager;
  readonly files: RuntimeConfigFileService;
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
  dependencies: Pick<ResourcePolicyRequestDependencies, 'store' | 'workspaceDb'>,
  input: Omit<RaisePendingRequestInput, 'kind' | 'approval' | 'governedIntent' | 'call'>,
  change: z.input<typeof ResourcePolicyChangeSchema>,
  origin: z.input<typeof ResourcePolicyRequestOriginSchema>
): Promise<PendingRequestRecord> {
  const raisedInput: RaisePendingRequestInput = {
    ...input,
    kind: 'approval',
    governedIntent: ResourcePolicyRequestIntentSchema.parse({
      operation: 'workspace.resource-access-change',
      change,
      origin,
    }),
    approval: {
      kind: 'permission',
      title: 'Workspace resource access change',
      description:
        'Review the captured family, resource, target rights and configuration revision. Approval alone changes no assignment.',
    },
  };
  const prior = preflightPendingRequest(dependencies.workspaceDb.sqlite, raisedInput);
  if (prior) {
    // Existing partial lineage is inspect-only; retry must not reconstruct its missing counterpart.
    return requireUsableRecord(
      dependencies.store,
      dependencies.workspaceDb.sqlite,
      prior.requestId,
      prior.workspaceId,
      prior.threadId
    );
  }
  const record = await raiseRecordedPendingRequest(
    dependencies.store,
    dependencies.workspaceDb.sqlite,
    raisedInput
  );
  return record;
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
      'workspace_access_denied',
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
      'workspace_access_denied',
      'Current Workspace Policy authority is required.',
      403
    );
  }
  const { change } = ResourcePolicyRequestIntentSchema.parse(record.governedIntent);
  let thread: ReturnType<FsStore['getThread']>;
  try {
    thread = dependencies.store.getThread(record.workspaceId, change.resource.id);
  } catch (cause) {
    throw new PendingRequestCommandError(
      'workspace_access_denied',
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
      'workspace_access_denied',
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
        'workspace_access_denied',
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

/** Applies one unused approved intent under distinct current confirmation through the sole CAS writer. */
export async function applyResourcePolicyRequest(
  dependencies: ResourcePolicyRequestDependencies,
  input: {
    readonly requestId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly actor: Actor;
    readonly confirmation: string;
  }
) {
  let record = requireUsableRecord(
    dependencies.store,
    dependencies.workspaceDb.sqlite,
    input.requestId,
    input.workspaceId,
    input.threadId
  );
  if (
    !isResourcePolicyRequest(record) ||
    input.confirmation !== 'APPLY WORKSPACE RESOURCE POLICY' ||
    record.state !== 'resolved' ||
    record.resolution !== 'granted' ||
    record.claim !== 'unclaimed' ||
    !record.decidingActorContext
  ) {
    throw new PendingRequestCommandError(
      'resource_policy_confirmation_required',
      'An unused approval and distinct confirmation are required.',
      409
    );
  }
  const policySubjects =
    ResourcePolicyRequestIntentSchema.parse(
      record.governedIntent
    ).change.replacement?.statements.flatMap((statement) => {
      const subject = workspacePolicyRecipient(statement);
      return subject ? [subject.userId] : [];
    }) ?? [];
  const membership = {
    mode: 'workspace',
    workspaceId: record.workspaceId,
    memberUserIds: [
      ...new Set([
        input.actor.userId,
        record.responsibleUserId,
        record.decidingActorContext.userId,
        ...policySubjects,
      ]),
    ],
  } as const;
  const checkCurrentPolicyAuthority = () => {
    checkResourcePolicyCommandIntent(dependencies, record, input.actor);
    checkResourcePolicyCommandIntent(dependencies, record, record.decidingActorContext);
  };
  await withWorkerWorkspaceMembership(dependencies.coreDb, membership, checkCurrentPolicyAuthority);
  // r17 (Policy): fail-closed Policy decision gate before authoring Workspace policy changes.
  verifyObjectFactGate({
    ownerModule: 'Policy',
    object: 'Policy',
    originalKey: `${record.workspaceId}:${record.requestId}`,
    versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
    liveAuthority: true,
  });
  const { change } = ResourcePolicyRequestIntentSchema.parse(record.governedIntent);
  const id = `workspaces/${record.workspaceId}/workspace.jsonc`;
  const file = dependencies.files.readFile(id);
  const config = WorkspaceConfigSchema.parse(parse(file.content));
  const current = parseWorkspacePolicyDocument(
    record.workspaceId,
    config.workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT
  );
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
  for (const statement of change.replacement?.statements ?? [])
    statements.push({
      ...statement,
      author: { kind: 'human', id: input.actor.userId },
      authority: { kind: 'human', userId: input.actor.userId },
      authoredAt,
    });
  const document = parseWorkspacePolicyDocument(record.workspaceId, {
    schemaVersion: 1,
    statements,
  });
  let content = applyEdits(
    file.content,
    modify(file.content, ['workspace', 'policy', 'mediation'], document, {})
  );
  const requiredFeatures = [
    ...new Set([...(config.requiredFeatures ?? []), WORKSPACE_RESOURCE_POLICY_FEATURE]),
  ];
  content = applyEdits(content, modify(content, ['requiredFeatures'], requiredFeatures, {}));
  WorkspaceConfigSchema.parse(parse(content));
  const claimed = await dependencies.store.applyPendingRequestCommand(input.workspaceId, {
    action: 'claim-command',
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    requestId: record.requestId,
    expected: [{ requestId: record.requestId, sourceHash: commandInputHash(record) }],
    now: new Date().toISOString(),
  });
  if (claimed.applied !== 'claimed' || !claimed.requestIds.includes(record.requestId))
    throw new PendingRequestCommandError(
      'request_not_pending',
      'This approved change is no longer unused.',
      409
    );
  record = requireUsableRecord(
    dependencies.store,
    dependencies.workspaceDb.sqlite,
    record.requestId,
    input.workspaceId,
    input.threadId
  );
  if (record.claim !== 'claimed' || record.disposition !== null)
    throw new PendingRequestCommandError(
      'recovery_required',
      'The claimed Policy intent is already settled; execution will not repeat.',
      409
    );
  let effectAttempted = false;
  let result: {
    saved: Awaited<ReturnType<ResourcePolicyRequestDependencies['files']['updateFile']>>;
    reload: Awaited<ReturnType<ResourcePolicyRequestDependencies['manager']['reload']>>;
  };

  try {
    await withWorkerWorkspaceMembership(
      dependencies.coreDb,
      membership,
      checkCurrentPolicyAuthority
    );
    effectAttempted = true;
    const saved = await dependencies.files.updateFile({
      id,
      kind: 'workspace',
      content,
      expectedRevision: change.expectedRevision,
    });
    const reload = await dependencies.manager.reload({ dryRun: false, mode: 'safe' });
    result = { saved, reload };
  } catch (error) {
    // Saved configuration and loaded state remain separate effect domains.
    const current = requireUsableRecord(
      dependencies.store,
      dependencies.workspaceDb.sqlite,
      record.requestId,
      input.workspaceId,
      input.threadId
    );
    const failed = await dependencies.store.applyPendingRequestCommand(input.workspaceId, {
      action: 'finish',
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      requestId: record.requestId,
      expected: [{ requestId: record.requestId, sourceHash: commandInputHash(current) }],
      disposition: effectAttempted ? 'outcome-unknown' : 'execution-error',
      reason: effectAttempted
        ? 'Inspect saved and effective Workspace configuration before retry.'
        : 'Current authority refused the change before effect submission.',
      heldResult: null,
      now: new Date().toISOString(),
    });
    const failedRecord = requireUsableRecord(
      dependencies.store,
      dependencies.workspaceDb.sqlite,
      record.requestId,
      input.workspaceId,
      input.threadId
    );
    if (
      failed.applied === 'lost' ||
      !failed.requestIds.includes(record.requestId) ||
      failedRecord.claim !== 'finished'
    )
      throw new PendingRequestCommandError(
        'recovery_required',
        'The execution disposition requires inspection.',
        409,
        { cause: error }
      );
    throw error;
  }
  const currentRecord = requireUsableRecord(
    dependencies.store,
    dependencies.workspaceDb.sqlite,
    record.requestId,
    input.workspaceId,
    input.threadId
  );
  const settled = await dependencies.store.applyPendingRequestCommand(input.workspaceId, {
    action: 'finish',
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    requestId: record.requestId,
    expected: [{ requestId: record.requestId, sourceHash: commandInputHash(currentRecord) }],
    disposition: 'approved-executed',
    reason: null,
    heldResult: z.json().parse(result),
    now: new Date().toISOString(),
  });
  if (settled.applied === 'lost' || !settled.requestIds.includes(record.requestId))
    throw new PendingRequestCommandError(
      'recovery_required',
      'The Policy execution disposition requires inspection.',
      409
    );
  requireUsableRecord(
    dependencies.store,
    dependencies.workspaceDb.sqlite,
    record.requestId,
    input.workspaceId,
    input.threadId
  );
  return result;
}
