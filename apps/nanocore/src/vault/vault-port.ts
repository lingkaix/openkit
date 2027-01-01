import type { PolicyDocumentV1, PolicyEvaluatedRulesV1 } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import { entryClasses } from '../policy/default-policy.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
  evaluatePolicyKernel,
  type ProductAccessTarget,
} from '../policy/workspace-access.js';

export {
  excludeEpoch,
  keepRestoreHistory,
  latestWholeRestore,
  recordRestore,
  type UnreadableOwner,
} from './restore-history.js';
export { assertServerRotationHistory } from './server-rotation-history.js';
export {
  readServerRotationSource,
  reconcileServerRotations,
  type ServerRotationSource,
} from './server-rotation-restore.js';
export {
  compareVaultReferenceMetadataSnapshots,
  endRestoredShares,
  hasReadableEndingActors,
  keepCurrentVault,
  keepShareHistory,
  projectWholeDeploymentVaultRestoreReset,
  projectWorkspaceGrantEndCount,
  projectWorkspaceSavedSecrets,
  projectWorkspaceVaultRestoreReset,
  readVaultRestoreSideMetadata,
  restoreActor,
  type VaultRestoreReferenceComparison,
  type VaultRestoreReferenceMetadata,
  type VaultRestoreResetProjection,
  type VaultRestoreSideMetadata,
  type WorkspaceSavedSecrets,
  workspaceVaultRestoreId,
} from './vault-restore-merge.js';
export {
  carryVaultKeyCheck,
  endRestoredGrants,
  inspectServerConnectorGrant,
  inspectServerConnectorGrantInTx,
  inspectSession,
  invalidateSession,
  type ServerConnectorGrantCheck,
  type ServerConnectorGrantEligibility,
  stampRestoredPrograms,
} from './vault-storage.js';

/**
 * Compare the field selected by the current grant inspection with its captured version.
 * Ordinary MCP and HTTP connector grants prove no interactive association. Only the
 * exact observed version can contribute to consent on those routes.
 */
export function sessionApprovalBinding(
  selection: { readonly grantId: string; readonly field: string },
  currentPin: number,
  reviewedPin?: { readonly grantId: string; readonly field: string; readonly secretVersion: number }
) {
  const { grantId, field } = selection;
  if (
    reviewedPin &&
    (reviewedPin.grantId !== grantId ||
      reviewedPin.field !== field ||
      reviewedPin.secretVersion !== currentPin)
  )
    return null;
  return { grantId, field, secretVersion: currentPin };
}

/** Redacted holder and release input supplied by M2 to M4/M5 (contains no secret values or private places). */
export interface VaultHolderReleaseInput {
  readonly withValueLaunchIds: readonly string[];
  readonly openWithValueLaunchIds: readonly string[];
  readonly openSandboxesReadable: boolean;
  readonly openSandboxWorkspaceIds: readonly string[];
  readonly mediatedLaunchIds: readonly string[];
  readonly programHolderCount: number;
  readonly gatewayExposure: boolean;
  readonly complete: boolean;
}

/** Input to `evaluateVaultAccess` (M2 -> P9 Vault access projection, strictly through Policy Kernel). */
export interface EvaluateVaultAccessInput {
  readonly actor: Actor;
  readonly activeUser: boolean;
  readonly administrator: boolean;
  readonly credentialCurrent: boolean;
  readonly workspaceBound: boolean;
  readonly readOnly: boolean;
  /** Optional model role; non-null roles (e.g. Worker/Coordinator) are refused reveal/personal actions. */
  readonly modelRole?: 'worker' | 'coordinator' | 'other' | null | undefined;
  readonly delegated?: boolean | undefined;
  readonly target:
    | {
        readonly scope: 'workspace';
        readonly workspaceId: string;
        readonly active: boolean;
        readonly membership: 'owner' | 'member' | null;
        readonly vaultCreatorId?: string | null | undefined;
        readonly peopleMaySee?: boolean | undefined;
        readonly itemActive?: boolean | undefined;
        readonly restoreConfirmationMissing?: boolean | undefined;
      }
    | {
        readonly scope: 'user';
        readonly ownerUserId: string;
        readonly ownerActive: boolean;
        readonly peopleMaySee?: boolean | undefined;
        readonly itemActive?: boolean | undefined;
        readonly restoreConfirmationMissing?: boolean | undefined;
      }
    | { readonly scope: 'server' };
  readonly serverPolicy?: { readonly document: PolicyDocumentV1; readonly now: number } | undefined;
}

/**
 * Non-secret Vault access projection returned by M2 to P9.
 * Enforces A-POL-74, A-POL-128, ENG-VAULT-READ-INCLUDES-REVEAL-1226, and A-VLT-3 through the
 * single Policy Kernel without exposing any secret value.
 */
export interface VaultAccessResult {
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly canReveal: boolean;
  readonly canWithdraw: boolean;
  readonly canAdmin: boolean;
  readonly canShare: boolean;
  readonly revealBlockedReason:
    | 'server_item_never_revealed'
    | 'human_session_required'
    | 'item_not_active'
    | 'item_forbids_person_reveal'
    | 'restore_confirmation_required'
    | 'policy_denied'
    | null;
  readonly evaluatedRules: PolicyEvaluatedRulesV1 | null;
}

/**
 * Evaluates current Vault rights for one caller and scope/item through `evaluatePolicyKernel`.
 *
 * Enforces:
 * - Restricting `vault.read` also forbids `vault.reveal` (ENG-VAULT-READ-INCLUDES-REVEAL-1226, A-POL-128).
 * - Restricting `vault.admin` also forbids `vault.read`, `vault.write`, `vault.reveal`, and `vault.withdraw`.
 * - Server items can never be revealed (`A-VLT-3`).
 * - Reveal requires an own signed-in/local human session (never a Token or Worker, `A-VLT-3`).
 * - Personal Vault items allow only the owner to write, reveal and share; an administrator may only inspect and withdraw (`A-POL-74`).
 */
export function evaluateVaultAccess(input: EvaluateVaultAccessInput): VaultAccessResult {
  const facts = {
    userId: input.actor.userId,
    activeUser: input.activeUser,
    administrator: input.administrator,
    credential: {
      kind: input.actor.kind,
      current: input.credentialCurrent,
      workspaceBound: input.workspaceBound,
      readOnly: input.readOnly,
    },
  };
  const kernelTarget: ProductAccessTarget =
    input.target.scope === 'workspace'
      ? {
          kind: 'workspace',
          workspaceId: input.target.workspaceId,
          active: input.target.active,
          membership: input.target.membership,
          ...(input.target.vaultCreatorId !== undefined
            ? { vaultCreatorId: input.target.vaultCreatorId }
            : {}),
        }
      : input.target.scope === 'user'
        ? {
            kind: 'user',
            ...(input.target.ownerUserId !== input.actor.userId
              ? { userId: input.target.ownerUserId }
              : {}),
            active: input.target.ownerActive,
          }
        : { kind: 'server' };

  const evalRight = (
    operation: 'vault.read' | 'vault.write' | 'vault.reveal' | 'vault.withdraw' | 'vault.admin',
    mutating: boolean
  ) =>
    evaluatePolicyKernel({
      facts,
      target: kernelTarget,
      operation,
      mutating,
      ...(input.serverPolicy ? { serverPolicy: input.serverPolicy } : {}),
    });

  const readDec = evalRight('vault.read', false);
  const writeDec = evalRight('vault.write', true);
  const revealDec = evalRight('vault.reveal', false);
  const withdrawDec = evalRight('vault.withdraw', true);
  const adminDec = evalRight('vault.admin', true);

  const canRead = readDec.effect === 'allow';
  const canWrite = writeDec.effect === 'allow';
  const canWithdraw = withdrawDec.effect === 'allow';
  const canAdmin = adminDec.effect === 'allow';
  const canShare =
    input.target.scope === 'user' && input.actor.userId === input.target.ownerUserId && canWrite;

  // Reveal entry class requires an own human session (never a Token, Worker or Light App; A-VLT-3).
  const revealOperationId =
    input.target.scope === 'user' ? 'vault.user-secret-reveal' : 'vault.secret-reveal';
  const revealCeilings = entryClasses({
    operationId: revealOperationId,
    modelRole: input.modelRole ?? null,
    administrator: input.administrator,
    actor: input.actor,
    delegated: input.delegated ?? false,
    input: {},
    principal: input.actor.userId,
    policyOperation: 'vault.reveal',
  });
  const revealSessionAllowed =
    revealCeilings.length > 0 && revealCeilings.every(([, allowed]) => allowed);

  let revealBlockedReason: VaultAccessResult['revealBlockedReason'] = null;
  if (input.target.scope === 'server') {
    revealBlockedReason = 'server_item_never_revealed';
  } else if (!revealSessionAllowed) {
    revealBlockedReason = 'human_session_required';
  } else if (input.target.itemActive === false) {
    revealBlockedReason = 'item_not_active';
  } else if (input.target.peopleMaySee === false) {
    revealBlockedReason = 'item_forbids_person_reveal';
  } else if (input.target.restoreConfirmationMissing === true) {
    revealBlockedReason = 'restore_confirmation_required';
  } else if (!canRead || revealDec.effect !== 'allow') {
    // ENG-VAULT-READ-INCLUDES-REVEAL-1226: vault.read prohibition also forbids vault.reveal.
    revealBlockedReason = 'policy_denied';
  }

  const allRuleEntries = [readDec, writeDec, revealDec, withdrawDec, adminDec].flatMap(
    (dec) => evaluatedRulesOfKernelDecision(dec) ?? []
  );
  const deduped = new Map<string, (typeof allRuleEntries)[number]>();
  for (const entry of allRuleEntries) {
    const key = `${entry.document}\0${entry.statementId}`;
    if (!deduped.has(key) || entry.role === 'decided') deduped.set(key, entry);
  }
  const evaluatedRules = buildEvaluatedRulesOrUndefined([...deduped.values()]) ?? null;

  return {
    canRead,
    canWrite,
    canReveal: revealBlockedReason === null,
    canWithdraw,
    canAdmin,
    canShare,
    revealBlockedReason,
    evaluatedRules,
  };
}
