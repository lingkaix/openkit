import type { OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import type { EvaluationCandidate } from '@openkit/protocol/retained';
import { useQuery } from '@tanstack/react-query';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import type { ChangeSnapshot } from '../../app/sent-change';
import { artifactHome } from './data';

/** App API response projection of one immutable candidate comparison set. */
export type CandidateSetView = OperationOutput<'evaluation.candidate-set-read'>;

/** Comparison projections keep Workspace, immutable set and exact byte identities in their keys. */
export const candidateSetKeys = {
  list: (workspaceId: string) => ['candidate-sets', workspaceId] as const,
  read: (workspaceId: string, candidateSetId: string) =>
    ['candidate-set', workspaceId, candidateSetId] as const,
};

/** Exact tuples never alias another version or another digest of the same Artifact. */
export function sameCandidate(left: EvaluationCandidate, right: EvaluationCandidate): boolean {
  return (
    left.artifactId === right.artifactId &&
    left.artifactVersion === right.artifactVersion &&
    left.contentDigest === right.contentDigest
  );
}

/** Rejects a foreign response before its protected membership or judgements enter this view. */
function assertSetOwner(
  set: CandidateSetView,
  workspaceId: string,
  candidateSetId = set.candidateSetId
): void {
  if (set.workspaceId !== workspaceId || set.candidateSetId !== candidateSetId)
    throw new ApiCallError(409, 'Candidate set response has a different owner.', {
      code: 'recovery_required',
    });
}

/** Lists current authorized comparisons; errors do not authorize cached membership. */
export function useCandidateSets(workspaceId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: candidateSetKeys.list(workspaceId),
    queryFn: async () => {
      const result = await client.operations['evaluation.candidate-set-list']({ workspaceId });
      for (const set of result.items) assertSetOwner(set, workspaceId);
      return result.items;
    },
    retry: false,
  });
}

/** Reads one explicitly inspected immutable comparison and its current judgement history. */
export function useCandidateSet(workspaceId: string, candidateSetId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: candidateSetKeys.read(workspaceId, candidateSetId ?? ''),
    queryFn: async () => {
      const result = await client.operations['evaluation.candidate-set-read']({
        workspaceId,
        candidateSetId: candidateSetId as string,
      });
      assertSetOwner(result, workspaceId, candidateSetId as string);
      return result;
    },
    enabled: candidateSetId !== null,
    retry: false,
  });
}

/** Admits all exact originals together so a failed member cannot leave a partial comparison. */
export function useCandidateVersions(workspaceId: string, set: CandidateSetView | undefined) {
  const client = useCoreClient();
  return useQuery({
    queryKey: ['candidate-set-versions', workspaceId, set?.candidateSetId, set?.candidates],
    queryFn: async () =>
      Promise.all(
        (set?.candidates ?? []).map(async (candidate) => {
          const result = await client.operations['artifact.version-read']({
            workspaceId,
            artifactId: candidate.artifactId,
            artifactVersion: candidate.artifactVersion,
          });
          if (
            result.artifact.workspaceId !== workspaceId ||
            result.artifact.id !== candidate.artifactId ||
            result.artifact.version !== candidate.artifactVersion ||
            result.artifact.contentDigest !== candidate.contentDigest ||
            result.version.workspaceId !== workspaceId ||
            !sameCandidate(result.version, candidate)
          )
            throw new ApiCallError(
              409,
              'Exact candidate original does not match its retained reference.',
              { code: 'stale' }
            );
          return result;
        })
      ),
    enabled: set !== undefined,
    retry: false,
  });
}

export function candidateCommandError(error: ChangeSnapshot): string {
  switch (error.code) {
    case 'workspace_access_denied':
      return 'Access denied. Refresh the comparison before making another choice.';
    case 'stale':
    case 'not_found':
    case 'source_digest_mismatch':
      return 'An exact candidate is unavailable. Refresh the comparison.';
    case 'conflict':
    case 'idempotency_key_conflict':
      return 'Request conflict. Refresh the comparison before making another request.';
    case 'invalid_request':
      return 'That comparison request was refused. Check its exact candidates.';
    case 'recovery_required':
      return 'Recovery required. Inspect the comparison before continuing.';
  }
  return error.reason ?? 'The comparison request was refused.';
}

export function validateSet(
  input: Omit<
    Parameters<CoreClient['operations']['evaluation.candidate-set-create']>[0],
    'requestId'
  >,
  result: CandidateSetView,
  requestId: string
) {
  assertSetOwner(result, input.workspaceId, requestId);
  if (
    result.candidates.length !== input.candidates.length ||
    result.candidates.some((candidate, index) => !sameCandidate(candidate, input.candidates[index]))
  )
    throw new ApiCallError(409, 'Candidate set membership does not match the accepted request.', {
      code: 'recovery_required',
    });
}

export function validateChoice(
  input: Omit<
    Parameters<CoreClient['operations']['evaluation.candidate-set-select']>[0],
    'requestId'
  >,
  result: CandidateSetView,
  requestId: string
) {
  assertSetOwner(result, input.workspaceId, input.candidateSetId);
  const judgement = result.judgements.find(
    (entry) => entry.kind === 'select' && entry.requestId === requestId
  );
  if (
    !judgement ||
    judgement.kind !== 'select' ||
    !sameCandidate(judgement.choice, input.choice) ||
    judgement.note !== (input.note ?? null)
  )
    throw new ApiCallError(409, 'Candidate choice settlement does not match its frozen request.', {
      code: 'recovery_required',
    });
}

const candidateList = (t: { workspaceId: string }) => ['candidate-sets', t.workspaceId, 'new'];
export const comparisonCreation = defineForm<
  { workspaceId: string },
  { candidates: EvaluationCandidate[] },
  null
>()({
  result: (t) => candidateSetKeys.list(t.workspaceId),
  risk: 'duplicate' as const,
  id: 'create-comparison',
  operation: 'evaluation.candidate-set-create',

  home: artifactHome,
  identity: candidateList,
  things: (t) => [candidateList(t)],
  words: 'the candidate set was created',
  labels: { candidates: 'Candidates' },
  input: (t, v) => ({ ...t, ...v }),
  validate: (result, id, t, v) => validateSet({ ...t, ...v }, result, id),
});
type Selection = { workspaceId: string; candidateSetId: string };
type SelectionFields = { candidate: EvaluationCandidate | null; note: string };
const setPath = (t: Selection) => ['candidate-sets', t.workspaceId, 'choice', t.candidateSetId];
function choose(t: Selection, v: SelectionFields) {
  if (!v.candidate) throw new Error('Choose a candidate.');
  return { ...t, choice: v.candidate, ...(v.note.trim() ? { note: v.note } : {}) };
}
export const candidateChoice = defineForm<Selection, SelectionFields, null>()({
  result: (t) => candidateSetKeys.read(t.workspaceId, t.candidateSetId),
  related: (cache, t) =>
    Promise.all([cache.invalidateQueries({ queryKey: candidateSetKeys.list(t.workspaceId) })]),
  id: 'choose',
  operation: 'evaluation.candidate-set-select',
  home: artifactHome,
  identity: setPath,
  things: (t) => [setPath(t)],
  words: 'your choice was recorded',
  labels: { candidate: 'Candidate', note: 'Note' },
  input: choose,
  validate: (result, id, t, v) => validateChoice(choose(t, v), result, id),
});
