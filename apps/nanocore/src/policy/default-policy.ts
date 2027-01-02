import { PRODUCT_OPERATION_ACCESS_RIGHTS, type ProductOperation } from '@openkit/config-schema';
import type { AuditEvent, PolicyDocumentV1 } from '@openkit/protocol';
import type {
  ApiOperationId,
  OPERATION_METADATA,
  OperationPolicy,
  OperationTarget,
} from '@openkit/protocol/operations';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import { configEntryLimits } from './config-scope-authority.js';

/** What an entry requires before it runs an operation. */
export interface PublicOperationAccess {
  /** Whether the operation may change product state or cause an effect outside Core. */
  readonly mutating: boolean;
  /** The operation that Policy decides on. */
  readonly policyOperation: ProductOperation;
}

/** Ordinary membership never supplies Server, delegated-maintenance or Workspace export authority. */
export const WORKSPACE_MEMBER_OPERATIONS = [
  'action.discover',
  'action.execute',
  'action.read',
  'approval.respond',
  'artifact.read',
  'artifact.write',
  'audit.read',
  'knowledge.propose',
  'knowledge.read',
  'knowledge.write',
  'llm.gateway.use',
  'membership.manage',
  'network.egress',
  'review.apply',
  'runtime.launch',
  'thread.read',
  'tool.grant',
  'tool.use',
  'turn.run',
  'vault.read',
  'vault.write',
  'vault.reveal',
  'vault.use',
  'workspace.configure',
  'workspace.leave',
  'workspace.lifecycle',
  'workspace.read',
  'workspace.write',
] satisfies readonly ProductOperation[];

/** Finite delegated maintenance retains its separate assignment and effect owner. */
export const IDENTITY_OPERATIONS = (
  Object.keys(PRODUCT_OPERATION_ACCESS_RIGHTS) as ProductOperation[]
).filter((operation) => operation !== 'administration.configuration.apply');

/** Shipped Server operation families admitted for deployment administrators. */
export const SERVER_FAMILY_OPERATIONS = {
  administration: IDENTITY_OPERATIONS,
  mcp: ['api.call'],
  knowledge: [
    'knowledge.mask',
    'knowledge.read',
    'knowledge.write',
    'review.apply',
    'thread.read',
    'turn.run',
  ],
} satisfies Record<
  NonNullable<Extract<OperationTarget, { kind: 'server' }>['family']>,
  readonly ProductOperation[]
>;

/**
 * Operations that protect the person and cannot be removed by a Server Policy restriction.
 * Baseline authentication, membership, credential, and entry ceilings still apply.
 */
export const SELF_PROTECTIVE_OPERATIONS: ReadonlySet<ApiOperationId> = new Set([
  'caller.read',
  'credential.list',
  'credential.revoke',
  'vault.share-revoke',
  'workspace.leave',
  'turn.interrupt',
]);

/** Public refusal returned when a proposed Policy change would leave no usable administrator able to change Policy. */
export const POLICY_ADMIN_LOCKOUT_REFUSAL =
  'With this change, no active administrator could change the Policy any more. Leave at least one active administrator the right to change it.';

/** Every statement kind in one admitted Policy document. */
export type PolicyStatement = PolicyDocumentV1['statements'][number];

/**
 * Restrictions narrow or gate existing rights (A-POL-93): prohibitions, approval requirements,
 * required gates, and managed resource boundaries that withdraw baseline access.
 */
export function isPolicyRestriction(statement: PolicyStatement): boolean {
  return (
    statement.kind === 'managed-boundary' ||
    (statement.kind === 'binding' && statement.mode === 'gate') ||
    (statement.kind === 'permission' && statement.effect !== 'allow')
  );
}

/**
 * Single author-authority rule (A-POL-93): a restriction stays in force after its author loses
 * authority; any other statement applies only while its human author is still current.
 * Errors thrown while reading authority propagate unchanged and are never treated as lost authority.
 */
export function statementAuthorApplies(
  statement: PolicyStatement,
  authorCurrent: (authorId: string) => boolean
): boolean {
  if (isPolicyRestriction(statement)) return true;
  return statement.author.kind === 'human' && authorCurrent(statement.author.id);
}

/**
 * Admission shape of the only human-authored ordinary allow: one Workspace and this one right.
 *
 * @param statement Authored Policy statement.
 * @param workspaceId Workspace that must anchor and scope the statement.
 * @returns True for an active, unlimited-use, human-only allowance of `vault.delegate-refresh`.
 */
export function isExactDelegatedRefreshAllowance(
  statement: PolicyDocumentV1['statements'][number],
  workspaceId: string
): statement is Extract<PolicyStatement, { kind: 'permission' }> {
  if (
    statement.kind !== 'permission' ||
    statement.state !== 'active' ||
    statement.effect !== 'allow' ||
    statement.grant.kind !== 'ordinary' ||
    statement.authority.kind !== 'human' ||
    statement.author.kind !== 'human' ||
    statement.author.id !== statement.authority.userId
  )
    return false;
  const anchor = statement.lifetime.anchor;
  const [resource] = statement.scope.resources;
  return (
    anchor.kind === 'workspace' &&
    anchor.owner.kind === 'workspace' &&
    anchor.owner.workspaceId === workspaceId &&
    anchor.id === workspaceId &&
    statement.lifetime.uses === undefined &&
    statement.scope.actions.length === 1 &&
    statement.scope.actions[0] === 'vault.delegate-refresh' &&
    statement.scope.subjects.length > 0 &&
    statement.scope.subjects.every((subject) => subject.kind === 'human') &&
    statement.scope.resources.length === 1 &&
    resource?.kind === 'container' &&
    resource.container.kind === 'workspace' &&
    resource.container.owner.kind === 'workspace' &&
    resource.container.owner.workspaceId === workspaceId &&
    resource.container.id === workspaceId
  );
}

/* A human allowance stops with its deadline or its author's authority, including for administrators. */
export function delegatedRefreshAllowance(
  document: PolicyDocumentV1,
  workspaceId: string,
  now: number,
  authorCurrent: (authorId: string) => boolean
) {
  return {
    allows: (userId: string) =>
      document.statements.some(
        (statement) =>
          isExactDelegatedRefreshAllowance(statement, workspaceId) &&
          (statement.lifetime.notAfter === undefined ||
            Date.parse(statement.lifetime.notAfter) > now) &&
          statement.scope.subjects.some(
            (subject) => subject.kind === 'human' && subject.id === userId
          ) &&
          statementAuthorApplies(statement, authorCurrent)
      ),
  };
}

/** Filters active non-restrictive statements whose author lost authority; restrictions stay and read errors propagate. */
export function filterPolicyByAuthorAuthority(
  document: PolicyDocumentV1,
  authorCurrent: (authorId: string) => boolean
): PolicyDocumentV1 {
  return {
    ...document,
    statements: document.statements.filter(
      (statement) =>
        statement.state === 'inactive' || statementAuthorApplies(statement, authorCurrent)
    ),
  };
}

/** Whether one Policy statement is an active Server-anchored human prohibition over canonical Server/User/Workspace containers. */
export function isServerUserProhibitionStatement(
  statement: PolicyDocumentV1['statements'][number]
): boolean {
  return (
    statement.state === 'active' &&
    statement.kind === 'permission' &&
    statement.effect === 'prohibit' &&
    statement.grant.kind === 'ordinary' &&
    statement.authority.kind === 'human' &&
    statement.lifetime.anchor.owner.kind === 'server' &&
    statement.lifetime.anchor.kind === 'server' &&
    statement.lifetime.anchor.id === 'server' &&
    statement.scope.resources.some(
      (resource) =>
        resource.kind === 'container' &&
        (resource.container.kind === 'server' ||
          resource.container.kind === 'user' ||
          resource.container.kind === 'workspace')
    )
  );
}

/** Shipped baseline operations for a User-scoped bearer Token, including personal memory clients. */
export function userTokenBaselineOperations(
  memory?: 'read' | 'create'
): readonly ProductOperation[] {
  if (memory === 'create') return ['knowledge.read', 'knowledge.write'];
  if (memory === 'read') return ['knowledge.read'];
  return ['workspace.write', 'invitation.respond'];
}

/** Shipped scope limits for OpenKit bearer Tokens. */
export const credentialPresets = {
  'server-admin': { workspaces: 'administrator', writable: true, remote: false },
  user: { workspaces: 'current', writable: true, remote: true },
  workspace: { workspaces: 'listed', writable: true, remote: true },
  'workspace-readonly': { workspaces: 'listed', writable: false, remote: true },
} as const satisfies Record<
  OpenKitAccessTokenScope,
  { workspaces: 'administrator' | 'current' | 'listed'; writable: boolean; remote: boolean }
>;

/** Authenticated credential facts consumed by shipped credential presets. */
export interface PresentedCredential {
  readonly kind: NonNullable<AuditEvent['authentication']>['credentialKind'];
  readonly tokenScope?: OpenKitAccessTokenScope;
  readonly tokenWorkspaceIds?: readonly string[];
}

export function credentialLimits(actor: PresentedCredential, workspaceId?: string) {
  const preset =
    actor.kind === 'token' && actor.tokenScope ? credentialPresets[actor.tokenScope] : undefined;
  return {
    scope: actor.kind === 'token' ? actor.tokenScope : undefined,
    workspaceBound:
      actor.kind !== 'token' ||
      workspaceId === undefined ||
      preset?.workspaces === 'current' ||
      (preset?.workspaces === 'listed' && actor.tokenWorkspaceIds?.includes(workspaceId) === true),
    readOnly: actor.kind === 'token' && !preset?.writable,
  };
}

export interface EntryFacts {
  /** Canonical operation ID derived by reference at the host seam or held natively; null for nonmembers. */
  readonly operationId: ApiOperationId | null;
  readonly policyOperation: OperationPolicy;
  readonly input: Readonly<Record<string, unknown>>;
  readonly modelRole: 'coordinator' | 'worker' | 'other' | null;
  readonly administrator: boolean;
  readonly delegated: boolean;
  readonly actor: PresentedCredential | null;
  readonly principal: string;
  /** Identity binds the owner and exact Token to the original bootstrap ceremony. */
  readonly ceremony?: { owner: boolean; bootstrap: boolean };
}

type CallerClass =
  | 'human'
  | 'server-admin'
  | 'delegated-admin'
  | 'worker'
  | 'coordinator'
  | 'user-token'
  | 'non-admin-token'
  | 'non-model'
  | 'session-or-admin-bearer';

/** Every catalog API operation whose metadata marks it as mutating. */
export type MutatingApiOperationId = {
  [K in ApiOperationId]: (typeof OPERATION_METADATA)[K]['mutating'] extends true ? K : never;
}[ApiOperationId];

function entryClassRule<const Ops extends readonly ApiOperationId[]>(
  className: string,
  operationIds: Ops,
  allows: readonly CallerClass[]
) {
  return {
    className,
    operationIds,
    operations: new Set<ApiOperationId>(operationIds),
    allows,
  } as const;
}

export const SUPPLY_OPERATION_IDS = [
  'vault.provider-api-key-set',
  'administration.connector-stage',
  'administration.connector-select',
  'administration.connector-disable',
  'administration.connector-remove',
  'administration.server-mcp-create',
  'administration.server-mcp-stage-version',
  'administration.server-mcp-select-version',
  'administration.server-mcp-update-binding',
  'administration.server-mcp-remove',
  'administration.mcp-discovery-preview',
  'catalog.mcp-create',
  'catalog.mcp-stage-version',
  'catalog.mcp-select',
  'catalog.mcp-remove',
  'catalog.mcp-binding',
  'catalog.plugin-import',
  'catalog.skill-import',
  'catalog.skill-remove',
  'catalog.skill-purge',
  'catalog.skill-select',
  'catalog.skill-pin',
  'catalog.light-app-import',
  'catalog.light-app-history-import',
  'catalog.light-app-select',
  'catalog.light-app-pin',
  'provider-subscription.account-create',
  'provider-subscription.account-delete',
  'provider-subscription.account-update',
  'provider-subscription.login-start',
  'provider-subscription.login-cancel',
  'provider-subscription.account-logout',
] as const satisfies readonly ApiOperationId[];

const SUPPLY_OPERATIONS: ReadonlySet<ApiOperationId> = new Set(SUPPLY_OPERATION_IDS);

const IDENTITY_ENTRY_OPERATION_IDS = [
  'channel.open',
  'channel.confirm',
  'channel.update',
  'channel.connection-add',
  'channel.connection-update',
  'channel.pair-propose',
  'channel.pair-accept',
  'channel.pair-confirm',
  'channel.pair-update',
  'channel.pair-close',
  'user.disable',
  'credential.revoke',
  'token.rotate',
  'token.my-admin-default',
  'workspace.member-remove',
  'workspace.ownership-transfer',
  'workspace.access-recover',
  'workspace.leave',
  'workspace.my-invitation-decline',
  'nanohost.enroll',
  'nanohost.decommission',
  'nanohost.fence',
  'nanohost.token-issue',
  'nanohost.token-rotate',
  'nanohost.token-rotation-abort',
  'provider-subscription.account-use-reset',
  'provider-subscription.codex-settings',
  'provider-subscription.login-import',
  'vault.binding-replace',
  'vault.binding-revoke',
  'vault.login-release',
  'vault.login-quarantine',
  'vault.unlock',
  'vault.lock',
  'vault.bootstrap-codex-auth',
  'vault.grant-issue',
  'vault.grant-withdraw',
  'vault.reference-rebind',
] as const satisfies readonly ApiOperationId[];

const IDENTITY_ENTRY_OPERATIONS: ReadonlySet<ApiOperationId> = new Set(
  IDENTITY_ENTRY_OPERATION_IDS
);

/**
 * Shipped entry-class ceilings on original operations, including non-HTTP projections.
 * A request for approval is deliberately separate from a response to it.
 */
const ENTRY_CLASS_RULES = [
  entryClassRule(
    'decision',
    ['vault.restore-status', 'vault.restore-confirm'],
    ['human', 'server-admin']
  ),
  entryClassRule('decision', ['vault.restore-declare-place'], ['human']),
  // Core delivers an existing Turn grant under the exact Worker package's vault.use authority.
  entryClassRule('delivery', ['vault.binding-deliver'], ['human', 'worker']),
  // The Goal owner distinguishes a Coordinator proposal or grant consumption from a human answer.
  entryClassRule(
    'decision',
    ['goal.change.propose', 'goal.completion.accept'],
    ['human', 'coordinator']
  ),
  entryClassRule(
    'decision',
    [
      'mcp.oauth-preview',
      'mcp.oauth-approve',
      'approval.respond',
      'question.answer',
      'pending-request.withdraw',
      'goal.intent.revise',
      'goal.pause',
      'goal.resume',
      'goal.settings.update',
      'evaluation.judgement-add',
      'evaluation.candidate-set-select',
      'artifact.review.select',
      'knowledge.schema.apply',
      'knowledge.notebook.delete',
      'knowledge.notebook.restore',
      'knowledge.notebook.mask',
      'knowledge.notebook.unmask',
      'worker-environment.activate',
      'worker-environment.purge',
      'memory.forget',
      'memory.notebook.restore',
      'memory.proposal.decide',
      'knowledge.proposal.decide',
      'knowledge.proposal.reverse',
      'knowledge.server.proposal.decide',
      'knowledge.server.mask',
      'knowledge.server.unmask',
      'knowledge.server.restore',
      'artifact.review.decide',
      'sync.review-decide',
      'sync.recovery-decide',
      'catalog.skill-candidate-decide',
      'workspace.resource-access-apply',
      'administration.configuration-apply',
      'vault.secret-reveal',
      'vault.user-secret-reveal',
      'vault.share-create',
      'vault.share-revoke',
      'vault.user-secret-emergency-revoke',
    ],
    ['human']
  ),
  entryClassRule('connection-removal', ['channel.connection-remove'], ['non-model']),
  entryClassRule(
    'workspace-lifecycle-model',
    ['workspace.archive', 'workspace.delete', 'workspace.backup-remove'],
    ['non-model']
  ),
  // The invitation owner independently verifies the exact invitee or one-time link for User credentials.
  entryClassRule(
    'invitation',
    [
      'workspace.my-invitation-accept',
      'workspace.invitation-preview',
      'workspace.invitation-redeem',
    ],
    ['human', 'delegated-admin', 'user-token']
  ),
  entryClassRule(
    'delegation',
    ['workspace.invitation-create', 'workspace.invitation-revoke'],
    ['human', 'delegated-admin', 'non-admin-token']
  ),
  entryClassRule(
    'delegation',
    [
      'user.registration-invite',
      'vault.server-mcp-secret-create',
      'vault.server-mcp-secret-rotate',
      'vault.server-mcp-secret-revoke',
      'vault.server-mcp-grant-create',
      'vault.server-mcp-grant-narrow',
      'vault.server-mcp-grant-revoke',
      'vault.user-secret-create',
      'vault.user-secret-rotate',
      'vault.user-secret-edit',
      'vault.user-secret-revoke',
      'vault.user-withdrawal-preview',
      'vault.secret-create',
      'vault.secret-rotate',
      'vault.secret-edit',
      'vault.secret-revoke',
      'vault.secret-emergency-revoke',
      'workspace.restore-confirm',
      'vault.withdrawal-preview',
      'vault.grant-create',
      'vault.grant-narrow',
      'vault.grant-revoke',
    ],
    ['human', 'delegated-admin']
  ),
  entryClassRule('owner-entry', ['token.set-delegation'], ['session-or-admin-bearer']),
] as const;

/** Operations whose entry-class rules depend on input fields inside `entryClasses`. */
const CONDITIONAL_ENTRY_CLASS_OPERATION_IDS = [
  'config.apply',
  'config.bundle-apply',
  'goal.cancel',
  'goal.card.cancel',
  'token.create',
] as const satisfies readonly ApiOperationId[];

/**
 * Mutating catalog operations that carry no entry-class limit on purpose; ordinary Policy rights
 * and credential ceilings still govern them. Every mutating operation must be either in an entry
 * class above or listed here, enforced at typecheck time.
 */
const UNRESTRICTED_MUTATING_OPERATION_IDS = [
  'action.call',
  'administration.attempt-abandon',
  'administration.conversation-submit',
  'agent.health-refresh',
  'agent.start',
  'app-update.prepare',
  'app-update.start',
  'artifact.folder-extract',
  'artifact.import',
  'artifact.import-inline',
  'artifact.introduce',
  'artifact.version-commit',
  'artifact.version-file-commit',
  'automation.create',
  'automation.delete',
  'automation.event-admit',
  'automation.update',
  'backup.create',
  'bootstrap.consume',
  'catalog.shared-mcp-set-disabled',
  'catalog.skill-candidate-submit',
  'catalog.skill-candidate-withdraw',
  'channel.close',
  'channel.connection-retry',
  'channel.send',
  'composer.transcribe',
  'conversation.submit',
  'evaluation.candidate-set-create',
  'generative-ui.action',
  'generative-ui.publish',
  'goal.card.create',
  'goal.card.edit',
  'goal.conversation.link',
  'goal.create',
  'goal.entry.add',
  'kernel.apps.create',
  'kernel.apps.instantiate',
  'kernel.apps.retire',
  'kernel.format.upgrade',
  'kernel.records.batch',
  'kernel.records.create',
  'kernel.records.update',
  'kernel.schema.activate',
  'kernel.schema.update',
  'kernel.snapshots.rollback',
  'knowledge.context.prepare',
  'knowledge.maintain',
  'knowledge.notebook.create',
  'knowledge.notebook.update',
  'knowledge.package.import',
  'knowledge.proposal.draft',
  'knowledge.retrieval',
  'knowledge.server.maintain',
  'knowledge.server.tell',
  'knowledge.source.register',
  'knowledge.tell',
  'local-ai.disable',
  'local-ai.enable',
  'material.bind',
  'material.create',
  'material.exclude',
  'material.range-correct',
  'material.restore',
  'material.revision-save',
  'material.unbind',
  'memory.create',
  'memory.maintain',
  'memory.source.register',
  'memory.tell',
  'memory.update',
  'recovery.checkpoint-retry',
  'runtime.agent-environment-update',
  'runtime.tls-renew',
  'scheduler.cancel',
  'task.start',
  'task.steer',
  'thread.archive',
  'thread.create',
  'thread.mark-read',
  'thread.message-append',
  'thread.update',
  'turn.interrupt',
  'turn.server.interrupt',
  'turn.start',
  'vault.grant-request',
  'worker-environment.prepare',
  'worker-environment.recover',
  'workspace.backup-capture',
  'workspace.backup-restore',
  'workspace.create',
  'workspace.export',
  'workspace.recovery-abandon',
  'workspace.recovery-finish',
  'workspace.repository-supply',
  'workspace.resource-access-request',
  'workspace.retire-quarantined',
  'workspace.unarchive',
  'workspace.update',
] as const satisfies readonly MutatingApiOperationId[];

type EntryClassGovernedOperationId =
  | (typeof SUPPLY_OPERATION_IDS)[number]
  | (typeof IDENTITY_ENTRY_OPERATION_IDS)[number]
  | (typeof ENTRY_CLASS_RULES)[number]['operationIds'][number]
  | (typeof CONDITIONAL_ENTRY_CLASS_OPERATION_IDS)[number];

type MissingMutatingEntryClassId = Exclude<
  MutatingApiOperationId,
  EntryClassGovernedOperationId | (typeof UNRESTRICTED_MUTATING_OPERATION_IDS)[number]
>;

type OverlappingUnrestrictedEntryClassId = Extract<
  (typeof UNRESTRICTED_MUTATING_OPERATION_IDS)[number],
  EntryClassGovernedOperationId
>;

const _everyMutatingOperationClassified: [MissingMutatingEntryClassId] extends [never]
  ? [OverlappingUnrestrictedEntryClassId] extends [never]
    ? true
    : { readonly duplicateInEntryClassAndUnrestricted: OverlappingUnrestrictedEntryClassId }
  : { readonly missingEntryClassDecision: MissingMutatingEntryClassId } = true;
void _everyMutatingOperationClassified;

/** Runtime sets exported for completeness verification against the operation catalog. */
export const ENTRY_CLASS_GOVERNED_OPERATIONS: ReadonlySet<ApiOperationId> = new Set([
  ...SUPPLY_OPERATION_IDS,
  ...IDENTITY_ENTRY_OPERATION_IDS,
  ...ENTRY_CLASS_RULES.flatMap((rule) => rule.operationIds),
  ...CONDITIONAL_ENTRY_CLASS_OPERATION_IDS,
]);

export const UNRESTRICTED_MUTATING_OPERATIONS: ReadonlySet<MutatingApiOperationId> = new Set(
  UNRESTRICTED_MUTATING_OPERATION_IDS
);

/** Independent associations for client, role, and credential ceilings. Resource authority is still required. */
export function entryClasses({
  operationId,
  input,
  modelRole,
  administrator,
  delegated,
  actor,
  ceremony,
}: EntryFacts): [string, boolean][] {
  const model = modelRole !== null;
  const human = !model && (actor?.kind === 'session' || actor?.kind === 'local');
  const serverAdmin = !model && actor?.kind === 'token' && actor.tokenScope === 'server-admin';
  const delegatedAdmin = serverAdmin && delegated;
  const callerClasses: Record<CallerClass, boolean> = {
    human,
    'server-admin': serverAdmin,
    'delegated-admin': delegatedAdmin,
    worker: modelRole === 'worker',
    coordinator: modelRole === 'coordinator',
    'user-token': actor?.kind === 'token' && actor.tokenScope === 'user',
    'non-admin-token': actor?.kind === 'token' && actor.tokenScope !== 'server-admin',
    'non-model': !model,
    'session-or-admin-bearer': !model && (actor?.kind === 'session' || serverAdmin),
  };
  const classes: [string, boolean][] = [];
  if (operationId !== null) {
    const config = configEntryLimits(operationId, input);
    if (SUPPLY_OPERATIONS.has(operationId) || config?.supply)
      classes.push(['administrator', administrator], ['supply', human || delegatedAdmin]);
    if (IDENTITY_ENTRY_OPERATIONS.has(operationId) || config?.identity) {
      const bootstrapEnrollment =
        operationId === 'nanohost.enroll' &&
        serverAdmin &&
        !delegated &&
        ceremony?.bootstrap === true;
      classes.push(['identity', human || bootstrapEnrollment]);
    }
    for (const rule of ENTRY_CLASS_RULES) {
      if (rule.operations.has(operationId))
        classes.push([rule.className, rule.allows.some((kind) => callerClasses[kind])]);
    }
    if (
      (operationId === 'goal.cancel' ||
        operationId === 'goal.card.cancel' ||
        operationId === 'workspace.archive') &&
      input.confirmCascadeDigest !== undefined
    )
      classes.push(['cascade-confirmation', human]);
    if (
      operationId === 'vault.grant-create' ||
      operationId === 'vault.grant-narrow' ||
      operationId === 'vault.grant-revoke'
    )
      classes.push([
        'supply-grant',
        human || input.injectionPath === undefined || input.injectionPath === 'gateway-only',
      ]);
    if (operationId === 'token.create') {
      classes.push(['issuance', human || (delegatedAdmin && input.scope !== 'server-admin')]);
      classes.push(['client-scope', input.forMcpClient !== true || input.scope !== 'server-admin']);
    }
  }
  if (ceremony)
    classes.push([
      'server-owner',
      ceremony.owner && (human || (serverAdmin && ceremony.bootstrap)),
    ]);
  return classes;
}

const SUBSCRIPTION_SUPPLY_REFUSAL = {
  code: 'supply_delegation_required',
  message:
    'Sign in to OpenKit, or use an administrator Token the server owner has allowed to manage supply.',
} as const;

export const LOGIN_IMPORT_LOCAL_ONLY_MESSAGE =
  "An existing login can be brought in only on the server's own machine. You can start a new sign-in for this account instead.";

const SUBSCRIPTION_PERSON_REFUSAL = {
  code: 'human_session_required',
  message: 'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.',
} as const;

/**
 * The sentence for a subscription call that failed its entry class.
 * Spending and Codex credit settings stay with the signed-in person.
 * Bringing in an existing login works only on the server's own machine.
 * Setting up the account follows supply. Other supply failures keep their own refusal.
 */
export function subscriptionAdmissionRefusal(
  operationId: string | null,
  input: Readonly<Record<string, unknown>>
):
  | typeof SUBSCRIPTION_SUPPLY_REFUSAL
  | typeof SUBSCRIPTION_PERSON_REFUSAL
  | { readonly code: 'human_session_required'; readonly message: string }
  | null {
  if (operationId === 'provider-subscription.login-import') {
    return { code: 'human_session_required', message: LOGIN_IMPORT_LOCAL_ONLY_MESSAGE };
  }
  if (operationId?.startsWith('provider-subscription.')) {
    if (SUPPLY_OPERATIONS.has(operationId as ApiOperationId)) return SUBSCRIPTION_SUPPLY_REFUSAL;
    if (IDENTITY_ENTRY_OPERATIONS.has(operationId as ApiOperationId))
      return SUBSCRIPTION_PERSON_REFUSAL;
  }
  if (
    (operationId === 'config.apply' || operationId === 'config.bundle-apply') &&
    configEntryLimits(operationId, input)?.subscription
  )
    return SUBSCRIPTION_SUPPLY_REFUSAL;
  return null;
}
