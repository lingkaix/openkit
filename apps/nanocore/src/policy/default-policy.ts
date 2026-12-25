import { PRODUCT_OPERATION_ACCESS_RIGHTS, type ProductOperation } from '@openkit/config-schema';
import type { AuditEvent, PolicyDocumentV1 } from '@openkit/protocol';
import type {
  ApiOperationId,
  OperationPolicy,
  OperationTarget,
} from '@openkit/protocol/operations';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';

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
  'vault.admin',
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
  knowledge: ['knowledge.read', 'knowledge.write', 'review.apply', 'thread.read', 'turn.run'],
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
  'workspace.leave',
  'turn.interrupt',
]);

/** Public refusal returned when a proposed Policy change would leave no usable administrator able to change Policy. */
export const POLICY_ADMIN_LOCKOUT_REFUSAL =
  'With this change, no active administrator could change the Policy any more. Leave at least one active administrator the right to change it.';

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

interface EntryClassRule {
  readonly className: string;
  readonly operations: ReadonlySet<ApiOperationId>;
  readonly allows: readonly CallerClass[];
}

const ops = (...ids: ApiOperationId[]): ReadonlySet<ApiOperationId> => new Set(ids);

const SUPPLY_OPERATIONS = ops(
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
  'catalog.shared-mcp-set-disabled',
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
  'catalog.light-app-pin'
);

const IDENTITY_ENTRY_OPERATIONS = ops(
  'channel.discord.pair',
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
  'provider-subscription.account-create',
  'provider-subscription.account-delete',
  'provider-subscription.account-update',
  'provider-subscription.login-import',
  'provider-subscription.login-start',
  'provider-subscription.login-cancel',
  'provider-subscription.account-logout',
  'vault.binding-replace',
  'vault.binding-revoke',
  'vault.login-release',
  'vault.login-quarantine',
  'vault.unlock',
  'vault.lock',
  'vault.bootstrap-codex-auth',
  'vault.grant-issue',
  'vault.grant-withdraw',
  'vault.reference-rebind'
);

/**
 * Shipped entry-class ceilings on original operations, including non-HTTP projections.
 * A request for approval is deliberately separate from a response to it.
 */
const ENTRY_CLASS_RULES: readonly EntryClassRule[] = [
  // Core delivers an existing Turn grant under the exact Worker package's vault.use authority.
  {
    className: 'delivery',
    operations: ops('vault.binding-deliver'),
    allows: ['human', 'worker'],
  },
  // The Goal owner distinguishes a Coordinator proposal or grant consumption from a human answer.
  {
    className: 'decision',
    operations: ops('goal.plan.approve', 'goal.completion.accept'),
    allows: ['human', 'coordinator'],
  },
  {
    className: 'decision',
    operations: ops(
      'approval.respond',
      'question.answer',
      'pending-request.withdraw',
      'goal.intent.revise',
      'evaluation.judgement-add',
      'evaluation.candidate-set-select',
      'artifact.review.select',
      'knowledge.schema.apply',
      'knowledge.notebook.delete',
      'worker-environment.activate',
      'worker-environment.purge',
      'memory.proposal.decide',
      'knowledge.proposal.decide',
      'knowledge.proposal.reverse',
      'knowledge.server.proposal.decide',
      'artifact.review.decide',
      'sync.review-decide',
      'sync.recovery-decide',
      'catalog.skill-candidate-decide',
      'workspace.resource-access-apply',
      'administration.configuration-apply'
    ),
    allows: ['human'],
  },
  {
    className: 'workspace-lifecycle-model',
    operations: ops('workspace.archive', 'workspace.delete'),
    allows: ['non-model'],
  },
  // The invitation owner independently verifies the exact invitee or one-time link for User credentials.
  {
    className: 'invitation',
    operations: ops(
      'workspace.my-invitation-accept',
      'workspace.invitation-preview',
      'workspace.invitation-redeem'
    ),
    allows: ['human', 'delegated-admin', 'user-token'],
  },
  {
    className: 'delegation',
    operations: ops('workspace.invitation-create', 'workspace.invitation-revoke'),
    allows: ['human', 'delegated-admin', 'non-admin-token'],
  },
  {
    className: 'delegation',
    operations: ops(
      'user.registration-invite',
      'vault.server-mcp-secret-create',
      'vault.server-mcp-secret-rotate',
      'vault.server-mcp-secret-revoke',
      'vault.server-mcp-grant-create',
      'vault.server-mcp-grant-narrow',
      'vault.server-mcp-grant-revoke',
      'vault.secret-create',
      'vault.secret-rotate',
      'vault.secret-revoke',
      'vault.grant-create',
      'vault.grant-narrow',
      'vault.grant-revoke'
    ),
    allows: ['human', 'delegated-admin'],
  },
  {
    className: 'owner-entry',
    operations: ops('token.set-delegation'),
    allows: ['session-or-admin-bearer'],
  },
];

/** Independent associations for client, role, and credential ceilings. Resource authority is still required. */
export function entryClasses({
  operationId,
  input,
  modelRole,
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
    const runtimeSupply =
      (operationId === 'runtime.file-create' ||
        operationId === 'runtime.file-update' ||
        operationId === 'runtime.file-delete') &&
      (input.kind === 'gateway' || input.kind === 'provider');
    if (SUPPLY_OPERATIONS.has(operationId) || runtimeSupply)
      classes.push(['administrator', serverAdmin], ['supply', delegated]);
    if (IDENTITY_ENTRY_OPERATIONS.has(operationId)) {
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
