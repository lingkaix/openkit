import {
  KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS,
  KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES,
  type ReadKnowledgeProposalRequest,
  type ReadKnowledgeProposalResponse,
  ReadKnowledgeProposalResponseSchema,
} from '@openkit/app-api-schemas';
import { OperationError } from '../operation-error.js';

/**
 * One part of a Proposal, as a person reads it before a decision: its paths, or bounded texts of
 * one path (including `previousBase` when a revised version lets the person compare `A -> B`).
 */
export function projectKnowledgeProposalPreview(
  tuple: Pick<
    ReadKnowledgeProposalResponse,
    | 'proposalId'
    | 'versionNumber'
    | 'kind'
    | 'baseRevision'
    | 'candidateRevision'
    | 'previousVersion'
    | 'paths'
  >,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  input: Pick<ReadKnowledgeProposalRequest, 'path' | 'offset'>,
  previousBaseFiles?: Readonly<Record<string, string>>
): ReadKnowledgeProposalResponse {
  const paths = tuple.paths;
  if (input.path === undefined) return ReadKnowledgeProposalResponseSchema.parse(tuple);
  if (!paths.includes(input.path)) {
    throw new OperationError('invalid_request', 'Path is not in the saved Proposal.', 400);
  }
  const previousBaseText =
    previousBaseFiles === undefined
      ? undefined
      : previousBaseFiles[input.path] === undefined
        ? null
        : Array.from(previousBaseFiles[input.path]!);
  const oldText = before[input.path] === undefined ? null : Array.from(before[input.path]!);
  const newText = after[input.path] === undefined ? null : Array.from(after[input.path]!);
  const offset = input.offset;
  const maximum = Math.max(
    previousBaseText?.length ?? 0,
    oldText?.length ?? 0,
    newText?.length ?? 0
  );
  if (offset > maximum) {
    throw new OperationError('invalid_request', 'Proposal offset exceeds both versions.', 400);
  }
  const versionDivisor = previousBaseText !== undefined ? 3 : 2;
  let end =
    offset +
    Math.min(Math.floor(KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS / versionDivisor), maximum - offset);
  let response: ReadKnowledgeProposalResponse;
  do {
    response = {
      ...tuple,
      path: input.path,
      ...(previousBaseText !== undefined
        ? {
            previousBase:
              previousBaseText === null ? null : previousBaseText.slice(offset, end).join(''),
          }
        : {}),
      before: oldText === null ? null : oldText.slice(offset, end).join(''),
      after: newText === null ? null : newText.slice(offset, end).join(''),
      nextOffset: end < maximum ? end : null,
    };
    if (Buffer.byteLength(JSON.stringify(response)) < KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES) {
      break;
    }
    end = offset + Math.floor((end - offset) / 2);
    if (end === offset) {
      throw new OperationError(
        'invalid_request',
        'Proposal inventory exceeds the preview response bound.',
        400
      );
    }
  } while (end > offset);
  return ReadKnowledgeProposalResponseSchema.parse(response);
}
