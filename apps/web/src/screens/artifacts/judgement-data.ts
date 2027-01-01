import type { OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import type { ChangeSnapshot } from '../../app/sent-change';
import { useSentChanges } from '../../app/sent-change';
import { materialContent, materialKeys, materialRead } from '../material/data';

/** App API judgement projection returned on Artifact review and candidate-set reads. */
export type EvaluationJudgement =
  OperationOutput<'artifact.review-list'>['reviews'][number]['judgements'][number];

/** Inputs derive from the composed public operation contracts. */
export type AssessmentInput = Parameters<CoreClient['operations']['evaluation.judgement-add']>[0];
/** Exact correction input retains its original range and explicit decision. */
export type CorrectionInput = Parameters<CoreClient['operations']['material.range-correct']>[0];

/** Compares the closed exact target without treating descriptive additions as identity. */
export function sameJudgementTarget(
  left: EvaluationJudgement['target'],
  right: EvaluationJudgement['target']
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'artifact-version':
      return (
        right.kind === left.kind &&
        left.artifactId === right.artifactId &&
        left.artifactVersion === right.artifactVersion &&
        left.contentDigest === right.contentDigest
      );
    case 'material-range':
      return (
        right.kind === left.kind &&
        left.materialId === right.materialId &&
        left.revisionId === right.revisionId &&
        left.contentDigest === right.contentDigest &&
        left.start === right.start &&
        left.end === right.end &&
        left.originalText === right.originalText
      );
    case 'candidate-set':
      return right.kind === left.kind && left.candidateSetId === right.candidateSetId;
  }
}

/** Uses the existing Review owner; an imported version can have no Review yet. */
export function useArtifactJudgements(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number,
  contentDigest: string
) {
  const client = useCoreClient();
  return useQuery({
    queryKey: ['artifact-reviews', workspaceId, artifactId],
    queryFn: async () =>
      (await client.operations['artifact.review-list']({ workspaceId, artifactId })).reviews,
    select: (reviews) =>
      reviews
        .filter(
          (review) =>
            review.workspaceId === workspaceId &&
            review.artifactId === artifactId &&
            review.artifactVersion === artifactVersion &&
            review.contentDigest === contentDigest
        )
        .flatMap((review) => review.judgements)
        .filter(
          (judgement) =>
            judgement.workspaceId === workspaceId &&
            sameJudgementTarget(judgement.target, {
              kind: 'artifact-version',
              artifactId,
              artifactVersion,
              contentDigest,
            })
        ),
    retry: false,
  });
}

/** A malformed settlement is uncertain, so it cannot authorize a new assessment. */
function requireSettlement(valid: boolean): void {
  if (!valid)
    throw new ApiCallError(409, 'Judgement settlement does not match its exact request.', {
      code: 'recovery_required',
    });
}

export function judgementFailure(code?: string | null): string {
  if (code === 'stale' || code === 'source_digest_mismatch' || code === 'not_found')
    return 'The exact target is stale or unavailable. Refresh before another request.';
  if (code === 'conflict' || code === 'idempotency_key_conflict')
    return 'Request conflict. Refresh before another request.';
  if (code === 'workspace_access_denied' || code === 'forbidden')
    return 'Access denied. Refresh before another request.';
  if (code === 'recovery_required')
    return 'Recovery required. Inspect the exact target before continuing.';
  return 'The request was refused. Check its target and values.';
}

interface CorrectionTarget {
  workspaceId: string;
  materialId: string;
  revisionId: string;
  decision: 'apply' | 'reject';
}
type CorrectionFields = {
  range: Omit<CorrectionInput['target'], 'kind'> | null;
  note: string;
  replacementText: string;
};
export const rangeCorrection = defineForm<CorrectionTarget, CorrectionFields, string>()({
  id: 'correction',
  operation: 'material.range-correct',
  words: 'your correction was saved',
  labels: { range: 'Range', note: 'Correction note', replacementText: 'Replacement text' },
  identity: (t) => ['correction', t.workspaceId, t.materialId, t.revisionId],
  things: (t) => [
    materialContent(t),
    ['material', t.workspaceId, t.materialId, 'judgements', t.revisionId],
  ],
  reference: (t) => t.revisionId,
  verb: (t) => (t.decision === 'apply' ? 'Apply range correction' : 'Reject range correction'),
  input: (t, v) => ({
    workspaceId: t.workspaceId,
    target: { kind: 'material-range', ...v.range! },
    replacementText: v.replacementText,
    decision: t.decision,
    note: v.note.trim() || null,
    extensions: {},
  }),
  validate({ judgement: record }, id, t, v) {
    requireSettlement(
      record.workspaceId === t.workspaceId &&
        record.requestId === id &&
        record.kind === 'correct' &&
        sameJudgementTarget(record.target, { kind: 'material-range', ...v.range! }) &&
        record.note === (v.note.trim() || null)
    );
    requireSettlement(
      record.kind === 'correct' &&
        record.choice.outcome === t.decision &&
        record.choice.replacementText === v.replacementText &&
        (record.choice.outcome !== 'apply' ||
          record.choice.resultingRevision.materialId === t.materialId)
    );
  },
  readFrom: materialContent,
  reads: materialRead,
  resultRevision: ({ judgement }) =>
    judgement.kind === 'correct' && judgement.choice.outcome === 'apply'
      ? judgement.choice.resultingRevision.revisionId
      : undefined,
  async refresh(cache, { workspaceId, materialId, revisionId }) {
    await Promise.all([
      cache.invalidateQueries({
        queryKey: materialKeys.revision(workspaceId, materialId, revisionId),
      }),
      cache.invalidateQueries({ queryKey: materialKeys.revisions(workspaceId, materialId) }),
      cache.invalidateQueries(
        { queryKey: materialKeys.material(workspaceId, materialId) },
        { throwOnError: true }
      ),
      cache.invalidateQueries({ queryKey: materialKeys.list(workspaceId) }),
      cache.invalidateQueries({ queryKey: ['thread-material', workspaceId] }),
    ]);
  },
});
export function useCorrection(workspaceId: string, materialId: string, revisionId: string) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const bind = (decision: 'apply' | 'reject') =>
    changes.forms.bind(
      rangeCorrection,
      { workspaceId, materialId, revisionId, decision },
      { revision: revisionId, values: { range: null, note: '', replacementText: '' } },
      cache
    );
  return { changes, apply: bind('apply'), reject: bind('reject') };
}
export function judgementError(error: ChangeSnapshot): string {
  if (
    error.code === 'stale' ||
    error.code === 'source_digest_mismatch' ||
    error.code === 'not_found'
  )
    return 'The exact target is stale or unavailable. Refresh before another request.';
  if (error.code === 'conflict' || error.code === 'idempotency_key_conflict')
    return 'Request conflict. Refresh before another request.';
  if (error.code === 'workspace_access_denied' || error.code === 'forbidden')
    return 'Access denied. Refresh before another request.';
  if (error.code === 'invalid_request')
    return 'The request was refused. Check its target and values.';
  if (error.code === 'recovery_required')
    return 'Recovery required. Inspect the exact target before continuing.';
  return error.reason ?? 'The request was refused.';
}

type Subject = AssessmentInput['judgement']['target'];
type RatingFields = { note: string; value: string; lower: string; upper: string };
type Assessment = {
  workspaceId: string;
  target: Subject | null;
  kind: AssessmentInput['judgement']['kind'];
  material?: { materialId: string; revisionId: string };
};
const assessmentPath = (t: Assessment) =>
  t.target?.kind === 'artifact-version'
    ? [
        'artifact',
        t.workspaceId,
        t.target.artifactId,
        String(t.target.artifactVersion),
        t.target.contentDigest,
        'assessment',
      ]
    : ['material', t.workspaceId, t.material!.materialId, 'judgements', t.material!.revisionId];
function assessmentInput(
  { workspaceId, target, kind }: Assessment,
  { note, value, lower, upper }: RatingFields
): Omit<AssessmentInput, 'requestId'> {
  if (!target) throw new Error('Select a range.');
  const common = { target, note: note.trim() || null, extensions: {} };
  return {
    workspaceId,
    judgement:
      kind === 'rate'
        ? {
            ...common,
            kind,
            choice: { value: Number(value), lowerBound: Number(lower), upperBound: Number(upper) },
          }
        : { ...common, kind, choice: null },
  };
}
const judgement = defineForm<Assessment, RatingFields, null>()({
  id: 'assess',
  operation: 'evaluation.judgement-add',
  words: 'your assessment was recorded',
  identity: assessmentPath,
  things: (t) => [assessmentPath(t)],
  reference: (t) => t.kind,
  labels: {
    note: 'Assessment note',
    value: 'Rating value',
    lower: 'Scale lower bound',
    upper: 'Scale upper bound',
  },
  input: assessmentInput,
  validate(result, requestId, t, v) {
    const input = assessmentInput(t, v);
    const record = result.judgement;
    requireSettlement(
      record.workspaceId === input.workspaceId &&
        record.requestId === requestId &&
        record.kind === input.judgement.kind &&
        sameJudgementTarget(record.target, input.judgement.target) &&
        record.note === input.judgement.note
    );
    if (input.judgement.kind === 'rate')
      requireSettlement(
        record.kind === 'rate' &&
          record.choice.value === input.judgement.choice.value &&
          record.choice.lowerBound === input.judgement.choice.lowerBound &&
          record.choice.upperBound === input.judgement.choice.upperBound
      );
  },
  refresh(cache, { workspaceId, target }) {
    if (target?.kind === 'artifact-version')
      return cache.invalidateQueries({
        queryKey: ['artifact-reviews', workspaceId, target.artifactId],
      });
    if (target?.kind === 'material-range')
      return cache.invalidateQueries({
        queryKey: materialKeys.revision(workspaceId, target.materialId, target.revisionId),
      });
    return Promise.resolve();
  },
});
export function useJudgement(
  workspaceId: string,
  target: Subject | null,
  material?: Assessment['material']
) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const bind = (kind: Assessment['kind']) =>
    changes.forms.bind(
      judgement,
      { workspaceId, target, material, kind },
      { revision: null, values: { note: '', value: '', lower: '', upper: '' } },
      cache
    );
  const assessment = bind('accept');
  const { state } = assessment;
  const refused = state?.phase === 'refused';
  return {
    changes,
    state,
    assessment,
    refused,
    locked: assessment.locked || refused,
    assess: (kind: Assessment['kind']) => void bind(kind).send?.(),
    reset: () => changes.dismiss(assessment.key),
  };
}
