import type { ProductOperation } from '@openkit/config-schema';
import type { AuditEvent } from '@openkit/protocol';
import {
  type ApiOperationId,
  OPERATION_METADATA,
  type OperationPolicy,
} from '@openkit/protocol/operations';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';

/** Public authorization scope declared by one canonical operation. */
export type PublicOperationScope = 'server' | 'user' | 'workspace';

/** Closed direct Workspace-resolution shapes used by Workspace-scoped operations. */
export type PublicOperationResolver =
  | 'actor-quick-chat-workspace'
  | 'authorized-workspace-set'
  | 'body-workspace'
  | 'opaque-child-workspace'
  | 'path-workspace'
  | 'workspace-child-lineage';

/** Authentication owners for non-Workspace public operations. */
export type PublicOperationAuthentication =
  | 'bootstrap-secret'
  | 'canonical-user'
  | 'deployment-admin'
  | 'gateway-actor';

/** Fields shared by every public-operation access declaration. */
interface PublicOperationAccessBase {
  /** Whether the operation may mutate product state or cause an external effect. */
  readonly mutating: boolean;
  /** Product operation evaluated by the policy owner. */
  readonly policyOperation: ProductOperation;
  /** Top-level authorization scope. */
  readonly scope: PublicOperationScope;
}

/** Access declaration for one deployment-scoped operation. */
export interface ServerOperationAccess extends PublicOperationAccessBase {
  /** Route-owned deployment or bootstrap authentication contract. */
  readonly authentication: 'bootstrap-secret' | 'deployment-admin';
  /** Server operations never use a Workspace resolver. */
  readonly resolver?: never;
  /** Deployment-scoped operation discriminator. */
  readonly scope: 'server';
  /** Server operations never use conditional Workspace attribution. */
  readonly workspaceResolver?: never;
}

/** Access declaration for one canonical-user operation. */
export interface UserOperationAccess extends PublicOperationAccessBase {
  /** Canonical-user authentication contract. */
  readonly authentication: 'canonical-user';
  /** Ordinary user operations never use a direct Workspace resolver. */
  readonly resolver?: never;
  /** User-scoped operation discriminator. */
  readonly scope: 'user';
  /** Ordinary user operations never use conditional Workspace attribution. */
  readonly workspaceResolver?: never;
}

/** Access declaration for a Gateway operation with optional Workspace attribution. */
export interface GatewayOperationAccess extends PublicOperationAccessBase {
  /** Gateway-specific actor contract for attributed and unattributed requests. */
  readonly authentication: 'gateway-actor';
  /** Gateway operations never use a direct Workspace resolver. */
  readonly resolver?: never;
  /** User-scoped operation discriminator. */
  readonly scope: 'user';
  /** Optional Workspace attribution resolved only from Gateway metadata. */
  readonly workspaceResolver: 'gateway-metadata-workspace';
}

/** Access declaration for one Workspace-scoped operation. */
export interface WorkspaceOperationAccess extends PublicOperationAccessBase {
  /** Optional deployment-admin authority intersected with current Workspace access. */
  readonly authentication?: 'deployment-admin';
  /** Authoritative Workspace-resolution strategy. */
  readonly resolver: PublicOperationResolver;
  /** Workspace-scoped operation discriminator. */
  readonly scope: 'workspace';
  /** Workspace operations never use conditional Workspace attribution. */
  readonly workspaceResolver?: never;
}

/** Canonical access metadata for one public operation. */
export type PublicOperationAccess =
  | ServerOperationAccess
  | UserOperationAccess
  | GatewayOperationAccess
  | WorkspaceOperationAccess;

/**
 * Adds operation keys that share one explicit authorization declaration.
 *
 * @param catalog Mutable catalog under construction.
 * @param operationKeys Canonical App operation identifiers or direct route keys.
 * @param access Explicit access declaration shared by the named operations.
 * @throws When an operation key is registered more than once.
 */
function registerOperations(
  catalog: Record<string, PublicOperationAccess>,
  operationKeys: readonly string[],
  access: PublicOperationAccess
): void {
  const frozenAccess = Object.freeze(access);
  for (const operationKey of operationKeys) {
    if (Object.hasOwn(catalog, operationKey)) {
      throw new Error(`Duplicate public operation access metadata for ${operationKey}.`);
    }
    catalog[operationKey] = frozenAccess;
  }
}

const catalog: Record<string, PublicOperationAccess> = {};

registerOperations(catalog, ['POST /v1/chat/completions', 'POST /v1/responses'], {
  authentication: 'gateway-actor',
  mutating: true,
  policyOperation: 'llm.gateway.use',
  scope: 'user',
  workspaceResolver: 'gateway-metadata-workspace',
});

registerOperations(catalog, ['GET /api/workspaces/:workspaceId/threads/:threadId/events'], {
  mutating: false,
  policyOperation: 'thread.read',
  resolver: 'workspace-child-lineage',
  scope: 'workspace',
});

// Migrated declarations are projections, never a second contract or admission path.
for (const [id, definition] of Object.entries(OPERATION_METADATA)) {
  if (definition.binding === 'native') continue;
  registerOperations(
    catalog,
    [id],
    definition.scope.kind === 'server'
      ? {
          authentication: definition.usesBootstrapSecret ? 'bootstrap-secret' : 'deployment-admin',
          mutating: definition.mutating,
          policyOperation: definition.policyOperation,
          scope: 'server',
        }
      : definition.scope.kind === 'user'
        ? {
            authentication: 'canonical-user',
            mutating: definition.mutating,
            policyOperation: definition.policyOperation,
            scope: 'user',
          }
        : {
            mutating: definition.mutating,
            policyOperation: definition.policyOperation,
            resolver: definition.binding === 'streaming' ? 'path-workspace' : definition.scope.kind,
            scope: 'workspace',
          }
  );
}

/** Canonical access metadata for every public App API and direct Core/Gateway operation. */
export const PUBLIC_OPERATION_ACCESS: Readonly<Record<string, PublicOperationAccess>> =
  Object.freeze(catalog);

// These are defaults on the original operation, including its non-HTTP projections.
// A request for approval is deliberately separate from a response to it.
function definitions(...ids: ApiOperationId[]) {
  return new Set<ApiOperationId>(ids);
}

const decisions = definitions(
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
);
const identity = definitions(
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
const delegable = definitions(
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
);
const supply = definitions(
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

export const credentialPresets = {
  'server-admin': { workspaces: 'administrator', writable: true, remote: false },
  user: { workspaces: 'current', writable: true, remote: true },
  workspace: { workspaces: 'listed', writable: true, remote: true },
  'workspace-readonly': { workspaces: 'listed', writable: false, remote: true },
} as const satisfies Record<
  OpenKitAccessTokenScope,
  { workspaces: 'administrator' | 'current' | 'listed'; writable: boolean; remote: boolean }
>;

// The public operation catalog is also consumed by Web. Only these authenticated facts enter its presets.
interface PresentedCredential {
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

/** Independent associations for the client, role and credential ceilings. Resource authority is still required. */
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
  const administratorBearer =
    !model && actor?.kind === 'token' && actor.tokenScope === 'server-admin';
  const authorizedAgent = administratorBearer && delegated;
  const classes: [string, boolean][] = [];
  if (operationId !== null) {
    const runtimeSupply =
      (operationId === 'runtime.file-create' ||
        operationId === 'runtime.file-update' ||
        operationId === 'runtime.file-delete') &&
      (input.kind === 'gateway' || input.kind === 'provider');
    if (supply.has(operationId) || runtimeSupply) {
      classes.push(['administrator', administratorBearer], ['supply', delegated]);
    }
    if (identity.has(operationId)) {
      const bootstrapEnrollment =
        operationId === 'nanohost.enroll' &&
        administratorBearer &&
        !delegated &&
        ceremony?.bootstrap === true;
      classes.push(['identity', human || bootstrapEnrollment]);
    }
    // Core delivers an existing Turn grant under the exact Worker package's vault.use authority.
    if (operationId === 'vault.binding-deliver')
      classes.push(['delivery', human || modelRole === 'worker']);
    // The Goal owner distinguishes a Coordinator proposal or grant consumption from a human answer.
    if (operationId === 'goal.plan.approve' || operationId === 'goal.completion.accept') {
      classes.push(['decision', human || modelRole === 'coordinator']);
    }
    if (decisions.has(operationId)) classes.push(['decision', human]);
    if (
      operationId === 'workspace.my-invitation-accept' ||
      operationId === 'workspace.invitation-preview' ||
      operationId === 'workspace.invitation-redeem'
    ) {
      // The invitation owner independently verifies the exact invitee or one-time link for User credentials.
      classes.push([
        'invitation',
        human || authorizedAgent || (actor?.kind === 'token' && actor.tokenScope === 'user'),
      ]);
    }
    if (
      operationId === 'workspace.invitation-create' ||
      operationId === 'workspace.invitation-revoke'
    ) {
      // Administrator bearers still need explicit operations delegation; Workspace members rely on membership.manage.
      classes.push([
        'delegation',
        human ||
          authorizedAgent ||
          (actor?.kind === 'token' && actor.tokenScope !== 'server-admin'),
      ]);
    }
    if (delegable.has(operationId)) classes.push(['delegation', human || authorizedAgent]);
    if (
      operationId === 'vault.grant-create' ||
      operationId === 'vault.grant-narrow' ||
      operationId === 'vault.grant-revoke'
    ) {
      classes.push([
        'supply-grant',
        human || input.injectionPath === undefined || input.injectionPath === 'gateway-only',
      ]);
    }
    if (operationId === 'token.create') {
      classes.push(['issuance', human || (authorizedAgent && input.scope !== 'server-admin')]);
      classes.push(['client-scope', input.forMcpClient !== true || input.scope !== 'server-admin']);
    }
    if (operationId === 'token.set-delegation')
      classes.push(['owner-entry', !model && (actor?.kind === 'session' || administratorBearer)]);
  }
  if (ceremony)
    classes.push([
      'server-owner',
      ceremony.owner && (human || (administratorBearer && ceremony.bootstrap)),
    ]);
  return classes;
}
