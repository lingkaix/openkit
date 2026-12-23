import { Buffer } from 'node:buffer';
import type {
  OperationOutput,
  VaultAdminWorkspaceReference,
  VaultLoginView,
  WorkspaceVaultGrant,
} from '@openkit/app-api-schemas';
import {
  ProviderApiKeyProfileIdSchema,
  VAULT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  isEntityId,
  POLICY_OPERATION_REFERENCE_INPUT_V1,
  type PolicyDocumentV1,
  PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { type Actor, isDeploymentAdminActor } from '../auth/identity.js';
import {
  type AuthorityDataRoot,
  evaluateOwnedUserOperation,
  evaluateProductAuthorization,
  isCanonicalUserActive,
  isCurrentServerPolicyAuthor,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { loadProviderProfiles } from '../config/providers-loader.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedPolicyDocument } from '../policy/admitted-document.js';
import type { InterceptionInput, PolicyInterception } from '../policy/interception.js';
import type { PolicyProposal } from '../policy/statements.js';
import { readVaultReferenceId } from '../providers/vault-credential-resolver.js';
import { listOpenExecutionSandboxesOffMain } from '../storage/execution-turn-storage-ops.js';
import type {
  ControlVaultMainInputMap,
  CreateVaultGrantInput,
  CreateVaultReferenceInput,
  CreateVaultReferenceResult,
  RebindWorkspaceVaultReferenceInput,
  VaultGrantRecord,
  VaultInjectionPlanRecord,
  VaultInjectionReceiptRecord,
  VaultReferenceRecord,
  VaultUseRecord,
} from '../storage/vault-native-codecs.js';
import { vaultCredentialWriterOf } from '../storage/vault-native-codecs.js';
import { refreshCodexLoginMaterial } from './codex-login-refresh.js';
import type { GovernedCredentialHelperUse } from './credential-helper-use.js';
import { assertCoreMayRotateCredentialFamily } from './credential-writer.js';
import {
  isVaultRefusal,
  type RecordVaultChange,
  recordVaultChange,
  VaultChangeUnrecordedError,
  VaultFailureUnrecordedError,
} from './recorded-vault-change.js';
import { isServerMcpReference } from './server-mcp-authority.js';
import {
  prepareVaultAdminAudit,
  recordVaultAdminAuditEvent,
  recordVaultAuditEvent,
} from './vault-admin-audit-events.js';
import { isUnknownVaultEnd, VaultBackendError, VaultChangeUnknownError } from './vault-backend.js';
import {
  createVaultGrantRequestImplementations,
  type GovernReviewedGrantIssue,
} from './vault-grant-requests.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  findVaultGrantOffMain,
  findVaultReferenceOffMain,
  getVaultGrantOffMain,
  getVaultInjectionPlanOffMain,
  listVaultGrantsOffMain,
  listVaultHomesOffMain,
  listVaultInjectionPlansOffMain,
  listVaultInjectionReceiptsOffMain,
  listVaultReferencesOffMain,
  listVaultUseRecordsOffMain,
  narrowVaultGrantOffMain,
  rebindWorkspaceVaultReferenceOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
  setVaultLoginStateOffMain,
  type VaultOwnerScopeTarget,
  VaultWithdrawalUnfinishedError,
} from './vault-storage.js';
import type { VaultUnlockState } from './vault-unlock-state.js';

const VAULT_UNLOCK_FAILURE_LIMIT = 5;
const VAULT_UNLOCK_FAILURE_WINDOW_MS = 60_000;
const SAFE_PROVIDER_API_KEY_REFERENCE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Shared invocation constructs families per request; retain the existing process-local counters and write fence with the app's unique unlock-state owner across HTTP and MCP entries. */
const administrationStates = new WeakMap<
  VaultUnlockState,
  { vaultUnlockFailuresByActor: Map<string, number[]>; providerApiKeyWrites: Set<string> }
>();

/** What a withdrawal ended. Another grant can still give the same credential to Workers. */
const endedBy = (credential: WithdrawnCredential, verb: 'gets' | 'has') =>
  'grantId' in credential
    ? `The grant ${credential.grantId} is withdrawn, and no Worker ${verb} the credential through it any more.`
    : `The credential is withdrawn, and no Worker ${verb} it any more.`;

/** Nobody has proved yet that every Worker that got a withdrawn credential is stopped. */
const UNPROVED = 'credential_containment_unresolved';
const SAME_REQUEST = 'Send the same request again';
/** Another change of this secret came first. */
const isEarlierChange = (error: unknown) =>
  error instanceof VaultBackendError && error.code === 'version-expired';
const isUnproved = (error: unknown): error is OperationError =>
  error instanceof OperationError && error.code === UNPROVED;

/**
 * Stops the Workers of these launches, and returns when they are proved to be stopped. Execution owns
 * it. Without the proof it fails, and says what is missing.
 */
export type StopWorkersOf = (launchIds: readonly string[]) => Promise<void>;

/** A credential that was withdrawn, and the owner that knows its grants. */
export type WithdrawnCredential =
  | { readonly grantId: string; readonly workspaceId: string }
  | {
      readonly referenceId: string;
      readonly owner: VaultOwnerScopeTarget;
      readonly loginQuarantine?: true;
    };

/**
 * What the Vault recorded about the use of a withdrawn credential. `unread` holds the failures that
 * can hide a Worker that still has it.
 */
async function readUseOf(dataRoot: string, credential: WithdrawnCredential) {
  const grantIds = new Set<string>();
  const evidence: (VaultUseRecord | VaultInjectionReceiptRecord)[] = [];
  const unread: unknown[] = [];
  const isGrant = 'grantId' in credential;
  if (isGrant) grantIds.add(credential.grantId);
  // A use of a Worker is recorded in its Workspace, and a use of Core itself on the server.
  const readFrom = async (owner: {
    readonly ownerScope: 'server' | 'workspace';
    readonly workspaceId?: string;
  }) => {
    const reads = await Promise.allSettled([
      (async () => {
        const filter = isGrant
          ? { grantId: credential.grantId }
          : { vaultReferenceId: credential.referenceId };
        for (const use of await listVaultUseRecordsOffMain(dataRoot, owner, filter)) {
          evidence.push(use);
          // The use names its grant also when the list of the grants cannot be read.
          if (use.grantId) grantIds.add(use.grantId);
        }
      })(),
      (async () => {
        if (isGrant) return;
        const filter = { vaultReferenceId: credential.referenceId };
        for (const { grantId } of await listVaultGrantsOffMain(dataRoot, owner, filter))
          grantIds.add(grantId);
      })(),
    ]);
    return reads.flatMap((read) => (read.status === 'rejected' ? [read.reason] : []));
  };
  try {
    unread.push(...(await readFrom({ ownerScope: 'server' })));
    let workspaceIds: readonly (string | null | undefined)[];
    if (isGrant) workspaceIds = [credential.workspaceId];
    else if (credential.owner.ownerScope === 'user')
      // A person can share a login with every Workspace.
      workspaceIds = (await listVaultHomesOffMain(dataRoot)).workspaces.map(
        ({ workspaceId }) => workspaceId
      );
    else workspaceIds = [credential.owner.workspaceId];
    const unreadWorkspaces = new Map<string, readonly unknown[]>();
    for (const workspaceId of workspaceIds) {
      if (!workspaceId) continue;
      const failures = await readFrom({ ownerScope: 'workspace', workspaceId });
      if (failures.length > 0) unreadWorkspaces.set(workspaceId, failures);
    }
    evidence.push(
      ...(await listVaultInjectionReceiptsOffMain(
        dataRoot,
        isGrant ? { grantId: credential.grantId } : {}
      ))
    );
    if (unreadWorkspaces.size > 0) {
      // No Worker has a credential in a Workspace without an open Sandbox, so nothing is hidden there.
      const open = await listOpenExecutionSandboxesOffMain(dataRoot);
      const working = new Set(
        open.flatMap(({ workspaceId, members }) => [
          workspaceId,
          ...members.map((member) => member.workspaceId),
        ])
      );
      for (const [workspaceId, failures] of unreadWorkspaces)
        if (working.has(workspaceId)) unread.push(...failures);
    }
  } catch (error) {
    unread.push(error);
  }
  return { grantIds, evidence, unread };
}

/**
 * Ends every use of a credential that was withdrawn. The withdrawal is stored before this runs, so no
 * new use begins. A Worker that already got the value is stopped, because nobody can take it back.
 */
export async function closeRevokedCredentialBindings(
  dependencies: {
    readonly coreDb?: AuthorityDataRoot | undefined;
    readonly dataRoot?: string | undefined;
    readonly stopWorkersOf?: StopWorkersOf | undefined;
    readonly closeMcpCredentialGrants?:
      | ((grantIds: readonly string[]) => Promise<void>)
      | undefined;
  },
  credential: WithdrawnCredential,
  askAgain = SAME_REQUEST
): Promise<void> {
  const failures: unknown[] = [];
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
  if (!dataRoot) failures.push(new Error('Data root is unavailable for revocation inspection.'));
  else {
    const { grantIds, evidence, unread } = await readUseOf(dataRoot, credential);
    const launchIds = new Set<string>();
    let missingSession = false;
    let gatewayExposure = false;
    // VaultUse precedes private material delivery; a receipt follows acknowledged completion.
    // Either can identify an affected owner, but neither proves physical exposure or removal.
    for (const { grantId, planId, launchId } of evidence) {
      if (grantId === null || !grantIds.has(grantId)) continue;
      let plan: VaultInjectionPlanRecord | null = null;
      try {
        plan = planId ? await getVaultInjectionPlanOffMain(dataRoot, planId) : null;
      } catch (error) {
        // Without its plan, nothing shows that the credential stayed out of the Worker.
        unread.push(error);
      }
      if (plan?.grantId === grantId) {
        if (plan.injectionVisibility === 'gateway-only') {
          gatewayExposure = true;
          continue;
        }
        // Core rechecks helper authority on every call. A grant fence stops future calls,
        // not the use of an already returned bearer outside the custody boundary.
        if (
          plan.backendCapabilityRequirement === 'worker-control' &&
          (plan.injectionVisibility === 'external-handle' ||
            plan.injectionVisibility === 'runtime-token')
        )
          continue;
      }
      if (launchId) launchIds.add(launchId);
      else missingSession = true;
    }
    // Each existing physical owner must settle even if the other cleanup fails.
    const results = await Promise.allSettled([
      (async () => {
        // Personal Login quarantine has no generic MCP grant-revocation effect. Join any
        // actual Gateway exposure, but otherwise only close the affected Login holders.
        if ('referenceId' in credential && credential.loginQuarantine && !gatewayExposure) return;
        if (dependencies.closeMcpCredentialGrants)
          await dependencies.closeMcpCredentialGrants([...grantIds]);
        else if (gatewayExposure) throw new Error('Gateway credential revocation is unavailable.');
      })(),
      (async () => {
        if (launchIds.size > 0) {
          if (!dependencies.stopWorkersOf)
            throw new Error('Nothing here can stop the Workers that got the credential.');
          await dependencies.stopWorkersOf([...launchIds]);
        }
        if (missingSession) throw new Error('Runtime credential lineage requires inspection.');
      })(),
    ]);
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    if (unread.length > 0)
      failures.push(
        new OperationError(
          UNPROVED,
          'OpenKit could not read which Workers already had it, so it has no proof that all of them are stopped.',
          409,
          { cause: new AggregateError(unread) }
        )
      );
  }
  if (failures.length === 0) return;
  const cause = failures.length === 1 ? failures[0] : new AggregateError(failures);
  // A Worker that can still have the credential is what the person has to know first.
  const unproved = failures.find(isUnproved);
  if (unproved)
    throw new OperationError(
      UNPROVED,
      `${endedBy(credential, 'gets')} ${unproved.message} ${askAgain} to ask for the proof.`,
      409,
      { cause }
    );
  if (cause instanceof OperationError)
    throw new OperationError(cause.code, cause.message, cause.status, { cause });
  throw new OperationError(
    'recovery_required',
    'Vault revocation requires runtime inspection before a new request.',
    409,
    { cause }
  );
}

/** Joins Vault administration and redacted governance to their existing off-Main owners. */
export function createVaultOperationImplementations(dependencies: {
  readonly coreDb?: AuthorityDataRoot | undefined;
  readonly dataRoot?: string | undefined;
  readonly stopWorkersOf?: StopWorkersOf | undefined;
  readonly vaultUnlockState?: VaultUnlockState | undefined;
  readonly runtimeConfigManager?: RuntimeConfigManager | undefined;
  readonly policyInterception?: PolicyInterception | undefined;
  readonly readRuntimePolicy?: (() => PolicyDocumentV1 | undefined) | undefined;
  readonly closeMcpCredentialGrants?: ((grantIds: readonly string[]) => Promise<void>) | undefined;
  /** Request-local Core effect only; ordinary operation results remain reference-only. */
  readonly credentialHelperUse?: GovernedCredentialHelperUse | undefined;
}) {
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
  const coreDb: AuthorityDataRoot | undefined =
    dependencies.coreDb ?? (dataRoot ? { dataRoot } : undefined);
  const { vaultUnlockState } = dependencies;
  const revocationDeps = {
    coreDb,
    dataRoot,
    stopWorkersOf: dependencies.stopWorkersOf,
    closeMcpCredentialGrants: dependencies.closeMcpCredentialGrants,
  };
  let administrationState = vaultUnlockState
    ? administrationStates.get(vaultUnlockState)
    : undefined;
  if (!administrationState) {
    administrationState = {
      vaultUnlockFailuresByActor: new Map<string, number[]>(),
      providerApiKeyWrites: new Set<string>(),
    };
    if (vaultUnlockState) administrationStates.set(vaultUnlockState, administrationState);
  }
  const { vaultUnlockFailuresByActor, providerApiKeyWrites } = administrationState;

  /**
   * Stores a withdrawal and does everything that follows from it. No step keeps another one from
   * running, so neither a file nor a record that is late leaves a Worker with a withdrawn credential.
   *
   * `record` gets the one outcome of the stored change and of its `files`. Without it the caller, or
   * the transaction of `store`, records the change.
   */
  async function withdraw<T>(
    credential: WithdrawnCredential,
    store: () => Promise<T>,
    {
      record,
      files,
      askAgain = SAME_REQUEST,
    }: {
      readonly record?: RecordVaultChange;
      readonly files?: () => Promise<unknown>;
      readonly askAgain?: string;
    } = {}
  ): Promise<T> {
    const storing = store().then(
      (value) => ({ value, unfinished: null as unknown }),
      (error: unknown) => {
        if (error instanceof VaultWithdrawalUnfinishedError)
          return { value: error.stored as T, unfinished: error as unknown };
        throw error;
      }
    );
    const change = async () => {
      await storing;
      await files?.();
    };
    const [changed, stored, contained] = await Promise.allSettled([
      record ? recordVaultChange(change, record, { isUnrecorded: isVaultRefusal }) : change(),
      storing,
      // Nobody may keep the credential, also when nobody knows whether the withdrawal is stored.
      storing
        .then(
          () => true,
          (error: unknown) => isUnknownVaultEnd(error)
        )
        .then((isNeeded) =>
          isNeeded ? closeRevokedCredentialBindings(revocationDeps, credential, askAgain) : null
        ),
    ]);
    if (stored.status === 'rejected' && !isUnknownVaultEnd(stored.reason))
      throw changed.status === 'rejected' ? changed.reason : stored.reason;
    const unfinished = [
      ...(stored.status === 'fulfilled' && stored.value.unfinished
        ? [stored.value.unfinished]
        : []),
      ...[changed, contained].flatMap((step) => (step.status === 'rejected' ? [step.reason] : [])),
    ];
    if (stored.status === 'fulfilled' && unfinished.length === 0) return stored.value.value;
    const cause = new AggregateError(unfinished);
    logRedactedErrorCause('vault.withdrawal_unfinished', cause);
    if (stored.status === 'rejected')
      throw new VaultChangeUnknownError(
        { cause },
        `OpenKit does not know whether the withdrawal is stored, so a Worker can still get the credential. ${askAgain} to make sure of it.`
      );
    if (contained.status === 'rejected' && contained.reason instanceof OperationError)
      throw new OperationError(
        contained.reason.code,
        contained.reason.message,
        contained.reason.status,
        { cause }
      );
    throw new OperationError(
      'recovery_required',
      `${endedBy(credential, 'has')} A later step or the record of the withdrawal is missing. ${askAgain} to complete it.`,
      409,
      { cause }
    );
  }

  /** Submits public metadata mutations off Main through Vault's registered storage operations. */
  async function publicMutation(
    kind: 'reference-create',
    record: ControlVaultMainInputMap['reference-create'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<CreateVaultReferenceResult>;
  async function publicMutation(
    kind: 'reference-advance',
    record: ControlVaultMainInputMap['reference-advance'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultReferenceRecord>;
  async function publicMutation(
    kind: 'reference-revoke',
    record: ControlVaultMainInputMap['reference-revoke'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultReferenceRecord>;
  async function publicMutation(
    kind: 'reference-rebind',
    record: ControlVaultMainInputMap['reference-rebind'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultReferenceRecord>;
  async function publicMutation(
    kind: 'grant-create',
    record: ControlVaultMainInputMap['grant-create'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultGrantRecord>;
  async function publicMutation(
    kind: 'grant-revoke',
    record: ControlVaultMainInputMap['grant-revoke'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultGrantRecord>;
  async function publicMutation(
    kind:
      | 'reference-create'
      | 'reference-advance'
      | 'reference-revoke'
      | 'reference-rebind'
      | 'grant-create'
      | 'grant-revoke',
    record: unknown,
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<CreateVaultReferenceResult | VaultReferenceRecord | VaultGrantRecord> {
    await context.recheckAdmission?.();
    const ownerHint =
      reference ??
      (context.scope.kind === 'workspace'
        ? { ownerScope: 'workspace' as const, workspaceId: context.scope.workspaceId }
        : undefined);
    switch (kind) {
      case 'reference-create':
        return createVaultReferenceOffMain(coreDb!.dataRoot, record as CreateVaultReferenceInput);
      case 'reference-advance': {
        const input = record as ControlVaultMainInputMap['reference-advance'];
        return advanceVaultReferenceOffMain(coreDb!.dataRoot, {
          referenceId: input.referenceId,
          currentVersion: input.currentVersion,
          expectedWriterGeneration: input.expectedWriterGeneration,
          ...(ownerHint ? { owner: ownerHint } : {}),
        });
      }
      case 'reference-revoke': {
        const input = record as ControlVaultMainInputMap['reference-revoke'];
        return revokeVaultReferenceOffMain(coreDb!.dataRoot, {
          referenceId: input.referenceId,
          ...(ownerHint ? { owner: ownerHint } : {}),
        });
      }
      case 'reference-rebind':
        return rebindWorkspaceVaultReferenceOffMain(
          coreDb!.dataRoot,
          record as RebindWorkspaceVaultReferenceInput
        );
      case 'grant-create':
        return createVaultGrantOffMain(coreDb!.dataRoot, record as CreateVaultGrantInput);
      case 'grant-revoke': {
        const input = record as ControlVaultMainInputMap['grant-revoke'];
        return revokeVaultGrantOffMain(coreDb!.dataRoot, {
          grantId: input.grantId,
          ...(ownerHint ? { owner: ownerHint } : {}),
        });
      }
    }
  }

  /** Binding delivery/replace/revoke fail closed until off-Main AEP and runtime binding owners compose. */
  async function bindingOperation(
    _action: 'deliver' | 'replace' | 'revoke',
    _input: {
      workspaceId: string;
      bindingThreadId: string;
      planId: string;
      requestId: string;
      receiptId?: string;
      expectedReceiptId?: string;
      materialVersion?: number;
    },
    _context: AdmittedOperationContext
  ): Promise<never> {
    throw new OperationError(
      'credential_binding_unavailable',
      'Credential binding operation is unavailable.',
      503
    );
  }

  /** Lists Workspace injection plans or receipts off Main for public callers; worker/coordinator narrowing awaits off-Main AEP/Goal readers. */
  async function inspectBindings(
    operation: 'vault.injection-plan-list' | 'vault.injection-receipt-list',
    input: { workspaceId: string },
    context: AdmittedOperationContext
  ) {
    if (!coreDb) {
      throw new OperationError(
        'credential_binding_unavailable',
        'Vault inspection is unavailable.',
        503
      );
    }
    if (context.kind !== 'public') {
      throw new OperationError(
        'credential_binding_unavailable',
        'Worker and Coordinator Vault inspection requires off-Main package and Goal readers.',
        503
      );
    }
    const grants = await listVaultGrantsOffMain(
      coreDb.dataRoot,
      { ownerScope: 'workspace', workspaceId: input.workspaceId },
      { onlyTarget: true }
    );
    const grantIdSet = new Set(grants.map((grant) => grant.grantId));
    const plans = (await listVaultInjectionPlansOffMain(coreDb.dataRoot)).filter((plan) =>
      grantIdSet.has(plan.grantId)
    );
    if (operation === 'vault.injection-plan-list') {
      return { workspaceId: input.workspaceId, items: plans };
    }
    const planIdSet = new Set(plans.map((plan) => plan.planId));
    const receipts = (await listVaultInjectionReceiptsOffMain(coreDb.dataRoot)).filter((receipt) =>
      planIdSet.has(receipt.planId)
    );
    return { workspaceId: input.workspaceId, items: receipts };
  }

  /**
   * Returns the redacted vault admin status payload.
   *
   * @returns App API vault status payload.
   */
  function vaultAdminStatus() {
    if (!vaultUnlockState) {
      return {
        backendKind: 'encrypted-file' as const,
        diagnostic: 'Vault backend is not configured.',
        state: 'unavailable' as const,
      };
    }

    const health = vaultUnlockState.backend().health();

    return {
      backendKind: health.kind,
      diagnostic: health.diagnostic,
      state: health.state,
    };
  }

  /**
   * Returns an unavailable vault admin API error when no unlock state exists.
   *
   * @throws OperationError with the fixed unavailable refusal.
   */
  function vaultAdminUnavailableError(): never {
    return vaultFailure('Vault backend is not configured.', 'vault_backend_unavailable', 503);
  }

  /**
   * Returns the actor-scoped key used for vault unlock rate limiting.
   *
   * @param c Trusted admitted operation context.
   * @returns Stable actor key for this process.
   */
  function vaultUnlockActorKey(c: AdmittedOperationContext): string {
    const actor = publicOperationActor(c);

    return `${actor.kind}:${actor.userId}`;
  }

  /**
   * Returns active failed unlock attempts for the actor.
   *
   * @param c Trusted admitted operation context.
   * @returns Mutable active attempt timestamps.
   */
  function activeVaultUnlockFailures(c: AdmittedOperationContext): number[] {
    const key = vaultUnlockActorKey(c);
    const cutoff = Date.now() - VAULT_UNLOCK_FAILURE_WINDOW_MS;
    const active = (vaultUnlockFailuresByActor.get(key) ?? []).filter((at) => at >= cutoff);

    vaultUnlockFailuresByActor.set(key, active);

    return active;
  }

  /**
   * Checks whether the actor has exhausted failed unlock attempts.
   *
   * @param c Trusted admitted operation context.
   * @returns True when the next unlock request should be denied.
   */
  function isVaultUnlockRateLimited(c: AdmittedOperationContext): boolean {
    return activeVaultUnlockFailures(c).length >= VAULT_UNLOCK_FAILURE_LIMIT;
  }

  /**
   * Adds one failed unlock attempt to the actor's process-local window.
   *
   * @param c Trusted admitted operation context.
   */
  function rememberVaultUnlockFailure(c: AdmittedOperationContext): void {
    activeVaultUnlockFailures(c).push(Date.now());
  }

  /**
   * Clears failed unlock attempts after a successful unlock.
   *
   * @param c Trusted admitted operation context.
   */
  function clearVaultUnlockFailures(c: AdmittedOperationContext): void {
    vaultUnlockFailuresByActor.delete(vaultUnlockActorKey(c));
  }

  /**
   * Records a vault admin audit event when server storage is configured.
   *
   * @param c Trusted admitted operation context.
   * @param input Redacted audit fields.
   */
  async function recordVaultAdminAudit(
    c: AdmittedOperationContext,
    input: {
      readonly action:
        | 'vault.unlock'
        | 'vault.lock'
        | 'vault.bootstrap_codex_auth_json'
        | 'vault.set_provider_api_key'
        | 'vault.rebind_workspace_reference';
      readonly outcome: 'succeeded' | 'failed' | 'denied' | 'unknown';
      readonly summary: string;
      readonly errorCode?: string;
    }
  ): Promise<void> {
    if (!coreDb) {
      return;
    }

    await recordVaultAdminAuditEvent({
      action: input.action,
      actor: publicOperationActor(c),
      backendKind: vaultUnlockState?.backend().kind ?? 'encrypted-file',
      coreDb: coreDb,
      errorCode: input.errorCode ?? null,
      outcome: input.outcome,
      summary: input.summary,
    });
  }

  /** Returns one redacted provider API-key error after recording the failed mutation. */
  async function providerApiKeyError(
    c: AdmittedOperationContext,
    message: string,
    errorCode: string,
    status: 400 | 404 | 409 | 423,
    outcome: 'failed' | 'denied' = 'failed',
    cause?: unknown
  ): Promise<never> {
    await recordVaultAdminAudit(c, {
      action: 'vault.set_provider_api_key',
      errorCode,
      outcome,
      summary:
        outcome === 'denied'
          ? 'Provider API-key configuration denied.'
          : 'Provider API-key configuration failed.',
    });
    return vaultFailure(message, errorCode, status, cause);
  }

  /** Same actual-caller User Policy/decision/Audit owner for personal Vault lifecycle actions. */
  async function governedUserVaultOperation<
    F extends { kernel: ReturnType<typeof evaluateOwnedUserOperation> },
    T,
  >(
    operation:
      | 'vault.bootstrap-codex-auth'
      | 'vault.grant-withdraw'
      | 'vault.login-list'
      | 'vault.login-quarantine'
      | 'vault.login-release'
      | 'vault.grant-issue',
    context: AdmittedOperationContext,
    readFacts: (actor: Actor) => Promise<F> | F,
    references: (selected: F) => Record<string, string>,
    effect: (
      selected: F,
      actor: Actor,
      beforeSubmit: () => Promise<void>,
      decisionId: string
    ) => Promise<T>,
    lineage?: Pick<InterceptionInput, 'decisionLineage' | 'contextSummary'>
  ): Promise<T> {
    const withdrawal = operation === 'vault.grant-withdraw';
    if (
      context.kind !== 'public' ||
      !coreDb ||
      !dependencies.policyInterception ||
      !context.recheckAdmission ||
      (!dependencies.readRuntimePolicy && !dependencies.runtimeConfigManager)
    )
      throw new OperationError(
        withdrawal ? 'vault_withdrawal_unavailable' : 'vault_login_unavailable',
        withdrawal ? 'Vault withdrawal is unavailable.' : 'Login metadata is unavailable.',
        503
      );
    const actor = publicOperationActor(context);
    const userId = actor.userId;
    const subject = PolicySubjectV1Schema.parse({
      principal: { kind: 'human', id: userId },
      onBehalfOf: null,
      actor: context.actorRef,
      process: null,
      credentialKind: actor.kind,
      responsibleHumanId: userId,
    });
    const selected = await readFacts(actor);
    const inputReferences = references(selected);
    const resource =
      operation === 'vault.login-quarantine' && inputReferences.referenceId
        ? `vault-reference:${inputReferences.referenceId}`
        : inputReferences.grantId
          ? `vault-grant:${inputReferences.grantId}`
          : inputReferences.referenceId
            ? `vault-reference:${inputReferences.referenceId}`
            : `user:${userId}:vault-logins`;
    const auditGrant = inputReferences.grantId ? { vaultGrantId: inputReferences.grantId } : {};
    const userDb = { scope: 'user' as const, dataRoot: coreDb.dataRoot, userId };
    const { policyInterception } = dependencies;
    const { recheckAdmission } = context;
    let decisionId: string | undefined;
    const change = async () => {
      await recheckAdmission();
      const readPolicy =
        dependencies.readRuntimePolicy ??
        (() => dependencies.runtimeConfigManager!.current().openKitConfig.policy?.mediation);
      const document = readAdmittedPolicyDocument(coreDb, readPolicy());
      const policyRevision = policyDigest(document);
      const authorityRevision = policyDigest(selected);
      const userCurrent = (id: string) => isCanonicalUserActive(coreDb, id);
      const authorCurrent = (id: string) =>
        userCurrent(id) && (id === userId || isCurrentServerPolicyAuthor(coreDb, id));
      const proposal: PolicyProposal = {
        operation,
        workspaceId: null,
        capabilityCallId: null,
        resource: {
          kind: 'container',
          container: { kind: 'user', id: userId, owner: { kind: 'user', userId } },
        },
        subject,
        inputReferences,
        inputAttributes: { contract: POLICY_OPERATION_REFERENCE_INPUT_V1 },
      };
      const policyInput: InterceptionInput = {
        userDb,
        document,
        proposal,
        authorizationRevision: authorityRevision,
        resourceSummary: withdrawal
          ? { grantId: inputReferences.grantId!, referenceId: inputReferences.referenceId! }
          : inputReferences,
        ...lineage,
        authorCurrent,
        anchorCurrent: (anchor) =>
          anchor.owner.kind === 'user' &&
          anchor.owner.userId === userId &&
          anchor.kind === 'user' &&
          anchor.id === userId &&
          userCurrent(userId),
        participantAuthorized: (binding) =>
          binding.participant.kind === 'deterministic' &&
          binding.author.kind === 'human' &&
          authorCurrent(binding.author.id),
        stillCurrent: () =>
          !context.signal?.aborted &&
          policyDigest(readAdmittedPolicyDocument(coreDb, readPolicy())) === policyRevision &&
          userCurrent(userId),
        finalKernel: () => selected.kernel,
      };
      const decision = await policyInterception.decide(policyInput);
      if (decision.result !== 'allow') vaultWorkspaceAccessDenied();
      await recheckAdmission();
      const refreshed = await readFacts(actor);
      if (!policyInput.stillCurrent() || policyDigest(refreshed) !== authorityRevision)
        vaultWorkspaceAccessDenied();
      const beforeSubmit = async () => {
        await recheckAdmission();
        const latest = await readFacts(actor);
        if (!policyInput.stillCurrent() || policyDigest(latest) !== authorityRevision)
          vaultWorkspaceAccessDenied();
      };
      decisionId = decision.decisionId;
      const result = await effect(selected, actor, beforeSubmit, decisionId);
      const observe = () =>
        policyInterception.observe({
          ...policyInput,
          stillCurrent: () =>
            !context.signal?.aborted &&
            policyDigest(readAdmittedPolicyDocument(coreDb, readPolicy())) === policyRevision &&
            userCurrent(userId),
        });
      return { result, observe };
    };
    const record: RecordVaultChange = (outcome) => {
      const isDone = outcome === 'succeeded';
      return recordVaultAuditEvent({
        userDb,
        actor: context.actorRef,
        action: operation,
        outcome,
        resource,
        ...auditGrant,
        ...(isDone && decisionId ? { permissionDecisionId: decisionId } : {}),
        summary: withdrawal
          ? `Personal credential grant withdrawal ${isDone ? 'completed' : 'did not complete'}.`
          : operation === 'vault.grant-issue' && isDone
            ? 'Personal Login sharing completed.'
            : `Personal Login metadata operation ${isDone ? 'completed' : 'did not complete'}.`,
      });
    };
    const code = withdrawal ? 'vault_withdrawal_incomplete' : 'vault_login_incomplete';
    try {
      const { result, observe } = await recordVaultChange(change, record);
      await observe().catch(() => undefined);
      return result;
    } catch (cause) {
      if (cause instanceof VaultChangeUnrecordedError)
        throw new OperationError(
          code,
          `${withdrawal ? 'The credential withdrawal' : 'The Login operation'} is done, but its Audit event is missing. Inspect its current state before another request.`,
          409,
          { cause }
        );
      if (cause instanceof OperationError) throw cause;
      // Without the proof a Worker can still have the credential, so the person has to know it first.
      if (cause instanceof VaultFailureUnrecordedError && isUnproved(cause.failure))
        throw new OperationError(UNPROVED, cause.failure.message, cause.failure.status, { cause });
      throw new OperationError(
        code,
        withdrawal
          ? 'Credential withdrawal did not complete. Inspect its current state before another request.'
          : 'Login metadata operation did not complete. Inspect its current state before another request.',
        409,
        { cause }
      );
    }
  }

  /** Reviewed grant issuance runs the one actual mediated Policy decision off Main before effect commit. */
  const governReviewedGrantIssue: GovernReviewedGrantIssue = async (
    input,
    context,
    readReference,
    effect
  ) => {
    const selected = await readReference();
    const references = {
      referenceId: selected.referenceId,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      approvalId: input.requestId,
    };
    const lineage = {
      decisionLineage: { requestId: input.requestId, approvalId: input.requestId },
      contextSummary: {
        requestId: input.requestId,
        approvalRequestId: input.requestId,
        threadId: input.threadId,
        turnId: input.turnId,
        issuingActorId: publicOperationActor(context).userId,
        decidingActorId: input.decidingActorId,
        requesterId: input.requesterId,
      },
    };
    if (selected.ownerScope === 'user' && selected.userId && selected.login) {
      return governedUserVaultOperation(
        'vault.grant-issue',
        context,
        async (actor) => {
          const reference = await readReference();
          if (reference.ownerScope !== 'user' || !reference.userId || !reference.login)
            vaultWorkspaceAccessDenied();
          const kernel = evaluateOwnedUserOperation(
            coreDb!,
            actor,
            reference.userId,
            'vault.admin',
            true
          );
          if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
          return { reference, kernel };
        },
        () => references,
        (_facts, _actor, beforeSubmit, decisionId) => effect(decisionId, beforeSubmit),
        lineage
      );
    }
    if (
      context.kind !== 'public' ||
      !coreDb ||
      !dependencies.policyInterception ||
      (!dependencies.readRuntimePolicy && !dependencies.runtimeConfigManager)
    ) {
      throw new OperationError(
        'vault_request_unavailable',
        'Reviewed Vault grant issuance requires Policy interception.',
        503
      );
    }
    const actor = publicOperationActor(context);
    const userId = actor.userId;
    const readWorkspacePolicyDoc = () => {
      const configured =
        dependencies.runtimeConfigManager &&
        findWorkspaceConfig(dependencies.runtimeConfigManager.current(), input.workspaceId)?.config
          .workspace.policy?.mediation;
      if (configured?.statements.length) {
        return readCurrentWorkspacePolicy({
          coreDb,
          workspaceId: input.workspaceId,
          policy: configured,
        });
      }
      const runtimePolicy =
        dependencies.readRuntimePolicy?.() ??
        dependencies.runtimeConfigManager?.current().openKitConfig.policy?.mediation;
      return readAdmittedPolicyDocument(coreDb, runtimePolicy);
    };
    await context.recheckAdmission?.();
    const document = readWorkspacePolicyDoc();
    const policyRevision = policyDigest(document);
    const authorityRevision = policyDigest({
      referenceId: selected.referenceId,
      ownerScope: selected.ownerScope,
      workspaceId: selected.workspaceId,
      currentVersion: selected.currentVersion,
      status: selected.status,
    });
    const kernel = evaluateProductAuthorization(
      coreDb,
      actor,
      { kind: 'workspace', workspaceId: input.workspaceId },
      'vault.admin',
      true
    );
    if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
    const subject = PolicySubjectV1Schema.parse({
      principal: { kind: 'human', id: userId },
      onBehalfOf: null,
      actor: context.actorRef,
      process: null,
      credentialKind: actor.kind,
      responsibleHumanId: userId,
    });
    const proposal: PolicyProposal = {
      operation: 'vault.grant-issue',
      workspaceId: input.workspaceId,
      capabilityCallId: null,
      resource: {
        kind: 'container',
        container: {
          kind: 'workspace',
          id: input.workspaceId,
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
        },
      },
      subject,
      inputReferences: references,
      inputAttributes: { contract: POLICY_OPERATION_REFERENCE_INPUT_V1 },
    };
    const userCurrent = (id: string) => isCanonicalUserActive(coreDb, id);
    const authorCurrent = (id: string) =>
      userCurrent(id) && (id === userId || isCurrentServerPolicyAuthor(coreDb, id));
    const policyInput: InterceptionInput = {
      workspaceDb: {
        scope: 'workspace',
        dataRoot: coreDb.dataRoot,
        workspaceId: input.workspaceId,
      },
      document,
      proposal,
      authorizationRevision: authorityRevision,
      resourceSummary: references,
      ...lineage,
      authorCurrent,
      anchorCurrent: (anchor) =>
        anchor.owner.kind === 'workspace' &&
        anchor.owner.workspaceId === input.workspaceId &&
        userCurrent(userId),
      participantAuthorized: (binding) =>
        binding.participant.kind === 'deterministic' &&
        binding.author.kind === 'human' &&
        authorCurrent(binding.author.id),
      stillCurrent: () =>
        !context.signal?.aborted &&
        policyDigest(readWorkspacePolicyDoc()) === policyRevision &&
        userCurrent(userId),
      finalKernel: () =>
        evaluateProductAuthorization(
          coreDb,
          actor,
          { kind: 'workspace', workspaceId: input.workspaceId },
          'vault.admin',
          true
        ),
    };
    const decision = await dependencies.policyInterception.decide(policyInput);
    if (decision.result !== 'allow') vaultWorkspaceAccessDenied();
    const beforeSubmit = async () => {
      await context.recheckAdmission?.();
      const latest = await readReference();
      const latestRevision = policyDigest({
        referenceId: latest.referenceId,
        ownerScope: latest.ownerScope,
        workspaceId: latest.workspaceId,
        currentVersion: latest.currentVersion,
        status: latest.status,
      });
      if (!policyInput.stillCurrent() || latestRevision !== authorityRevision) {
        vaultWorkspaceAccessDenied();
      }
    };
    const result = await effect(decision.decisionId, beforeSubmit);
    await dependencies.policyInterception
      .observe({
        ...policyInput,
        stillCurrent: () =>
          !context.signal?.aborted &&
          policyDigest(readWorkspacePolicyDoc()) === policyRevision &&
          userCurrent(userId),
      })
      .catch(() => undefined);
    return result;
  };

  /** Withdraws personal reference consent without manufacturing Workspace membership. */
  async function withdrawOwnedGrant(
    input: { workspaceId: string; grantId: string },
    context: AdmittedOperationContext
  ): Promise<WorkspaceVaultGrant> {
    return governedUserVaultOperation(
      'vault.grant-withdraw',
      context,
      async (actor) => {
        if (!coreDb) vaultWorkspaceAccessDenied();
        const grant = await getVaultGrantOffMain(
          coreDb.dataRoot,
          { ownerScope: 'workspace', workspaceId: input.workspaceId },
          input.grantId
        );
        if (!grant || grant.ownerScope !== 'workspace' || grant.workspaceId !== input.workspaceId) {
          vaultWorkspaceAccessDenied();
        }
        const reference = await findVaultReferenceOffMain(coreDb.dataRoot, grant.vaultReferenceId);
        if (!reference || reference.ownerScope !== 'user' || !reference.userId) {
          vaultWorkspaceAccessDenied();
        }
        const kernel = evaluateOwnedUserOperation(
          coreDb,
          actor,
          reference.userId,
          'vault.admin',
          true
        );
        if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
        return { grant, reference, kernel };
      },
      (selected) => ({
        grantId: input.grantId,
        referenceId: selected.reference.referenceId,
        workspaceId: input.workspaceId,
      }),
      async (_selected, _actor, beforeSubmit) => {
        await beforeSubmit();
        const { workspaceId, grantId } = input;
        const owner = { ownerScope: 'workspace', workspaceId } as const;
        return (await withdraw({ grantId, workspaceId }, () =>
          revokeVaultGrantOffMain(coreDb!.dataRoot, { grantId, owner })
        )) as WorkspaceVaultGrant;
      }
    );
  }

  /** Public Login quarantine requires the current User owner. */
  const quarantineLogin: FamilyImplementations<
    typeof VAULT_OPERATION_DEFINITIONS
  >['vault.login-quarantine'] = (input, context) =>
    personalLoginOperation('vault.login-quarantine', input, context);

  function personalLoginOperation(
    operation: 'vault.login-list',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'vault.login-list'>>;
  function personalLoginOperation(
    operation: 'vault.login-quarantine' | 'vault.login-release',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ): Promise<VaultLoginView>;
  /** Uses the same User governance for own-only inventory and exact owner/admin Login restrictions. */
  async function personalLoginOperation(
    operation: 'vault.login-list' | 'vault.login-quarantine' | 'vault.login-release',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ) {
    return governedUserVaultOperation(
      operation,
      context,
      async (actor) => {
        if (operation === 'vault.login-list') {
          const kernel = evaluateOwnedUserOperation(
            coreDb!,
            actor,
            actor.userId,
            'vault.admin',
            VAULT_OPERATION_DEFINITIONS[operation].mutating
          );
          if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
          const items = (
            await listVaultReferencesOffMain(
              coreDb!.dataRoot,
              { ownerScope: 'user', userId: actor.userId },
              { onlyLogin: true }
            )
          ).filter((reference) => reference.login);
          return {
            kernel,
            items,
            reference: null,
          };
        }
        const reference = await findVaultReferenceOffMain(coreDb!.dataRoot, input.referenceId!);
        if (
          !reference?.login ||
          reference.status !== 'active' ||
          reference.ownerScope !== 'user' ||
          !reference.userId
        )
          vaultWorkspaceAccessDenied();
        const kernel = evaluateOwnedUserOperation(
          coreDb!,
          actor,
          reference.userId,
          'vault.admin',
          VAULT_OPERATION_DEFINITIONS[operation].mutating
        );
        if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
        return { kernel, items: null, reference };
      },
      (): Record<string, string> => (input.referenceId ? { referenceId: input.referenceId } : {}),
      async (selected, _actor, beforeSubmit) => {
        if (operation === 'vault.login-list') return { items: selected.items!.map(projectLogin) };
        await beforeSubmit();
        const { userId, referenceId } = selected.reference!;
        const quarantined = operation === 'vault.login-quarantine';
        const store = () =>
          setVaultLoginStateOffMain(coreDb!.dataRoot, {
            userId: userId!,
            referenceId,
            quarantined,
          });
        const owner = { ownerScope: 'user', userId: userId! } as const;
        const reference = quarantined
          ? await withdraw({ referenceId, owner, loginQuarantine: true }, store)
          : await store();
        return projectLogin(reference);
      }
    );
  }

  /** Executes the existing Vault lifecycle and awaits required runtime revocation outside SQL. */
  function mutate(
    input: {
      workspaceId: string;
      referenceId?: string;
      grantId?: string;
      material?: string;
      secretKind?: string;
      expiresAt?: string | undefined;
      injectionPath?: 'gateway-only' | 'runtime-env' | 'runtime-file' | undefined;
      targetAgentId?: string | undefined;
      targetLaunchId?: string | undefined;
      targetCapabilityId?: string | undefined;
    },
    c: AdmittedOperationContext,
    action: 'grant' | 'revoke-grant'
  ): Promise<WorkspaceVaultGrant>;
  function mutate(
    input: {
      workspaceId: string;
      referenceId?: string;
      grantId?: string;
      material?: string;
      secretKind?: string;
      expiresAt?: string | undefined;
      injectionPath?: 'gateway-only' | 'runtime-env' | 'runtime-file' | undefined;
      targetAgentId?: string | undefined;
      targetLaunchId?: string | undefined;
      targetCapabilityId?: string | undefined;
    },
    c: AdmittedOperationContext,
    action: 'create' | 'rotate' | 'revoke'
  ): Promise<VaultAdminWorkspaceReference>;
  async function mutate(
    input: {
      workspaceId: string;
      referenceId?: string;
      grantId?: string;
      material?: string;
      secretKind?: string;
      expiresAt?: string | undefined;
      injectionPath?: 'gateway-only' | 'runtime-env' | 'runtime-file' | undefined;
      targetAgentId?: string | undefined;
      targetLaunchId?: string | undefined;
      targetCapabilityId?: string | undefined;
    },
    c: AdmittedOperationContext,
    action: 'create' | 'rotate' | 'revoke' | 'grant' | 'revoke-grant'
  ): Promise<VaultAdminWorkspaceReference | WorkspaceVaultGrant> {
    if (!isDeploymentAdminActor(publicOperationActor(c)))
      return vaultFailure('Vault administration is forbidden.', 'deployment_admin_required', 403);
    if (!coreDb || !vaultUnlockState)
      return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
    const workspaceId = input.workspaceId;

    const backend = vaultUnlockState.backend();
    /** Record only fixed action and outcome text, never request or exception content. */
    const record: RecordVaultChange = (outcome) =>
      recordVaultAdminAuditEvent({
        coreDb,
        actor: publicOperationActor(c),
        action: `vault.workspace_${action}`,
        backendKind: backend.kind,
        outcome,
        errorCode: outcome === 'unknown' ? 'recovery_required' : null,
        summary: {
          succeeded: 'Workspace Vault mutation succeeded.',
          failed: 'Workspace Vault mutation failed.',
          unknown: 'Nobody knows whether this Workspace Vault mutation was made.',
        }[outcome],
      });
    const change = async (): Promise<VaultAdminWorkspaceReference | WorkspaceVaultGrant> => {
      if (action === 'revoke-grant') {
        const grant = await getVaultGrantOffMain(
          coreDb.dataRoot,
          { ownerScope: 'workspace', workspaceId },
          input.grantId!
        );
        if (!grant || grant.ownerScope !== 'workspace' || grant.workspaceId !== workspaceId)
          return vaultFailure('Vault grant not found.', 'vault_grant_not_found', 404);
        const { grantId } = grant;
        return (await withdraw(
          { grantId, workspaceId },
          () => publicMutation('grant-revoke', { grantId }, c),
          { record }
        )) as WorkspaceVaultGrant;
      }
      if (action !== 'revoke' && backend.health().state !== 'available')
        return vaultFailure('Vault backend is not available.', 'vault_backend_not_available', 423);
      if (action === 'create') {
        const referenceId = allocateEntityId('vault');
        const inventory = await backend.store({
          referenceId,
          material: input.material!,
          metadata: { ownerScope: 'workspace', workspaceId },
        });
        try {
          if (inventory.currentVersion !== 1 || inventory.revoked)
            throw new Error('Invalid initial version.');
          const created = await publicMutation(
            'reference-create',
            {
              referenceId,
              ownerScope: 'workspace',
              workspaceId,
              secretKind: input.secretKind!,
              displayName: input.secretKind!,
              backendKind: backend.kind,
              backendLocator: `${backend.kind}://workspace/${workspaceId}/vault/${referenceId}`,
            },
            c
          );
          if (!created.inserted) throw new Error('Reference conflict.');
          return projectReference(created.reference);
        } catch (error) {
          // Nothing refers to the stored secret. Without that certainty it stays.
          if (!isUnknownVaultEnd(error) && !isVaultRefusal(error))
            await backend.revoke({ referenceId }).catch((revokeError: unknown) =>
              // A person finds it in the inventory.
              logRedactedErrorCause('vault.unreferenced_secret_kept', revokeError)
            );
          throw error;
        }
      }
      const referenceId = input.referenceId!;
      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);
      if (
        !reference ||
        reference.ownerScope !== 'workspace' ||
        reference.workspaceId !== workspaceId
      )
        return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
      // A repeated revocation asks again for the proof that no Worker has the secret any more.
      if (reference.status !== 'active' && !(action === 'revoke' && reference.status === 'revoked'))
        return vaultFailure('Vault reference is not active.', 'vault_reference_not_active', 409);
      /** A use needs the exact version that Core knows. A revocation needs only the owner. */
      const validateInventory = async () => {
        const [inventory] = await backend.listReferences({
          ownerScope: 'workspace',
          workspaceId,
          referenceId,
        });
        if (
          !inventory ||
          inventory.revoked ||
          inventory.currentVersion !== reference.currentVersion ||
          inventory.backendKind !== reference.backendKind ||
          reference.backendKind !== backend.kind ||
          inventory.workspaceId !== workspaceId ||
          inventory.userId !== undefined ||
          inventory.providerSubscriptionAccount !== undefined ||
          reference.userId !== null ||
          reference.backendLocator !==
            `${backend.kind}://workspace/${workspaceId}/vault/${referenceId}`
        ) {
          return vaultFailure('Vault storage requires inspection.', 'vault_recovery_required', 409);
        }
      };
      if (action === 'revoke') {
        const owner = { ownerScope: 'workspace', workspaceId } as const;
        const result = await withdraw(
          { referenceId, owner },
          () => publicMutation('reference-revoke', { referenceId }, c, reference),
          { record, files: () => backend.revoke({ referenceId, owner }) }
        );
        return projectReference(result);
      }
      await validateInventory();
      if (action === 'grant') {
        if (input.expiresAt && Date.parse(input.expiresAt) <= Date.now())
          return vaultFailure('Grant expiry must be in the future.', 'invalid_request', 400);
        if (input.injectionPath === 'runtime-env' && reference.secretKind !== 'github-token')
          return vaultFailure(
            'Worker GitHub grant requires a GitHub token.',
            'invalid_request',
            400
          );
        const workerVisible =
          input.injectionPath === 'runtime-env' || input.injectionPath === 'runtime-file';
        if (workerVisible && input.targetCapabilityId !== undefined)
          return vaultFailure(
            'Worker-visible credential grants cannot prove a capability target.',
            'invalid_request',
            400
          );
        const grant = await publicMutation(
          'grant-create',
          {
            grantId: allocateEntityId('grant'),
            vaultReferenceId: referenceId,
            ownerScope: 'workspace',
            workspaceId,
            allowedInjectionPaths: [input.injectionPath ?? 'gateway-only'],
            targetAgentId: input.targetAgentId ?? null,
            targetLaunchId: input.targetLaunchId ?? null,
            targetCapabilityId: input.targetCapabilityId ?? null,
            lifetime: 'workspace',
            subjectSummary:
              input.injectionPath === 'runtime-file'
                ? 'High-risk static Worker file'
                : workerVisible
                  ? 'Worker GitHub CLI'
                  : 'Gateway-only credential',
            expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
          },
          c,
          reference
        );
        return grant as WorkspaceVaultGrant;
      }
      assertCoreMayRotateCredentialFamily(reference);
      const rotated = await backend.rotate({
        referenceId,
        material: input.material!,
        expectedVersion: reference.currentVersion,
      });
      const result = await publicMutation(
        'reference-advance',
        {
          referenceId,
          currentVersion: rotated.currentVersion,
          expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
        },
        c,
        reference
      );
      return projectReference(result);
    };
    const isWithdrawal = action === 'revoke' || action === 'revoke-grant';
    try {
      // A withdrawal records its change itself, because it does not wait for its Workers.
      return isWithdrawal
        ? await change()
        : await recordVaultChange(change, record, {
            isUnrecorded: (error) => isVaultRefusal(error) || isEarlierChange(error),
          });
    } catch (error) {
      if (isEarlierChange(error))
        return vaultFailure(
          'Vault storage requires inspection.',
          'vault_recovery_required',
          409,
          error
        );
      if (error instanceof OperationError) throw error;
      return vaultFailure(
        'Vault mutation failed; inspect inventory before a new request.',
        'vault_mutation_failed',
        409,
        error
      );
    }
  }

  /** Retained Server shared-MCP history stays scoped to the current supported reference family. */
  async function serverMcpGrantIds(): Promise<Set<string>> {
    if (!coreDb) return vaultFailure('Core DB is not available.', 'not_found', 404);
    const [grants, references] = await Promise.all([
      listVaultGrantsOffMain(coreDb.dataRoot, { ownerScope: 'server' }),
      listVaultReferencesOffMain(coreDb.dataRoot, { ownerScope: 'server' }),
    ]);
    const mcpRefs = new Set(references.filter(isServerMcpReference).map((r) => r.referenceId));
    return new Set(
      grants
        .filter((grant) => grant.ownerScope === 'server' && mcpRefs.has(grant.vaultReferenceId))
        .map((grant) => grant.grantId)
    );
  }

  return {
    ...createVaultGrantRequestImplementations(
      {
        coreDb,
        dataRoot,
        vaultUnlockState,
        runtimeConfig: dependencies.runtimeConfigManager,
      },
      governReviewedGrantIssue
    ),
    'vault.binding-deliver': async (input, context) => bindingOperation('deliver', input, context),
    'vault.binding-replace': async (input, context) => bindingOperation('replace', input, context),
    'vault.binding-revoke': async (input, context) => bindingOperation('revoke', input, context),
    'vault.server-mcp-injection-plan-list': async () => {
      const grantIds = await serverMcpGrantIds();
      const plans = (await listVaultInjectionPlansOffMain(coreDb!.dataRoot)).filter((plan) =>
        grantIds.has(plan.grantId)
      );
      return { items: plans };
    },
    'vault.server-mcp-injection-receipt-list': async () => {
      const grantIds = await serverMcpGrantIds();
      const planIds = new Set(
        (await listVaultInjectionPlansOffMain(coreDb!.dataRoot))
          .filter((plan) => grantIds.has(plan.grantId))
          .map((plan) => plan.planId)
      );
      const receipts = (await listVaultInjectionReceiptsOffMain(coreDb!.dataRoot)).filter(
        (receipt) => planIds.has(receipt.planId)
      );
      return { items: receipts };
    },
    'vault.status': () => {
      return vaultAdminStatus();
    },
    'vault.provider-api-key-set': async (input, c) => {
      if (!vaultUnlockState || !coreDb || !dataRoot) {
        return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
      }

      const providerId = input.providerId;
      const safeProviderId = ProviderApiKeyProfileIdSchema.safeParse(providerId);

      if (!safeProviderId.success) {
        return providerApiKeyError(
          c,
          'Provider id is not supported for API-key configuration.',
          'provider_api_key_not_supported',
          400
        );
      }
      const response = { configured: true as const, providerId };
      let loaded: ReturnType<typeof loadProviderProfiles>;

      try {
        loaded = loadProviderProfiles(dataRoot);
      } catch (error) {
        if (error instanceof OperationError) throw error;
        return providerApiKeyError(
          c,
          'Provider profile configuration is invalid.',
          'provider_configuration_invalid',
          409,
          'failed',
          error
        );
      }
      const matchingProfiles = loaded.profiles.filter((candidate) => candidate.id === providerId);
      const hasProfileDiagnostic = loaded.diagnostics.some(
        (diagnostic) => diagnostic.profileId === providerId
      );

      if (matchingProfiles.length === 0 && !hasProfileDiagnostic) {
        return providerApiKeyError(c, 'Provider profile not found.', 'provider_not_found', 404);
      }
      if (matchingProfiles.length !== 1 || hasProfileDiagnostic) {
        return providerApiKeyError(
          c,
          'Provider profile configuration is invalid.',
          'provider_configuration_invalid',
          409
        );
      }

      const profile = matchingProfiles[0]!;
      const referenceId = profile.secretRef ? readVaultReferenceId(profile.secretRef) : null;

      if (
        !referenceId ||
        !isEntityId('vault', referenceId) ||
        !SAFE_PROVIDER_API_KEY_REFERENCE_ID.test(referenceId)
      ) {
        return providerApiKeyError(
          c,
          'Provider profile does not use a supported Vault API-key reference.',
          'provider_api_key_not_supported',
          400
        );
      }
      if (providerApiKeyWrites.has(referenceId)) {
        return providerApiKeyError(
          c,
          'Provider API-key update is already in progress.',
          'provider_api_key_update_active',
          409,
          'denied'
        );
      }

      providerApiKeyWrites.add(referenceId);
      /** The new key is stored, and its record failed. */
      let isUnreferenced = false;

      const change = async () => {
        const backend = vaultUnlockState.backend();

        if (backend.health().state !== 'available') {
          return providerApiKeyError(
            c,
            'Vault backend is not available.',
            'vault_backend_not_available',
            423
          );
        }

        let reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);
        const [inventory] = await backend.listReferences({ ownerScope: 'server', referenceId });

        if (Boolean(reference) !== Boolean(inventory)) {
          return providerApiKeyError(
            c,
            'Provider API-key storage requires recovery.',
            'provider_api_key_recovery_required',
            409
          );
        }

        if (!reference && !inventory) {
          const stored = await backend.store({
            material: input.apiKey,
            metadata: { ownerScope: 'server' },
            referenceId,
          });
          isUnreferenced = true;

          if (stored.currentVersion !== 1 || stored.revoked) {
            throw new Error('Provider API-key Vault store returned an invalid initial version.');
          }

          const created = await publicMutation(
            'reference-create',
            {
              backendKind: backend.kind,
              backendLocator: `${backend.kind}://server/vault/${referenceId}`,
              displayName: 'Provider API key',
              ownerScope: 'server',
              referenceId,
              secretKind: 'provider-api-key',
            },
            c
          );

          if (!created.inserted) {
            throw new Error('Provider API-key Vault reference already exists.');
          }
          reference = created.reference;
          isUnreferenced = false;
        } else if (reference && inventory) {
          const exactReference =
            reference.ownerScope === 'server' &&
            reference.workspaceId === null &&
            reference.userId === null &&
            reference.displayName === 'Provider API key' &&
            reference.secretKind === 'provider-api-key' &&
            reference.backendKind === backend.kind &&
            reference.backendLocator === `${backend.kind}://server/vault/${referenceId}` &&
            reference.status === 'active';
          const exactInventory =
            inventory.ownerScope === 'server' &&
            inventory.backendKind === backend.kind &&
            !inventory.revoked &&
            inventory.workspaceId === undefined &&
            inventory.userId === undefined &&
            inventory.providerSubscriptionAccount === undefined;

          if (!exactReference || !exactInventory) {
            return providerApiKeyError(
              c,
              'Provider API-key storage requires recovery.',
              'provider_api_key_recovery_required',
              409
            );
          }
          if (inventory.currentVersion === reference.currentVersion + 1) {
            reference = await publicMutation(
              'reference-advance',
              {
                currentVersion: inventory.currentVersion,
                expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
                referenceId,
              },
              c,
              reference
            );
          } else if (inventory.currentVersion !== reference.currentVersion) {
            return providerApiKeyError(
              c,
              'Provider API-key storage requires recovery.',
              'provider_api_key_recovery_required',
              409
            );
          }

          await c.recheckAdmission?.();
          assertCoreMayRotateCredentialFamily(reference);
          const rotated = await backend.rotate({
            material: input.apiKey,
            referenceId,
            expectedVersion: inventory.currentVersion,
          });
          reference = await publicMutation(
            'reference-advance',
            {
              currentVersion: rotated.currentVersion,
              expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
              referenceId,
            },
            c,
            reference
          );
        }

        if (!reference) {
          throw new Error('Provider API-key Vault reference was not stored.');
        }
      };
      const undoing = async () => {
        try {
          await change();
        } catch (error) {
          // A key whose end is unknown stays. The other one is not used, and needs an inspection.
          if (isUnreferenced && !isUnknownVaultEnd(error) && !isVaultRefusal(error))
            await vaultUnlockState
              .backend()
              .revoke({ referenceId })
              .catch((revokeError: unknown) =>
                logRedactedErrorCause('vault.unreferenced_secret_kept', revokeError)
              );
          throw error;
        }
      };
      const failureCode = (isUnknown: boolean) =>
        isUnknown || isUnreferenced
          ? 'provider_api_key_recovery_required'
          : 'provider_api_key_persistence_failed';
      const record: RecordVaultChange = (outcome) =>
        recordVaultAdminAudit(c, {
          action: 'vault.set_provider_api_key',
          outcome,
          ...(outcome === 'succeeded' ? {} : { errorCode: failureCode(outcome === 'unknown') }),
          summary: {
            succeeded: 'Provider API-key configuration succeeded.',
            failed: 'Provider API-key configuration failed.',
            unknown: 'Nobody knows whether this Provider API-key configuration was made.',
          }[outcome],
        });

      try {
        await recordVaultChange(undoing, record, { isUnrecorded: isVaultRefusal });
        return response;
      } catch (error) {
        const isUnknown = isUnknownVaultEnd(error);
        if (error instanceof OperationError && !isUnknown) throw error;
        return failureCode(isUnknown) === 'provider_api_key_recovery_required'
          ? vaultFailure(
              'Provider API-key storage requires recovery.',
              'provider_api_key_recovery_required',
              409,
              error
            )
          : vaultFailure(
              'Provider API-key configuration failed.',
              'provider_api_key_persistence_failed',
              500,
              error
            );
      } finally {
        providerApiKeyWrites.delete(referenceId);
      }
    },
    'vault.server-use-list': async () => {
      try {
        if (!coreDb) {
          return vaultFailure('Core DB is not available.', 'not_found', 404);
        }

        return {
          vaultUseRecords: await listVaultUseRecordsOffMain(coreDb.dataRoot, {
            ownerScope: 'server',
          }),
        } as OperationOutput<'vault.server-use-list'>;
      } catch (error) {
        vaultReadFailure(error);
      }
    },
    'vault.unlock': async (_input, c) => {
      const unlockState = vaultUnlockState;

      if (!unlockState) {
        return vaultAdminUnavailableError();
      }

      if (isVaultUnlockRateLimited(c)) {
        await recordVaultAdminAudit(c, {
          action: 'vault.unlock',
          errorCode: 'vault_unlock_rate_limited',
          outcome: 'denied',
          summary: 'Vault unlock denied because recent failed attempts exceeded the limit.',
        });

        return vaultFailure('Vault unlock rate limit exceeded.', 'vault_unlock_rate_limited', 429);
      }

      // Attempts that arrive together each count from their start.
      rememberVaultUnlockFailure(c);
      try {
        const keyFilePath =
          dependencies.runtimeConfigManager?.current().openKitConfig.vault?.encryptedFile
            ?.keyFilePath;
        if (!keyFilePath) throw new Error('Vault unlock source is unavailable.');
        await unlockState.unlock({ keyFilePath });
        clearVaultUnlockFailures(c);
        await recordVaultAdminAudit(c, {
          action: 'vault.unlock',
          outcome: 'succeeded',
          summary: 'Vault unlock succeeded.',
        });

        return vaultAdminStatus();
      } catch (error) {
        if (error instanceof OperationError) throw error;
        await recordVaultAdminAudit(c, {
          action: 'vault.unlock',
          errorCode: 'vault_unlock_failed',
          outcome: 'failed',
          summary: 'Vault unlock failed.',
        });

        return vaultFailure('Vault unlock failed.', 'vault_unlock_failed', 400, error);
      }
    },
    'vault.bootstrap-codex-auth': async (input, c) => {
      if (c.delivery !== 'human') vaultWorkspaceAccessDenied();
      const referenceId = allocateEntityId('vault');
      return governedUserVaultOperation(
        'vault.bootstrap-codex-auth',
        c,
        (actor) => {
          const kernel = evaluateOwnedUserOperation(
            coreDb!,
            actor,
            actor.userId,
            'vault.admin',
            true
          );
          if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
          return { kernel };
        },
        () => ({ referenceId }),
        async (_selected, actor, beforeSubmit) => {
          const backend = vaultUnlockState?.backend();
          if (!backend || backend.health().state !== 'available')
            return vaultFailure(
              'Vault backend is not available.',
              'vault_backend_not_available',
              423
            );

          // Only the stock provider refresh is trusted to establish account equality.
          // Submitted account metadata is checked against that result, never used as authority.
          let material: string;
          let accountId: string;
          try {
            const refreshed = await refreshCodexLoginMaterial(
              Buffer.from(input.authJsonBase64, 'base64').toString('utf8'),
              c.signal ?? new AbortController().signal
            );
            accountId = refreshed.accountId;
            material = refreshed.material;
          } catch (cause) {
            return vaultFailure(
              'Codex auth JSON bootstrap failed.',
              'vault_codex_auth_json_bootstrap_failed',
              400,
              cause
            );
          }

          // Refresh, private material storage and native metadata publication remain separate effects.
          // Recheck the same accepted decision at both existing effect boundaries.
          await beforeSubmit();
          if (vaultUnlockState?.backend() !== backend || backend.health().state !== 'available')
            return vaultFailure(
              'Vault backend is not available.',
              'vault_backend_not_available',
              423
            );
          await backend.store({
            material,
            referenceId,
            metadata: { ownerScope: 'user', userId: actor.userId },
          });
          await beforeSubmit();
          const result = await createVaultReferenceOffMain(coreDb!.dataRoot, {
            referenceId,
            ownerScope: 'user',
            userId: actor.userId,
            displayName: 'Codex harness Login',
            secretKind: 'codex-auth-json',
            backendKind: backend.kind,
            backendLocator: `${backend.kind}://user/${actor.userId}/vault/${referenceId}`,
            login: { provider: 'codex', accountId, quarantined: false },
          });
          return projectLogin(result.reference);
        }
      );
    },
    'vault.reference-rebind': async (input, c) => {
      const unlockState = vaultUnlockState;

      if (!unlockState) {
        return vaultAdminUnavailableError();
      }
      if (!coreDb) {
        return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
      }

      const workspaceId = input.workspaceId;
      const referenceId = input.referenceId;

      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);

      if (!reference) {
        return vaultFailure(
          'Workspace vault reference not found.',
          'vault_reference_not_found',
          404
        );
      }
      if (reference.workspaceId !== workspaceId) vaultWorkspaceAccessDenied();
      if (reference.ownerScope !== 'workspace' || reference.workspaceId !== workspaceId) {
        return vaultFailure(
          'Workspace vault reference not found.',
          'vault_reference_not_found',
          404
        );
      }
      if (reference.status !== 'unbound') {
        return vaultFailure(
          'Workspace vault reference is not unbound.',
          'vault_reference_not_unbound',
          409
        );
      }

      const backend = unlockState.backend();
      const health = backend.health();

      if (health.state !== 'available') {
        await recordVaultAdminAudit(c, {
          action: 'vault.rebind_workspace_reference',
          errorCode: 'vault_backend_not_available',
          outcome: 'failed',
          summary:
            'Workspace vault reference rebind failed because the vault backend is not available.',
        });

        return vaultFailure('Vault backend is not available.', 'vault_backend_not_available', 423);
      }

      const rebind = async () => {
        const inventory = await backend.store({
          material: Buffer.from(input.materialBase64, 'base64'),
          metadata: { ownerScope: 'workspace', workspaceId },
          referenceId,
        });
        return publicMutation(
          'reference-rebind',
          {
            backendKind: backend.kind,
            backendLocator: `${backend.kind}://workspace/${workspaceId}/vault/${referenceId}`,
            currentVersion: inventory.currentVersion,
            referenceId,
            workspaceId,
          },
          c,
          reference
        );
      };
      const record: RecordVaultChange = (outcome) =>
        recordVaultAdminAudit(c, {
          action: 'vault.rebind_workspace_reference',
          outcome,
          ...{
            succeeded: { summary: 'Workspace vault reference rebind succeeded.' },
            failed: {
              errorCode: 'vault_reference_rebind_failed',
              summary: 'Workspace vault reference rebind failed.',
            },
            unknown: {
              errorCode: 'recovery_required',
              summary: 'Nobody knows whether this Workspace vault reference rebind was made.',
            },
          }[outcome],
        });

      try {
        const rebound = await recordVaultChange(rebind, record, { isUnrecorded: isVaultRefusal });
        return {
          backendKind: rebound.backendKind,
          currentVersion: rebound.currentVersion,
          ownerScope: rebound.ownerScope,
          referenceId: rebound.referenceId,
          secretKind: rebound.secretKind,
          status: rebound.status,
          workspaceId: rebound.workspaceId,
        } as OperationOutput<'vault.reference-rebind'>;
      } catch (error) {
        if (error instanceof OperationError) throw error;
        return vaultFailure(
          'Workspace vault reference rebind failed.',
          'vault_reference_rebind_failed',
          400,
          error
        );
      }
    },
    'vault.reference-list': async (input) => {
      if (!coreDb) {
        return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
      }

      const workspaceId = input.workspaceId;
      const items = (
        await listVaultReferencesOffMain(coreDb.dataRoot, {
          ownerScope: 'workspace',
          workspaceId,
        })
      ).map((reference) => ({
        backendKind: reference.backendKind,
        currentVersion: reference.currentVersion,
        ownerScope: reference.ownerScope,
        referenceId: reference.referenceId,
        secretKind: reference.secretKind,
        status: reference.status,
        workspaceId: reference.workspaceId,
      }));

      return {
        items,
        workspaceId,
      } as OperationOutput<'vault.reference-list'>;
    },
    'vault.use-list': async (input) => {
      try {
        if (!coreDb) {
          return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
        }
        const workspaceId = input.workspaceId;
        return {
          workspaceId,
          vaultUseRecords: await listVaultUseRecordsOffMain(coreDb.dataRoot, {
            ownerScope: 'workspace',
            workspaceId,
          }),
        } as OperationOutput<'vault.use-list'>;
      } catch (error) {
        vaultReadFailure(error);
      }
    },
    'vault.lock': async (_input, c) => {
      const unlockState = vaultUnlockState;

      if (!unlockState) {
        return vaultAdminUnavailableError();
      }

      unlockState.lock();
      await recordVaultAdminAudit(c, {
        action: 'vault.lock',
        outcome: 'succeeded',
        summary: 'Vault lock succeeded.',
      });

      return vaultAdminStatus();
    },
    'vault.grant-list': async (input) => {
      try {
        const workspaceId = input.workspaceId;
        if (!coreDb) {
          return vaultFailure('Core DB is not available.', 'not_found', 404);
        }

        return {
          workspaceId,
          items: await listVaultGrantsOffMain(
            coreDb.dataRoot,
            { ownerScope: 'workspace', workspaceId },
            { onlyTarget: true }
          ),
        } as OperationOutput<'vault.grant-list'>;
      } catch (error) {
        vaultReadFailure(error);
      }
    },
    'vault.injection-plan-list': (input, context) =>
      inspectBindings('vault.injection-plan-list', input, context) as Promise<
        OperationOutput<'vault.injection-plan-list'>
      >,
    'vault.injection-receipt-list': (input, context) =>
      inspectBindings('vault.injection-receipt-list', input, context) as Promise<
        OperationOutput<'vault.injection-receipt-list'>
      >,
    'vault.secret-create': (input, c) => mutate(input, c, 'create'),
    'vault.secret-rotate': (input, c) => mutate(input, c, 'rotate'),
    'vault.secret-revoke': (input, c) => mutate(input, c, 'revoke'),
    'vault.grant-create': (input, c) => mutate(input, c, 'grant'),
    'vault.grant-withdraw': (input, c) => withdrawOwnedGrant(input, c),
    'vault.login-list': (input, c) =>
      personalLoginOperation('vault.login-list', input, c) as Promise<
        OperationOutput<'vault.login-list'>
      >,
    'vault.login-quarantine': quarantineLogin,
    'vault.login-release': (input, c) =>
      personalLoginOperation('vault.login-release', input, c) as Promise<
        OperationOutput<'vault.login-release'>
      >,
    'vault.grant-narrow': async (input, c) => {
      const actor = publicOperationActor(c);
      if (!isDeploymentAdminActor(actor))
        return vaultFailure('Vault administration is forbidden.', 'deployment_admin_required', 403);
      if (!coreDb || !vaultUnlockState)
        return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
      const source = await findVaultGrantOffMain(coreDb.dataRoot, input.grantId);
      if (!source || source.ownerScope !== 'workspace' || source.workspaceId !== input.workspaceId)
        return vaultFailure('Vault grant not found.', 'vault_grant_not_found', 404);
      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, source.vaultReferenceId);
      if (
        !reference ||
        reference.ownerScope !== 'workspace' ||
        reference.workspaceId !== input.workspaceId ||
        reference.userId !== null
      )
        return vaultFailure('Vault reference is not current.', 'vault_reference_not_active', 409);
      if (
        source.lifetime !== 'workspace' ||
        source.userId !== null ||
        source.allowedInjectionPaths.length !== 1 ||
        !['gateway-only', 'runtime-env', 'runtime-file'].includes(
          source.allowedInjectionPaths[0]!
        ) ||
        (source.allowedInjectionPaths[0] === 'runtime-env' &&
          (reference.secretKind !== 'github-token' ||
            input.constraints.targetCapabilityId !== undefined ||
            source.targetCapabilityId !== null)) ||
        (source.allowedInjectionPaths[0] === 'runtime-file' &&
          (input.constraints.targetCapabilityId !== undefined ||
            source.targetCapabilityId !== null)) ||
        (source.targetCapabilityId !== null &&
          !['mcp.list-tools', 'mcp.call-tool'].includes(source.targetCapabilityId))
      )
        return vaultFailure('Grant shape is not supported for narrowing.', 'invalid_request', 400);
      try {
        const replacementGrantId = allocateEntityId('grant');
        const evidence = prepareVaultAdminAudit({
          actor,
          action: 'vault.workspace_narrow-grant',
          backendKind: vaultUnlockState.backend().kind,
          outcome: 'succeeded',
          summary:
            'Workspace Vault grant narrowed through replacement. Explicit binding update is required.',
          workspaceId: input.workspaceId,
          resource: `vault-grant:${source.grantId}`,
          vaultGrantId: replacementGrantId,
        });
        await c.recheckAdmission?.();
        const { grantId } = source;
        const { workspaceId } = input;
        const result = await withdraw(
          { grantId, workspaceId },
          () =>
            narrowVaultGrantOffMain(coreDb.dataRoot, {
              grantId,
              replacementGrantId,
              constraints: input.constraints,
              owner: { ownerScope: 'workspace', workspaceId },
              audit: evidence.audit,
            }),
          // It is revoked now, so the same request would be refused.
          { askAgain: `Revoke the earlier grant ${grantId}` }
        );
        return result as OperationOutput<'vault.grant-narrow'>;
      } catch (error) {
        if (error instanceof OperationError) throw error;
        if (error instanceof VaultGrantNarrowingError)
          return vaultFailure(
            error.message,
            error.status === 400 ? 'invalid_request' : 'vault_grant_not_active',
            error.status,
            error
          );
        return vaultFailure(
          'Vault grant narrowing failed; inspect inventory before a new request.',
          'vault_mutation_failed',
          409,
          error
        );
      }
    },
    'vault.grant-revoke': (input, c) => mutate(input, c, 'revoke-grant'),
  } satisfies FamilyImplementations<typeof VAULT_OPERATION_DEFINITIONS>;
}
/** Public Login projection deliberately omits account equality, backend metadata and material. */
function projectLogin(reference: VaultReferenceRecord): VaultLoginView {
  if (!reference.login) vaultWorkspaceAccessDenied();
  return {
    referenceId: reference.referenceId,
    provider: reference.login.provider,
    status: reference.status,
    currentVersion: reference.currentVersion,
    quarantined: reference.login.quarantined,
    observations: null,
  };
}

/** Select public metadata explicitly, excluding backend locators and display content; native Workspace creation and ownership checks establish the narrower type, and shared framing validates it. */
function projectReference(reference: VaultReferenceRecord) {
  const { backendKind, currentVersion, ownerScope, referenceId, secretKind, status, workspaceId } =
    reference;
  return {
    backendKind,
    currentVersion,
    ownerScope,
    referenceId,
    secretKind,
    status,
    workspaceId,
  } as VaultAdminWorkspaceReference;
}

/** Uses the existing Vault failure owner for every non-enumerating Workspace access refusal. */
function vaultWorkspaceAccessDenied(): never {
  vaultFailure(
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.status
  );
}

/** Publishes only fixed Vault refusal fields; backend causes stay inside their existing safe boundary. */
function vaultFailure(message: string, code: string, status: number, cause?: unknown): never {
  throw new OperationError(code, message, status, cause === undefined ? {} : { cause });
}
/** Classifies only retained decoder and unavailable-record failures; unexpected read failures escape. */
function vaultReadFailure(error: unknown): never {
  if (error instanceof SyntaxError || error instanceof z.ZodError)
    throw new OperationError('not_found', 'The retained record could not be read.', 404, {
      cause: error,
    });
  if (error instanceof StoreRecordNotFoundError)
    throw new OperationError('not_found', error.message, 404, { cause: error });
  throw error;
}
