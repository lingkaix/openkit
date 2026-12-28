import { isDeepStrictEqual } from 'node:util';
import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigScopeKind,
} from '@openkit/config-schema';
import {
  type ActorRef,
  allocateEntityId,
  PolicyDigestV1Schema,
  RequestIdSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from '../auth/audit-attribution.js';
import { permitsNativeEntryInTx, txAuthorityReader } from '../auth/identity-tx.js';
import {
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import { readActiveMemberRevision, type StorageCaller } from '../storage/storage-caller.js';
import {
  type AuthorityFactReader,
  evaluateWithClientAuthority,
  readAccessTokenActor,
  readClientAuthorityInputs,
  readProductAuthInput,
  resolveSessionAdminToken,
} from './authority-evaluator.js';
import { readActiveCompiledPolicyInTx } from './policy-revision-kind.js';
import {
  recordProductPermissionDecisionInTx,
  type StoragePolicyActor,
  toRuntimeActor,
} from './policy-storage.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
} from './workspace-access.js';

/** The operation owner supplies these from public admission, not from the submitted document. */
export interface ConfigPublicationAuthorityInput {
  readonly actor: StoragePolicyActor;
  readonly actorRef: ActorRef;
  readonly caller: StorageCaller;
  readonly serverMode: boolean;
  readonly operation: 'config.apply' | 'config.bundle-apply';
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly key: ConfigEntityKey | null;
  readonly requestId: string;
}

/** Resolved by the configuration owner against one pre-state, including the typed rollback body. */
export interface ConfigPublicationMember {
  readonly key: ConfigEntityKey;
  readonly action: 'create' | 'replace' | 'remove' | 'rollback';
  readonly expectedRevisionId: string | null;
  readonly documentDigest: string | null;
  readonly widening: boolean;
  readonly removesChannelRefusal: boolean;
  readonly rollbackSourceRevisionId: string | null;
  readonly targetGeneration: string;
  readonly inputHash: string;
  readonly dependenciesDigest: string;
}

export interface ConfigPublicationGrant {
  check(member: ConfigPublicationMember): void;
  record(
    ctx: StorageWriteContext,
    member: ConfigPublicationMember
  ): {
    readonly decisionId: string;
    readonly auditEventId: string;
  };
  beforeCommit(): void;
}

function refuse(check: string): never {
  throw new StorageOperationRefusalError('forbidden', {
    owner: 'Policy',
    check,
    stage: 'authorize',
  });
}

/** Replay authorizes the original operation and target without treating today's head as its base. */
function currentAuthority(ctx: StorageReadContext, input: ConfigPublicationAuthorityInput) {
  const { scopeKind, ownerId, key, actorRef, caller, operation } = input;
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  const workspaceId = scopeKind === 'workspace' ? ownerId : null;
  const actor = toRuntimeActor(input.actor);
  if (
    !core ||
    caller.kind !== 'user' ||
    caller.userId !== actor.userId ||
    !RequestIdSchema.safeParse(input.requestId).success ||
    (operation === 'config.apply' ? !key : operation !== 'config.bundle-apply' || key !== null) ||
    (key &&
      (!ConfigEntityKeySchema.safeParse(key).success ||
        key.ownerId !== ownerId ||
        key.scopeKind !== scopeKind)) ||
    (scopeKind === 'server'
      ? ctx.scope !== 'core' || ctx.dbKey !== 'core' || ownerId !== 'server'
      : ctx.scope !== scopeKind || ctx.dbKey !== `${scopeKind}:${ownerId}`) ||
    (scopeKind === 'user' && ownerId !== actor.userId)
  )
    refuse('config-publication-target');

  const generation = readRevisionGenerationContextInTx(core, workspaceId ? [workspaceId] : []);
  const workspace = generation.workspaces[0];
  if (
    workspaceId &&
    (!workspace ||
      workspace.activeDbGeneration !== ctx.generation ||
      !core.get(
        "SELECT 1 FROM workspace_registry WHERE workspace_id = ? AND status = 'active' AND lifecycle_state = 'active'",
        workspaceId
      ) ||
      !ctx.tx.get('SELECT 1 FROM control_workspaces WHERE id = ?', workspaceId))
  ) {
    refuse('config-publication-workspace');
  }
  const reader: AuthorityFactReader = {
    ...txAuthorityReader(core),
    readWorkspaceTarget(id, userId) {
      if (!workspace || id !== workspaceId) refuse('config-publication-membership');
      const member =
        reader.isUserActive(userId) &&
        readActiveMemberRevision(ctx.tx, id, userId) !== null &&
        readActiveMemberRevision(ctx.tx, id, workspace.ownerUserId) !== null;
      return {
        kind: 'workspace',
        workspaceId: id,
        active: true,
        membership: !member ? null : workspace.ownerUserId === userId ? 'owner' : 'member',
      };
    },
  };
  const now = new Date();
  if (
    typeof input.serverMode !== 'boolean' ||
    (actor.kind !== 'session' &&
      (actor.adminTokenId !== undefined || actor.sessionId !== undefined)) ||
    (actor.kind !== 'token' &&
      (actor.tokenId !== undefined ||
        actor.tokenScope !== undefined ||
        actor.tokenWorkspaceIds !== undefined)) ||
    (actor.kind === 'local' &&
      (input.serverMode || reader.readUserKind(actor.userId) !== 'local')) ||
    (actor.kind === 'session' &&
      (!actor.sessionId ||
        (actor.adminTokenId ?? null) !== resolveSessionAdminToken(reader, actor.userId, now)))
  )
    refuse('config-publication-credential');
  const server = readActiveCompiledPolicyInTx(core, { kind: 'server' });
  const serverPolicy = { document: server.revision.document, now: now.getTime() };
  const apiTarget = { kind: 'server' } as const;
  const api = readProductAuthInput(reader, actor, apiTarget, 'api.call', true, now);
  if (
    !api.facts.activeUser ||
    !api.facts.credential.current ||
    api.facts.administrator !== caller.isDeploymentAdministrator ||
    (scopeKind === 'server' && !api.facts.administrator) ||
    !isDeepStrictEqual(
      actorRef,
      actor.kind === 'token'
        ? readAccessTokenActor(reader, actor)
        : { kind: 'user', id: actor.userId }
    ) ||
    !permitsNativeEntryInTx(core, actor, operation, key ? { key } : { scopeKind })
  )
    refuse('config-publication-caller');
  const entry = evaluateWithClientAuthority(
    api,
    readClientAuthorityInputs(reader, actor, apiTarget, 'api.call', true, now),
    { serverPolicy }
  );
  if (entry.effect !== 'allow') refuse('config-publication-entry');
  const target = workspaceId
    ? { kind: 'workspace' as const, workspaceId }
    : scopeKind === 'user'
      ? { kind: 'user' as const, userId: ownerId }
      : apiTarget;
  const action = workspaceId ? 'workspace.configure' : 'api.call';
  const kernel =
    scopeKind === 'server'
      ? entry
      : evaluateWithClientAuthority(
          readProductAuthInput(reader, actor, target, action, true, now),
          readClientAuthorityInputs(reader, actor, target, action, true, now),
          { serverPolicy }
        );
  if (kernel.effect !== 'allow') refuse('config-publication-authority');
  const evaluatedRules = buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel));
  return {
    workspaceId,
    action,
    kernel,
    evaluatedRules,
    head: server.headRevisionId,
    generation: generation.generationDigest,
    authentication: auditAuthenticationFromActor(actor),
  };
}

/** Every check precedes the first member write. The final check re-reads authority, not the edited configuration. */
export function authorizeConfigPublicationInTx(
  ctx: StorageReadContext,
  input: ConfigPublicationAuthorityInput
): ConfigPublicationGrant {
  const authority = currentAuthority(ctx, input);
  const checked = new Map<string, string>();
  const { actorRef, operation, requestId, scopeKind } = input;
  let writing = false;
  let commandHash: string | undefined;
  return {
    check(member) {
      const { key, action, expectedRevisionId, rollbackSourceRevisionId, documentDigest } = member;
      const id = policyDigest(key);
      if (
        writing ||
        checked.has(id) ||
        !ConfigEntityKeySchema.safeParse(key).success ||
        key.scopeKind !== scopeKind ||
        key.ownerId !== input.ownerId ||
        (input.key && !isDeepStrictEqual(input.key, key)) ||
        member.targetGeneration !== authority.generation ||
        !PolicyDigestV1Schema.safeParse(member.dependenciesDigest).success ||
        !PolicyDigestV1Schema.safeParse(member.inputHash).success ||
        (commandHash !== undefined && commandHash !== member.inputHash) ||
        (action === 'remove') !== (documentDigest === null) ||
        (documentDigest !== null && !PolicyDigestV1Schema.safeParse(documentDigest).success) ||
        (action === 'create') !== (expectedRevisionId === null) ||
        (action === 'rollback') !== (rollbackSourceRevisionId !== null) ||
        (member.removesChannelRefusal && key.kind !== 'workspace.settings')
      )
        refuse('config-publication-member');
      commandHash = member.inputHash;
      checked.set(id, policyDigest(member));
    },
    record(write, member) {
      const id = policyDigest(member.key);
      if (
        write.readTx !== ctx.tx ||
        write.dbKey !== ctx.dbKey ||
        checked.get(id) !== policyDigest(member)
      ) {
        refuse('config-publication-unchecked');
      }
      writing = true;
      checked.delete(id);
      const decisionId = allocateEntityId('pd');
      const auditEventId = allocateEntityId('aud');
      const now = new Date();
      const { workspaceId, kernel, evaluatedRules, authentication } = authority;
      const { key, action } = member;
      const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: actorRef });
      appendAuditEvent(
        write.tx,
        prepareAuditEvent({
          auditEventId,
          permissionDecisionId: decisionId,
          workspaceId,
          requestId,
          actor: actorRef,
          authentication,
          ...(delegatedBy ? { delegatedBy } : {}),
          category: 'approval',
          action: operation,
          severity: 'info',
          outcome: 'succeeded',
          now,
          resource: `${key.scopeKind}:${key.ownerId}:${key.kind}:${key.instanceId}`,
          summary: `Configuration ${action}: ${key.kind}.`,
        })
      );
      recordProductPermissionDecisionInTx(write.tx, {
        ownerScope: scopeKind,
        workspaceId,
        decision: {
          decisionId,
          auditEventId,
          auditActor: actorRef,
          now: now.toISOString(),
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: authority.head,
          action: authority.action,
          result: kernel.effect,
          reasonCode: kernel.reasons[0]?.code ?? 'granted',
          enforcementPoint: `${operation}@decide`,
          ...(evaluatedRules ? { evaluatedRules } : {}),
          subjectSummary: {
            actor: actorRef,
            responsibleHumanId: input.actor.userId,
            authentication,
            adminTokenId: input.actor.adminTokenId ?? null,
          },
          resourceSummary: {
            key,
            action,
            expectedRevisionId: member.expectedRevisionId,
            documentDigest: member.documentDigest,
            widening: member.widening,
            removesChannelRefusal: member.removesChannelRefusal,
            rollbackSourceRevisionId: member.rollbackSourceRevisionId,
          },
          contextSummary: {
            operation,
            requestId,
            targetGeneration: authority.generation,
            inputHash: member.inputHash,
            dependenciesDigest: member.dependenciesDigest,
          },
        },
      });
      return { decisionId, auditEventId };
    },
    beforeCommit() {
      if (checked.size || !isDeepStrictEqual(authority, currentAuthority(ctx, input)))
        refuse('config-publication-changed');
    },
  };
}
