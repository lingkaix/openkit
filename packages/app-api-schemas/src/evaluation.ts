import {
  MaterialIdSchema,
  MaterialRevisionIdSchema,
  RETAINED_FORMAT_VERSION,
  TimestampSchema,
  UserActorRefSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { ConversationArtifactReferenceSchema } from './chat-mode.js';
import { ArtifactReviewRangeFeedbackSchema } from './material-range.js';

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Maximum candidates in one human-reviewable comparison set. */
export const EVALUATION_CANDIDATE_SET_MAX_CANDIDATES = 32;
/** Maximum immutable judgements retained in one candidate-set history. */
export const EVALUATION_CANDIDATE_SET_MAX_JUDGEMENTS = 128;
/** Maximum UTF-8 bytes in one caller-authored judgement note. */
export const EVALUATION_NOTE_MAX_UTF8_BYTES = 4096;
/** Maximum UTF-8 bytes in the JSON serialization of one descriptive extension object. */
export const EVALUATION_EXTENSIONS_MAX_UTF8_BYTES = 4096;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

/** Human note text bounded by retained UTF-8 bytes rather than display width. */
export const EvaluationNoteSchema = z
  .string()
  .min(1)
  .refine((value) => utf8Bytes(value) <= EVALUATION_NOTE_MAX_UTF8_BYTES, {
    message: `A note must contain at most ${EVALUATION_NOTE_MAX_UTF8_BYTES} UTF-8 bytes.`,
  })
  .describe(`A note contains at most ${EVALUATION_NOTE_MAX_UTF8_BYTES} UTF-8 bytes.`);

/** Descriptive JSON extensions bounded by their exact serialized UTF-8 representation. */
export const EvaluationExtensionsSchema = z
  .record(z.string(), z.json())
  .refine((value) => utf8Bytes(JSON.stringify(value)) <= EVALUATION_EXTENSIONS_MAX_UTF8_BYTES, {
    message: `Descriptive extensions must serialize to at most ${EVALUATION_EXTENSIONS_MAX_UTF8_BYTES} UTF-8 bytes.`,
  })
  .describe(
    `The JSON serialization contains at most ${EVALUATION_EXTENSIONS_MAX_UTF8_BYTES} UTF-8 bytes.`
  );
const descriptiveExtensions = EvaluationExtensionsSchema;

/** Exact candidate identity reuses the ordinary conversation pin with its retained byte digest. */
export const EvaluationCandidateSchema = ConversationArtifactReferenceSchema.extend({
  contentDigest: digest,
});

/** Exact original Material range uses the existing Review UTF-16 offsets. */
export const MaterialJudgementTargetSchema = ArtifactReviewRangeFeedbackSchema.safeExtend({
  kind: z.literal('material-range'),
});

/** Candidate-set identity stays scoped to its owning Workspace and accepted creation request. */
export const CandidateSetJudgementTargetSchema = z.object({
  kind: z.literal('candidate-set'),
  candidateSetId: z.string().min(1),
});

/** Closed exact target families; none is a universal Resource identity. */
export const JudgementTargetSchema = z.union([
  EvaluationCandidateSchema.extend({ kind: z.literal('artifact-version') }),
  MaterialJudgementTargetSchema,
  CandidateSetJudgementTargetSchema,
]);

const judgementFields = {
  schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
  workspaceId: WorkspaceIdSchema,
  requestId: z.string().min(1),
  actor: UserActorRefSchema,
  recordedAt: TimestampSchema,
  note: EvaluationNoteSchema.nullable(),
  extensions: descriptiveExtensions,
};

/** Selection is attributable human judgement on one immutable set member or exact Artifact version. */
export const CandidateSelectionJudgementSchema = z
  .object({
    ...judgementFields,
    kind: z.literal('select'),
    target: z.union([
      CandidateSetJudgementTargetSchema,
      EvaluationCandidateSchema.extend({ kind: z.literal('artifact-version') }),
    ]),
    choice: EvaluationCandidateSchema,
  })
  .superRefine((judgement, context) => {
    const target = judgement.target;
    if (
      target.kind === 'artifact-version' &&
      (target.artifactId !== judgement.choice.artifactId ||
        target.artifactVersion !== judgement.choice.artifactVersion ||
        target.contentDigest !== judgement.choice.contentDigest)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'A version selection must choose its exact target.',
      });
    }
  });

const resultingMaterialRevision = z.object({
  materialId: MaterialIdSchema,
  revisionId: MaterialRevisionIdSchema,
  contentDigest: digest,
});
const correctionChoice = z.discriminatedUnion('outcome', [
  z.object({
    replacementText: z.string(),
    outcome: z.literal('apply'),
    resultingRevision: resultingMaterialRevision,
  }),
  z.object({
    replacementText: z.string(),
    outcome: z.literal('reject'),
    resultingRevision: z.null(),
  }),
]);
const ratingChoice = z
  .object({ value: z.number(), lowerBound: z.number(), upperBound: z.number() })
  .refine(
    (choice) =>
      choice.lowerBound < choice.upperBound &&
      choice.value >= choice.lowerBound &&
      choice.value <= choice.upperBound,
    { message: 'The rating must lie within its explicit scale.' }
  );

/** Immutable human assessment with a closed kind, exact target and typed choice. */
export const JudgementRecordSchema = z.discriminatedUnion('kind', [
  z.object({
    ...judgementFields,
    kind: z.literal('accept'),
    target: JudgementTargetSchema,
    choice: z.null(),
  }),
  z.object({
    ...judgementFields,
    kind: z.literal('reject'),
    target: JudgementTargetSchema,
    choice: z.null(),
  }),
  z.object({
    ...judgementFields,
    kind: z.literal('correct'),
    target: MaterialJudgementTargetSchema,
    choice: correctionChoice,
  }),
  CandidateSelectionJudgementSchema,
  z.object({
    ...judgementFields,
    kind: z.literal('rate'),
    target: JudgementTargetSchema,
    choice: ratingChoice,
  }),
]);

/** Retained ordered membership and attributable judgement history; current choice is a projection. */
export const CandidateSetRecordSchema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    workspaceId: WorkspaceIdSchema,
    candidateSetId: z.string().min(1),
    createdBy: UserActorRefSchema,
    createdAt: TimestampSchema,
    candidates: z
      .array(EvaluationCandidateSchema)
      .min(2)
      .max(EVALUATION_CANDIDATE_SET_MAX_CANDIDATES),
    judgements: z.array(JudgementRecordSchema).max(EVALUATION_CANDIDATE_SET_MAX_JUDGEMENTS),
    extensions: descriptiveExtensions,
  })
  .superRefine((set, context) => {
    const identities = set.candidates.map((candidate) =>
      JSON.stringify([candidate.artifactId, candidate.artifactVersion])
    );
    if (new Set(identities).size !== identities.length) {
      context.addIssue({ code: 'custom', message: 'A candidate version can occur only once.' });
    }
    if (
      new Set(set.judgements.map((judgement) => judgement.requestId)).size !== set.judgements.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'A judgement request can occur only once in its owning set.',
      });
    }
    for (const judgement of set.judgements) {
      if (
        judgement.workspaceId !== set.workspaceId ||
        judgement.target.kind !== 'candidate-set' ||
        judgement.target.candidateSetId !== set.candidateSetId ||
        (judgement.kind === 'select' &&
          !set.candidates.some(
            (candidate) =>
              candidate.artifactId === judgement.choice.artifactId &&
              candidate.artifactVersion === judgement.choice.artifactVersion &&
              candidate.contentDigest === judgement.choice.contentDigest
          ))
      ) {
        context.addIssue({
          code: 'custom',
          message:
            'A judgement must target its owning set, and a selection must identify an exact member.',
        });
      }
    }
  });

/** Exact version reference available for comparison and ordinary pinned input. */
export type EvaluationCandidate = z.infer<typeof EvaluationCandidateSchema>;
/** Immutable attributable assessment owned by its exact target. */
export type JudgementRecord = z.infer<typeof JudgementRecordSchema>;
/** Immutable candidate membership with append-only human choices. */
export type CandidateSetRecord = z.infer<typeof CandidateSetRecordSchema>;
