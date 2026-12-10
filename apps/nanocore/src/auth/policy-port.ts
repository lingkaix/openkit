import type { PortResult } from '@openkit/protocol';
import type { Actor } from './identity.js';
import type { PublicOperationAccess } from './operation-access.js';

/** Closed operation vocabulary evaluated by Policy (`PublicOperationAccess['policyOperation']`). */
export type PolicyOperationId = PublicOperationAccess['policyOperation'];

/** Verified Workspace access projection returned by `authorizeWorkspace`. */
export interface PolicyAuthorizedWorkspace {
  readonly workspaceId: string;
  readonly isOwner: boolean;
}

/** Closed refusal codes emitted by the Policy (P05) port. */
export type PolicyRefusalCode =
  | 'permission_denied'
  | 'target_not_found_or_denied'
  | 'deployment_admin_required'
  | 'unauthenticated'
  | 'policy_authority_unavailable';

/** Enforcement point stage (`docs/core/mediation.md` §Enforcement Points). */
export type PolicyStage = 'propose' | 'decide' | 'commit' | 'completed';

/** Target resource evaluated by P05 `PolicyPort` without exposing hidden target existence. */
export type PolicyTargetRef =
  | { readonly kind: 'server'; readonly family?: 'administration' | 'mcp' | 'knowledge' }
  | { readonly kind: 'user'; readonly userId?: string }
  | { readonly kind: 'invitation'; readonly invitationId: string }
  | { readonly kind: 'workspace'; readonly workspaceId: string; readonly deletedRecovery?: true }
  | { readonly kind: 'thread'; readonly workspaceId: string; readonly threadId: string };

/** Audience selector evaluated alongside resource access (`docs/core/policy.md`). */
export type PolicyAudience =
  | { readonly kind: 'private'; readonly ownerUserId: string }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'server' };

/** Decision input supplied to P05 `PolicyPort.decide`. */
export interface PolicyDecisionInput {
  readonly actor: Actor;
  readonly action: PolicyOperationId;
  readonly target: PolicyTargetRef;
  readonly audience?: PolicyAudience;
  readonly stage: PolicyStage;
  readonly mutating: boolean;
  readonly intentDigest?: string;
  readonly requireApprovalWhenDigestPresent?: boolean;
  readonly now?: Date;
}

/** Closed decision result returned by P05 `PolicyPort.decide`. */
export type PolicyEvaluationOutcome =
  | {
      readonly effect: 'allow';
      readonly constraints: {
        readonly readOnly: boolean;
        readonly isWorkspaceOwner?: boolean;
        readonly stage: PolicyStage;
      };
    }
  | {
      readonly effect: 'require_approval';
      readonly intentDigest: string;
    };

/** Injected implementation capabilities captured at composition time (`m3-minimal.md` P05). */
export interface PolicyPortBindings {
  readonly authorizeWorkspace: (
    actor: Actor,
    workspaceId: string,
    access: Pick<PublicOperationAccess, 'mutating' | 'policyOperation'>
  ) => PolicyAuthorizedWorkspace | null;
  readonly evaluateTarget: (input: {
    readonly actor: Actor;
    readonly target: Exclude<PolicyTargetRef, { readonly kind: 'thread' }>;
    readonly operation: PolicyOperationId;
    readonly mutating: boolean;
    readonly now?: Date;
  }) => { readonly effect: 'allow' | 'deny'; readonly reason?: string };
  readonly checkThreadAudience: (input: {
    readonly actor: Actor;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly operation: string;
  }) => boolean;
  readonly isDeploymentAdministrator: (actor: Actor, now?: Date) => boolean;
  readonly listAuthorizedWorkspaceIds: (
    actor: Actor,
    access: Pick<PublicOperationAccess, 'mutating' | 'policyOperation'>
  ) => readonly string[];
}

/**
 * P05 · Policy public port (`apps/nanocore/src/auth/operation-authorizer.ts`).
 *
 * Decides whether an authenticated subject (`Actor`) may perform an operation on a target
 * resource and audience now, returning constrained `allow`, `require_approval` with intent digest,
 * or safe refusal without disclosing hidden targets (`docs/core/policy.md`, `m3-minimal.md` P05).
 */
export interface PolicyPort {
  /** Evaluates `(actor, action, target, audience, stage, intent)` under current Policy facts. */
  decide(input: PolicyDecisionInput): PortResult<PolicyEvaluationOutcome, PolicyRefusalCode>;

  /** Authorizes one Workspace against current membership, credential restrictions, and Policy. */
  authorizeWorkspaceAccess(input: {
    readonly actor: Actor;
    readonly workspaceId: string;
    readonly policyOperation: PolicyOperationId;
    readonly mutating: boolean;
  }): PortResult<PolicyAuthorizedWorkspace, PolicyRefusalCode>;

  /** Evaluates Thread visibility and managed-resource audience without revealing hidden Threads. */
  checkThreadAudience(input: {
    readonly actor: Actor;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly operation?: string;
  }): PortResult<{ readonly allowed: true }, PolicyRefusalCode>;

  /** Checks whether the actor holds a currently usable deployment-administrator credential. */
  isDeploymentAdministrator(actor: Actor | undefined, now?: Date): boolean;

  /** Filters active Workspaces to those currently authorized for the actor and operation. */
  listAuthorizedWorkspaces(input: {
    readonly actor: Actor;
    readonly policyOperation: PolicyOperationId;
    readonly mutating: boolean;
  }): PortResult<readonly string[], PolicyRefusalCode>;
}

function denyHiddenTarget(): PortResult<never, PolicyRefusalCode> {
  return {
    ok: false,
    refusal: {
      code: 'target_not_found_or_denied',
      message: 'Target resource is not accessible.',
      owner: 'policy',
    },
  };
}

/** Binds P05 `PolicyPort` to `authorizeWorkspace` and current Policy Kernel authorizers. */
export function bindPolicyPort(bindings: PolicyPortBindings): PolicyPort {
  return {
    decide(input) {
      if (input.mutating && input.actor.tokenScope === 'workspace-readonly') {
        return denyHiddenTarget();
      }
      if (
        input.audience?.kind === 'private' &&
        input.audience.ownerUserId !== input.actor.userId &&
        !bindings.isDeploymentAdministrator(input.actor, input.now)
      ) {
        return denyHiddenTarget();
      }
      if (input.target.kind === 'workspace') {
        const authorized = bindings.authorizeWorkspace(input.actor, input.target.workspaceId, {
          policyOperation: input.action,
          mutating: input.mutating,
        });
        if (!authorized) {
          return denyHiddenTarget();
        }
        if (input.requireApprovalWhenDigestPresent && input.intentDigest) {
          return {
            ok: true,
            value: {
              effect: 'require_approval',
              intentDigest: input.intentDigest,
            },
          };
        }
        return {
          ok: true,
          value: {
            effect: 'allow',
            constraints: {
              readOnly: input.actor.tokenScope === 'workspace-readonly',
              isWorkspaceOwner: authorized.isOwner,
              stage: input.stage,
            },
          },
        };
      }
      if (input.target.kind === 'thread') {
        const workspaceAuthorized = bindings.authorizeWorkspace(
          input.actor,
          input.target.workspaceId,
          {
            policyOperation: input.action,
            mutating: input.mutating,
          }
        );
        if (!workspaceAuthorized) {
          return denyHiddenTarget();
        }
        const visible = bindings.checkThreadAudience({
          actor: input.actor,
          workspaceId: input.target.workspaceId,
          threadId: input.target.threadId,
          operation: input.action,
        });
        if (!visible) {
          return denyHiddenTarget();
        }
        return {
          ok: true,
          value: {
            effect: 'allow',
            constraints: {
              readOnly: input.actor.tokenScope === 'workspace-readonly',
              isWorkspaceOwner: workspaceAuthorized.isOwner,
              stage: input.stage,
            },
          },
        };
      }
      try {
        const evaluated = bindings.evaluateTarget({
          actor: input.actor,
          target: input.target,
          operation: input.action,
          mutating: input.mutating,
          ...(input.now === undefined ? {} : { now: input.now }),
        });
        if (evaluated.effect !== 'allow') {
          return {
            ok: false,
            refusal: {
              code:
                input.target.kind === 'server'
                  ? 'deployment_admin_required'
                  : 'target_not_found_or_denied',
              message: 'Operation is not permitted under current Policy.',
              owner: 'policy',
            },
          };
        }
        if (input.requireApprovalWhenDigestPresent && input.intentDigest) {
          return {
            ok: true,
            value: {
              effect: 'require_approval',
              intentDigest: input.intentDigest,
            },
          };
        }
        return {
          ok: true,
          value: {
            effect: 'allow',
            constraints: {
              readOnly: input.actor.tokenScope === 'workspace-readonly',
              stage: input.stage,
            },
          },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'DeploymentAdminRequiredError') {
          return {
            ok: false,
            refusal: {
              code: 'deployment_admin_required',
              message: 'Deployment administrator authority is required.',
              owner: 'policy',
            },
          };
        }
        return {
          ok: false,
          refusal: {
            code: 'policy_authority_unavailable',
            message: 'Policy authority evaluation failed closed.',
            owner: 'policy',
          },
        };
      }
    },
    authorizeWorkspaceAccess(input) {
      if (input.mutating && input.actor.tokenScope === 'workspace-readonly') {
        return denyHiddenTarget();
      }
      const authorized = bindings.authorizeWorkspace(input.actor, input.workspaceId, {
        policyOperation: input.policyOperation,
        mutating: input.mutating,
      });
      if (!authorized) {
        return denyHiddenTarget();
      }
      return { ok: true, value: authorized };
    },
    checkThreadAudience(input) {
      const visible = bindings.checkThreadAudience({
        actor: input.actor,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        operation: input.operation ?? 'thread.read',
      });
      if (!visible) {
        return denyHiddenTarget();
      }
      return { ok: true, value: { allowed: true } };
    },
    isDeploymentAdministrator(actor, now) {
      if (!actor) return false;
      return bindings.isDeploymentAdministrator(actor, now);
    },
    listAuthorizedWorkspaces(input) {
      try {
        return {
          ok: true,
          value: bindings.listAuthorizedWorkspaceIds(input.actor, {
            policyOperation: input.policyOperation,
            mutating: input.mutating,
          }),
        };
      } catch {
        return {
          ok: false,
          refusal: {
            code: 'unauthenticated',
            message: 'Presented credential is no longer usable.',
            owner: 'policy',
          },
        };
      }
    },
  };
}
