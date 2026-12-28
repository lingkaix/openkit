import {
  GoalBoardChangeOpSchema,
  GoalBoardChangeProposalSchema,
  type GoalCard,
  GoalCardSchema,
  GoalDispositionSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { cardTitle, formatGoalTimestamp } from './goal-authority';

const ReadableCompletionCandidateSchema = GoalDispositionSchema.options[2].shape.candidate;
const ReadableBoardChangeOpSchema = z.discriminatedUnion('op', [
  GoalBoardChangeOpSchema.options[0].extend({
    upstreamInputs: GoalCardSchema.shape.upstreamInputs.optional(),
  }),
  GoalBoardChangeOpSchema.options[1].extend({
    upstreamInputs: GoalCardSchema.shape.upstreamInputs.optional(),
  }),
  GoalBoardChangeOpSchema.options[2],
  GoalBoardChangeOpSchema.options[3],
  GoalBoardChangeOpSchema.options[4],
  GoalBoardChangeOpSchema.options[5],
]);
const ReadableBoardChangeProposalSchema = GoalBoardChangeProposalSchema.extend({
  operations: z.array(ReadableBoardChangeOpSchema).min(1).max(100),
});
type ReadableBoardChangeOp = z.infer<typeof ReadableBoardChangeOpSchema>;
type ReadableBoardChangeProposal = z.infer<typeof ReadableBoardChangeProposalSchema>;
type ReadableCompletionCandidate = z.infer<typeof ReadableCompletionCandidateSchema>;

export interface NamedCardRef {
  readonly id: string;
  readonly title: string | null;
  readonly revision?: number;
}

export interface DescribedBoardChangeOp {
  readonly key: string;
  readonly heading: string;
  readonly primaryRef?: NamedCardRef;
  readonly sources?: readonly NamedCardRef[];
  readonly replacements?: readonly NamedCardRef[];
  readonly fields: readonly {
    readonly label: string;
    readonly value: string;
    readonly refs?: readonly NamedCardRef[];
  }[];
}

export interface ParsedBoardChangeProposal {
  readonly complete: true;
  readonly proposal: ReadableBoardChangeProposal;
  readonly summary: string;
  readonly operations: readonly DescribedBoardChangeOp[];
}

export interface IncompleteBoardChangeProposal {
  readonly complete: false;
  readonly summary: string | null;
}

function dispositionWord(disposition: string): string {
  switch (disposition) {
    case 'proposed':
      return 'Proposed';
    case 'backlog':
      return 'Backlog';
    case 'selected':
      return 'Selected';
    case 'parked':
      return 'Parked';
    case 'cut':
      return 'Cut';
    default:
      return disposition;
  }
}

function describeUpstreamInput(
  input: GoalCard['upstreamInputs'][number],
  titleById: ReadonlyMap<string, string>
): string {
  if (input.kind === 'unavailable') {
    return input.message;
  }
  if (input.kind === 'artifact') {
    const base = `Artifact ${input.artifactId} v${input.artifactVersion} (${input.digest})`;
    if (input.sourceCardId && input.sourceDeliveryItemId) {
      const sourceTitle = titleById.get(input.sourceCardId);
      const sourceText = sourceTitle
        ? `“${sourceTitle}” (${input.sourceCardId})`
        : input.sourceCardId;
      return `${base} from ${sourceText}, delivery ${input.sourceDeliveryItemId}`;
    }
    return base;
  }
  return `Message ${input.itemId} in conversation ${input.threadId} (${input.digest})`;
}

/**
 * Parses and describes every part of a pending board change proposal so two distinct proposals
 * never look identical before approval. Fails closed when exact details are missing or unrecognized.
 */
export function parseBoardChangeProposal(
  exactIntent: Readonly<Record<string, unknown>>,
  cards: readonly GoalCard[]
): ParsedBoardChangeProposal | IncompleteBoardChangeProposal {
  const fallbackSummary =
    typeof exactIntent.summary === 'string' && exactIntent.summary.trim()
      ? exactIntent.summary.trim()
      : null;
  const parsed = ReadableBoardChangeProposalSchema.safeParse(exactIntent);
  if (!parsed.success) {
    return { complete: false, summary: fallbackSummary };
  }

  const proposal = parsed.data;
  const titleById = new Map<string, string>();
  for (const card of cards) {
    titleById.set(card.cardId, cardTitle(card));
  }
  for (const op of proposal.operations) {
    if (op.op === 'card.create' && op.tempId) {
      titleById.set(op.tempId, op.description.trim());
    }
  }

  const refOf = (id: string, revision?: number): NamedCardRef => {
    const known = titleById.get(id);
    return {
      id,
      title: known && known !== id ? known : null,
      ...(revision !== undefined ? { revision } : {}),
    };
  };

  const describeOptionalFields = (
    op: Extract<ReadableBoardChangeOp, { op: 'card.create' | 'card.edit' }>
  ): DescribedBoardChangeOp['fields'] => {
    const fields: Array<{
      readonly label: string;
      readonly value: string;
      readonly refs?: readonly NamedCardRef[];
    }> = [];
    if (op.op === 'card.edit' && op.description !== undefined) {
      fields.push({ label: 'New title', value: op.description });
    }
    if (op.line !== undefined) {
      fields.push({ label: 'Line', value: op.line ?? 'General' });
    }
    if (op.wave !== undefined) {
      fields.push({ label: 'Group', value: op.wave ?? 'None' });
    }
    if (op.boardOrder !== undefined) {
      fields.push({ label: 'Order', value: String(op.boardOrder) });
    }
    if (op.disposition !== undefined) {
      fields.push({ label: 'Status', value: dispositionWord(op.disposition) });
    }
    if (op.dispositionReason !== undefined) {
      fields.push({ label: 'Reason', value: op.dispositionReason ?? 'Cleared' });
    }
    if (op.labels !== undefined) {
      fields.push({
        label: 'Labels',
        value: op.labels.length > 0 ? op.labels.join(', ') : 'Cleared (none)',
      });
    }
    if (op.parentCardId !== undefined) {
      if (op.parentCardId === null) {
        fields.push({ label: 'Parent card', value: 'Top-level card' });
      } else {
        fields.push({ label: 'Parent card', value: '', refs: [refOf(op.parentCardId)] });
      }
    }
    if (op.dependsOn !== undefined) {
      if (op.dependsOn.length === 0) {
        fields.push({ label: 'Depends on', value: 'Cleared (none)' });
      } else {
        fields.push({
          label: 'Depends on',
          value: '',
          refs: op.dependsOn.map((depId) => refOf(depId)),
        });
      }
    }
    if (op.acceptanceCriteria !== undefined) {
      fields.push({
        label: 'Acceptance criteria',
        value:
          op.acceptanceCriteria.length > 0 ? op.acceptanceCriteria.join('; ') : 'Cleared (none)',
      });
    }
    if (op.claimedScopes !== undefined) {
      fields.push({
        label: 'Claimed scopes',
        value:
          op.claimedScopes.length > 0
            ? op.claimedScopes.map((scope) => `${scope.resourceId}:${scope.path}`).join(', ')
            : 'Cleared (none)',
      });
    }
    if (op.startAt !== undefined) {
      fields.push({
        label: 'Start time',
        value: op.startAt ? formatGoalTimestamp(op.startAt) : 'Cleared',
      });
    }
    if (op.dueAt !== undefined) {
      const suffix = op.dueAtRequired ? ' (required)' : '';
      fields.push({
        label: 'Due time',
        value: op.dueAt ? `${formatGoalTimestamp(op.dueAt)}${suffix}` : 'Cleared',
      });
    } else if (op.dueAtRequired !== undefined) {
      fields.push({ label: 'Due time required', value: op.dueAtRequired ? 'Yes' : 'No' });
    }
    if (op.upstreamInputs !== undefined) {
      fields.push({
        label: 'Inputs',
        value:
          op.upstreamInputs.length > 0
            ? op.upstreamInputs.map((item) => describeUpstreamInput(item, titleById)).join('; ')
            : 'Cleared (none)',
      });
    }
    if (op.designatedKnowledgePages !== undefined) {
      fields.push({
        label: 'Knowledge pages',
        value:
          op.designatedKnowledgePages.length > 0
            ? op.designatedKnowledgePages.join(', ')
            : 'Cleared (none)',
      });
    }
    return fields;
  };

  const operations: DescribedBoardChangeOp[] = proposal.operations.map((op, index) => {
    const key = `${proposal.proposalDigest}:${index}:${op.op}`;
    switch (op.op) {
      case 'card.create':
        return {
          key,
          heading: 'Add card',
          primaryRef: {
            id: op.tempId ?? `new-${index + 1}`,
            title: op.description.trim(),
          },
          fields: describeOptionalFields(op),
        };
      case 'card.edit':
        return {
          key,
          heading: 'Edit card',
          primaryRef: refOf(op.cardId, op.expectedRevision),
          fields: describeOptionalFields(op),
        };
      case 'card.cut':
        return {
          key,
          heading: 'Cut card',
          primaryRef: refOf(op.cardId, op.expectedRevision),
          fields: [{ label: 'Reason', value: op.reason }],
        };
      case 'card.replace':
        return {
          key,
          heading: op.sources.length === 1 ? 'Replace card' : 'Replace cards',
          sources: op.sources.map((source) => refOf(source.cardId, source.expectedRevision)),
          replacements: op.replacementCardIds.map((replacementId) => refOf(replacementId)),
          fields: op.reason ? [{ label: 'Reason', value: op.reason }] : [],
        };
      case 'card.archive':
        return {
          key,
          heading: 'Archive card',
          primaryRef: refOf(op.cardId, op.expectedRevision),
          fields: op.reason ? [{ label: 'Reason', value: op.reason }] : [],
        };
      case 'card.restore':
        return {
          key,
          heading: 'Restore archived card',
          primaryRef: refOf(op.cardId, op.expectedRevision),
          fields: [],
        };
      default: {
        const unexpected: never = op;
        return { key, heading: String(unexpected), fields: [] };
      }
    }
  });

  return {
    complete: true,
    proposal,
    summary: proposal.summary,
    operations,
  };
}

export type DescribedAcceptedCard =
  | {
      readonly unavailable: true;
      readonly key: string;
      readonly message: string;
    }
  | {
      readonly unavailable?: false;
      readonly cardId: string;
      readonly title: string | null;
      readonly cardRevision: number;
      readonly requirementRevision: number;
      readonly deliveryItemId: string;
      readonly resultRefs: readonly {
        readonly artifactId: string;
        readonly artifactVersion: number;
        readonly digest: string;
      }[];
    };

export interface ParsedCompletionProposal {
  readonly complete: true;
  readonly candidate: ReadableCompletionCandidate;
  readonly acceptedCards: readonly DescribedAcceptedCard[];
}

export interface IncompleteCompletionProposal {
  readonly complete: false;
  readonly summary: string | null;
}

/**
 * Parses a completion candidate strictly and resolves every accepted card with its exact delivery
 * reference so two candidates with equal counts and different deliveries never look alike.
 */
export function parseCompletionProposal(
  candidate: unknown,
  cards: readonly GoalCard[]
): ParsedCompletionProposal | IncompleteCompletionProposal {
  const fallbackSummary =
    candidate &&
    typeof candidate === 'object' &&
    'summary' in candidate &&
    typeof (candidate as { summary?: unknown }).summary === 'string' &&
    (candidate as { summary: string }).summary.trim()
      ? (candidate as { summary: string }).summary.trim()
      : null;
  const parsed = ReadableCompletionCandidateSchema.safeParse(candidate);
  if (!parsed.success) {
    return { complete: false, summary: fallbackSummary };
  }
  const cardById = new Map(cards.map((card) => [card.cardId, card]));
  const acceptedCards: DescribedAcceptedCard[] = parsed.data.acceptedCards.map(
    (entry, position) => {
      if ('kind' in entry) {
        return {
          unavailable: true as const,
          key: `unavailable-card:${position + 1}`,
          message: entry.message,
        };
      }
      const card = cardById.get(entry.cardId);
      const title = card ? cardTitle(card) : null;
      const matchingDelivery =
        card?.acceptedDelivery?.itemId === entry.deliveryItemId ? card.acceptedDelivery : null;
      return {
        cardId: entry.cardId,
        title: title && title !== entry.cardId ? title : null,
        cardRevision: entry.cardRevision,
        requirementRevision: entry.requirementRevision,
        deliveryItemId: entry.deliveryItemId,
        resultRefs: matchingDelivery?.resultRefs ?? [],
      };
    }
  );
  return {
    complete: true,
    candidate: parsed.data,
    acceptedCards,
  };
}
