import {
  ConfigurationCandidateArtifactSchema,
  PolicyConfigurationProposalSchema,
} from '@openkit/app-api-schemas';
import {
  deriveEntityId,
  RequestIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { auditEventFromRow } from '../audit-events.js';
import { verifyBoundAdministrationToolCallInTx } from '../capability/gateway-storage.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import {
  type ProposalOrigin,
  policyProposalReviewHash,
  type ReadAcceptedPolicyProposalInTx,
} from '../policy/policy-proposal.js';
import { contentMount } from '../storage/content-body.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import { readInitialArtifactAcceptance } from './artifact-version-records.js';
import { conversationMessageId } from './core-run-turns.js';
import { readItemInTx, readThreadInTx, readTurnInTx } from './history-tx.js';
import { serverCallItemId } from './server-call-item.js';

const policyTool = 'administration.configuration.propose';

/** Provider call IDs and arguments cannot allocate a new position on the same Turn. */
export function policyInvocationRequestId(
  historyWorkspaceId: string,
  turnId: string,
  stepOrdinal: number
): string {
  if (!Number.isSafeInteger(stepOrdinal) || stepOrdinal < 1) {
    throw new RangeError('History requires a positive Tool step ordinal.');
  }
  return uuidv5(
    `openkit:administration-invocation:v1:${WorkspaceIdSchema.parse(historyWorkspaceId)}:${TurnIdSchema.parse(turnId)}:${stepOrdinal}`
  );
}

/** Admission binds the original validated arguments, before Policy prepares the proposed document. */
export function policyInvocationInputHash(request: unknown): string {
  return policyDigest([
    'openkit.administration.invocation.v1',
    policyTool,
    PolicyConfigurationProposalSchema.parse(request),
  ]);
}

/** One command accepts at most one Artifact, even if the caller later changes the proposed edit. */
export function policyProposalCommand(
  origin: Pick<ProposalOrigin, 'kind' | 'historyWorkspaceId' | 'proposer' | 'requestId'>
) {
  const identity = [
    'openkit.history.policy-proposal.v1',
    origin.kind,
    WorkspaceIdSchema.parse(origin.historyWorkspaceId),
    origin.proposer,
    RequestIdSchema.parse(origin.requestId),
  ];
  return { artifactId: deriveEntityId('ar', identity), commandKey: policyDigest(identity) };
}

/** Keep the exact version-one candidate representation used by Configuration. */
export function policyCandidateContent(preview: unknown): string {
  const candidate = ConfigurationCandidateArtifactSchema.parse(preview);
  if (candidate.targetFamily !== 'policy') {
    throw new TypeError('History requires a Policy candidate.');
  }
  return JSON.stringify(candidate);
}

function refuse(check: string): never {
  throw new StorageOperationRefusalError('conflict', {
    owner: 'History',
    check,
    stage: 'authorize',
  });
}

/** Only the original private command can identify an accepted proposal. Policy checks live access. */
export const readAcceptedPolicyProposalInTx: ReadAcceptedPolicyProposalInTx = (ctx, ref) => {
  const workspaceId = WorkspaceIdSchema.parse(ref.historyWorkspaceId);
  const tx = ctx.workspaceViews?.get(workspaceId);
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  if (!core || !tx || !ctx.dataRoot || ref.artifactVersion !== 1) refuse('proposal-views');
  const accepted = readInitialArtifactAcceptance(
    {
      tx,
      workspaceId,
      workspaceRoot: resolveDataRootPath(ctx.dataRoot, 'workspaces', workspaceId),
    },
    ref.artifactId
  );
  if (!accepted || accepted.contentDigest !== ref.contentDigest) refuse('proposal-version');
  const { threadId, turnId, referenceId } = accepted;
  const { artifact, version } = accepted.record;
  if (
    !threadId ||
    !turnId ||
    version.threadId !== threadId ||
    version.turnId !== turnId ||
    artifact.origin.kind !== 'turn-output' ||
    artifact.content.format !== 'json' ||
    referenceId !== artifactReferenceItemId(artifact.id, turnId)
  )
    refuse('proposal-producer');

  const owner = { kind: 'workspace' as const, workspaceId };
  const thread = readThreadInTx(tx, owner, threadId)?.thread;
  const turn = readTurnInTx(tx, owner, turnId);
  if (
    !thread ||
    thread.entryPath !== 'administration' ||
    thread.visibility !== 'private' ||
    !turn ||
    turn.turn.threadId !== threadId ||
    turn.turn.triggerSource?.kind !== 'user-input' ||
    turn.turn.triggerActor.kind !== 'user' ||
    turn.turn.triggerActor.id !== thread.privateOwnerUserId
  )
    refuse('proposal-human');
  const human = turn.turn.triggerActor;
  if (
    !core.get(
      `SELECT 1 FROM users u JOIN workspace_registry w ON w.workspace_id = u.personal_workspace_id
     WHERE u.id = ? AND u.status = 'active' AND u.kind IN ('human','local') AND w.workspace_id = ?
       AND w.status = 'active' AND w.lifecycle_state = 'active' AND w.owner_user_id = u.id`,
      human.id,
      workspaceId
    )
  )
    refuse('proposal-home');

  const requestId = RequestIdSchema.parse(artifact.origin.requestId);
  const reader = { tx, owner, contentRoot: contentMount(ctx.dataRoot, owner).root };
  const reference = readItemInTx(reader, referenceId);
  if (
    reference?.type !== 'artifact-reference' ||
    reference.status !== 'completed' ||
    reference.threadId !== threadId ||
    reference.turnId !== turnId ||
    reference.artifactId !== artifact.id ||
    reference.artifactVersion !== 1 ||
    reference.lastMutationRequestId !== requestId
  )
    refuse('proposal-reference');

  const auditId = deriveEntityId('aud', ['artifact.publish', workspaceId, artifact.id, '1']);
  const row = tx.get('SELECT * FROM audit_events WHERE audit_event_id = ?', auditId);
  if (!row) refuse('proposal-audit');
  const audit = auditEventFromRow(row);
  if (
    audit.workspaceId !== workspaceId ||
    audit.threadId !== threadId ||
    audit.turnId !== turnId ||
    audit.itemId !== referenceId ||
    audit.requestId !== requestId ||
    audit.action !== 'artifact.publish' ||
    audit.category !== 'artifact' ||
    audit.resource !== `artifact:${artifact.id}` ||
    audit.resourceRevision !== 1 ||
    audit.outcome !== 'succeeded' ||
    policyDigest(audit.actor) !== policyDigest(version.actor)
  )
    refuse('proposal-audit');

  const candidate = ConfigurationCandidateArtifactSchema.parse(JSON.parse(artifact.content.body));
  if (
    candidate.targetFamily !== 'policy' ||
    policyCandidateContent(candidate) !== artifact.content.body
  )
    refuse('proposal-bytes');
  const common = {
    historyWorkspaceId: workspaceId,
    responsibleUserId: human.id,
    threadId,
    turnId,
    referenceItemId: referenceId,
    requestId,
  };
  let origin: ProposalOrigin;
  if (version.actor.kind === 'user') {
    if (
      version.actor.id !== human.id ||
      audit.capabilityCallId !== null ||
      audit.agentId !== null ||
      turn.turn.agentId !== null ||
      turn.state !== 'Completed' ||
      turnId !== deriveEntityId('tu', [human, workspaceId, threadId, policyTool, requestId])
    )
      refuse('proposal-direct-command');
    origin = { ...common, kind: 'direct', proposer: { kind: 'human', id: human.id } };
  } else {
    const callId = audit.capabilityCallId;
    if (
      !callId ||
      version.actor.kind !== 'agent' ||
      version.actor.id !== ADMINISTRATION_AGENT_ID ||
      version.actor.responsibleUserId !== human.id ||
      turn.turn.agentId !== ADMINISTRATION_AGENT_ID ||
      audit.agentId !== ADMINISTRATION_AGENT_ID
    )
      refuse('proposal-agent');
    const initiatingItemId = conversationMessageId(turnId);
    const message = readItemInTx(reader, initiatingItemId);
    if (
      message?.type !== 'user-message' ||
      message.status !== 'completed' ||
      message.turnId !== turnId ||
      message.threadId !== threadId ||
      message.actor.kind !== 'user' ||
      message.actor.id !== human.id
    )
      refuse('proposal-message');
    const toolItemId = serverCallItemId(callId);
    const item = readItemInTx(reader, toolItemId);
    const call = verifyBoundAdministrationToolCallInTx(tx, {
      workspaceId,
      threadId,
      turnId,
      itemId: toolItemId,
      callId,
      requestId,
      agentId: ADMINISTRATION_AGENT_ID,
      authorityActor: version.actor,
      expectedStatus: 'succeeded',
    });
    if (
      item?.type !== 'tool-call' ||
      item.status !== 'completed' ||
      item.ingress !== 'tool' ||
      item.turnId !== turnId ||
      item.threadId !== threadId ||
      item.causationId !== callId ||
      item.tool !== policyTool ||
      item.server !== null ||
      item.createdAt !== call.startedAt ||
      item.completedAt !== call.completedAt ||
      policyInvocationRequestId(workspaceId, turnId, call.stepOrdinal) !== requestId
    )
      refuse('proposal-tool');
    // Preparation records the verified digest even when no preview was supplied at admission.
    const original = {
      targetFamily: candidate.targetFamily,
      targetId: candidate.targetId,
      ...(candidate.scope ? { scope: candidate.scope } : {}),
      expectedRevision: candidate.expectedRevision,
      changes: candidate.originalEdit,
    };
    if (
      call.invocationInputHash !== policyInvocationInputHash(original) &&
      call.invocationInputHash !==
        policyInvocationInputHash({
          ...original,
          reviewContextDigest: candidate.reviewContextDigest,
        })
    )
      refuse('proposal-input');
    origin = {
      ...common,
      kind: 'tool',
      proposer: { kind: 'agent', id: ADMINISTRATION_AGENT_ID },
      initiatingItemId,
      callId,
      toolItemId,
      tool: policyTool,
      stepOrdinal: call.stepOrdinal,
    };
  }
  const command = policyProposalCommand(origin);
  const proposal = candidate.policyProposal;
  if (
    command.commandKey !== accepted.commandKey ||
    command.artifactId !== artifact.id ||
    proposal.validation !== 'valid' ||
    proposal.baseRevision !== policyDigest(candidate.before) ||
    policyDigest(candidate.after) !== policyDigest(candidate.changes.proposed) ||
    policyDigest(proposal.proposer) !== policyDigest(origin.proposer) ||
    proposal.rationale !== candidate.changes.rationale ||
    policyDigest(proposal.proposed) !== policyDigest(candidate.changes.proposed) ||
    accepted.inputHash !==
      policyProposalReviewHash(origin, candidate.originalEdit, candidate.reviewContextDigest)
  )
    refuse('proposal-command');
  return {
    origin,
    scope: candidate.scope ?? { kind: 'server' },
    expectedHeadRevisionId: candidate.expectedRevision,
    edit: candidate.changes,
    originalEdit: candidate.originalEdit,
    originalReviewHash: accepted.inputHash,
  };
};
