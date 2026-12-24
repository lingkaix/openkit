import {
  POLICY_OPERATION_REFERENCE_INPUT_V1,
  type PolicyDocumentV1,
  PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import {
  type AuthorityDataRoot,
  evaluateProductAuthorization,
  isCanonicalUserActive,
  isCurrentServerPolicyAuthor,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedPolicyDocument } from '../policy/admitted-document.js';
import type { InterceptionInput, PolicyInterception } from '../policy/interception.js';
import type { PolicyProposal } from '../policy/statements.js';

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

/**
 * Lets the saved Policy of a Workspace decide about one effect that a person asks of its Vault, right
 * before the effect.
 *
 * The effect gets a check that it calls again before it submits. The check fails when the rights of the
 * person, the Policy or the facts behind the decision changed since.
 */
export async function governWorkspaceVaultEffect<T>(
  owner: WorkspaceVaultPolicyOwner,
  context: AdmittedOperationContext,
  effect: {
    readonly operation: 'vault.grant-issue' | 'vault.binding-replace';
    readonly right: 'vault.admin' | 'vault.use';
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
): Promise<T> {
  const { operation, workspaceId, references, lineage, readFacts } = effect;
  const { coreDb, policyInterception, readRuntimePolicy, runtimeConfigManager } = owner;
  if (
    context.kind !== 'public' ||
    !coreDb ||
    !policyInterception ||
    (!readRuntimePolicy && !runtimeConfigManager)
  )
    throw new OperationError(effect.unavailable.code, effect.unavailable.message, 503);
  const actor = publicOperationActor(context);
  const { userId } = actor;
  const readPolicy = () => {
    const configured =
      runtimeConfigManager &&
      findWorkspaceConfig(runtimeConfigManager.current(), workspaceId)?.config.workspace.policy
        ?.mediation;
    if (configured?.statements.length)
      return readCurrentWorkspacePolicy({ coreDb, workspaceId, policy: configured });
    const runtimePolicy =
      readRuntimePolicy?.() ?? runtimeConfigManager?.current().openKitConfig.policy?.mediation;
    return readAdmittedPolicyDocument(coreDb, runtimePolicy);
  };
  const decideRight = () =>
    evaluateProductAuthorization(
      coreDb,
      actor,
      { kind: 'workspace', workspaceId },
      effect.right,
      true
    );
  await context.recheckAdmission?.();
  const document = readPolicy();
  const policyRevision = policyDigest(document);
  const authorizationRevision = policyDigest(await readFacts());
  if (decideRight().effect !== 'allow') throw denied();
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
      actor: context.actorRef,
      process: null,
      credentialKind: actor.kind,
      responsibleHumanId: userId,
    }),
    inputReferences: references,
    inputAttributes: { contract: POLICY_OPERATION_REFERENCE_INPUT_V1 },
  };
  const userCurrent = (id: string) => isCanonicalUserActive(coreDb, id);
  const authorCurrent = (id: string) =>
    userCurrent(id) && (id === userId || isCurrentServerPolicyAuthor(coreDb, id));
  const stillCurrent = () =>
    !context.signal?.aborted &&
    policyDigest(readPolicy()) === policyRevision &&
    userCurrent(userId);
  const input: InterceptionInput = {
    workspaceDb: { scope: 'workspace', dataRoot: coreDb.dataRoot, workspaceId },
    document,
    proposal,
    authorizationRevision,
    resourceSummary: references,
    ...lineage,
    authorCurrent,
    anchorCurrent: (anchor) =>
      anchor.owner.kind === 'workspace' &&
      anchor.owner.workspaceId === workspaceId &&
      userCurrent(userId),
    participantAuthorized: (binding) =>
      binding.participant.kind === 'deterministic' &&
      binding.author.kind === 'human' &&
      authorCurrent(binding.author.id),
    stillCurrent,
    finalKernel: decideRight,
  };
  const decision = await policyInterception.decide(input);
  if (decision.result !== 'allow') throw denied();
  const beforeSubmit = async () => {
    await context.recheckAdmission?.();
    const latest = policyDigest(await readFacts());
    if (!stillCurrent() || latest !== authorizationRevision) throw denied();
  };
  const result = await effect.run(decision.decisionId, beforeSubmit);
  await policyInterception.observe(input).catch(() => undefined);
  return result;
}
