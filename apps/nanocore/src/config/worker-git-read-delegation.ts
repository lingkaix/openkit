import type { ConfigurationCandidateArtifact } from '@openkit/app-api-schemas';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { isCurrentServerPolicyAuthor } from '../auth/operation-authorizer.js';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import {
  evaluatePolicyKernel,
  type WorkerGitReadMaintenanceFacts,
} from '../policy/workspace-access.js';

/*
 * An administrator can let the administration Assistant repair the Git read of one Worker without a
 * confirmation for each repair. The Server Policy says for whom, for which Agent, grant, repository and
 * programs, and until when. This decides whether it says that at this moment, and records the decision.
 */

/** The repair that the running Turn of an administrator wants to apply. */
export interface DelegatedRepair {
  readonly userId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly candidate: { readonly artifactId: string; readonly contentDigest: string };
  readonly body: Extract<ConfigurationCandidateArtifact, { targetFamily: 'agent' }>;
  readonly facts: Omit<WorkerGitReadMaintenanceFacts, 'now'>;
}

type Services = Pick<CoreServices, 'dataRoot' | 'runtimeConfig'>;

const OPERATION = 'administration.configuration.apply';

/** Without a Policy that can be proved current, nothing is delegated. */
export const delegationRequired = (cause?: unknown) =>
  new OperationError(
    'configuration_delegation_required',
    'No current Policy lets the Assistant apply this candidate. A person can confirm it.',
    409,
    { cause }
  );

async function evaluate({ dataRoot, runtimeConfig }: Services, repair: DelegatedRepair) {
  const { facts, threadId, turnId, userId, workspaceId } = repair;
  const snapshot = runtimeConfig.current();
  const document = await readAdmittedPolicyDocumentOffMain(
    dataRoot,
    snapshot.openKitConfig.policy?.mediation
  ).catch((error: unknown) => {
    throw delegationRequired(error);
  });
  const now = new Date();
  const authorCurrent = (humanId: string) =>
    isCurrentServerPolicyAuthor({ dataRoot }, humanId, now.getTime());
  const decision = evaluatePolicyKernel({
    subject: {
      principal: { kind: 'human', id: userId },
      process: { workspaceId, threadId, turnId },
    },
    operation: OPERATION,
    maintenance: { document, facts: { ...facts, now }, authorCurrent },
    policy: {
      document,
      now: now.getTime(),
      authorCurrent,
      anchorCurrent: ({ id, kind, owner }) =>
        owner.kind === 'server' &&
        ((kind === 'agent' && id === facts.agentId) || (kind === 'server' && id === 'server')),
    },
  });
  return { decision, document, now, snapshot };
}

/** The statements that speak about this grant of this Agent for this person, whatever they decide. */
const assignmentsFor = ({ statements }: PolicyDocumentV1, { facts, userId }: DelegatedRepair) =>
  statements.filter(
    (entry) =>
      entry.kind === 'permission' &&
      entry.grant.kind === 'worker-git-read-maintenance' &&
      entry.grant.networkGrantId === facts.networkGrantId &&
      entry.scope.subjects.some((subject) => subject.kind === 'human' && subject.id === userId) &&
      entry.scope.resources.some(
        (resource) =>
          resource.kind === 'container' &&
          resource.container.kind === 'agent' &&
          resource.container.id === facts.agentId
      )
  );

/**
 * Decides whether the Policy of this moment lets the Assistant apply the repair, and records the
 * decision in both cases.
 *
 * @returns The ID of the decision, and the check to repeat directly before the write.
 */
export async function admitDelegatedRepair(services: Services, repair: DelegatedRepair) {
  const { body, candidate, facts, requestId, threadId, turnId, userId } = repair;
  const { decision, document, now, snapshot } = await evaluate(services, repair);
  const decisionId = allocateEntityId('pd');
  await recordProductPermissionDecision({
    coreDb: { dataRoot: services.dataRoot },
    decisionId,
    ownerScope: 'server',
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: snapshot.contentHash,
    subjectSummary: { userId },
    action: OPERATION,
    resourceSummary: { targetFamily: 'agent', targetId: body.targetId, scope: 'server' },
    contextSummary: {
      threadId,
      turnId,
      requestId,
      candidate,
      baseRevision: body.expectedRevision,
      failure: body.failure,
      failureEvidence: body.failureEvidence,
      purpose: 'git-read',
      configVersion: snapshot.version,
      configContentHash: snapshot.contentHash,
      entry: 'administration',
      effectScope: 'server',
      effectFacts: facts,
      assignments: assignmentsFor(document, repair),
      kernelTrace: {
        matchedAssociations: [...decision.trace.matchedAssociations],
        matchedProhibitions: [...decision.trace.matchedProhibitions],
      },
    },
    result: decision.effect,
    reasonCode: decision.reasons[0]?.code ?? 'unknown',
    enforcementPoint: OPERATION,
    auditActor: { kind: 'user', id: userId },
    now,
  });
  if (decision.effect !== 'allow') throw delegationRequired();
  return {
    decisionId,
    /** Refuses when the configuration or what the Policy says about this repair has changed since. */
    requireUnchanged: async (): Promise<void> => {
      const current = await evaluate(services, repair);
      if (
        current.snapshot.contentHash !== snapshot.contentHash ||
        current.decision.effect !== 'allow'
      )
        throw delegationRequired();
    },
  };
}
