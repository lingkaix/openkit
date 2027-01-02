import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  BootV1Schema,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigScopeKind,
  expandRestrictedOperations,
  type ServerRuntimeConfigV1,
} from '@openkit/config-schema';
import {
  type ActorRef,
  type AuditEvent,
  allocateEntityId,
  PolicyDigestV1Schema,
  type PolicyDocumentV1,
  type PolicyEvaluatedRulesV1,
  type PolicyEvaluatedRuleV1,
  RequestIdSchema,
  WorkerMaintenanceAgentOperationsSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from '../auth/audit-attribution.js';
import { countUsersInTx, readBootstrapSettingInTx } from '../auth/bootstrap-ensure-native.js';
import { permitsNativeEntryInTx, txAuthorityReader } from '../auth/identity-tx.js';
import { verifyLockedHostOperatorDataRootLock } from '../bootstrap/lock.js';
import {
  bootConfigPath,
  classifyDataRootConfigAuthority,
  parseStrictBootJsonc,
} from '../config/boot-config.js';
import {
  serverRuntimeKindDescriptor,
  subscriptionKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  hasConfigTables,
  listConfigRequestEvidenceInTx,
  readConfigHeadInTx,
  readConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import {
  authorizeWorkspaceCaller,
  readActiveMemberRevision,
  type StorageCaller,
} from '../storage/storage-caller.js';
import {
  type AuthorityFactReader,
  evaluateWithClientAuthority,
  isServerPolicyAuthorEligible,
  readAccessTokenActor,
  readClientAuthorityInputs,
  readProductAuthInput,
  resolveSessionAdminToken,
} from './authority-evaluator.js';
import { compiledPolicyDigest } from './compiled-policy.js';
import {
  type ResolvedConfigScopeAuthority,
  resolveConfigScopeAuthority,
  type SupplyPublicationOperation,
} from './config-scope-authority.js';
import { statementAuthorApplies } from './default-policy.js';
import { readActiveCompiledPolicyInTx } from './policy-revision-kind.js';
import {
  recordProductPermissionDecisionInTx,
  type StoragePolicyActor,
  toRuntimeActor,
} from './policy-storage.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
  evaluatePolicyKernel,
} from './workspace-access.js';

const WORKER_MAINTENANCE_APPLY_ACTION = 'worker-environment.maintenance-apply';
export type OperationsAgentOperation =
  (typeof WorkerMaintenanceAgentOperationsSchema.element.options)[number];
type MaintenanceOperation = OperationsAgentOperation | typeof WORKER_MAINTENANCE_APPLY_ACTION;
export type RequestedWorkerMaintenancePermission = {
  statementId: string;
  statementDigest: string;
  responsibleUserId?: string;
};
type MaintenanceDenial = 'no_permission' | 'permission_expired' | 'permission_author_inactive';
type MaintenancePermission = {
  effect: 'allow';
  reason: string;
  responsibleUserId: string;
  statementId: string;
  statementDigest: string;
  policyRevision: string;
};
export type WorkerMaintenanceDecision =
  | MaintenancePermission
  | {
      effect: 'deny';
      reason: MaintenanceDenial;
      policyRevision: string;
      evaluatedRules?: PolicyEvaluatedRulesV1;
    };
export type MaintenanceDecision = (
  | MaintenancePermission
  | {
      effect: 'deny';
      reason:
        | MaintenanceDenial
        | 'operation_not_granted'
        | 'prohibited'
        | 'policy_changed'
        | 'policy_unreadable';
      policyRevision: string;
    }
) & { evaluatedRules: PolicyEvaluatedRulesV1 | undefined };

export function operationsAgentKernelAction(operation: OperationsAgentOperation): string {
  return `worker-environment.maintenance.agent.${operation}`;
}

function maintenanceRefusingRules(
  document: PolicyDocumentV1,
  decision: ReturnType<typeof evaluatePolicyKernel>,
  matched: PolicyEvaluatedRuleV1
) {
  const rules = evaluatedRulesOfKernelDecision(decision);
  if (!rules?.some((entry) => entry.role === 'decided')) return undefined;
  const entries = [matched];
  for (const rule of rules) {
    const original = document.statements.find((statement) => statement.id === rule.statementId);
    if (rule.document !== 'server' || !original) return undefined;
    entries.push({ ...rule, digest: effectivePolicyStatementDigest(original, document) });
  }
  return buildEvaluatedRulesOrUndefined(entries);
}

function maintenanceAgentResource(agentId: string) {
  return {
    kind: 'container',
    container: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
  } as const;
}

function maintenanceRestrictions(
  document: PolicyDocumentV1,
  resource: ReturnType<typeof maintenanceAgentResource>,
  action: string,
  knowledge: 'knowledge.read' | 'knowledge.write' | null
) {
  return document.statements.flatMap((entry) => {
    if (entry.kind !== 'permission' || entry.state !== 'active' || entry.effect !== 'prohibit')
      return [];
    if (entry.lifetime.anchor.kind === 'quarantine')
      return [{ ...entry, scope: { ...entry.scope, actions: [action] } }];
    if (
      !entry.scope.resources.some(
        (item) =>
          item.kind === 'container' &&
          item.container.owner.kind === 'server' &&
          ((item.container.kind === 'agent' && item.container.id === resource.container.id) ||
            (item.container.kind === 'server' && item.container.id === 'server') ||
            (knowledge && item.container.kind === 'knowledge'))
      )
    )
      return [];
    if (
      !expandRestrictedOperations(entry.scope.actions).some(
        (name) =>
          name === action ||
          name === WORKER_MAINTENANCE_APPLY_ACTION ||
          name === 'api.call' ||
          name === knowledge ||
          (knowledge === 'knowledge.write' && name === 'knowledge.propose')
      )
    )
      return [];
    return [{ ...entry, scope: { ...entry.scope, actions: [action], resources: [resource] } }];
  });
}

/** One current statement must authorize every operation in the request. */
export function evaluateMaintenance(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean,
  operations: readonly [MaintenanceOperation, ...MaintenanceOperation[]],
  requested?: RequestedWorkerMaintenancePermission
): MaintenanceDecision {
  const policyRevision = compiledPolicyDigest(document);
  const resource = maintenanceAgentResource(agentId);
  type Refusal = Extract<MaintenanceDecision, { effect: 'deny' }>;
  let refusal: Refusal = {
    effect: 'deny',
    reason: 'no_permission',
    policyRevision,
    evaluatedRules: buildEvaluatedRulesOrUndefined([]),
  };
  grants: for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.effect !== 'allow' ||
      statement.grant.kind !== 'worker-environment-maintenance' ||
      statement.author.kind !== 'human' ||
      statement.authority.kind !== 'human' ||
      statement.author.id !== statement.authority.userId ||
      statement.lifetime.anchor.owner.kind !== 'server' ||
      statement.lifetime.anchor.kind !== 'agent' ||
      statement.lifetime.anchor.id !== agentId
    )
      continue;
    const userId = statement.author.id;
    const [subject] = statement.scope.subjects;
    if (statement.scope.subjects.length !== 1 || subject?.kind !== 'human' || subject.id !== userId)
      continue;
    const digest = effectivePolicyStatementDigest(statement, document);
    if (
      requested &&
      (requested.statementId !== statement.id ||
        requested.statementDigest !== digest ||
        (requested.responsibleUserId !== undefined && requested.responsibleUserId !== userId))
    )
      continue;

    const matched = {
      document: 'server',
      statementId: statement.id,
      digest,
      role: 'matched',
    } as const;
    function deny(
      reason: Refusal['reason'],
      restriction?: ReturnType<typeof evaluatePolicyKernel>
    ) {
      if (refusal.reason === 'no_permission' || reason === 'prohibited') {
        refusal = {
          effect: 'deny',
          reason,
          policyRevision,
          evaluatedRules: restriction
            ? maintenanceRefusingRules(document, restriction, matched)
            : buildEvaluatedRulesOrUndefined([matched]),
        };
      }
    }
    if (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= now) {
      deny('permission_expired');
      continue;
    }
    if (!statementAuthorApplies(statement, authorCurrent)) {
      deny('permission_author_inactive');
      continue;
    }
    const facts = {
      userId,
      activeUser: true,
      administrator: true,
      credential: { kind: 'retained-author', current: true, readOnly: false, workspaceBound: true },
    } as const;
    const manual = evaluatePolicyKernel({
      facts,
      operation: 'api.call',
      target: { kind: 'server' },
      mutating: true,
      serverPolicy: { document, now },
    });
    if (manual.effect !== 'allow') {
      deny('prohibited', manual);
      continue;
    }
    const granted = statement.grant.agentOperations;
    if (
      operations[0] !== WORKER_MAINTENANCE_APPLY_ACTION &&
      (!granted || !WorkerMaintenanceAgentOperationsSchema.safeParse(granted).success)
    ) {
      deny('no_permission');
      continue;
    }
    let reason = 'granted';
    for (const operation of operations) {
      const action =
        operation === WORKER_MAINTENANCE_APPLY_ACTION
          ? WORKER_MAINTENANCE_APPLY_ACTION
          : operationsAgentKernelAction(operation);
      const knowledge =
        operation === 'server-knowledge'
          ? 'knowledge.read'
          : operation === 'propose-server-knowledge-finding'
            ? 'knowledge.write'
            : null;
      if (knowledge) {
        const surface = evaluatePolicyKernel({
          facts,
          operation: knowledge,
          target: { kind: 'server', family: 'knowledge' },
          mutating: knowledge === 'knowledge.write',
          serverPolicy: { document, now },
        });
        if (surface.effect !== 'allow') {
          deny('prohibited', surface);
          continue grants;
        }
      }
      const principal =
        operation === WORKER_MAINTENANCE_APPLY_ACTION
          ? subject
          : ({ kind: 'agent', id: ADMINISTRATION_AGENT_ID } as const);
      const decision = evaluatePolicyKernel({
        operation: action,
        subject: {
          principal,
          process: null,
          ...(operation === WORKER_MAINTENANCE_APPLY_ACTION ? {} : { responsibleHumanId: userId }),
        },
        resource,
        domain: {
          id: statement.id,
          scope:
            operation === WORKER_MAINTENANCE_APPLY_ACTION
              ? { ...statement.scope, subjects: [subject] }
              : {
                  subjects: [principal],
                  actions: (granted ?? []).map(operationsAgentKernelAction),
                  resources: [resource],
                },
        },
        policy: {
          document: {
            ...document,
            statements: maintenanceRestrictions(document, resource, action, knowledge),
          },
          documentScope: 'server',
          now,
          authorCurrent,
          anchorCurrent: () => true,
        },
      });
      if (decision.effect !== 'allow') {
        if (decision.trace.matchedProhibitions.length) deny('prohibited', decision);
        else
          deny(
            operation === WORKER_MAINTENANCE_APPLY_ACTION
              ? 'no_permission'
              : 'operation_not_granted'
          );
        continue grants;
      }
      reason = decision.reasons[0]?.code ?? 'granted';
    }
    return {
      effect: 'allow',
      reason,
      responsibleUserId: userId,
      statementId: statement.id,
      statementDigest: digest,
      policyRevision,
      evaluatedRules: buildEvaluatedRulesOrUndefined([{ ...matched, role: 'decided' }]),
    };
  }
  return refusal;
}

export function selectionMaintenanceDecision(
  decision: MaintenanceDecision
): WorkerMaintenanceDecision {
  const { evaluatedRules, ...result } = decision;
  if (result.effect === 'allow') return result;
  const { reason, policyRevision } = result;
  return {
    effect: 'deny',
    reason:
      reason === 'permission_expired' || reason === 'permission_author_inactive'
        ? reason
        : 'no_permission',
    policyRevision,
    ...(evaluatedRules ? { evaluatedRules } : {}),
  };
}

export function evaluateWorkerMaintenance(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean,
  requested?: RequestedWorkerMaintenancePermission
): WorkerMaintenanceDecision {
  return selectionMaintenanceDecision(
    evaluateMaintenance(
      document,
      agentId,
      now,
      authorCurrent,
      [WORKER_MAINTENANCE_APPLY_ACTION],
      requested
    )
  );
}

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
  readonly memberKeys?: readonly ConfigEntityKey[] | undefined;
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

function refuse(check: string, cause?: unknown): never {
  throw new StorageOperationRefusalError(
    'forbidden',
    {
      owner: 'Policy',
      check,
      stage: 'authorize',
    },
    cause === undefined ? undefined : { cause }
  );
}

/**
 * Single owner of the Codex subscription spending settings that stay with a signed-in person
 * across single publication, bundle publication, rollback, and replay.
 */
const SUBSCRIPTION_SPENDING_FIELDS = [
  {
    field: 'codexUseCredits',
    defaultValue: false,
    check: 'subscription-spending-use-credits',
    plainName: 'Use credits',
  },
  {
    field: 'codexAutoUseWeeklyReset',
    defaultValue: true,
    check: 'subscription-spending-auto-weekly-reset',
    plainName: 'Auto-use weekly reset',
  },
  {
    field: 'codexAutoUseExpiringReset',
    defaultValue: true,
    check: 'subscription-spending-auto-expiring-reset',
    plainName: 'Auto-use expiring reset',
  },
] as const;

/** Maps a subscription-spending storage check to the plain-language human-only refusal sentence. */
export function subscriptionSpendingRefusalMessage(check: string | undefined): string | null {
  const entry = SUBSCRIPTION_SPENDING_FIELDS.find((item) => item.check === check);
  return entry ? `Only a signed-in person can change ${entry.plainName}.` : null;
}

function assertSubscriptionSpendingUnchangedInTx(
  sql: ConfigSqlHandle,
  key: ConfigEntityKey,
  revision: NonNullable<
    ReturnType<
      typeof readConfigHeadInTx<Awaited<ReturnType<typeof subscriptionKindDescriptor.readBodyInTx>>>
    >
  >
): void {
  if (revision.removed || !revision.document) return;
  const previous = revision.predecessorId
    ? readConfigRevisionInTx(sql, subscriptionKindDescriptor, key, revision.predecessorId)
    : null;
  const before = previous && !previous.removed ? previous.document : null;
  const after = revision.document;
  for (const { field, defaultValue, check } of SUBSCRIPTION_SPENDING_FIELDS) {
    const beforeVal = before?.[field] ?? defaultValue;
    const afterVal = after[field] ?? defaultValue;
    if (beforeVal !== afterVal) {
      throw new StorageOperationRefusalError('human_session_required', {
        owner: 'Policy',
        check,
        stage: 'authorize',
      });
    }
  }
}

function assertPriorSubscriptionRequestSpendingInTx(
  tx: StorageReadContext['tx'],
  input: Pick<ConfigPublicationAuthorityInput, 'operation' | 'scopeKind' | 'key' | 'requestId'>
): void {
  if (input.scopeKind !== 'server' || !hasConfigTables(tx)) return;
  const requestKey = `${input.operation}:server:server:${input.requestId}`;
  const rows = listConfigRequestEvidenceInTx(
    tx,
    { scopeKind: 'server', ownerId: 'server' },
    input.operation,
    requestKey
  );
  const sql = readOnlyConfigSql(tx);
  for (const row of rows) {
    if (row.kind !== 'subscription' || row.removed !== 0) continue;
    const key: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'subscription',
      instanceId: row.instance_id,
    };
    const revision = readConfigRevisionInTx(sql, subscriptionKindDescriptor, key, row.revision_id);
    if (revision) assertSubscriptionSpendingUnchangedInTx(sql, key, revision);
  }
}

/** Replay authorizes the original operation and target without treating today's head as its base. */
function currentAuthority(
  ctx: StorageReadContext,
  input: Omit<ConfigPublicationAuthorityInput, 'operation'> & {
    readonly operation: ConfigPublicationAuthorityInput['operation'] | SupplyPublicationOperation;
  }
) {
  const { scopeKind, ownerId, key, actorRef, caller, operation } = input;
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  const workspaceId = scopeKind === 'workspace' ? ownerId : null;
  const actor = toRuntimeActor(input.actor);
  if (
    !core ||
    caller.kind !== 'user' ||
    caller.userId !== actor.userId ||
    !RequestIdSchema.safeParse(input.requestId).success ||
    (operation === 'config.bundle-apply' ? key !== null : !key) ||
    (operation !== 'config.apply' &&
      operation !== 'config.bundle-apply' &&
      (key?.kind !== 'supply.catalog' || key.instanceId !== 'default' || scopeKind === 'user')) ||
    (key &&
      (!ConfigEntityKeySchema.safeParse(key).success ||
        key.ownerId !== ownerId ||
        key.scopeKind !== scopeKind)) ||
    (scopeKind === 'server'
      ? ctx.scope !== 'core' || ctx.dbKey !== 'core' || ownerId !== 'server'
      : ctx.scope !== scopeKind || ctx.dbKey !== `${scopeKind}:${ownerId}`)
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
  const requirement: ResolvedConfigScopeAuthority = resolveConfigScopeAuthority(
    operation === 'config.bundle-apply'
      ? { operation, scopeKind, ownerId, dryRun: false }
      : operation === 'config.apply'
        ? { operation, key: key! }
        : { operation, catalog: key! },
    actor.userId
  );
  const { target, policyOperation: action, requireServerAdmin } = requirement;
  const apiTarget = { kind: 'server' } as const;
  const entryTarget = requireServerAdmin ? apiTarget : target;
  const entryAction = requireServerAdmin ? 'api.call' : action;
  const entryInput = readProductAuthInput(reader, actor, entryTarget, entryAction, true, now);
  if (
    !entryInput.facts.activeUser ||
    !entryInput.facts.credential.current ||
    entryInput.facts.administrator !== caller.isDeploymentAdministrator ||
    (requireServerAdmin && !entryInput.facts.administrator) ||
    !isDeepStrictEqual(
      actorRef,
      actor.kind === 'token'
        ? readAccessTokenActor(reader, actor)
        : { kind: 'user', id: actor.userId }
    ) ||
    !permitsNativeEntryInTx(core, actor, operation, key ? { key } : { scopeKind }) ||
    (input.memberKeys !== undefined &&
      input.memberKeys.some(
        (memberKey) =>
          !ConfigEntityKeySchema.safeParse(memberKey).success ||
          memberKey.scopeKind !== scopeKind ||
          memberKey.ownerId !== ownerId ||
          !permitsNativeEntryInTx(core, actor, 'config.apply', { key: memberKey })
      ))
  )
    refuse('config-publication-caller');
  const entry = evaluateWithClientAuthority(
    entryInput,
    readClientAuthorityInputs(reader, actor, entryTarget, entryAction, true, now),
    { serverPolicy }
  );
  if (entry.effect !== 'allow') {
    refuse(requireServerAdmin ? 'config-publication-entry' : 'config-publication-authority');
  }
  const kernel =
    requireServerAdmin && target.kind !== 'server'
      ? evaluateWithClientAuthority(
          readProductAuthInput(reader, actor, target, action, true, now),
          readClientAuthorityInputs(reader, actor, target, action, true, now),
          { serverPolicy }
        )
      : entry;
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

/** Catalog commands retain their own receipt and Audit. Authority follows the admitted principal. */
export function authorizeSupplyPublicationInTx(
  ctx: StorageReadContext,
  input: {
    readonly operation: SupplyPublicationOperation;
    readonly actor: StoragePolicyActor;
    readonly sender: {
      readonly actor: ActorRef;
      readonly authentication?: AuditEvent['authentication'] | undefined;
    };
    readonly caller: StorageCaller;
    readonly key: ConfigEntityKey;
    readonly requestId: string;
  }
) {
  const authority = {
    operation: input.operation,
    actor: input.actor,
    actorRef: input.sender.actor,
    caller: input.caller,
    serverMode: ctx.coreMode !== 'local',
    scopeKind: input.key.scopeKind,
    ownerId: input.key.ownerId,
    key: input.key,
    requestId: input.requestId,
  };
  const check = () => {
    // Keep the Workspace invisible to outsiders before checking command-specific rights.
    if (authority.scopeKind === 'workspace') {
      const access = authorizeWorkspaceCaller(ctx, authority.ownerId, authority.caller);
      if (!access.allowed)
        throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
          owner: 'Policy',
          check: 'supply-publication-workspace',
          stage: 'authorize',
        });
    }
    const current = currentAuthority(ctx, authority);
    if (!isDeepStrictEqual(input.sender.authentication, current.authentication))
      refuse('supply-publication-authentication');
  };
  check();
  return { allowed: true as const, grant: check };
}

/** Recheck after the receipt and answer have been assembled, before the transaction commits. */
export function recheckSupplyPublication(
  _ctx: StorageReadContext,
  _input: unknown,
  check: () => void
) {
  check();
}

/** Every check precedes the first member write. The final check re-reads authority, not the edited configuration. */
export function authorizeConfigPublicationInTx(
  ctx: StorageReadContext,
  input: ConfigPublicationAuthorityInput
): ConfigPublicationGrant {
  const authority = currentAuthority(ctx, input);
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  const actor = toRuntimeActor(input.actor);
  if (actor.kind === 'token' && core) {
    assertPriorSubscriptionRequestSpendingInTx(core, input);
  }
  const checked = new Map<string, string>();
  const checkedKeys: ConfigEntityKey[] = [];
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
      if (!core || !permitsNativeEntryInTx(core, actor, 'config.apply', { key })) {
        refuse('config-publication-caller');
      }
      commandHash = member.inputHash;
      checked.set(id, policyDigest(member));
      checkedKeys.push(key);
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
      if (actor.kind === 'token' && scopeKind === 'server' && core && hasConfigTables(core)) {
        const sql = readOnlyConfigSql(core);
        for (const key of checkedKeys) {
          if (key.kind !== 'subscription') continue;
          const head = readConfigHeadInTx(sql, subscriptionKindDescriptor, key);
          if (head) assertSubscriptionSpendingUnchangedInTx(sql, key, head);
        }
      }
      const finalInput =
        checkedKeys.length > 0
          ? {
              ...input,
              memberKeys:
                input.memberKeys && input.memberKeys.length > 0
                  ? [...input.memberKeys, ...checkedKeys]
                  : checkedKeys,
            }
          : input;
      if (checked.size || !isDeepStrictEqual(authority, currentAuthority(ctx, finalInput)))
        refuse('config-publication-changed');
    },
  };
}

/** Existing system actor id for automatic Worker image selection under a standing Policy grant (Decision 9087). */
export const WORKER_MAINTENANCE_PUBLICATION_ACTOR_ID = 'worker-image-maintenance';

/** Builds the system actor reference carrying the standing grant's responsible human author (no fabricated session). */
export function workerMaintenancePublicationActor(responsibleUserId: string): ActorRef {
  return {
    kind: 'system',
    id: WORKER_MAINTENANCE_PUBLICATION_ACTOR_ID,
    responsibleUserId,
  };
}

/** Input for standing `worker-environment-maintenance` ordered Agent publication inside the winning Core tx. */
export interface WorkerMaintenancePublicationAuthorityInput {
  readonly agentId: string;
  readonly requestId: string;
  readonly targetGeneration: string;
  readonly expectedRevisionId: string;
  readonly grant: {
    readonly statementId: string;
    readonly statementDigest: string;
    readonly responsibleUserId: string;
  };
}

function refuseMaintenanceConflict(check: string): never {
  throw new StorageOperationRefusalError('conflict', {
    owner: 'Policy',
    check,
    stage: 'authorize',
  });
}

function currentWorkerMaintenanceAuthority(
  ctx: StorageReadContext,
  input: WorkerMaintenancePublicationAuthorityInput,
  options: { readonly allowStaleGeneration?: boolean } = {}
) {
  if (
    ctx.scope !== 'core' ||
    ctx.dbKey !== 'core' ||
    !input.agentId ||
    !RequestIdSchema.safeParse(input.requestId).success ||
    !PolicyDigestV1Schema.safeParse(input.targetGeneration).success ||
    !PolicyDigestV1Schema.safeParse(input.expectedRevisionId).success ||
    !input.grant.statementId ||
    !PolicyDigestV1Schema.safeParse(input.grant.statementDigest).success ||
    !input.grant.responsibleUserId
  ) {
    refuseMaintenanceConflict('worker-maintenance-target');
  }
  const generation = readRevisionGenerationContextInTx(ctx.tx, []);
  if (!options.allowStaleGeneration && generation.generationDigest !== input.targetGeneration) {
    refuseMaintenanceConflict('worker-maintenance-generation-stale');
  }
  const server = readActiveCompiledPolicyInTx(ctx.tx, { kind: 'server' });
  const now = new Date();
  const nowMs = now.getTime();
  const reader = txAuthorityReader(ctx.tx);
  const authorCurrent = (humanId: string): boolean =>
    evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: reader.isUserActive(humanId),
        administrator: isServerPolicyAuthorEligible(reader, humanId, now),
        credential: {
          kind: 'retained-author',
          current: true,
          workspaceBound: true,
          readOnly: false,
        },
      },
      target: { kind: 'server' },
      operation: 'workspace.configure',
      mutating: true,
    }).effect === 'allow';
  const decision = evaluateWorkerMaintenance(
    server.revision.document,
    input.agentId,
    nowMs,
    authorCurrent,
    {
      statementId: input.grant.statementId,
      statementDigest: input.grant.statementDigest,
      responsibleUserId: input.grant.responsibleUserId,
    }
  );
  if (
    decision.effect !== 'allow' ||
    decision.statementId !== input.grant.statementId ||
    decision.statementDigest !== input.grant.statementDigest ||
    decision.responsibleUserId !== input.grant.responsibleUserId
  ) {
    refuseMaintenanceConflict('worker-maintenance-grant-unavailable');
  }
  return {
    head: server.headRevisionId,
    generation: generation.generationDigest,
    statementId: decision.statementId,
    statementDigest: decision.statementDigest,
    responsibleUserId: decision.responsibleUserId,
    reasonCode: decision.reason,
  };
}

/**
 * Authorizes an automatic Worker image selection write against the exact current standing
 * `worker-environment-maintenance` Policy grant inside the winning Core write transaction (Decision 9087).
 * Mismatch, revocation, expiry, inactive author, or changed generation refuses with `conflict` and zero writes.
 */
export function authorizeWorkerMaintenancePublicationInTx(
  ctx: StorageReadContext,
  input: WorkerMaintenancePublicationAuthorityInput,
  options: { readonly allowStaleGeneration?: boolean } = {}
): ConfigPublicationGrant {
  const authority = currentWorkerMaintenanceAuthority(ctx, input, options);
  const expectedKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: input.agentId,
  };
  const checked = new Map<string, string>();
  let writing = false;
  return {
    check(member) {
      const id = policyDigest(member.key);
      if (
        writing ||
        checked.has(id) ||
        !isDeepStrictEqual(member.key, expectedKey) ||
        member.action !== 'replace' ||
        member.expectedRevisionId !== input.expectedRevisionId ||
        member.documentDigest === null ||
        !PolicyDigestV1Schema.safeParse(member.documentDigest).success ||
        member.targetGeneration !== authority.generation ||
        member.removesChannelRefusal ||
        member.rollbackSourceRevisionId !== null ||
        !PolicyDigestV1Schema.safeParse(member.dependenciesDigest).success ||
        !PolicyDigestV1Schema.safeParse(member.inputHash).success
      ) {
        refuseMaintenanceConflict('worker-maintenance-member');
      }
      checked.set(id, policyDigest(member));
    },
    record(write, member) {
      const id = policyDigest(member.key);
      if (
        write.readTx !== ctx.tx ||
        write.dbKey !== ctx.dbKey ||
        checked.get(id) !== policyDigest(member)
      ) {
        refuseMaintenanceConflict('worker-maintenance-unchecked');
      }
      writing = true;
      checked.delete(id);
      const decisionId = allocateEntityId('pd');
      const auditEventId = allocateEntityId('aud');
      const now = new Date();
      const systemActor = workerMaintenancePublicationActor(authority.responsibleUserId);
      const standingGrant = {
        kind: 'worker-environment-maintenance' as const,
        statementId: authority.statementId,
        statementDigest: authority.statementDigest,
        authorUserId: authority.responsibleUserId,
      };
      const evaluatedRules = buildEvaluatedRulesOrUndefined([
        {
          document: 'server',
          statementId: authority.statementId,
          digest: authority.statementDigest,
          role: 'decided',
        },
      ]);
      appendAuditEvent(
        write.tx,
        prepareAuditEvent({
          auditEventId,
          permissionDecisionId: decisionId,
          workspaceId: null,
          requestId: input.requestId,
          actor: systemActor,
          delegatedBy: [{ kind: 'user', id: authority.responsibleUserId }],
          agentId: input.agentId,
          category: 'approval',
          action: 'config.apply',
          severity: 'info',
          outcome: 'succeeded',
          now,
          resource: `server:server:agent:${input.agentId}`,
          summary: `Automatic Worker image selection for agent ${input.agentId} under standing grant ${authority.statementId} (${authority.statementDigest}) authored by ${authority.responsibleUserId}.`,
        })
      );
      recordProductPermissionDecisionInTx(write.tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId,
          auditEventId,
          auditActor: systemActor,
          now: now.toISOString(),
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: authority.head,
          action: 'worker-environment.maintenance-apply',
          result: 'allow',
          reasonCode: authority.reasonCode,
          enforcementPoint: 'config.apply@worker-maintenance-decide',
          ...(evaluatedRules ? { evaluatedRules } : {}),
          subjectSummary: {
            actor: systemActor,
            responsibleHumanId: authority.responsibleUserId,
            authentication: null,
            adminTokenId: null,
            standingGrant,
          },
          resourceSummary: {
            key: member.key,
            action: member.action,
            expectedRevisionId: member.expectedRevisionId,
            documentDigest: member.documentDigest,
            widening: member.widening,
            removesChannelRefusal: member.removesChannelRefusal,
            rollbackSourceRevisionId: member.rollbackSourceRevisionId,
          },
          contextSummary: {
            operation: 'config.apply',
            requestId: input.requestId,
            targetGeneration: authority.generation,
            inputHash: member.inputHash,
            dependenciesDigest: member.dependenciesDigest,
            standingGrant,
          },
        },
      });
      return { decisionId, auditEventId };
    },
    beforeCommit() {
      if (
        checked.size ||
        !isDeepStrictEqual(authority, currentWorkerMaintenanceAuthority(ctx, input))
      )
        refuseMaintenanceConflict('worker-maintenance-grant-changed');
    },
  };
}

/** Existing host-local operator actor reused across stopped-server operator commands. */
export const INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR: ActorRef = {
  kind: 'system',
  id: 'openkit-operator',
  responsibleUserId: null,
};

/** Standing Server runtime configuration key updated before administrator bootstrap. */
export const INITIAL_BROWSER_ORIGIN_KEY: ConfigEntityKey = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'server.runtime',
  instanceId: 'default',
};

/** Specialized permission decision action recorded for pre-bootstrap host-operator origin writes. */
export const INITIAL_BROWSER_ORIGIN_DECISION_ACTION = 'config.initial-browser-origin.set';

/** Specialized permission decision reason recorded for pre-bootstrap host-operator origin writes. */
export const INITIAL_BROWSER_ORIGIN_DECISION_REASON = 'host_operator_pre_bootstrap_initial_origin';

/**
 * Validates one exact HTTP or HTTPS browser origin for the host-local pre-bootstrap operator flow.
 * Rejects wildcards (including WHATWG-accepted hostnames such as `https://*` and
 * `https://*.example.com`), paths, trailing slashes, query/hash, credentials, and non-HTTP schemes.
 */
export function parseInitialBrowserOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== value) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hostname.length === 0 || url.hostname.includes('*')) return null;
  return value;
}

/** Input to the locked pre-bootstrap host-operator initial browser origin authorizer. */
export interface InitialBrowserOriginAuthorityInput {
  readonly requestId: string;
  readonly origin: string;
}

function verifyServerModeForInitialBrowserOrigin(dataRoot: string): void {
  const bootPath = bootConfigPath(dataRoot);
  let bootMode: 'local' | 'server' | null = null;
  if (existsSync(bootPath)) {
    let rawText: string;
    try {
      const stat = lstatSync(bootPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        refuse('initial-browser-origin-server-mode');
      }
      rawText = readFileSync(bootPath, 'utf8');
    } catch (error) {
      if (error instanceof StorageOperationRefusalError) throw error;
      refuse('initial-browser-origin-server-mode', error);
    }
    let parsedBoot: ReturnType<typeof BootV1Schema.safeParse>;
    try {
      parsedBoot = BootV1Schema.safeParse(parseStrictBootJsonc(rawText, 'config/boot.jsonc'));
    } catch (error) {
      refuse('initial-browser-origin-server-mode', error);
    }
    if (!parsedBoot.success) {
      refuse('initial-browser-origin-server-mode');
    }
    bootMode = parsedBoot.data.mode ?? null;
    if (bootMode === 'local') {
      refuse('initial-browser-origin-server-mode');
    }
  }

  const rawEnvMode = process.env.OPENKIT_CORE_MODE?.trim();
  if (rawEnvMode !== undefined && rawEnvMode.length > 0 && rawEnvMode !== 'server') {
    refuse('initial-browser-origin-server-mode');
  }
  const envIsServer = rawEnvMode === 'server';
  if (bootMode !== 'server' && !envIsServer) {
    refuse('initial-browser-origin-server-mode');
  }
}

function currentPreBootstrapOperatorAuthority(ctx: StorageReadContext) {
  if (ctx.scope !== 'core' || ctx.dbKey !== 'core' || !ctx.dataRoot) {
    refuse('initial-browser-origin-target');
  }
  const dataRoot = ctx.dataRoot;
  const lock = verifyLockedHostOperatorDataRootLock(dataRoot);
  if (!lock) {
    refuse('initial-browser-origin-operator-lock');
  }
  if (classifyDataRootConfigAuthority(dataRoot, { hasActiveS2Config: true }) !== 's2-sqlite') {
    refuse('initial-browser-origin-s2-authority');
  }
  verifyServerModeForInitialBrowserOrigin(dataRoot);
  const core = ctx.tx;
  const bootstrap = readBootstrapSettingInTx(core);
  if (countUsersInTx(core) > 0 || !bootstrap || bootstrap.consumedAt !== null) {
    refuse('initial-browser-origin-bootstrap-ineligible');
  }
  const serverPolicy = readActiveCompiledPolicyInTx(core, { kind: 'server' });
  const generation = readRevisionGenerationContextInTx(core, []);
  return {
    bootId: lock.bootId,
    pid: lock.pid,
    head: serverPolicy.headRevisionId,
    generation: generation.generationDigest,
  };
}

function readOnlyConfigSql(tx: StorageReadContext['tx']): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      refuse('initial-browser-origin-readonly-tx');
    },
  };
}

/**
 * Authorizes the stopped, locked host-local Server operator to set or correct
 * `server.publicBaseUrl` on `server.runtime/default` before administrator bootstrap completes,
 * producing a genuine `permission_decisions` row and reciprocal `category: 'system'` Audit inside
 * the normal ordered apply transaction.
 */
export function authorizeInitialBrowserOriginOperatorInTx(
  ctx: StorageReadContext,
  input: InitialBrowserOriginAuthorityInput
): ConfigPublicationGrant {
  const exactOrigin = parseInitialBrowserOrigin(input.origin);
  if (!exactOrigin || !RequestIdSchema.safeParse(input.requestId).success) {
    refuse('initial-browser-origin-input');
  }
  const authority = currentPreBootstrapOperatorAuthority(ctx);
  const checked = new Map<string, string>();
  let previousOrigin: string | null = null;
  let writing = false;
  return {
    check(member) {
      const { key, action, expectedRevisionId, rollbackSourceRevisionId, documentDigest } = member;
      const id = policyDigest(key);
      if (
        writing ||
        checked.has(id) ||
        !isDeepStrictEqual(key, INITIAL_BROWSER_ORIGIN_KEY) ||
        action !== 'replace' ||
        expectedRevisionId === null ||
        rollbackSourceRevisionId !== null ||
        member.widening ||
        member.removesChannelRefusal ||
        member.targetGeneration !== authority.generation ||
        !PolicyDigestV1Schema.safeParse(member.dependenciesDigest).success ||
        !PolicyDigestV1Schema.safeParse(member.inputHash).success ||
        !documentDigest ||
        !PolicyDigestV1Schema.safeParse(documentDigest).success
      ) {
        refuse('initial-browser-origin-member');
      }
      const currentHead = readConfigHeadInTx(
        readOnlyConfigSql(ctx.tx),
        serverRuntimeKindDescriptor,
        INITIAL_BROWSER_ORIGIN_KEY
      );
      if (!currentHead || currentHead.removed || !currentHead.document)
        refuse('initial-browser-origin-member');
      const currentDoc = currentHead.document as ServerRuntimeConfigV1;
      const expectedNextDoc = serverRuntimeKindDescriptor.parseDocument(
        {
          ...currentDoc,
          server: {
            ...(currentDoc.server ?? {}),
            publicBaseUrl: exactOrigin,
          },
        },
        INITIAL_BROWSER_ORIGIN_KEY
      ).document;
      const expectedDigest = serverRuntimeKindDescriptor.computeDocumentDigest(expectedNextDoc);
      if (documentDigest !== expectedDigest) {
        refuse('initial-browser-origin-single-field');
      }
      previousOrigin = currentDoc.server?.publicBaseUrl ?? null;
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
      const summary =
        previousOrigin === null
          ? `Host operator set initial server.publicBaseUrl to ${exactOrigin} before administrator bootstrap.`
          : `Host operator updated initial server.publicBaseUrl from ${previousOrigin} to ${exactOrigin} before administrator bootstrap.`;
      appendAuditEvent(
        write.tx,
        prepareAuditEvent({
          auditEventId,
          permissionDecisionId: decisionId,
          workspaceId: null,
          requestId: input.requestId,
          actor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
          category: 'system',
          action: 'config.apply',
          severity: 'info',
          outcome: 'succeeded',
          now,
          resource: 'server:server:server.runtime:default',
          summary,
        })
      );
      recordProductPermissionDecisionInTx(write.tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId,
          auditEventId,
          auditActor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
          now: now.toISOString(),
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: authority.head,
          action: INITIAL_BROWSER_ORIGIN_DECISION_ACTION,
          result: 'allow',
          reasonCode: INITIAL_BROWSER_ORIGIN_DECISION_REASON,
          enforcementPoint: 'config.apply@decide',
          subjectSummary: {
            actor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
            responsibleHumanId: null,
            authentication: null,
          },
          resourceSummary: {
            key: member.key,
            action: member.action,
            expectedRevisionId: member.expectedRevisionId,
            documentDigest: member.documentDigest,
            widening: member.widening,
            removesChannelRefusal: member.removesChannelRefusal,
            rollbackSourceRevisionId: member.rollbackSourceRevisionId,
          },
          contextSummary: {
            operation: 'config.apply',
            requestId: input.requestId,
            targetGeneration: authority.generation,
            inputHash: member.inputHash,
            dependenciesDigest: member.dependenciesDigest,
          },
        },
      });
      return { decisionId, auditEventId };
    },
    beforeCommit() {
      if (
        checked.size ||
        !isDeepStrictEqual(authority, currentPreBootstrapOperatorAuthority(ctx))
      ) {
        refuse('config-publication-changed');
      }
    },
  };
}

/** Input to winning-transaction Workspace standing configuration mutation authority checks. */
export interface WorkspaceMutationAuthorityInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly action: 'workspace.configure' | 'knowledge.write';
  readonly actor?: StoragePolicyActor | undefined;
}

/** Verified winning-transaction Policy snapshot, generation digest, and evaluated rules. */
export interface WorkspaceMutationAuthorityResult {
  readonly policySnapshotId: string;
  readonly workspacePolicySnapshotId: string;
  readonly generationDigest: string;
  readonly evaluatedRules: PolicyEvaluatedRulesV1 | undefined;
}

/**
 * Authorizes a Workspace standing configuration mutation (`workspace.configure` or
 * `knowledge.write`) inside the winning Workspace Storage Worker transaction (`readsCore: true`),
 * binding live active membership, Server & Workspace Policy heads, and Core's trusted generation
 * digest without substituting `'initial'` or copying a stale predecessor generation.
 */
export function authorizeWorkspaceMutationInTx(
  ctx: StorageReadContext,
  input: WorkspaceMutationAuthorityInput
): WorkspaceMutationAuthorityResult {
  const core = ctx.coreTx;
  if (ctx.scope !== 'workspace' || ctx.dbKey !== `workspace:${input.workspaceId}` || !core) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'workspace-mutation-core-tx-missing',
      stage: 'authorize',
    });
  }
  const generation = readRevisionGenerationContextInTx(core, [input.workspaceId]);
  const workspace = generation.workspaces[0];
  if (
    !workspace ||
    workspace.activeDbGeneration !== ctx.generation ||
    !core.get(
      "SELECT 1 FROM workspace_registry WHERE workspace_id = ? AND status = 'active' AND lifecycle_state = 'active'",
      input.workspaceId
    ) ||
    !ctx.tx.get('SELECT 1 FROM control_workspaces WHERE id = ?', input.workspaceId)
  ) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'workspace-mutation-generation-mismatch',
      stage: 'authorize',
    });
  }
  const server = readActiveCompiledPolicyInTx(core, { kind: 'server' });
  const workspacePolicy = readActiveCompiledPolicyInTx(ctx.tx, {
    kind: 'workspace',
    workspaceId: input.workspaceId,
  });

  if (input.caller.kind !== 'user') {
    if (input.action !== 'knowledge.write') {
      throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
        owner: 'Policy',
        check: 'workspace-mutation-user-required',
        stage: 'authorize',
      });
    }
    return {
      policySnapshotId: server.headRevisionId,
      workspacePolicySnapshotId: workspacePolicy.headRevisionId,
      generationDigest: generation.generationDigest,
      evaluatedRules: undefined,
    };
  }

  const callerUserId = input.caller.userId;
  const runtimeActor = input.actor
    ? toRuntimeActor(input.actor)
    : ({ kind: 'local', userId: callerUserId } as const);
  if (runtimeActor.userId !== callerUserId) {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'Policy',
      check: 'workspace-mutation-actor-mismatch',
      stage: 'authorize',
    });
  }
  const reader: AuthorityFactReader = {
    ...txAuthorityReader(core),
    readWorkspaceTarget(id, userId) {
      if (id !== input.workspaceId) {
        throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
          owner: 'Policy',
          check: 'workspace-mutation-membership',
          stage: 'authorize',
        });
      }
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
  const target = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const productInput = readProductAuthInput(reader, runtimeActor, target, input.action, true, now);
  if (!productInput.facts.activeUser || !productInput.facts.credential.current) {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'Policy',
      check: 'workspace-mutation-credential',
      stage: 'authorize',
    });
  }
  const kernel = evaluateWithClientAuthority(
    productInput,
    readClientAuthorityInputs(reader, runtimeActor, target, input.action, true, now),
    { serverPolicy: { document: server.revision.document, now: now.getTime() } }
  );
  if (kernel.effect !== 'allow') {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'Policy',
      check: 'workspace-mutation-authority',
      stage: 'authorize',
    });
  }
  return {
    policySnapshotId: server.headRevisionId,
    workspacePolicySnapshotId: workspacePolicy.headRevisionId,
    generationDigest: generation.generationDigest,
    evaluatedRules: buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel)),
  };
}
