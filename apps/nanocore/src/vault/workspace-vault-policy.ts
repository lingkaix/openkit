import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type DelegatedBy,
  POLICY_OPERATION_REFERENCE_INPUT_V1,
  type PolicyBindingV1,
  type PolicyDocumentScopeV1,
  type PolicyDocumentV1,
  PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedPolicyDocument } from '../policy/admitted-document.js';
import { statementAuthorApplies } from '../policy/default-policy.js';
import type { InterceptionInput, PolicyInterception } from '../policy/interception.js';
import {
  type AuthorityDataRoot,
  evaluateProductAuthorization,
  isCanonicalUserActive,
  isCurrentServerPolicyAuthor,
  readCurrentWorkspacePolicy,
} from '../policy/operation-authorizer.js';
import type { PolicyProposal } from '../policy/statements.js';
import type { GoalTaskAccessResult } from '../policy/workspace-access.js';

/** What the saved Policy of a Workspace needs to decide about its Vault. */
export interface WorkspaceVaultPolicyOwner {
  readonly coreDb?: AuthorityDataRoot | undefined;
  readonly runtimeConfigManager?: RuntimeConfigManager | undefined;
  readonly policyInterception?: PolicyInterception | undefined;
  readonly readRuntimePolicy?: (() => PolicyDocumentV1 | undefined) | undefined;
}

const denied = () =>
  new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );

/** One effect on the Vault of a Workspace that its saved Policy decides about. */
interface WorkspaceVaultEffect<T> {
  readonly operation:
    | 'vault.grant-issue'
    | 'vault.binding-replace'
    | 'vault.binding-revoke'
    | 'vault.binding-deliver';
  readonly workspaceId: string;
  /** The records that the decision is about. No value of a secret is in them. */
  readonly references: Record<string, string>;
  readonly lineage?: Pick<InterceptionInput, 'decisionLineage' | 'contextSummary'>;
  /** The answer when this Core has no Policy decision for the effect. */
  readonly unavailable: { readonly code: string; readonly message: string };
  /** The facts behind the decision, as they are now. */
  readonly readFacts: () => Promise<Readonly<Record<string, unknown>>>;
  readonly run: (decisionId: string, beforeSubmit: () => Promise<void>) => Promise<T>;
}

/** Admitted Workspace Policy context available to `WorkspaceVaultCaller.decideRight`. */
export interface WorkspaceVaultPolicyContext {
  readonly document: PolicyDocumentV1;
  readonly documentScope: PolicyDocumentScopeV1;
  readonly authorCurrent: (id: string) => boolean;
  readonly anchorCurrent: (anchor: PolicyBindingV1['lifetime']['anchor']) => boolean;
  readonly now: number;
}

/** Who has the effect: a person who calls an operation, or a Worker that works for a person. */
export interface WorkspaceVaultCaller {
  /** The person whose rights decide. */
  readonly userId: string;
  readonly subject: Pick<PolicyProposal['subject'], 'actor' | 'credentialKind' | 'process'> &
    Partial<Pick<PolicyProposal['subject'], 'principal' | 'onBehalfOf'>>;
  /** Others whose restrictions count too, for example the responsible human and Token issuers. */
  readonly restrictingPrincipals?: PolicyProposal['restrictingPrincipals'];
  /** Evidence of who handed on the work for non-User actors; grants nothing. */
  readonly auditDelegatedBy?: DelegatedBy | undefined;
  /** Decides the right of this caller now, with the admitted Policy context when needed. */
  readonly decideRight: (
    context: WorkspaceVaultPolicyContext
  ) => PolicyDecision | GoalTaskAccessResult;
  /** Fails when the entry of the caller does not hold any more. */
  readonly recheck?: (() => void | Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Lets the saved Policy decide about an effect that a person asks for through an operation. */
export function governWorkspaceVaultEffect<T>(
  owner: WorkspaceVaultPolicyOwner,
  context: AdmittedOperationContext,
  effect: WorkspaceVaultEffect<T> & { readonly right: 'vault.admin' | 'vault.use' }
): Promise<T> {
  const { coreDb } = owner;
  const { right, workspaceId, unavailable } = effect;
  if (context.kind !== 'public' || !coreDb)
    return Promise.reject(new OperationError(unavailable.code, unavailable.message, 503));
  const actor = publicOperationActor(context);
  return decideWorkspaceVaultEffect(
    owner,
    {
      userId: actor.userId,
      subject: { actor: context.actorRef, credentialKind: actor.kind, process: null },
      ...(context.delegatedBy ? { auditDelegatedBy: context.delegatedBy } : {}),
      decideRight: () =>
        evaluateProductAuthorization(
          coreDb,
          actor,
          { kind: 'workspace', workspaceId },
          right,
          true
        ),
      recheck: context.recheckAdmission,
      signal: context.signal,
    },
    effect
  );
}

/**
 * Lets the saved Policy of a Workspace decide about one effect on its Vault, right before the effect.
 *
 * The effect gets a check that it calls again before it submits. The check fails when the rights of the
 * person, the Policy or the facts behind the decision changed since.
 */
export async function decideWorkspaceVaultEffect<T>(
  owner: WorkspaceVaultPolicyOwner,
  caller: WorkspaceVaultCaller,
  effect: WorkspaceVaultEffect<T>
): Promise<T> {
  const { operation, workspaceId, references, lineage, readFacts } = effect;
  const { coreDb, policyInterception, readRuntimePolicy, runtimeConfigManager } = owner;
  if (!coreDb || !policyInterception || (!readRuntimePolicy && !runtimeConfigManager))
    throw new OperationError(effect.unavailable.code, effect.unavailable.message, 503);
  const { userId, decideRight } = caller;
  const readPolicy = (): {
    readonly document: PolicyDocumentV1;
    readonly documentScope: PolicyDocumentScopeV1;
  } => {
    const configured =
      runtimeConfigManager &&
      findWorkspaceConfig(runtimeConfigManager.current(), workspaceId)?.config.workspace.policy
        ?.mediation;
    if (configured?.statements.length)
      return {
        document: readCurrentWorkspacePolicy({ coreDb, workspaceId, policy: configured }),
        documentScope: 'workspace',
      };
    const runtimePolicy =
      readRuntimePolicy?.() ?? runtimeConfigManager?.current().openKitConfig.policy?.mediation;
    return {
      document: readAdmittedPolicyDocument(coreDb, runtimePolicy),
      documentScope: 'server',
    };
  };
  await caller.recheck?.();
  const { document, documentScope } = readPolicy();
  const policyRevision = policyDigest(document);
  const authorizationRevision = policyDigest(await readFacts());
  const userCurrent = (id: string) => isCanonicalUserActive(coreDb, id);
  const authorCurrent = (id: string) =>
    userCurrent(id) && (id === userId || isCurrentServerPolicyAuthor(coreDb, id));
  const anchorCurrent = (anchor: PolicyBindingV1['lifetime']['anchor']) =>
    anchor.owner.kind === 'workspace' &&
    anchor.owner.workspaceId === workspaceId &&
    userCurrent(userId);
  const evaluateRight = () =>
    decideRight({ document, documentScope, authorCurrent, anchorCurrent, now: Date.now() });
  const initialDecision = evaluateRight();
  const initialKernel = 'kernel' in initialDecision ? initialDecision.kernel : initialDecision;
  if (initialKernel.effect !== 'allow') throw denied();
  const proposal: PolicyProposal = {
    operation,
    workspaceId,
    capabilityCallId: null,
    resource: {
      kind: 'container',
      container: {
        kind: 'workspace',
        id: workspaceId,
        owner: { kind: 'workspace', workspaceId },
      },
    },
    subject: PolicySubjectV1Schema.parse({
      principal: { kind: 'human', id: userId },
      onBehalfOf: null,
      ...caller.subject,
      responsibleHumanId: userId,
    }),
    inputReferences: references,
    inputAttributes: { contract: POLICY_OPERATION_REFERENCE_INPUT_V1 },
    ...(caller.restrictingPrincipals
      ? { restrictingPrincipals: caller.restrictingPrincipals }
      : {}),
  };
  const stillCurrent = () =>
    !caller.signal?.aborted &&
    policyDigest(readPolicy().document) === policyRevision &&
    userCurrent(userId);
  const input: InterceptionInput = {
    workspaceDb: { scope: 'workspace', dataRoot: coreDb.dataRoot, workspaceId },
    document,
    documentScope,
    proposal,
    authorizationRevision,
    resourceSummary: references,
    ...(caller.auditDelegatedBy ? { auditDelegatedBy: caller.auditDelegatedBy } : {}),
    ...lineage,
    authorCurrent,
    anchorCurrent,
    participantAuthorized: (binding) =>
      binding.participant.kind === 'deterministic' &&
      binding.author.kind === 'human' &&
      statementAuthorApplies(binding, authorCurrent),
    stillCurrent,
    finalKernel: evaluateRight,
  };
  const decision = await policyInterception.decide(input);
  if (decision.result !== 'allow') throw denied();
  const beforeSubmit = async () => {
    await caller.recheck?.();
    const latest = policyDigest(await readFacts());
    if (!stillCurrent() || latest !== authorizationRevision) throw denied();
  };
  const result = await effect.run(decision.decisionId, beforeSubmit);
  await policyInterception.observe(input).catch(() => undefined);
  return result;
}
