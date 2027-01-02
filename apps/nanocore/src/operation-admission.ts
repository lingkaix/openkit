import {
  memoryClientOperationClass,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  type OperationId,
  type OperationInput,
  operationUsesBootstrapSecret,
} from '@openkit/app-api-schemas';
import {
  type DelegatedBy,
  responsibleUserIdForActor,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { accessTokenActor, type OpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from './auth/audit-attribution.js';
import type { Actor } from './auth/identity.js';
import { resolveWorkspaceAuthoritySnapshot } from './auth/identity-port.js';
import { listLoadedWorkspaceMembershipSnapshots } from './auth/workspace-membership-context.js';
import {
  authorityActorFromActor,
  type WorkspaceMembershipQuerySelector,
  withWorkerWorkspaceMembership,
} from './auth/workspace-membership-worker-read.js';
import { assertScopeAdmitted } from './bootstrap/readiness.js';
import type { RuntimeConfigManager } from './config/runtime-config.js';
import { GOAL_COORDINATOR_AGENT_ID } from './history/core-run-turns.js';
import { readGateLineage } from './history/gate.js';
import {
  closedThreadsOf,
  policyAuthorFacts,
  requireThreadAccess,
  type WorkerAgent,
} from './history/thread-access.js';
import { getTurnMetadata, workspaceHistory } from './history/work-history.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import type {
  AdmittedOperationContext,
  AdmittedOperationScope,
  ApprovalRequirement,
  OperationInvocationContext,
} from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import {
  type ActionAuthorityCaller,
  actionConditionsWithDigests,
  evaluateActionAuthority,
} from './policy/action-conditions.js';
import { admittedPolicyWrites, readAdmittedWorkspacePolicy } from './policy/admitted-document.js';
import { subscriptionSpendingRefusalMessage } from './policy/config-publication-authority.js';
import {
  type AdmittedConfigAuthority,
  type ConfigScopeAuthorityDecision,
  parseConfigScopeRequest,
  type ResolvedConfigScopeAuthority,
  resolveConfigScopeAuthority,
} from './policy/config-scope-authority.js';
import {
  LOGIN_IMPORT_LOCAL_ONLY_MESSAGE,
  SELF_PROTECTIVE_OPERATIONS,
  subscriptionAdmissionRefusal,
} from './policy/default-policy.js';
import { PolicyInterception } from './policy/interception.js';
import {
  type AuthorityDataRoot,
  authorizedWorkspaceSet,
  authorizeWorkspace,
  classifyUnusableCredentialDenial,
  DeploymentAdminRequiredError,
  evaluateOwnedUserOperation,
  evaluateProductAuthorization,
  isCanonicalUserOperationAuthorized,
  isCurrentDeploymentAdministrator,
  refusedEntryClass,
  type WorkspaceAuthority,
} from './policy/operation-authorizer.js';
import { isActionConditionRight } from './policy/statements.js';
import { requireAgentWorkNotPaused } from './runtime/agent-work-pause.js';
import {
  type ClosedThreads,
  CORE_CALLER,
  mayReadLess,
  type StorageCaller,
} from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';
import { formatToolInputError } from './tool-input.js';

export type PublicEntry = Extract<OperationInvocationContext, { kind: 'public' }>;
type WorkerEntry = Extract<OperationInvocationContext, { kind: 'worker' }>;
type CoordinatorEntry = Extract<OperationInvocationContext, { kind: 'coordinator' }>;
type OwnedEntry = PublicEntry | WorkerEntry | CoordinatorEntry;

/** Ownership of one record that an operation addresses by its own id. */
export interface OperationLineage {
  readonly workspaceId: string;
  readonly threadId?: string;
  readonly ownerUserId?: string;
}

/**
 * Facts that only one owner can read. Each reader works off the main thread.
 *
 * An owner that is not composed yet leaves its reader out. An operation that needs it then answers
 * 503; it never continues without the fact.
 */
export interface AdmissionReaders {
  readonly vaultCreator?: (workspaceId: string, referenceId: string) => Promise<string | null>;
  /** Workspace and owner of one Automation, or null. */
  readonly automation?: (automationId: string) => Promise<OperationLineage | null>;
  /** Workspace of one execution attempt, or null. */
  readonly attempt?: (attemptId: string) => Promise<OperationLineage | null>;
  /** Workspace and Thread of one Worker recovery checkpoint. Throws its owner's not-found error. */
  readonly recoveryCheckpoint?: (workspaceId: string, turnId: string) => Promise<OperationLineage>;
  /** Checks that a Worker's launch is current and may do this, or null. */
  readonly worker?: (
    entry: WorkerEntry,
    policyOperation: string
  ) => Promise<
    | (WorkerAgent & {
        readonly authority: WorkspaceAuthority;
        readonly people: readonly string[];
        readonly delegatedBy?: DelegatedBy | undefined;
      })
    | null
  >;
  /** Checks that a coordinator's Goal is open and belongs to its Thread and Turn. */
  readonly coordinatorGoal?: (entry: CoordinatorEntry) => Promise<void>;
  /** Creates the person's own Workspace when it is missing, and returns its id. */
  readonly personalWorkspace?: (
    userId: string,
    entry?: 'runtime' | 'boot' | 'session'
  ) => Promise<string>;
  /** Tells whether the administrator holds the credential or the identity of the first setup. */
  readonly bootstrapAuthority?: (
    actor: Actor
  ) => Promise<{ readonly owner: boolean; readonly bootstrap: boolean }>;
  /** Records a conversation that was refused because its model group is off. The refusal stands without it. */
  readonly refusedConversation?: (refusal: {
    readonly actor: Actor;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly requestId: string;
  }) => Promise<void>;
}

/** What admission needs from the running process. */
export interface OperationAdmissionOwner {
  readonly dataRoot: string;
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
  readonly readers: AdmissionReaders;
}

/** One admitted call. */
export interface AdmittedOperation {
  readonly input: Record<string, unknown>;
  readonly context:
    | AdmittedOperationContext
    | Extract<OperationInvocationContext, { kind: 'bootstrap' }>;
}

/** One call whose authority facts can be loaded and checked, now and again later. */
export interface OperationAdmission {
  /**
   * Loads the current authority facts, checks the call, and runs `use` with those facts in place.
   *
   * A read of one Workspace is checked once more after `use` collected its data, so nothing is told
   * that was read after the access ended. An answer that was complete before that stays correct: its
   * request and the change overlapped. A read of several Workspaces asks for the same check with
   * `stillReadableWorkspaces`, and a long command with `recheckAdmission`.
   */
  readonly run: <T>(use: (admitted: AdmittedOperation) => Promise<T> | T) => Promise<T>;
}

const operationIds = new WeakMap<OperationDefinition, OperationId>(
  (Object.entries(OPERATION_DEFINITIONS) as [OperationId, OperationDefinition][]).map(
    ([id, definition]) => [definition, id]
  )
);

/** Finds the id of a declared operation. A definition that is not in the table has none. */
export function operationIdOf(definition: OperationDefinition): OperationId | null {
  return operationIds.get(definition) ?? null;
}

/**
 * Evaluates a resolved config-scope authority requirement against the already-loaded authority
 * snapshot through the Policy Kernel.
 */
export function evaluateConfigScopeAuthority(
  owner: AuthorityDataRoot,
  actor: Actor,
  requirement: ResolvedConfigScopeAuthority,
  options?: {
    readonly diagnoseOwnedScope?:
      | {
          readonly ownerUserId: string;
          readonly assertAdmitted: () => void;
        }
      | undefined;
    readonly checkWorkspaceLifecycle?: (() => boolean) | undefined;
  }
): ConfigScopeAuthorityDecision {
  if (requirement.requireServerAdmin) {
    try {
      const adminDecision = evaluateProductAuthorization(
        owner,
        actor,
        { kind: 'server' },
        'api.call',
        requirement.mutating
      );
      if (adminDecision.effect !== 'allow') {
        return { allowed: false, targetKind: 'server', adminRequired: false };
      }
    } catch (error) {
      if (error instanceof DeploymentAdminRequiredError) {
        return { allowed: false, targetKind: 'server', adminRequired: true };
      }
      throw error;
    }
    if (requirement.target.kind === 'server') {
      return {
        allowed: true,
        targetKind: 'server',
        authority: { allowChannelRefusalRemoval: true },
      };
    }
  }
  if (requirement.target.kind === 'server') {
    return { allowed: false, targetKind: 'server', adminRequired: true };
  }
  const canLiftListFilter = (): boolean => {
    try {
      return (
        evaluateProductAuthorization(owner, actor, { kind: 'server' }, 'api.call', false).effect ===
        'allow'
      );
    } catch (error) {
      if (error instanceof DeploymentAdminRequiredError) return false;
      throw error;
    }
  };
  if (requirement.target.kind === 'user') {
    const allowed =
      'userId' in requirement.target
        ? evaluateOwnedUserOperation(
            owner,
            actor,
            requirement.target.userId,
            requirement.policyOperation,
            requirement.mutating
          ).effect === 'allow'
        : isCanonicalUserOperationAuthorized(
            owner,
            actor,
            requirement.policyOperation,
            requirement.mutating
          );
    if (!allowed) {
      return { allowed: false, targetKind: 'user', adminRequired: false };
    }
    const nonAdminListFilter =
      requirement.nonAdminListFilter && !canLiftListFilter()
        ? requirement.nonAdminListFilter
        : undefined;
    return {
      allowed: true,
      targetKind: 'user',
      authority: {
        allowChannelRefusalRemoval: false,
        ...(nonAdminListFilter ? { nonAdminListFilter } : {}),
      },
    };
  }
  if (options?.checkWorkspaceLifecycle && !options.checkWorkspaceLifecycle()) {
    return { allowed: false, targetKind: 'workspace', adminRequired: false };
  }
  const { workspaceId } = requirement.target;
  const authorized = authorizeWorkspace(owner, actor, workspaceId, {
    policyOperation: requirement.policyOperation,
    mutating: requirement.mutating,
    ...(options?.diagnoseOwnedScope ? { diagnoseOwnedScope: options.diagnoseOwnedScope } : {}),
  });
  if (!authorized) {
    return { allowed: false, targetKind: 'workspace', adminRequired: false };
  }
  if (
    requirement.requireWorkspaceRead &&
    !authorizeWorkspace(owner, actor, workspaceId, {
      policyOperation: 'workspace.read',
      mutating: false,
    })
  ) {
    return { allowed: false, targetKind: 'workspace', adminRequired: false };
  }
  const canConfigure =
    requirement.mutating && requirement.policyOperation === 'workspace.configure'
      ? true
      : Boolean(
          authorizeWorkspace(owner, actor, workspaceId, {
            policyOperation: 'workspace.configure',
            mutating: true,
          })
        );
  const restriction = canConfigure ? undefined : requirement.withoutConfigure;
  if (restriction === 'refuse') {
    return { allowed: false, targetKind: 'workspace', adminRequired: false };
  }
  const nonAdminListFilter =
    requirement.nonAdminListFilter && !canLiftListFilter()
      ? requirement.nonAdminListFilter
      : undefined;
  return {
    allowed: true,
    targetKind: 'workspace',
    workspaceId,
    authority: {
      allowChannelRefusalRemoval: canConfigure,
      ...restriction,
      ...(nonAdminListFilter ? { nonAdminListFilter } : {}),
    },
  };
}

/** What everybody who sees a Workspace may do in it. */
const WORKSPACE_READ = { policyOperation: 'workspace.read', mutating: false } as const;

/** Operations that start an internal model-calling Turn in addition to their own domain right. */
const INTERNAL_MODEL_TURN_OPERATIONS: ReadonlySet<OperationId | null> = new Set<OperationId>([
  'knowledge.ask',
  'knowledge.tell',
  'knowledge.maintain',
  'memory.ask',
  'memory.tell',
  'memory.maintain',
  'knowledge.server.tell',
  'knowledge.server.maintain',
]);

/** Operations that start new Agent work. The agent-work pause stops only these. */
const AGENT_WORK: ReadonlySet<OperationId | null> = new Set<OperationId>([
  'turn.start',
  'task.start',
  'conversation.submit',
  'goal.create',
  'administration.conversation-submit',
  'automation.event-admit',
  'knowledge.ask',
  'knowledge.tell',
  'knowledge.maintain',
  'memory.ask',
  'memory.tell',
  'memory.maintain',
  'knowledge.server.tell',
  'knowledge.server.maintain',
]);

/** Agent-work starts that check pause only after their authorized repeat lookup. */
const PAUSE_AFTER_REPEAT_LOOKUP: ReadonlySet<OperationId | null> = new Set<OperationId>([
  'conversation.submit',
  'turn.start',
  'task.start',
]);

/** Reads that show Actions. Only who may call an Action now learns that it exists. */
const SHOWS_ACTIONS: ReadonlySet<OperationId | null> = new Set<OperationId>([
  'action.connector-check',
  'action.search',
  'action.describe',
]);

/** Mutations that change the lifecycle of the Workspace itself, so it need not be active. */
const LIFECYCLE_MUTATIONS: ReadonlySet<OperationId | null> = new Set<OperationId>([
  'workspace.archive',
  'workspace.unarchive',
]);

function denied(): OperationError {
  const { code, message, status } = WORKSPACE_ACCESS_DENIED;
  return new OperationError(code, message, status);
}

function administratorRequired(): OperationError {
  return new OperationError(
    'deployment_admin_required',
    'Current deployment administrator authority is required.',
    403
  );
}

function threadNotFound(): OperationError {
  return new OperationError('not_found', 'Thread not found.', 404);
}

function frozenWorkspace(workspaceId: string): OperationError {
  return new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409, {
    details: {
      workspaceId,
      operation: 'capture',
      retryable: true,
      blockers: [
        { kind: 'publication', reason: 'frozen', reference: { workspaceId }, actions: [] },
      ],
    },
  });
}

function text(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || !value) throw denied();
  return value;
}

/** Returns an owner's reader. An owner that this process does not run makes the operation unavailable. */
function requireReader<K extends keyof AdmissionReaders>(
  owner: OperationAdmissionOwner,
  name: K
): NonNullable<AdmissionReaders[K]> {
  const reader = owner.readers[name];
  if (!reader)
    throw new OperationError(
      'operation_unavailable',
      `This operation needs the ${name} reader, which this server does not run.`,
      503
    );
  return reader as NonNullable<AdmissionReaders[K]>;
}

/** Identity fields that a caller may never supply. */
const TRUSTED_FIELDS = [
  'actor',
  'delegatedBy',
  'userId',
  'triggerActor',
  'entryScope',
  'launchId',
  'packageSnapshotId',
] as const;

function bindingConflict(message: string): OperationError {
  return new OperationError('bound_input_conflict', message, 403);
}

/** Adds the identity of a coordinator or a Worker to its input, and refuses a different one. */
function bindInput(
  value: unknown,
  entry: OperationInvocationContext,
  definition: OperationDefinition
): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const input = value as Record<string, unknown>;
  if (TRUSTED_FIELDS.some((field) => Object.hasOwn(input, field)))
    throw bindingConflict('Caller cannot supply trusted invocation identity.');
  if (entry.kind === 'public' || entry.kind === 'bootstrap') return input;

  let identity: Readonly<Record<string, unknown>>;
  let bindings: Readonly<Record<string, unknown>>;
  if (entry.kind === 'coordinator') {
    const { workspaceId, threadId, goalId, requestId } = entry;
    identity = { workspaceId, threadId, goalId, requestId };
    bindings = Object.fromEntries(
      Object.entries(identity).filter(
        ([field]) =>
          Object.hasOwn(definition.inputSchema.shape, field) &&
          (field !== 'requestId' || definition.mutating)
      )
    );
  } else {
    const { workspaceId, threadId, turnId } = entry.lineage;
    identity = { workspaceId, threadId, turnId, requestId: entry.requestId };
    bindings = entry.bindings;
  }
  for (const [field, bound] of Object.entries(identity)) {
    if (Object.hasOwn(input, field) && input[field] !== bound)
      throw bindingConflict('Caller input conflicts with bound identity.');
  }
  const args = { ...input };
  if (entry.kind === 'worker' && !Object.hasOwn(bindings, 'requestId')) delete args.requestId;
  return { ...args, ...bindings };
}

/** Validates the complete input of one call. The error names only fields that the operation declares. */
export function parseOperationInput(
  definition: OperationDefinition,
  value: unknown,
  entry: OperationInvocationContext
): Record<string, unknown> {
  const parsed = definition.inputSchema.safeParse(bindInput(value, entry, definition));
  if (parsed.success) return parsed.data as Record<string, unknown>;
  const fields = Object.keys(definition.inputSchema.shape).filter((field) =>
    parsed.error.issues.some((issue) => issue.path[0] === field)
  );
  throw new OperationError(
    definition.invalidInputCode ?? 'invalid_request',
    formatToolInputError(parsed.error),
    400,
    fields.length ? { details: { fields } } : {}
  );
}

function credentialOf(entry: OwnedEntry): string {
  if (entry.kind === 'coordinator') return 'coordinator';
  if (entry.kind === 'worker') return 'worker-package';
  if (entry.actor.kind === 'local') return 'local-user';
  if (entry.actor.kind === 'session') return 'user-session';
  return entry.actor.tokenScope === 'server-admin' ? 'deployment-administrator' : 'user-bearer';
}

const takesCredential = (definition: OperationDefinition, entry: OwnedEntry): boolean =>
  (definition.credentials as readonly string[]).includes(credentialOf(entry));

/** Operations that only a signed-in person (or local user) may run, never an access token. */
function isHumanSessionOnly(definition: OperationDefinition): boolean {
  const credentials = definition.credentials as readonly string[];
  return (
    credentials.includes('user-session') &&
    !credentials.includes('user-bearer') &&
    !credentials.includes('deployment-administrator')
  );
}

/**
 * Whether a Token that cannot carry the operation learns what to do instead.
 *
 * An administrator Token can do the emergency withdrawal, so that one is not for people only.
 */
const explainsTokenRefusal = (id: OperationId | null, definition: OperationDefinition): boolean =>
  id === 'vault.secret-emergency-revoke' || isHumanSessionOnly(definition);

function humanSessionRequired(id: OperationId | null): OperationError {
  const message =
    id === 'vault.secret-emergency-revoke'
      ? 'This Token cannot do an emergency withdrawal. Sign in to OpenKit in the Web and choose the emergency withdrawal there, or use an administrator Token with the operations delegation.'
      : 'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.';
  return new OperationError('human_session_required', message, 403);
}

function subscriptionRefusal(
  id: OperationId | null,
  input: Record<string, unknown>
): OperationError | null {
  const refusal = subscriptionAdmissionRefusal(id, input);
  return refusal ? new OperationError(refusal.code, refusal.message, 403) : null;
}

function requireCredential(
  id: OperationId | null,
  definition: OperationDefinition,
  entry: OwnedEntry
): void {
  if (takesCredential(definition, entry)) return;
  // The Token learns the way out only after scope authorization, so a caller without the
  // underlying right still receives the ordinary refusal. Local-only login import defers public
  // session and token callers to scope authorization for the same reason.
  if (entry.kind === 'public' && id === 'provider-subscription.login-import') return;
  if (
    entry.kind === 'public' &&
    entry.actor.kind === 'token' &&
    explainsTokenRefusal(id, definition) &&
    definition.scope.kind !== 'actor-quick-chat-workspace'
  )
    return;
  if (entry.kind === 'coordinator' && id === 'goal.intent.revise')
    throw new OperationError(
      'coordinator_authority_denied',
      'Only a person may revise Goal intent.',
      403
    );
  throw definition.scope.kind === 'server' ? administratorRequired() : denied();
}

/** Selects the facts that decide what one person may do, in one Workspace or outside any. */
export function workspaceAuthority(
  owner: OperationAdmissionOwner,
  actor: Actor,
  workspaceId?: string
): WorkspaceMembershipQuerySelector {
  const selection = {
    memberUserIds: [actor.userId],
    actor: authorityActorFromActor(actor),
    ...policyAuthorFacts(owner, workspaceId),
  };
  return workspaceId
    ? { mode: 'workspace', workspaceId, ...selection }
    : { mode: 'none', ...selection };
}

interface AdmissionTarget {
  readonly workspaceId?: string;
  readonly lineage?: OperationLineage;
}

/** Finds the Workspace of a call before its authority facts are read. */
async function resolveWorkspace(
  owner: OperationAdmissionOwner,
  definition: OperationDefinition,
  input: Record<string, unknown>,
  entry: OwnedEntry
): Promise<AdmissionTarget> {
  const { scope } = definition;
  switch (scope.kind) {
    case 'body-workspace':
      return { workspaceId: text(input, scope.field) };
    case 'actor-quick-chat-workspace': {
      if (entry.kind !== 'public') throw denied();
      return {
        workspaceId: await requireReader(owner, 'personalWorkspace')(entry.actor.userId),
      };
    }
    case 'opaque-child-workspace': {
      if (scope.childOwner === 'pending-request') return { workspaceId: text(input, scope.field) };
      const lineage = await requireReader(
        owner,
        scope.childOwner === 'automation' ? 'automation' : 'attempt'
      )(text(input, scope.childField));
      if (!lineage) throw denied();
      return { workspaceId: lineage.workspaceId, lineage };
    }
    case 'authorized-workspace-set':
      return entry.kind === 'coordinator' ? { workspaceId: entry.workspaceId } : {};
    case 'config-scope': {
      if (entry.kind !== 'public') throw denied();
      const request = parseConfigScopeRequest(operationIdOf(definition), input);
      if (!request) return {};
      const requirement = resolveConfigScopeAuthority(request, entry.actor.userId);
      return requirement.target.kind === 'workspace'
        ? { workspaceId: requirement.target.workspaceId }
        : {};
    }
    default: {
      const id = operationIdOf(definition);
      if (
        entry.kind === 'public' &&
        (id === 'config.export' || id === 'config.bundle-export' || id === 'config.bundle-apply')
      ) {
        const request = parseConfigScopeRequest(id, input);
        if (request) {
          const requirement = resolveConfigScopeAuthority(request, entry.actor.userId);
          if (requirement.target.kind === 'workspace') {
            return { workspaceId: requirement.target.workspaceId };
          }
        }
      }
      // User and server operations can still name the Workspace that they change.
      const { workspaceId } = { ...(input.catalogScope as object | undefined), ...input } as Record<
        string,
        unknown
      >;
      return typeof workspaceId === 'string' ? { workspaceId } : {};
    }
  }
}

/**
 * Whether the authority over the server alone decides the call, although it names a Workspace.
 *
 * Core then reads no member of that Workspace. An administrator needs these operations exactly when
 * its database cannot be read.
 */
const isDecidedByServer = (id: OperationId | null, { scope, target }: OperationDefinition) =>
  scope.kind === 'server' &&
  (target.kind === 'deployment' || id === 'workspace.retire-quarantined');

/** Selects the smallest set of authority facts that decides the call. */
function selectAuthority(
  owner: OperationAdmissionOwner,
  id: OperationId | null,
  definition: OperationDefinition,
  input: Record<string, unknown>,
  entry: OwnedEntry,
  workspaceId: string | undefined
): WorkspaceMembershipQuerySelector {
  const actorId =
    entry.kind === 'worker' ? responsibleUserIdForActor(entry.actor) : entry.actor.userId;
  const memberUserIds = [
    actorId,
    input.memberUserId,
    input.targetUserId,
    input.ownerUserId,
  ].flatMap((candidate) => {
    const parsed = UserIdSchema.safeParse(candidate);
    return parsed.success ? [parsed.data] : [];
  });
  const invitationId = input.invitationId;
  const authors = policyAuthorFacts(owner, workspaceId);
  const configTargetUserId = (() => {
    if (
      entry.kind !== 'public' ||
      (definition.scope.kind !== 'config-scope' &&
        id !== 'config.export' &&
        id !== 'config.bundle-export' &&
        id !== 'config.bundle-apply')
    )
      return undefined;
    const request = parseConfigScopeRequest(id, input);
    if (!request) return undefined;
    const requirement = resolveConfigScopeAuthority(request, entry.actor.userId);
    return requirement.target.kind === 'user' && 'userId' in requirement.target
      ? requirement.target.userId
      : undefined;
  })();
  const extraUserIds = [
    ...(authors.extraUserIds ?? []),
    ...(definition.scope.kind === 'user' &&
    id?.startsWith('vault.') &&
    typeof input.targetUserId === 'string'
      ? [input.targetUserId]
      : []),
    ...(configTargetUserId ? [configTargetUserId] : []),
  ];
  const selection = {
    memberUserIds,
    ...(entry.kind === 'public' &&
    (id === 'credential.list' || id === 'credential.revoke' || id === 'turn.interrupt')
      ? { policyRead: 'self-protection' as const }
      : entry.kind === 'public' && id === 'permission.decision-read'
        ? { policyRead: 'decision-comparison' as const }
        : {}),
    ...(entry.kind === 'worker' ? {} : { actor: authorityActorFromActor(entry.actor) }),
    ...(typeof invitationId === 'string' && invitationId.length > 0 && invitationId.length <= 128
      ? { invitationId }
      : {}),
    ...(id === 'workspace.my-invitation-list' && actorId ? { inviteeUserId: actorId } : {}),
    ...(id === 'workspace.member-list' ? { listMembers: true } : {}),
    ...(id === 'workspace.invitation-list' ? { listInvitations: true } : {}),
    ...authors,
    ...(extraUserIds.length > 0 ? { extraUserIds } : {}),
  };
  const everyWorkspace =
    (definition.scope.kind === 'authorized-workspace-set' && entry.kind !== 'coordinator') ||
    definition.target.kind === 'invitation' ||
    (!workspaceId && id?.startsWith('workspace.') === true);
  if (isDecidedByServer(id, definition)) return { mode: 'none', ...selection };
  if (everyWorkspace) return { mode: 'all', ...selection };
  const parsed = WorkspaceIdSchema.safeParse(workspaceId);
  return parsed.success
    ? { mode: 'workspace', workspaceId: parsed.data, ...selection }
    : { mode: 'none', ...selection };
}

/**
 * Checks everything about a call that needs no authority facts, and returns its admission.
 *
 * `run` reads the current facts off the main thread and then decides synchronously where it can. A
 * second `run` is a complete new check; it never uses the facts of the first one.
 */
export async function prepareOperation(
  owner: OperationAdmissionOwner,
  definition: OperationDefinition,
  value: unknown,
  entry: OperationInvocationContext
): Promise<OperationAdmission> {
  if ((entry.kind === 'bootstrap') !== operationUsesBootstrapSecret(definition))
    throw new OperationError('core.auth.unauthenticated', 'Authentication required.', 401);
  const input = parseOperationInput(definition, value, entry);
  if (entry.kind === 'bootstrap') {
    return { run: async (use) => await use({ input, context: entry }) };
  }
  const id = operationIdOf(definition);
  requireCredential(id, definition, entry);
  const target = await resolveWorkspace(owner, definition, input, entry);
  const selector = selectAuthority(owner, id, definition, input, entry, target.workspaceId);
  const check = <T>(
    use: (admitted: {
      input: Record<string, unknown>;
      context: AdmittedOperationContext;
    }) => T | Promise<T>,
    selection = selector
  ): Promise<T> =>
    withWorkerWorkspaceMembership(owner, selection, async () => {
      try {
        await entry.recheckEntry?.();
        const context = await admit(owner, { id, definition, input, entry, target });
        if (
          selection.policyRead === 'decision-comparison' &&
          target.workspaceId &&
          !readAdmittedWorkspacePolicy(owner, target.workspaceId) &&
          (context.caller.kind !== 'user' || !context.caller.isDeploymentAdministrator)
        ) {
          throw new OperationError(
            'policy_admission_unavailable',
            'Workspace Policy is unavailable.',
            503
          );
        }
        await entry.recheckEntry?.();
        return await use({ input, context });
      } catch (error) {
        if (error instanceof OperationError && error.code === 'human_session_required') {
          const spendingMessage = subscriptionSpendingRefusalMessage(error.storageCheck);
          if (spendingMessage) {
            throw new OperationError('human_session_required', spendingMessage, 403, {
              cause: error,
            });
          }
        }
        // A person whose session ended meanwhile learns that, not that the access is missing.
        if (entry.kind !== 'public') throw error;
        throw classifyUnusableCredentialDenial(owner, entry.actor, error);
      }
    });
  return {
    run: (use) =>
      check(async ({ context: admitted }) => {
        const recheck = <T>(project: (current: AdmittedOperationContext) => T) =>
          check(({ context: current }) => {
            const { scope, caller, approvalRequirement, mayReadActions, mayCallActions } = current;
            // Storage read with the rights of then, so an answer can hold more than is open now.
            if (!definition.mutating && mayReadLess(caller, admitted.caller))
              throw new OperationError(
                'access_changed',
                'Your access changed while Core answered. Send the request again.',
                409
              );
            Object.assign(context, {
              scope,
              approvalRequirement,
              mayReadActions,
              mayCallActions,
            });
            // Only schedule mutations consume the refreshed Thread restrictions at their write.
            if (
              id === 'automation.create' ||
              id === 'automation.update' ||
              id === 'automation.delete'
            )
              Object.assign(context, { caller });
            return project(current);
          });
        const recheckAdmission = () => recheck(() => undefined);
        // Only the admitted Worker identifies the starter and Token issuers. Select their Core
        // User records as well as their memberships; the decision still checks current authority.
        const actionCaller = admitted.actionCaller;
        const actionSelector =
          actionCaller?.kind === 'worker'
            ? {
                ...selector,
                extraUserIds: [
                  ...new Set([
                    ...(selector.extraUserIds ?? []),
                    actionCaller.starterUserId,
                    ...(actionCaller.issuerUserIds ?? []),
                  ]),
                ],
              }
            : selector;
        const context: AdmittedOperationContext = {
          ...admitted,
          recheckAdmission,
          ...(admitted.appActionDecision ? { recheckActionDiscovery: recheck } : {}),
          ...(actionCaller
            ? {
                checkAction: ({ target, operation }) =>
                  check(({ context: current }) => {
                    if (
                      !current.actionCaller ||
                      current.scope.kind !== 'workspace' ||
                      current.scope.workspaceId !== target.workspaceId
                    )
                      throw denied();
                    if (
                      current.kind === 'worker' &&
                      target.origin === 'connector' &&
                      !current.workerConnectorPins?.some(
                        (pin) =>
                          pin.scope.kind === 'server' &&
                          target.sourceScope === 'server' &&
                          pin.entryId === target.sourceId &&
                          pin.version === target.actionVersion &&
                          pin.bindingRevision === target.connectionRevision
                      )
                    )
                      throw denied();
                    return evaluateActionAuthority(owner, {
                      caller: current.actionCaller,
                      operation,
                      target,
                    });
                  }, actionSelector),
              }
            : {}),
        };
        const answer = await use({ input, context });
        if (!definition.mutating && context.scope.kind === 'workspace')
          await recheckAdmission().catch(async (error: unknown) => {
            // An answer that is a stream holds an open source.
            if (answer instanceof Response) await answer.body?.cancel();
            throw error;
          });
        return answer;
      }),
  };
}

interface AdmissionCall {
  readonly id: OperationId | null;
  readonly definition: OperationDefinition;
  readonly input: Record<string, unknown>;
  readonly entry: OwnedEntry;
  readonly target: AdmissionTarget;
}

/** Who acts in one call, by the authority facts that are loaded now. */
interface Caller<Entry extends OwnedEntry = OwnedEntry> {
  readonly entry: Entry;
  readonly actorRef: AdmittedOperationContext['actorRef'];
  readonly token: OpenKitAccessTokenRecord | null;
  readonly memory: 'read' | 'create' | undefined;
}

function identify<Entry extends OwnedEntry>(
  owner: OperationAdmissionOwner,
  id: OperationId | null,
  entry: Entry
): Caller<Entry> {
  if (entry.kind === 'worker')
    return { entry, actorRef: entry.actor, token: null, memory: undefined };
  if (entry.kind === 'coordinator') {
    return {
      entry,
      actorRef: {
        kind: 'agent',
        id: GOAL_COORDINATOR_AGENT_ID,
        responsibleUserId: entry.actor.userId,
      },
      token: null,
      memory: undefined,
    };
  }
  const { actor } = entry;
  const token =
    actor.kind === 'token' && actor.tokenId
      ? (resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.tokensById[actor.tokenId] ?? null)
      : null;
  if (actor.kind === 'token' && token?.ownerUserId !== actor.userId) throw denied();
  // A memory client acts for its person's own memory only. Each call gets its own actor for that.
  const memory = memoryClientOperationClass(id);
  const isMemoryClient =
    memory && entry.kind === 'public' && token?.scope === 'user' && token.principalRef;
  return {
    entry: isMemoryClient
      ? { ...entry, delivery: 'model', actor: { ...actor, selfMemoryAccess: memory } }
      : entry,
    actorRef: token ? accessTokenActor(token) : { kind: 'user', id: actor.userId },
    token,
    memory,
  };
}

/** Maps the failed entry-class limit name to its concrete refusal after scope authorization. */
function entryClassRefusal(
  id: OperationId | null,
  input: Record<string, unknown>,
  failedClass: string,
  entry: OwnedEntry
): OperationError {
  switch (failedClass) {
    case 'client-scope':
      return new OperationError(
        'token_scope_not_for_mcp',
        'A server administrator Token cannot be used for MCP. Choose a Workspace scope.',
        400
      );
    case 'cascade-confirmation':
      return new OperationError(
        'human_session_required',
        'A signed-in person must confirm this in OpenKit.',
        403
      );
    case 'identity':
    case 'issuance':
      return entry.kind === 'public' && entry.actor.kind === 'token'
        ? (subscriptionRefusal(id, input) ?? humanSessionRequired(id))
        : denied();
    case 'supply':
      return subscriptionRefusal(id, input) ?? denied();
    default:
      return denied();
  }
}

/** Whether this way into Core may carry the operation at all, whatever the person may do. */
async function refusedEntryClassOf(
  owner: OperationAdmissionOwner,
  id: OperationId | null,
  definition: OperationDefinition,
  input: Record<string, unknown>,
  { entry, actorRef, token }: Caller
): Promise<string | null> {
  return refusedEntryClass({
    operationId: id,
    policyOperation: definition.policyOperation,
    input: {
      scope: input.scope,
      forMcpClient: input.forMcpClient,
      injectionPath: input.injectionPath,
      kind: input.kind,
      confirmCascadeDigest: input.confirmCascadeDigest,
      ...(input.key !== undefined ? { key: input.key } : {}),
      ...(input.scopeKind !== undefined ? { scopeKind: input.scopeKind } : {}),
      ...(input.manifest !== undefined ? { manifest: input.manifest } : {}),
    },
    actor: entry.kind === 'public' ? entry.actor : null,
    modelRole: modelRoleOf(entry),
    principal: `${actorRef.kind}:${actorRef.id}`,
    administrator: entry.kind === 'public' && isCurrentDeploymentAdministrator(owner, entry.actor),
    delegated: token?.principalRef?.delegation === 'operations',
    ...(id === 'nanohost.enroll' && entry.kind === 'public' && entry.actor.kind === 'token'
      ? { ceremony: await requireReader(owner, 'bootstrapAuthority')(entry.actor) }
      : {}),
  });
}

/** Decides one call against the authority facts that are loaded now. */
async function admit(
  owner: OperationAdmissionOwner,
  call: AdmissionCall
): Promise<AdmittedOperationContext> {
  const { id, definition, input } = call;
  const caller = identify(owner, id, call.entry);
  const { entry, actorRef, token } = caller;
  if (token?.principalRef?.channel && id !== 'workspace.list' && id !== 'attention.list')
    throw denied();

  // A refused conversation is recorded for its Workspace, so that operation is checked after its scope.
  const conversation = id === 'conversation.submit';
  if (!conversation) await requireExposure(owner, { ...call, entry });
  const admission = await admitScope(owner, { ...call, entry }, caller);
  if (entry.kind === 'public' && !takesCredential(definition, entry)) {
    if (id === 'provider-subscription.login-import') {
      throw new OperationError(
        entry.actor.kind === 'token' ? 'human_session_required' : 'deployment_admin_required',
        LOGIN_IMPORT_LOCAL_ONLY_MESSAGE,
        403
      );
    }
    if (entry.actor.kind === 'token') throw humanSessionRequired(id);
  }
  const failedClass = await refusedEntryClassOf(owner, id, definition, input, caller);
  if (failedClass !== null) throw entryClassRefusal(id, input, failedClass, entry);
  if (conversation) await requireExposure(owner, { ...call, entry }, admission.scope);

  const changed = definition.mutationTarget
    ? mutationWorkspace(owner, { ...call, entry })
    : admission.changesWorkspaceId;
  if (changed) {
    const lifecycle = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.workspaces[changed]
      ?.lifecycleState;
    if (lifecycle && lifecycle !== 'active') throw frozenWorkspace(changed);
  }
  if (AGENT_WORK.has(id) && !PAUSE_AFTER_REPEAT_LOOKUP.has(id)) requireAgentWork(owner);

  const { observeSuccessStatus } = entry;
  const admittedActorRef =
    entry.kind === 'worker' && admission.worker
      ? ({
          kind: 'agent',
          id: admission.worker.agentId,
          responsibleUserId: responsibleUserIdForActor(entry.actor),
        } as const)
      : actorRef;
  const delegatedBy =
    entry.kind === 'worker'
      ? admission.worker?.delegatedBy
      : resolveDelegatedBy({ kind: 'direct', actor: admittedActorRef });
  let actionCaller: ActionAuthorityCaller | undefined;
  let workerConnectorPins: WorkerEntry['workerConnectorPins'];
  if (
    id === 'action.read' ||
    id === 'action.call' ||
    id === 'action.search' ||
    id === 'action.describe'
  ) {
    if (entry.kind === 'public') {
      actionCaller = {
        kind: entry.actor.kind === 'token' ? 'delegated' : 'direct',
        actor: entry.actor,
        actorRef: admittedActorRef,
      };
    } else if (entry.kind === 'worker' && admission.worker) {
      const starterUserId = responsibleUserIdForActor(entry.actor);
      if (!starterUserId) throw denied();
      const workerId = admission.worker.agentId;
      const manifests = owner.runtimeConfig
        .current()
        .agentManifests.filter((item) => item.id === workerId);
      const selected = manifests.length === 1 ? manifests[0]?.connectors : undefined;
      workerConnectorPins = (entry.workerConnectorPins ?? []).filter(
        (pin) => pin.scope.kind === 'server' && selected?.includes(pin.entryId)
      );
      actionCaller = {
        kind: 'worker',
        actorRef: admittedActorRef,
        agentId: admission.worker.agentId,
        starterUserId,
        issuerUserIds: admission.worker.people,
        processId: entry.lineage.turnId,
        // The Gateway resolves only the exact accepted Turn pin with a live Worker audience.
        workerGrantAllowed: workerConnectorPins.length > 0,
      };
    }
  }
  return {
    ...entry,
    ...(actionCaller ? { actionCaller } : {}),
    ...(entry.kind === 'worker' && workerConnectorPins ? { workerConnectorPins } : {}),
    actorRef: admittedActorRef,
    ...(delegatedBy === undefined ? {} : { delegatedBy }),
    caller: admission.caller,
    modelRole: modelRoleOf(entry),
    ...(entry.kind === 'public'
      ? { authentication: auditAuthenticationFromActor(entry.actor) }
      : {}),
    scope: admission.scope,
    ...(admission.isCurrentUserAuthorized && {
      isCurrentUserAuthorized: admission.isCurrentUserAuthorized,
    }),
    ...(admission.configAuthority ? { configAuthority: admission.configAuthority } : {}),
    delivery: entry.kind === 'public' ? (entry.delivery ?? 'human') : 'model',
    ...(admission.lineage ? { resolvedLineage: admission.lineage } : {}),
    ...(admission.approvalRequirement
      ? { approvalRequirement: admission.approvalRequirement }
      : {}),
    ...(SHOWS_ACTIONS.has(id) && admission.scope.kind === 'workspace'
      ? {
          appActionDecision: appDiscovery(
            owner,
            entry,
            admission.scope.workspaceId,
            admission.worker
          ),
          mayReadActions: await mayAlsoCall(
            owner,
            call.entry,
            admission.scope.workspaceId,
            'action.read'
          ),
          mayCallActions: await mayAlsoCall(
            owner,
            call.entry,
            admission.scope.workspaceId,
            'action.call'
          ),
        }
      : {}),
    observeSuccessStatus: (status) => {
      if (!(definition.successStatuses ?? [definition.successStatus]).includes(status))
        throw new OperationError(
          'invalid_operation_output',
          'Operation returned an undeclared success status. Inspect the effect outcome; response validation does not undo committed effects.',
          500
        );
      observeSuccessStatus?.(status);
    },
  } as AdmittedOperationContext;
}

function modelRoleOf(entry: OwnedEntry): 'coordinator' | 'worker' | 'other' | null {
  if (entry.kind !== 'public') return entry.kind;
  return entry.delivery === 'model' ? 'other' : null;
}

function requireAgentWork(owner: OperationAdmissionOwner): void {
  requireAgentWorkNotPaused(owner.runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
}

const isExposed = (owner: OperationAdmissionOwner, { exposure }: OperationDefinition): boolean =>
  PolicyInterception.isExposureAvailable({
    coreDb: owner,
    exposure,
  });

/** Refuses an operation whose group an administrator turned off. */
async function requireExposure(
  owner: OperationAdmissionOwner,
  { definition, input, entry }: AdmissionCall,
  scope?: AdmittedOperationScope
): Promise<void> {
  if (isExposed(owner, definition)) return;
  if (scope?.kind === 'workspace' && entry.kind === 'public')
    await owner.readers.refusedConversation?.({
      actor: entry.actor,
      workspaceId: scope.workspaceId,
      threadId: text(input, 'threadId'),
      requestId: text(input, 'requestId'),
    });
  throw new OperationError('route_group_unavailable', 'Resource is unavailable.', 403);
}

interface ScopeAdmission {
  readonly scope: AdmittedOperationScope;
  readonly caller: StorageCaller;
  readonly worker?: WorkerPermission | undefined;
  readonly lineage?: OperationLineage | undefined;
  readonly approvalRequirement?: ApprovalRequirement | undefined;
  /** Workspace that the operation changes. It must be active. */
  readonly changesWorkspaceId?: string;
  readonly isCurrentUserAuthorized?: () => boolean;
  readonly configAuthority?: AdmittedConfigAuthority | undefined;
}

/** @throws DeploymentAdminRequiredError when the caller is not an administrator now. */
function permitsServer(
  owner: OperationAdmissionOwner,
  actor: Actor,
  id: OperationId | null,
  { target, policyOperation, mutating }: OperationDefinition
): boolean {
  const family = target.kind === 'server' ? target.family : undefined;
  if (
    evaluateProductAuthorization(
      owner,
      actor,
      { kind: 'server', family },
      policyOperation,
      mutating
    ).effect !== 'allow'
  )
    return false;
  if (INTERNAL_MODEL_TURN_OPERATIONS.has(id)) {
    return (
      evaluateProductAuthorization(owner, actor, { kind: 'server', family }, 'turn.run', mutating)
        .effect === 'allow' &&
      evaluateProductAuthorization(owner, actor, { kind: 'server' }, 'llm.gateway.use', mutating)
        .effect === 'allow'
    );
  }
  return true;
}

function personCaller(owner: OperationAdmissionOwner, actor: Actor) {
  return {
    kind: 'user' as const,
    userId: actor.userId,
    isDeploymentAdministrator: isCurrentDeploymentAdministrator(owner, actor),
  };
}

const USER_CALLING_WORKSPACE_THREAD_OPERATIONS: ReadonlySet<OperationId | null> = new Set([
  'memory.ask',
  'memory.search',
  'memory.tell',
  'memory.maintain',
]);

const USER_PERSONAL_WORKSPACE_THREAD_OPERATIONS: ReadonlySet<OperationId | null> = new Set([
  'memory.tell',
  'memory.maintain',
  'memory.create',
  'memory.update',
  'memory.proposal.decide',
  'memory.notebook.restore',
]);

function mergeClosedThreads(left: ClosedThreads, right: ClosedThreads): ClosedThreads {
  return {
    threadIds: [...new Set([...left.threadIds, ...right.threadIds])],
    restrictedThreadIds: [...new Set([...left.restrictedThreadIds, ...right.restrictedThreadIds])],
    workspaceIds: [...new Set([...left.workspaceIds, ...right.workspaceIds])],
    restrictedBoundaries: {
      ...(left.restrictedBoundaries ?? {}),
      ...(right.restrictedBoundaries ?? {}),
    },
  };
}

function mergeThreadReaderCallers(left: StorageCaller, right: StorageCaller): StorageCaller {
  if (left.kind !== 'user' || right.kind !== 'user') return left;
  const closed =
    left.closed && right.closed
      ? mergeClosedThreads(left.closed, right.closed)
      : (left.closed ?? right.closed);
  return {
    kind: 'user',
    userId: left.userId,
    isDeploymentAdministrator: left.isDeploymentAdministrator && right.isDeploymentAdministrator,
    ...(closed ? { closed } : {}),
  };
}

/** The caller of a call that may read Threads: whose authority, less what a resource Policy closes. */
async function threadReader(
  owner: OperationAdmissionOwner,
  entry: OwnedEntry,
  workspaceIds: readonly string[],
  worker: WorkerPermission = null
): Promise<StorageCaller> {
  const person =
    entry.kind === 'worker'
      ? {
          kind: 'user' as const,
          userId: responsibleUserIdForActor(entry.actor) ?? '',
          isDeploymentAdministrator: worker?.authority === 'administrator',
        }
      : personCaller(owner, entry.actor);
  const closed = await closedThreadsOf(owner, entry, workspaceIds, worker);
  return closed ? { ...person, closed } : person;
}

async function admitScope(
  owner: OperationAdmissionOwner,
  call: AdmissionCall,
  callerFacts: Caller
): Promise<ScopeAdmission> {
  const { memory, token } = callerFacts;
  const { definition, entry } = call;
  switch (definition.scope.kind) {
    case 'user': {
      if (entry.kind !== 'public') throw denied();
      const { actor } = entry;
      const selfProtective = call.id !== null && SELF_PROTECTIVE_OPERATIONS.has(call.id);
      const needsModelTurn = INTERNAL_MODEL_TURN_OPERATIONS.has(call.id);
      const targetUser =
        call.id?.startsWith('vault.') && typeof call.input.targetUserId === 'string'
          ? call.input.targetUserId
          : actor.userId;
      const isCurrentUserAuthorized = () =>
        targetUser !== actor.userId
          ? evaluateOwnedUserOperation(
              owner,
              actor,
              targetUser,
              definition.policyOperation,
              definition.mutating
            ).effect === 'allow'
          : isCanonicalUserOperationAuthorized(
              owner,
              actor,
              definition.policyOperation,
              call.id?.startsWith('vault.') ? definition.mutating : memory === 'create',
              selfProtective
            ) &&
            (!needsModelTurn ||
              (isCanonicalUserOperationAuthorized(owner, actor, 'turn.run', definition.mutating) &&
                isCanonicalUserOperationAuthorized(
                  owner,
                  actor,
                  'llm.gateway.use',
                  definition.mutating
                )));
      if (!isCurrentUserAuthorized()) throw denied();
      const personalWorkspaceId = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.users[
        actor.userId
      ]?.personalWorkspaceId;
      const callingWorkspaceId = USER_CALLING_WORKSPACE_THREAD_OPERATIONS.has(call.id)
        ? call.target.workspaceId
        : undefined;
      const needsPersonalThread =
        Boolean(personalWorkspaceId) && USER_PERSONAL_WORKSPACE_THREAD_OPERATIONS.has(call.id);
      const personalMatchesCalling =
        Boolean(personalWorkspaceId) && personalWorkspaceId === callingWorkspaceId;
      // Load only the exact calling and/or personal Workspace Policy needed for Memory Thread
      // checks so user operations that need no Thread stay working if a Workspace cannot open.
      const outerWorkspaceIds = [
        ...(callingWorkspaceId ? [callingWorkspaceId] : []),
        ...(personalWorkspaceId && !needsPersonalThread && !personalMatchesCalling
          ? [personalWorkspaceId]
          : []),
      ];
      let caller = await threadReader(owner, entry, outerWorkspaceIds);
      const callingClosed =
        callingWorkspaceId !== undefined &&
        caller.kind === 'user' &&
        (caller.closed?.workspaceIds.includes(callingWorkspaceId) ?? false);
      if (personalWorkspaceId && needsPersonalThread && !personalMatchesCalling) {
        const personalCaller = callingClosed
          ? await threadReader(owner, entry, [personalWorkspaceId])
          : await withWorkerWorkspaceMembership(
              owner,
              workspaceAuthority(owner, actor, personalWorkspaceId),
              () => threadReader(owner, entry, [personalWorkspaceId])
            );
        caller = mergeThreadReaderCallers(caller, personalCaller);
      }
      return {
        scope: { kind: 'user' },
        caller,
        isCurrentUserAuthorized,
      };
    }
    case 'server': {
      if (entry.kind !== 'public') throw denied();
      if (
        call.id === 'config.export' ||
        call.id === 'config.bundle-export' ||
        call.id === 'config.bundle-apply'
      ) {
        return admitConfigOperation(owner, call.id, call.input, entry);
      }
      try {
        if (!permitsServer(owner, entry.actor, call.id, definition)) throw denied();
      } catch (error) {
        if (!(error instanceof DeploymentAdminRequiredError)) throw error;
        const { code, message, status } = administratorRequired();
        throw new OperationError(code, message, status, { cause: error });
      }
      const personalWorkspaceId = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.users[
        entry.actor.userId
      ]?.personalWorkspaceId;
      // Preparation and recovery read the administrator's Thread. Activation reads its candidate.
      // Other deployment operations must still work when a Workspace cannot be opened.
      const readCaller = () =>
        threadReader(owner, entry, personalWorkspaceId ? [personalWorkspaceId] : []);
      const needsAdministrationThread =
        call.id === 'worker-environment.prepare' ||
        call.id === 'worker-environment.recover' ||
        call.id === 'worker-environment.activate';
      const caller =
        personalWorkspaceId && needsAdministrationThread
          ? await withWorkerWorkspaceMembership(
              owner,
              workspaceAuthority(owner, entry.actor, personalWorkspaceId),
              readCaller
            )
          : await readCaller();
      return {
        scope: { kind: 'server' },
        caller,
        ...(call.id === 'runtime.tls-renew'
          ? { configAuthority: { allowChannelRefusalRemoval: true } }
          : {}),
      };
    }
    case 'config-scope': {
      if (entry.kind !== 'public') throw denied();
      return admitConfigOperation(owner, call.id, call.input, entry);
    }
    case 'authorized-workspace-set': {
      if (entry.kind === 'worker') throw denied();
      const workspaceIds =
        entry.kind === 'coordinator'
          ? [await admitCoordinatorWorkspace(owner, definition, entry)]
          : authorizedWorkspaceSet(owner, entry.actor, definition);
      // The inbox projects only IDs. Close all Threads here instead of waiting for every
      // Workspace's audiences. Each attention.list obtains its own Thread restrictions.
      const caller = token?.principalRef?.channel
        ? {
            ...personCaller(owner, entry.actor),
            closed: { workspaceIds, threadIds: [], restrictedThreadIds: [] },
          }
        : await threadReader(owner, entry, workspaceIds);
      return { scope: { kind: 'authorized-workspace-set', workspaceIds }, caller };
    }
    default:
      return admitWorkspace(owner, call, callerFacts);
  }
}

/** Admits any of the eight `config.*` operations through the single config-scope authority owner. */
async function admitConfigOperation(
  owner: OperationAdmissionOwner,
  id: OperationId | null,
  input: Record<string, unknown>,
  entry: PublicEntry
): Promise<ScopeAdmission> {
  const request = parseConfigScopeRequest(id, input);
  if (!request) throw denied();
  const requirement = resolveConfigScopeAuthority(request, entry.actor.userId);
  let diagnoseOwnedScope:
    | { readonly ownerUserId: string; readonly assertAdmitted: () => void }
    | undefined;
  let checkWorkspaceLifecycle: (() => boolean) | undefined;
  if (requirement.target.kind === 'workspace') {
    const workspaceId = requirement.target.workspaceId;
    const registered = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.workspaces[workspaceId];
    checkWorkspaceLifecycle = () => {
      const terminal = registered?.lifecycleState === 'deleted';
      const pending = registered?.status === 'deleting' && registered.lifecycleState === 'archived';
      const drainingDelete =
        registered?.status === 'deleting' &&
        registered.lifecycleState === 'archiving' &&
        registered.deleteAfter === 1;
      return !(terminal || pending || drainingDelete);
    };
    if (registered?.generation != null) {
      diagnoseOwnedScope = {
        ownerUserId: registered.ownerUserId,
        assertAdmitted: () => assertScopeAdmitted(owner.dataRoot, 'workspace', workspaceId),
      };
    }
  }
  const decision = evaluateConfigScopeAuthority(owner, entry.actor, requirement, {
    diagnoseOwnedScope,
    checkWorkspaceLifecycle,
  });
  if (!decision.allowed) {
    if (decision.adminRequired) {
      const { code, message, status } = administratorRequired();
      throw new OperationError(code, message, status);
    }
    throw denied();
  }
  if (decision.targetKind === 'server') {
    return {
      scope: { kind: 'server' },
      caller: await threadReader(owner, entry, []),
      configAuthority: decision.authority,
    };
  }
  if (decision.targetKind === 'user') {
    return {
      scope: { kind: 'user' },
      caller: await threadReader(owner, entry, []),
      isCurrentUserAuthorized: () =>
        evaluateConfigScopeAuthority(owner, entry.actor, requirement).allowed,
      configAuthority: decision.authority,
    };
  }
  assertScopeAdmitted(owner.dataRoot, 'workspace', decision.workspaceId);
  return {
    scope: { kind: 'workspace', workspaceId: decision.workspaceId },
    caller: await threadReader(owner, entry, [decision.workspaceId]),
    ...(requirement.mutating ? { changesWorkspaceId: decision.workspaceId } : {}),
    configAuthority: decision.authority,
  };
}

/** A coordinator sees only its own Workspace, while its Goal is open. */
async function admitCoordinatorWorkspace(
  owner: OperationAdmissionOwner,
  definition: OperationDefinition,
  entry: CoordinatorEntry
): Promise<string> {
  if (!authorizeWorkspace(owner, entry.actor, entry.workspaceId, definition)) throw denied();
  await requireReader(owner, 'coordinatorGoal')(entry);
  await requireThreadAccess(
    owner,
    entry,
    entry.workspaceId,
    entry.threadId,
    definition.policyOperation
  );
  return entry.workspaceId;
}

// A grant request follows the Thread audience. Once the request is visible the Vault
// checks vault.admin for both the decision and issuance, including personal items.
function admissionPolicyOperation(
  id: OperationId | null,
  definition: OperationDefinition
): OperationDefinition['policyOperation'] {
  return id === 'vault.grant-issue' ? 'vault.read' : definition.policyOperation;
}

async function admitWorkspace(
  owner: OperationAdmissionOwner,
  call: AdmissionCall,
  caller: Caller
): Promise<ScopeAdmission> {
  const { id, definition, input, entry } = call;
  const { dataRoot } = owner;
  const admissionOp = admissionPolicyOperation(id, definition);
  let lineage = call.target.lineage;
  const workspaceId = call.target.workspaceId;
  if (!workspaceId) throw denied();
  if (entry.kind === 'worker' && workspaceId !== entry.lineage.workspaceId) throw denied();

  const registered = resolveWorkspaceAuthoritySnapshot(dataRoot)?.workspaces[workspaceId];
  const terminal = registered?.lifecycleState === 'deleted';
  const pending = registered?.status === 'deleting' && registered.lifecycleState === 'archived';
  const drainingDelete =
    registered?.status === 'deleting' &&
    registered.lifecycleState === 'archiving' &&
    registered.deleteAfter === 1;
  const deletionAccess = terminal || pending || drainingDelete;
  // Admission grants only the named operation. Storage binds replay to its original person and request.
  if (
    deletionAccess &&
    (entry.kind !== 'public' ||
      !(
        (drainingDelete ? id === 'workspace.unarchive' : id === 'workspace.delete') ||
        id === 'workspace.archive' ||
        (pending && id === 'workspace.read')
      ) ||
      evaluateProductAuthorization(
        owner,
        entry.actor,
        { kind: 'workspace', workspaceId, deletionAccess: true },
        admissionOp,
        definition.mutating
      ).effect !== 'allow')
  )
    throw denied();
  const permission: WorkspacePermission | null = deletionAccess
    ? { worker: null }
    : await permitWorkspace(owner, definition, entry, workspaceId, input);
  if (
    definition.scope.kind === 'actor-quick-chat-workspace' &&
    (entry.kind !== 'public' || registered?.ownerUserId !== entry.actor.userId)
  )
    throw denied();
  if (!permission) {
    // Only when the caller holds ordinary Workspace read authority now, the operation passes
    // unconditionally with only the read-only write limit lifted (never via a provisional
    // self-protective fallback), and no entry-class limit refuses does admission report
    // write_access_required.
    if (
      !deletionAccess &&
      definition.mutating &&
      entry.kind === 'public' &&
      entry.actor.kind === 'token' &&
      entry.actor.tokenScope === 'workspace-readonly' &&
      takesCredential(definition, entry) &&
      authorizeWorkspace(owner, entry.actor, workspaceId, {
        ...WORKSPACE_READ,
        ...(registered?.generation != null
          ? {
              diagnoseOwnedScope: {
                ownerUserId: registered.ownerUserId,
                assertAdmitted: () => assertScopeAdmitted(owner.dataRoot, 'workspace', workspaceId),
              },
            }
          : {}),
      })
    ) {
      const withoutWriteLimit = await permitWorkspace(
        owner,
        definition,
        entry,
        workspaceId,
        input,
        { ignoreWriteLimit: true }
      );
      if (
        withoutWriteLimit !== null &&
        !withoutWriteLimit.selfProtectiveFallbackError &&
        (await refusedEntryClassOf(owner, id, definition, input, caller)) === null
      ) {
        throw new OperationError(
          'write_access_required',
          'This connection can only read. Approve one with write access.',
          403
        );
      }
    }
    throw denied();
  }
  if (!terminal) {
    assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  }

  const worker = permission?.worker ?? null;
  const requireThread = async (threadId: string): Promise<void> => {
    await requireThreadAccess(owner, entry, workspaceId, threadId, admissionOp, worker);
  };
  if (
    definition.scope.kind === 'opaque-child-workspace' &&
    definition.scope.childOwner === 'pending-request'
  ) {
    if (entry.kind !== 'public') throw denied();
    lineage =
      (await readGateLineage(
        dataRoot,
        await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
        text(input, definition.scope.childField),
        {
          actorId: entry.actor.userId,
          actorAuthority: {
            isDeploymentAdministrator: isCurrentDeploymentAdministrator(owner, entry.actor),
            policyPermits: true,
            policyVersionId: 'admission',
          },
        }
      )) ?? undefined;
    if (!lineage) throw denied();
  }
  if (lineage && lineage.workspaceId !== workspaceId) throw denied();
  if (lineage?.threadId) await requireThread(lineage.threadId);
  const addressed = await admitTarget(
    owner,
    call,
    workspaceId,
    requireThread,
    permission.selfProtectiveFallbackError
  );
  // A Worker that names no Thread still acts from its own one.
  if (entry.kind === 'worker' && !addressed && !lineage?.threadId)
    await requireThread(entry.lineage.threadId);

  return {
    scope: { kind: 'workspace', workspaceId },
    caller: await threadReader(owner, entry, [workspaceId], worker),
    ...(worker ? { worker } : {}),
    lineage,
    approvalRequirement: permission.approvalRequirement,
    ...(needsActiveWorkspace(id, definition) ? { changesWorkspaceId: workspaceId } : {}),
  };
}

/** Whether the operation changes what a Workspace holds, which only an active Workspace allows. */
const needsActiveWorkspace = (
  id: OperationId | null,
  { mutating, target }: OperationDefinition
): boolean =>
  mutating &&
  target.kind !== 'workspace-deletion' &&
  target.kind !== 'workspace-schema' &&
  !LIFECYCLE_MUTATIONS.has(id);

type WorkerPermission = Awaited<ReturnType<NonNullable<AdmissionReaders['worker']>>>;

interface WorkspacePermission {
  readonly worker: WorkerPermission;
  readonly approvalRequirement?: ApprovalRequirement;
  /** When set, only a caller-owned target may proceed; any other target fails with this error. */
  readonly selfProtectiveFallbackError?: OperationError;
}

type AppKey = Extract<OperationInput<'action.call'>['key'], { origin: 'app' }>;

function appConditions(
  owner: OperationAdmissionOwner,
  entry: OwnedEntry,
  workspaceId: string,
  worker: WorkerPermission | undefined,
  key: AppKey
) {
  if (
    entry.kind === 'worker' &&
    (!worker?.agentId || !worker.people?.length || worker.people.some((id) => !id))
  )
    return null;
  return actionConditionsWithDigests(owner, entry, workspaceId, 'action.execute', worker?.people, {
    appId: key.appId,
    actionId: key.actionId,
    ...(entry.kind === 'worker' && worker ? { workerAgentId: worker.agentId } : {}),
  });
}

function appDiscovery(
  owner: OperationAdmissionOwner,
  entry: OwnedEntry,
  workspaceId: string,
  worker: WorkerPermission | undefined
): NonNullable<AdmittedOperationContext['appActionDecision']> {
  return (key) => {
    const conditions = appConditions(owner, entry, workspaceId, worker, key);
    if (!conditions || conditions.some(({ condition }) => condition.effect === 'prohibit'))
      return 'deny';
    if (!conditions.length) return 'allow';
    return entry.kind === 'public' ? 'ask' : 'deny';
  };
}

/** Checks the operation in its Workspace. An action also needs the matching Workspace permission. */
async function permitWorkspace(
  owner: OperationAdmissionOwner,
  definition: OperationDefinition,
  entry: OwnedEntry,
  workspaceId: string,
  input?: Record<string, unknown>,
  options?: { readonly ignoreWriteLimit?: boolean }
): Promise<WorkspacePermission | null> {
  const registered = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.workspaces[workspaceId];
  const id = operationIdOf(definition);
  const channels = id === 'workspace.update' ? input?.channels : undefined;
  // Any active member may refuse Channels, whatever else a Server restriction takes from them (A-COM-40).
  const onlyRefusesChannels =
    channels === 'off' && input?.name === undefined && input?.kind === undefined;
  const unconditionallySelfProtective =
    onlyRefusesChannels ||
    (id !== null && id !== 'turn.interrupt' && SELF_PROTECTIVE_OPERATIONS.has(id));
  const permits = async (
    policyOperation: OperationDefinition['policyOperation'],
    ignoreServerRestrictions = unconditionallySelfProtective
  ): Promise<{ readonly worker: WorkerPermission } | null> => {
    if (entry.kind === 'worker') {
      const worker = await requireReader(owner, 'worker')(entry, policyOperation);
      return worker && { worker };
    }
    const vaultCreatorId =
      policyOperation === 'vault.withdraw' && typeof input?.referenceId === 'string'
        ? await requireReader(owner, 'vaultCreator')(workspaceId, input.referenceId)
        : null;
    return authorizeWorkspace(owner, entry.actor, workspaceId, {
      ...definition,
      ...(options?.ignoreWriteLimit ? { mutating: false } : {}),
      vaultCreatorId,
      policyOperation,
      ...(ignoreServerRestrictions ? { ignoreServerRestrictions: true } : {}),
      ...(entry.kind === 'public' && registered?.generation != null
        ? {
            diagnoseOwnedScope: {
              ownerUserId: registered.ownerUserId,
              assertAdmitted: () => assertScopeAdmitted(owner.dataRoot, 'workspace', workspaceId),
            },
          }
        : {}),
    })
      ? { worker: null }
      : null;
  };
  const policyOperation = admissionPolicyOperation(id, definition);
  let permission: WorkspacePermission | null = null;
  let policyUnavailableError: OperationError | null = null;
  try {
    permission = await permits(policyOperation);
  } catch (error) {
    if (
      id === 'turn.interrupt' &&
      entry.kind === 'public' &&
      error instanceof OperationError &&
      error.code === 'policy_admission_unavailable'
    ) {
      policyUnavailableError = error;
    } else {
      throw error;
    }
  }
  if (!permission && id === 'turn.interrupt' && entry.kind === 'public') {
    const baseline = await permits(policyOperation, true);
    if (baseline) {
      permission = {
        ...baseline,
        selfProtectiveFallbackError: policyUnavailableError ?? denied(),
      };
    }
  }
  if (!permission) return null;
  if (channels === 'on' && !(await permits('workspace.configure'))) return null;
  if (id === 'administration.conversation-submit' && !(await permits('llm.gateway.use')))
    return null;
  if (
    INTERNAL_MODEL_TURN_OPERATIONS.has(id) &&
    (!(await permits('turn.run')) || !(await permits('llm.gateway.use')))
  )
    return null;
  if (!isActionConditionRight(policyOperation)) return permission;
  // The Gateway resolves the exact external target before asking Policy. A Workspace-wide
  // condition alone cannot decide a versioned Connection or a named-person exception.
  const key = input?.key as OperationInput<'action.call'>['key'] | undefined;
  if (key?.origin === 'mcp' || key?.origin === 'connector') {
    return (await permits(
      policyOperation === 'action.execute' ? 'workspace.write' : 'workspace.read'
    ))
      ? permission
      : null;
  }
  const conditions =
    id === 'action.call' && key?.origin === 'app'
      ? appConditions(owner, entry, workspaceId, permission.worker, key)
      : actionConditionsWithDigests(
          owner,
          entry,
          workspaceId,
          policyOperation,
          permission.worker?.people
        );
  if (
    !conditions ||
    conditions.some(({ condition: { effect } }) => effect === 'prohibit') ||
    !(await permits(policyOperation === 'action.execute' ? 'workspace.write' : 'workspace.read'))
  )
    return null;
  return conditions.length === 0
    ? permission
    : {
        ...permission,
        approvalRequirement: {
          policyWrites: admittedPolicyWrites(owner),
          conditions: conditions.map(({ condition, digest }) => ({
            id: condition.id,
            digest,
          })),
        },
      };
}

/** Tells whether the caller of one operation may also run another one in its Workspace. */
async function mayAlsoCall(
  owner: OperationAdmissionOwner,
  entry: OwnedEntry,
  workspaceId: string,
  id: OperationId
): Promise<boolean> {
  const definition: OperationDefinition = OPERATION_DEFINITIONS[id];
  const caller = identify(owner, id, entry);
  const { lifecycleState } =
    resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.workspaces[workspaceId] ?? {};
  if (
    !takesCredential(definition, caller.entry) ||
    !isExposed(owner, definition) ||
    (await refusedEntryClassOf(owner, id, definition, {}, caller)) !== null ||
    (needsActiveWorkspace(id, definition) && lifecycleState !== 'active')
  )
    return false;
  const permission = await permitWorkspace(owner, definition, caller.entry, workspaceId);
  return (
    permission !== null &&
    (entry.kind === 'public' || entry.kind === 'worker' || !permission.approvalRequirement)
  );
}

async function readTurnLineage(
  owner: OperationAdmissionOwner,
  workspaceId: string,
  turnId: string
): Promise<(OperationLineage & { readonly responsibleUserId?: string | null }) | null> {
  try {
    const turn = await getTurnMetadata(
      workspaceHistory(owner.dataRoot, workspaceId, CORE_CALLER),
      turnId
    );
    return {
      workspaceId,
      threadId: turn.threadId,
      responsibleUserId: responsibleUserIdForActor(turn.triggerActor),
    };
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  }
}

/** Checks the Thread or Turn that the input addresses. Returns whether it addressed one. */
async function admitTarget(
  owner: OperationAdmissionOwner,
  { definition: { target }, input, entry }: AdmissionCall,
  workspaceId: string,
  requireThread: (threadId: string) => Promise<void>,
  selfProtectiveFallbackError?: OperationError
): Promise<boolean> {
  switch (target.kind) {
    case 'addressed-thread':
      await requireThread(text(input, target.threadField));
      return true;
    case 'optional-addressed-thread':
      if (input[target.threadField] === undefined) return false;
      await requireThread(text(input, target.threadField));
      return true;
    case 'addressed-turn': {
      const threadId = text(input, target.threadField);
      await requireThread(threadId);
      const turnId = text(input, target.turnField);
      const lineage =
        target.lineage === 'recovery-checkpoint'
          ? await requireReader(owner, 'recoveryCheckpoint')(workspaceId, turnId)
          : await readTurnLineage(owner, workspaceId, turnId);
      if (selfProtectiveFallbackError) {
        if (
          entry.kind !== 'public' ||
          !lineage ||
          !('responsibleUserId' in lineage) ||
          lineage.responsibleUserId !== entry.actor.userId
        )
          throw selfProtectiveFallbackError;
      }
      if (!lineage)
        throw new OperationError(
          'missing' in target && target.missing === 'interrupt-failed'
            ? 'turn_interrupt_failed'
            : 'not_found',
          `Turn not found: ${turnId}`,
          404
        );
      if (lineage.workspaceId !== workspaceId) throw denied();
      if (!lineage.threadId) throw threadNotFound();
      if (lineage.threadId !== threadId) await requireThread(lineage.threadId);
      return true;
    }
    default:
      return false;
  }
}

/** What a route that is not an operation asks for. */
export interface RequestAccess {
  readonly policyOperation: OperationDefinition['policyOperation'];
  readonly mutating: boolean;
  /** Without a Workspace, only the person's own authority is checked. */
  readonly workspaceId?: string | undefined;
  readonly threadId?: string | undefined;
}

/**
 * Admits a request of a protocol route, such as an event stream or a model call, and runs `use`.
 *
 * Every route that is neither a declared operation nor public must call it. A long stream calls it
 * again before it discloses more.
 */
export async function admitRequest<T>(
  owner: OperationAdmissionOwner,
  actor: Actor,
  access: RequestAccess,
  use: (caller: StorageCaller) => Promise<T> | T
): Promise<T> {
  const { workspaceId, threadId, policyOperation, mutating } = access;
  return await withWorkerWorkspaceMembership(
    owner,
    workspaceAuthority(owner, actor, workspaceId),
    async () => {
      try {
        if (!workspaceId) {
          if (!isCanonicalUserOperationAuthorized(owner, actor, policyOperation)) throw denied();
        } else {
          if (!authorizeWorkspace(owner, actor, workspaceId, access)) throw denied();
          assertScopeAdmitted(owner.dataRoot, 'workspace', workspaceId);
          const lifecycle = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.workspaces[
            workspaceId
          ]?.lifecycleState;
          if (lifecycle === 'deleted') throw denied();
          if (mutating && lifecycle !== 'active') throw frozenWorkspace(workspaceId);
          if (threadId)
            await requireThreadAccess(
              owner,
              { kind: 'public', actor },
              workspaceId,
              threadId,
              policyOperation
            );
        }
        const personalWorkspaceId = resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.users[
          actor.userId
        ]?.personalWorkspaceId;
        const closedWorkspaceIds = workspaceId
          ? [workspaceId]
          : personalWorkspaceId
            ? [personalWorkspaceId]
            : [];
        return await use(await threadReader(owner, { kind: 'public', actor }, closedWorkspaceIds));
      } catch (error) {
        throw classifyUnusableCredentialDenial(owner, actor, error);
      }
    }
  );
}

/** Finds the Workspace that a user or server operation changes. */
function mutationWorkspace(
  owner: OperationAdmissionOwner,
  { definition, input, entry }: AdmissionCall
): string {
  const target = definition.mutationTarget!;
  if (target.kind === 'body-workspace') return text(input, target.field);
  if (entry.kind !== 'public') throw denied();
  const invitationId = text(input, target.field);
  const home = listLoadedWorkspaceMembershipSnapshots(owner.dataRoot).find((snapshot) =>
    snapshot.invitations.some((invitation) => invitation.invitation_id === invitationId)
  );
  if (
    !home ||
    evaluateProductAuthorization(
      owner,
      entry.actor,
      { kind: 'invitation', invitationId },
      'invitation.respond',
      true
    ).effect !== 'allow'
  )
    throw denied();
  return home.workspaceId;
}

/**
 * Finds which operations a person may call now, so that nobody is offered what Core would refuse.
 *
 * It asks the questions of `admit` that need no input. An operation of a Workspace counts when one
 * Workspace permits it. The answer discloses only what can be tried and grants nothing: each call is
 * admitted again.
 */
export async function callableOperations(
  owner: OperationAdmissionOwner,
  entry: PublicEntry,
  candidates: readonly OperationId[]
): Promise<ReadonlySet<OperationId>> {
  const { actor } = entry;
  const needsWorkspaces = candidates.some((id) => {
    const { kind } = OPERATION_DEFINITIONS[id].scope;
    return kind !== 'user' && kind !== 'server';
  });
  const selector = needsWorkspaces
    ? { ...workspaceAuthority(owner, actor), mode: 'all' as const }
    : { ...workspaceAuthority(owner, actor), mode: 'none' as const };
  return await withWorkerWorkspaceMembership(owner, selector, async () => {
    await entry.recheckEntry?.();
    const workspaces = needsWorkspaces
      ? (resolveWorkspaceAuthoritySnapshot(owner.dataRoot)?.workspaces ?? {})
      : {};
    const visible = needsWorkspaces ? authorizedWorkspaceSet(owner, actor, WORKSPACE_READ) : [];
    const active = visible.filter((id) => workspaces[id]?.lifecycleState === 'active');
    const isPaused = owner.runtimeConfig.current().openKitConfig.security?.pauseAgentWork === true;

    // Many operations share one right, and a right needs one evaluation for each Workspace.
    const answers = new Map<string, Promise<boolean>>();
    const once = (question: string, ask: () => Promise<boolean>): Promise<boolean> => {
      const answer = answers.get(question) ?? ask();
      answers.set(question, answer);
      return answer;
    };
    const permits = async (
      id: OperationId,
      definition: OperationDefinition,
      caller: Caller<PublicEntry>
    ) => {
      const { policyOperation, mutating, scope, target } = definition;
      switch (scope.kind) {
        case 'user':
          return (
            isCanonicalUserOperationAuthorized(
              owner,
              caller.entry.actor,
              policyOperation,
              caller.memory === 'create',
              SELF_PROTECTIVE_OPERATIONS.has(id)
            ) &&
            (!INTERNAL_MODEL_TURN_OPERATIONS.has(id) ||
              (isCanonicalUserOperationAuthorized(
                owner,
                caller.entry.actor,
                'turn.run',
                mutating
              ) &&
                isCanonicalUserOperationAuthorized(
                  owner,
                  caller.entry.actor,
                  'llm.gateway.use',
                  mutating
                )))
          );
        case 'server':
          return await once(
            JSON.stringify([
              policyOperation,
              mutating,
              target,
              INTERNAL_MODEL_TURN_OPERATIONS.has(id),
            ]),
            async () => {
              try {
                return permitsServer(owner, actor, id, definition);
              } catch (error) {
                if (error instanceof DeploymentAdminRequiredError) return false;
                throw error;
              }
            }
          );
        case 'config-scope':
          return await once(JSON.stringify(['config-scope', mutating]), async () => {
            try {
              if (permitsServer(owner, actor, id, definition)) return true;
            } catch (error) {
              if (!(error instanceof DeploymentAdminRequiredError)) throw error;
            }
            if (isCanonicalUserOperationAuthorized(owner, caller.entry.actor, 'api.call', mutating))
              return true;
            const within = mutating ? active : visible;
            for (const workspaceId of within) {
              if (
                authorizeWorkspace(owner, actor, workspaceId, {
                  policyOperation: 'workspace.configure',
                  mutating,
                }) &&
                (mutating ||
                  authorizeWorkspace(owner, actor, workspaceId, {
                    policyOperation: 'workspace.read',
                    mutating: false,
                  }))
              )
                return true;
            }
            return false;
          });
        default: {
          const admissionOp = definition.policyOperation;
          const within = needsActiveWorkspace(id, definition) ? active : visible;
          const selfProtective = SELF_PROTECTIVE_OPERATIONS.has(id);
          const extraKind =
            id === 'administration.conversation-submit'
              ? 'admin-conv'
              : INTERNAL_MODEL_TURN_OPERATIONS.has(id)
                ? 'model-turn'
                : 'plain';
          return await once(
            JSON.stringify([admissionOp, mutating, within === active, selfProtective, extraKind]),
            async () => {
              for (const workspaceId of within)
                if (await permitWorkspace(owner, definition, entry, workspaceId)) return true;
              return false;
            }
          );
        }
      }
    };

    const callable = new Set<OperationId>();
    for (const id of candidates) {
      const definition: OperationDefinition = OPERATION_DEFINITIONS[id];
      const caller = identify(owner, id, entry);
      if (
        takesCredential(definition, caller.entry) &&
        !(isPaused && AGENT_WORK.has(id)) &&
        (await refusedEntryClassOf(owner, id, definition, {}, caller)) === null &&
        (await once(JSON.stringify(definition.exposure), async () =>
          isExposed(owner, definition)
        )) &&
        (await permits(id, definition, caller))
      )
        callable.add(id);
    }
    return callable;
  });
}
