import { z } from 'zod';
import {
  ArtifactIdSchema,
  ArtifactReviewIdSchema,
  MaterialIdSchema,
  MaterialRevisionIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { RETAINED_FORMAT_VERSION, readRetainedV1 } from '../common/retained-format.js';
import { TimestampSchema } from '../common/timestamps.js';
import { UserActorRefSchema } from './actor.js';

const opaqueIdSchema = z.string().min(1);
const contentDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const requestIdSchema = opaqueIdSchema.refine((value) => !value.startsWith('import-lineage:'), {
  message: 'requestId uses a reserved import-lineage prefix',
});

const materialKindSchema = z.enum(['markdown', 'text']);
const materialSensitivitySchema = z.enum(['public', 'internal', 'restricted']);

// The App API uses these same fields for Material and Artifact requests and views.
export {
  contentDigestSchema as ReviewContentDigestSchema,
  materialKindSchema as MaterialKindSchema,
  materialSensitivitySchema as MaterialSensitivitySchema,
  requestIdSchema as ReviewRequestIdSchema,
};

/** One immutable Artifact version referenced by a conversation submission or evaluation candidate. */
export const ConversationArtifactReferenceSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    artifactVersion: z.number().int().positive(),
  })
  .strict();

/** Exact original-source UTF-16 range on one immutable Material proposal base. */
export const ArtifactReviewRangeFeedbackSchema = z
  .object({
    materialId: MaterialIdSchema,
    revisionId: MaterialRevisionIdSchema,
    contentDigest: contentDigestSchema,
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    originalText: z.string().min(1),
  })
  .strict()
  .refine((range) => range.start < range.end, {
    message: 'The range end must follow its start.',
    path: ['end'],
  });

/** Artifact review decisions accepted by the review workflow. */
export const ArtifactReviewDecisionSchema = z.enum([
  'accepted',
  'needs_refinement',
  'redo',
  'rejected',
  'deferred',
]);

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

/** Exact candidate identity reuses the ordinary conversation pin with its retained byte digest. */
export const EvaluationCandidateSchema = ConversationArtifactReferenceSchema.extend({
  contentDigest: contentDigestSchema,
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
  extensions: EvaluationExtensionsSchema,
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
  contentDigest: contentDigestSchema,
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
    extensions: EvaluationExtensionsSchema,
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

/** Adapts shared marker refusal to schema admission without interpreting family fields first. */
function retainedV1Input(value: unknown): unknown {
  try {
    return readRetainedV1(value, (record) => record);
  } catch {
    return undefined;
  }
}

const readerActor = UserActorRefSchema.strip();
const readerCandidate = EvaluationCandidateSchema.strip();
const readerMaterialRange = MaterialJudgementTargetSchema.strip();
const readerCandidateSet = CandidateSetJudgementTargetSchema.strip();
const readerTarget = z.union([
  readerCandidate.extend({ kind: z.literal('artifact-version') }),
  readerMaterialRange,
  readerCandidateSet,
]);
const [acceptBranch, rejectBranch, correctBranch, selectBranch, rateBranch] =
  JudgementRecordSchema.options;

const judgementReader = z.discriminatedUnion('kind', [
  acceptBranch.safeExtend({ actor: readerActor, target: readerTarget }),
  rejectBranch.safeExtend({ actor: readerActor, target: readerTarget }),
  correctBranch.safeExtend({ actor: readerActor, target: readerMaterialRange }),
  selectBranch.safeExtend({
    actor: readerActor,
    target: z.union([
      readerCandidateSet,
      readerCandidate.extend({ kind: z.literal('artifact-version') }),
    ]),
    choice: readerCandidate,
  }),
  rateBranch.safeExtend({ actor: readerActor, target: readerTarget }),
]);

/** Checks the shared marker before interpreting any retained judgement. */
export const JudgementRecordReaderSchema = z.preprocess(retainedV1Input, judgementReader);

const candidateSetReader = CandidateSetRecordSchema.safeExtend({
  createdBy: readerActor,
  candidates: z.array(readerCandidate).min(2).max(EVALUATION_CANDIDATE_SET_MAX_CANDIDATES),
  judgements: z.array(judgementReader).max(EVALUATION_CANDIDATE_SET_MAX_JUDGEMENTS),
});

/** Checks the shared marker before reading immutable membership and nested judgements. */
export const CandidateSetRecordReaderSchema = z.preprocess(retainedV1Input, candidateSetReader);

/** One exact-range correction requests an existing Material revision effect or explicit rejection. */
export const CorrectMaterialRangeRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    requestId: z.string().min(1),
    target: MaterialJudgementTargetSchema,
    replacementText: z.string(),
    decision: z.enum(['apply', 'reject']),
    note: EvaluationNoteSchema.nullable().default(null),
    extensions: EvaluationExtensionsSchema.default({}),
  })
  .strict();

/** Immutable Material target and base captured by one Artifact Review. */
export const ArtifactMaterialProposalSchema = z
  .object({
    materialId: MaterialIdSchema,
    baseRevisionId: MaterialRevisionIdSchema,
    baseContentDigest: contentDigestSchema,
  })
  .strict();

/** Attributable choice view derived from select judgements on the exact version-owned Review. */
export const ArtifactReviewCandidateSelectionSchema = z
  .object({
    actorId: opaqueIdSchema,
    requestId: opaqueIdSchema,
    reason: z.string().min(1).nullable(),
    selectedAt: TimestampSchema,
  })
  .strict();

/** Closed public projection of one version-keyed Artifact Review. */
export const ArtifactReviewViewSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    reviewId: ArtifactReviewIdSchema,
    artifactId: ArtifactIdSchema,
    artifactVersion: z.number().int().positive(),
    contentDigest: contentDigestSchema,
    sourceThreadId: ThreadIdSchema.nullable(),
    sourceTurnId: TurnIdSchema.nullable(),
    sourceAgentId: opaqueIdSchema.nullable(),
    materialProposal: ArtifactMaterialProposalSchema.nullable(),
    decision: ArtifactReviewDecisionSchema.nullable(),
    decisionActorId: opaqueIdSchema.nullable(),
    feedback: z.string().min(1).nullable(),
    rangeFeedback: ArtifactReviewRangeFeedbackSchema.nullable().optional(),
    candidateSelections: z.array(ArtifactReviewCandidateSelectionSchema).default([]),
    judgements: z.array(JudgementRecordReaderSchema).default([]),
    decidedAt: TimestampSchema.nullable(),
    followUpTurnId: TurnIdSchema.nullable(),
    appliedMaterialRevisionId: MaterialRevisionIdSchema.nullable(),
    createdAt: TimestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const hasDecisionProof = value.decisionActorId !== null && value.decidedAt !== null;
    const addDecisionIssue = (message: string, path: string): void => {
      context.addIssue({ code: 'custom', message, path: [path] });
    };

    if (value.rangeFeedback != null) {
      const range = value.rangeFeedback;
      const proposal = value.materialProposal;
      if (
        proposal === null ||
        range.materialId !== proposal.materialId ||
        range.revisionId !== proposal.baseRevisionId ||
        range.contentDigest !== proposal.baseContentDigest
      ) {
        addDecisionIssue(
          'Range feedback must identify the recorded Material proposal base.',
          'rangeFeedback'
        );
      }
      if (value.decision === null) {
        addDecisionIssue('Range feedback requires a decision.', 'rangeFeedback');
      }
    }

    if (value.decision === null) {
      if (
        value.decisionActorId !== null ||
        value.feedback !== null ||
        value.decidedAt !== null ||
        value.followUpTurnId !== null ||
        value.appliedMaterialRevisionId !== null
      ) {
        addDecisionIssue(
          'An unresolved Artifact Review cannot contain decision results.',
          'decision'
        );
      }
      return;
    }

    if (!hasDecisionProof) {
      addDecisionIssue('A decided Artifact Review requires actor and timestamp proof.', 'decision');
    }

    if (value.decision === 'needs_refinement' || value.decision === 'redo') {
      if (value.feedback === null || value.followUpTurnId === null) {
        addDecisionIssue('Refinement and redo require feedback and a follow-up Turn.', 'decision');
      }
      if (value.appliedMaterialRevisionId !== null) {
        addDecisionIssue('Refinement and redo cannot apply a Material revision.', 'decision');
      }
      return;
    }

    if (value.followUpTurnId !== null) {
      addDecisionIssue('Only refinement and redo may create a follow-up Turn.', 'followUpTurnId');
    }

    if (value.decision === 'accepted' && value.materialProposal !== null) {
      if (value.appliedMaterialRevisionId === null) {
        addDecisionIssue(
          'An accepted Material proposal requires its applied revision.',
          'decision'
        );
      }
    } else if (value.appliedMaterialRevisionId !== null) {
      addDecisionIssue('Only an accepted Material proposal may apply a revision.', 'decision');
    }
  });

/** Request payload for deciding one version-keyed Artifact Review. */
export const SubmitArtifactReviewDecisionRequestSchema = z
  .object({
    requestId: requestIdSchema,
    decision: ArtifactReviewDecisionSchema,
    feedback: z.string().min(1).optional(),
    rangeFeedback: ArtifactReviewRangeFeedbackSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.decision === 'needs_refinement' || value.decision === 'redo') &&
      value.feedback === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Refinement and redo decisions require feedback.',
        path: ['feedback'],
      });
    }
  });

/** Response payload after deciding one version-keyed Artifact Review. */
export const SubmitArtifactReviewDecisionResponseSchema = z
  .object({
    reviewId: ArtifactReviewIdSchema,
    artifactId: ArtifactIdSchema,
    artifactVersion: z.number().int().positive(),
    decision: ArtifactReviewDecisionSchema,
    followUpTurnId: TurnIdSchema.nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    const requiresFollowUp = value.decision === 'needs_refinement' || value.decision === 'redo';
    if (requiresFollowUp !== (value.followUpTurnId !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Only refinement and redo decisions require a follow-up Turn.',
        path: ['followUpTurnId'],
      });
    }
  });

/** Request payload for choosing one exact available Artifact candidate. */
export const SelectArtifactReviewCandidateRequestSchema = z
  .object({
    requestId: requestIdSchema,
    contentDigest: contentDigestSchema,
    reason: EvaluationNoteSchema.optional(),
  })
  .strict();

/** Request payload for creating one Workspace Material. */
export const CreateWorkspaceMaterialRequestSchema = z
  .object({
    requestId: requestIdSchema,
    title: z.string().min(1),
    kind: materialKindSchema,
    sensitivity: materialSensitivitySchema,
  })
  .strict();

/** Response payload after creating one Workspace Material. */
export const CreateWorkspaceMaterialResponseSchema = z
  .object({ materialId: MaterialIdSchema })
  .strict();

/** Request payload for saving one immutable Workspace Material revision. */
export const SaveWorkspaceMaterialRevisionRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedRevisionId: MaterialRevisionIdSchema.nullable(),
    contentDigest: contentDigestSchema,
    content: z
      .string()
      .refine((content) => new TextEncoder().encode(content).byteLength <= 16_777_216, {
        message: 'Material content exceeds 16,777,216 UTF-8 bytes.',
      }),
  })
  .strict();

/** Response payload after saving one immutable Workspace Material revision. */
export const SaveWorkspaceMaterialRevisionResponseSchema = z
  .object({
    materialId: MaterialIdSchema,
    revisionId: MaterialRevisionIdSchema,
  })
  .strict();

/** Request payload for binding one Material to a Thread. */
export const BindThreadMaterialRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedBindingState: z.enum(['not_bound']),
  })
  .strict();

/** Response payload after binding one Material to a Thread. */
export const BindThreadMaterialResponseSchema = z
  .object({
    materialId: MaterialIdSchema,
    threadId: ThreadIdSchema,
    outcome: z.literal('bound'),
  })
  .strict();

/** Request payload for unbinding one Material from a Thread. */
export const UnbindThreadMaterialRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedBindingState: z.literal('bound'),
  })
  .strict();

/** Response payload after unbinding one Material from a Thread. */
export const UnbindThreadMaterialResponseSchema = z
  .object({
    materialId: MaterialIdSchema,
    threadId: ThreadIdSchema,
    outcome: z.literal('unbound'),
  })
  .strict();

/** Request payload for excluding one bound Material from worker context. */
export const ExcludeThreadMaterialRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedBindingState: z.literal('bound'),
    expectedInclusionState: z.literal('included'),
    expectedQueuedRevisionId: MaterialRevisionIdSchema,
  })
  .strict();

/** Response payload after excluding one bound Material from worker context. */
export const ExcludeThreadMaterialResponseSchema = z
  .object({
    materialId: MaterialIdSchema,
    threadId: ThreadIdSchema,
    outcome: z.literal('excluded'),
  })
  .strict();

/** Request payload for restoring one bound Material to worker context. */
export const RestoreThreadMaterialRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedBindingState: z.literal('bound'),
    expectedInclusionState: z.literal('excluded'),
  })
  .strict();

/** Response payload after restoring one bound Material to worker context. */
export const RestoreThreadMaterialResponseSchema = z
  .object({
    materialId: MaterialIdSchema,
    threadId: ThreadIdSchema,
    outcome: z.literal('included'),
  })
  .strict();

/** Artifact review decision accepted by the review workflow. */
export type ArtifactReviewDecision = z.infer<typeof ArtifactReviewDecisionSchema>;
/** Exact Material source range retained with a Review decision. */
export type ArtifactReviewRangeFeedback = z.infer<typeof ArtifactReviewRangeFeedbackSchema>;
/** Exact version reference available for comparison and ordinary pinned input. */
export type EvaluationCandidate = z.infer<typeof EvaluationCandidateSchema>;
/** Immutable attributable assessment owned by its exact target. */
export type JudgementRecord = z.infer<typeof JudgementRecordSchema>;
/** Immutable candidate membership with append-only human choices. */
export type CandidateSetRecord = z.infer<typeof CandidateSetRecordSchema>;
/** Exact source and replacement selected by a human. */
export type CorrectMaterialRangeRequest = z.infer<typeof CorrectMaterialRangeRequestSchema>;
/** Immutable Material target and base captured by one Artifact Review. */
export type ArtifactMaterialProposal = z.infer<typeof ArtifactMaterialProposalSchema>;
/** One attributable choice of the Review's exact Artifact candidate. */
export type ArtifactReviewCandidateSelection = z.infer<
  typeof ArtifactReviewCandidateSelectionSchema
>;
/** Closed public projection of one version-keyed Artifact Review. */
export type ArtifactReviewView = z.infer<typeof ArtifactReviewViewSchema>;
/** Request payload for deciding one version-keyed Artifact Review. */
export type SubmitArtifactReviewDecisionRequest = z.infer<
  typeof SubmitArtifactReviewDecisionRequestSchema
>;
/** Response payload after deciding one version-keyed Artifact Review. */
export type SubmitArtifactReviewDecisionResponse = z.infer<
  typeof SubmitArtifactReviewDecisionResponseSchema
>;
/** Request for an exact candidate choice without starting work. */
export type SelectArtifactReviewCandidateRequest = z.infer<
  typeof SelectArtifactReviewCandidateRequestSchema
>;
/** Request payload for creating one Workspace Material. */
export type CreateWorkspaceMaterialRequest = z.infer<typeof CreateWorkspaceMaterialRequestSchema>;
/** Response payload after creating one Workspace Material. */
export type CreateWorkspaceMaterialResponse = z.infer<typeof CreateWorkspaceMaterialResponseSchema>;
/** Request payload for saving one immutable Workspace Material revision. */
export type SaveWorkspaceMaterialRevisionRequest = z.infer<
  typeof SaveWorkspaceMaterialRevisionRequestSchema
>;
/** Response payload after saving one immutable Workspace Material revision. */
export type SaveWorkspaceMaterialRevisionResponse = z.infer<
  typeof SaveWorkspaceMaterialRevisionResponseSchema
>;
/** Request payload for binding one Material to a Thread. */
export type BindThreadMaterialRequest = z.infer<typeof BindThreadMaterialRequestSchema>;
/** Response payload after binding one Material to a Thread. */
export type BindThreadMaterialResponse = z.infer<typeof BindThreadMaterialResponseSchema>;
/** Request payload for unbinding one Material from a Thread. */
export type UnbindThreadMaterialRequest = z.infer<typeof UnbindThreadMaterialRequestSchema>;
/** Response payload after unbinding one Material from a Thread. */
export type UnbindThreadMaterialResponse = z.infer<typeof UnbindThreadMaterialResponseSchema>;
/** Request payload for excluding one bound Material from worker context. */
export type ExcludeThreadMaterialRequest = z.infer<typeof ExcludeThreadMaterialRequestSchema>;
/** Response payload after excluding one bound Material from worker context. */
export type ExcludeThreadMaterialResponse = z.infer<typeof ExcludeThreadMaterialResponseSchema>;
/** Request payload for restoring one bound Material to worker context. */
export type RestoreThreadMaterialRequest = z.infer<typeof RestoreThreadMaterialRequestSchema>;
/** Response payload after restoring one bound Material to worker context. */
export type RestoreThreadMaterialResponse = z.infer<typeof RestoreThreadMaterialResponseSchema>;
