import { type HumanAttentionRow, operationHttpPath } from '@openkit/app-api-schemas';
import { boundedJsonText } from '../bounded-read-text.js';
import { type AttentionRequest, openThreadAction } from '../entry/attention.js';
import { projectGoalGateForReader } from '../goals/index.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { listOpenArtifactReviews } from './artifact-reviews.js';
import { type GateReadCaller, type GateRecord, listGates } from './gate.js';
import { workspaceHistory } from './work-history.js';

/**
 * Approvals and questions that the caller may resolve: their own, and for an administrator all.
 *
 * `mayApprove` asks the owner of a requested command whether the caller may approve it now.
 */
export async function pendingRequestAttention(
  dataRoot: string,
  { workspaceId, threadIds, context }: AttentionRequest,
  caller: GateReadCaller,
  mayApprove: (gate: GateRecord) => Promise<boolean>
): Promise<HumanAttentionRow[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: context.signal,
  });
  const gates = await listGates(dataRoot, target, workspaceId, caller, {
    state: 'pending',
    ...(threadIds ? { threadIds } : {}),
  });
  const rows = await Promise.all(
    gates
      .filter(
        ({ responsibleUserId }) =>
          responsibleUserId === caller.actorId || caller.actorAuthority.isDeploymentAdministrator
      )
      .map(async (gate): Promise<HumanAttentionRow | null> => {
        if (gate.kind !== 'approval') return questionRow(gate);
        const goalProjection = await projectGoalGateForReader(dataRoot, gate, {
          caller: context.caller,
          outputThreadId: null,
          toModel: false,
          signal: context.signal,
        });
        if (goalProjection.isGoalGate && !goalProjection.visible) return null;
        return approvalRow(
          gate,
          await mayApprove(gate),
          goalProjection.hasUnavailableAttachments
            ? 'This attachment is no longer available.'
            : undefined
        );
      })
  );
  return rows.filter((row): row is HumanAttentionRow => row !== null);
}

/** Fields that both kinds of pending request share. */
function pendingRow(gate: GateRecord) {
  return {
    workspaceId: gate.workspaceId,
    threadId: gate.threadId,
    turnId: gate.raisingTurnId,
    itemId: gate.requestItemId,
    severity: 'needs_input' as const,
    createdAt: gate.createdAt,
    ageSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(gate.createdAt)) / 1000)),
  };
}

const withdraw = {
  kind: 'withdraw_request' as const,
  label: 'Withdraw',
  method: 'POST' as const,
  href: operationHttpPath('pending-request.withdraw'),
};

function approvalRow(
  gate: GateRecord,
  mayApprove: boolean,
  disabledReason = 'This request cannot be approved now.'
): HumanAttentionRow {
  const row = pendingRow(gate);
  const respond = { method: 'POST' as const, href: operationHttpPath('approval.respond') };
  return {
    ...row,
    id: `approval:${gate.requestId}`,
    kind: 'approval',
    title: gate.title ?? 'Approval required',
    summary: gate.description ?? 'Review and respond to the approval request.',
    recommendedAction: 'Review and respond to the approval request.',
    source: {
      type: 'approval',
      approvalRequestId: gate.requestId,
      workspaceId: row.workspaceId,
      threadId: row.threadId,
      turnId: row.turnId,
      itemId: row.itemId,
    },
    actions: [
      {
        ...respond,
        kind: 'grant_approval',
        label: 'Approve',
        ...(mayApprove ? {} : { disabled: true, reason: disabledReason }),
      },
      { ...respond, kind: 'deny_approval', label: 'Deny' },
      withdraw,
      openThreadAction(gate.threadId),
    ],
  };
}

function questionRow(gate: GateRecord): HumanAttentionRow {
  const row = pendingRow(gate);
  const questions = (gate.questions ?? []) as readonly {
    readonly question: string;
    readonly isSecret?: boolean;
  }[];
  const secret = questions.some(({ isSecret }) => isSecret === true);
  const full = questions.map(({ question }) => question).join('\n\n');
  const text = boundedJsonText(full, 1024);
  return {
    ...row,
    id: `question:${gate.requestId}`,
    kind: 'question',
    title: gate.questions ? 'Answer required' : 'Question needs inspection',
    summary: gate.questions
      ? 'Answer the question on its pending request.'
      : 'The stored question could not be verified.',
    questionSummary: secret || !text ? null : { text, truncated: text !== full },
    recommendedAction: gate.questions
      ? 'Answer the question before the next Turn can use it.'
      : 'Inspect the request in its Thread.',
    source: {
      type: 'protocol_item',
      itemType: 'user-input-request',
      workspaceId: row.workspaceId,
      threadId: row.threadId,
      turnId: row.turnId,
      itemId: row.itemId,
    },
    actions: [
      {
        kind: 'answer_question',
        label: 'Answer',
        method: 'POST',
        href: operationHttpPath('question.answer'),
        ...(!gate.questions
          ? { disabled: true, reason: 'This request requires inspection.' }
          : secret
            ? { disabled: true, reason: 'Secret answers are not supported.' }
            : {}),
      },
      ...(gate.questions ? [withdraw] : []),
      openThreadAction(gate.threadId),
    ],
  };
}

/** Versions whose Review is open. The caller decides them, so only a possible decider asks. */
export async function artifactReviewAttention(
  dataRoot: string,
  { workspaceId, threadIds, context }: AttentionRequest
): Promise<HumanAttentionRow[]> {
  const scope = {
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  };
  const reviews = await listOpenArtifactReviews(scope);
  return reviews
    .filter(({ threadId }) => !threadIds || threadIds.includes(threadId))
    .map((review) => {
      const { reviewId, artifactId, artifactVersion, threadId, turnId } = review;
      const lineage = { reviewId, artifactId, artifactVersion, workspaceId, threadId, turnId };
      return {
        ...lineage,
        id: `artifact-review:${reviewId}`,
        kind: 'artifact_review',
        title: `Review ${review.title}`,
        summary: review.summary ?? `Artifact version ${artifactVersion} is ready for review.`,
        severity: 'needs_input',
        createdAt: review.createdAt,
        recommendedAction:
          'Inspect this exact Artifact version before taking a decision through its owning API.',
        source: { type: 'artifact_review', ...lineage },
        actions: [
          {
            kind: 'open_artifact',
            label: 'Open artifact',
            method: 'POST',
            href: operationHttpPath('artifact.read'),
          },
        ],
      };
    });
}
