import {
  ArtifactIdSchema,
  ArtifactInlineContentSchema,
  ArtifactMediaTypeSchema,
  ArtifactVersionRecordSchema,
  ArtifactVersionSchema,
  ItemIdSchema,
  MAX_ARTIFACT_FILE_BYTES,
  MaterialIdSchema,
  MaterialRevisionIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { ArtifactReviewViewSchema, JudgementRecordReaderSchema } from '@openkit/protocol/retained';
import { z } from 'zod';

/** Opaque non-empty identifier used by app-local Material contracts. */
const opaqueIdSchema = z.string().min(1);

/** Lowercase SHA-256 digest over exact canonical content bytes. */
const contentDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Caller-supplied idempotency key excluding reserved import lineage. */
const requestIdSchema = opaqueIdSchema.refine((value) => !value.startsWith('import-lineage:'), {
  message: 'requestId uses a reserved import-lineage prefix',
});

/** Retained immutable Artifact history in increasing version order. */
export const ListArtifactVersionsResponseSchema = z.object({
  items: z.array(ArtifactVersionSchema),
});

/** Exact historical Artifact state and the immutable lineage of that version. */
export const ReadArtifactVersionResponseSchema = ArtifactVersionRecordSchema.safeExtend({
  version: ArtifactVersionSchema,
}).superRefine(({ artifact, version }, context) => {
  if (
    artifact.id !== version.artifactId ||
    artifact.workspaceId !== version.workspaceId ||
    artifact.version !== version.artifactVersion ||
    artifact.title !== version.title ||
    artifact.summary !== version.summary ||
    artifact.contentDigest !== version.contentDigest
  ) {
    context.addIssue({
      code: 'custom',
      path: ['version'],
      message: 'Artifact version summary must match its exact Artifact snapshot.',
    });
  }
});

/** One manual inline revision, communicated by a new Core-local Turn in the selected idle Thread. */
export const CommitArtifactVersionRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedArtifactVersion: z.number().int().positive(),
    title: z.string().min(1),
    summary: z.string().nullable(),
    content: ArtifactInlineContentSchema.strict(),
  })
  .strict();

/** Metadata for one streamed arbitrary-byte revision of the same Artifact. */
export const CommitArtifactFileVersionRequestSchema = CommitArtifactVersionRequestSchema.omit({
  content: true,
}).extend({
  mediaType: ArtifactMediaTypeSchema,
  byteLength: z.number().int().min(0).max(MAX_ARTIFACT_FILE_BYTES),
  contentDigest: contentDigestSchema,
});

/** Exact version result shared by inline and streamed publication. */
export const CommitArtifactVersionResponseSchema = ReadArtifactVersionResponseSchema;

/** Public retained-version inventory. */
export type ListArtifactVersionsResponse = z.infer<typeof ListArtifactVersionsResponseSchema>;
/** Public exact-version read result. */
export type ReadArtifactVersionResponse = z.infer<typeof ReadArtifactVersionResponseSchema>;
/** Public inline version command. */
export type CommitArtifactVersionRequest = z.infer<typeof CommitArtifactVersionRequestSchema>;
/** Public streamed version metadata. */
export type CommitArtifactFileVersionRequest = z.infer<
  typeof CommitArtifactFileVersionRequestSchema
>;
/** Public exact committed version result. */
export type CommitArtifactVersionResponse = z.infer<typeof CommitArtifactVersionResponseSchema>;

/** Material kinds supported by the app-local Workspace authority. */
const materialKindSchema = z.enum(['markdown', 'text']);

/** Material sensitivity classes exposed by the App API. */
const materialSensitivitySchema = z.enum(['public', 'internal', 'restricted']);

/** Canonical media types derived from one Material kind. */
const materialMediaTypeSchema = z.enum(['text/markdown', 'text/plain']);

/** Closed public projection of one Workspace Material. */
export const WorkspaceMaterialViewSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    materialId: MaterialIdSchema,
    title: z.string().min(1),
    kind: materialKindSchema,
    currentRevisionId: MaterialRevisionIdSchema.nullable(),
    sensitivity: materialSensitivitySchema,
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict();

/** Closed public summary of one immutable Workspace Material revision. */
export const WorkspaceMaterialRevisionSummarySchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    materialId: MaterialIdSchema,
    revisionId: MaterialRevisionIdSchema,
    parentRevisionId: MaterialRevisionIdSchema.nullable(),
    mediaType: materialMediaTypeSchema,
    contentDigest: contentDigestSchema,
    authorId: opaqueIdSchema,
    createdAt: TimestampSchema,
  })
  .strict();

/** Closed public view of one immutable Workspace Material revision and its canonical content. */
export const WorkspaceMaterialRevisionViewSchema = WorkspaceMaterialRevisionSummarySchema.extend({
  content: z.string(),
  judgements: z.array(JudgementRecordReaderSchema).default([]),
}).strict();

/** Singular Material projection for one Thread. */
export const ThreadMaterialViewSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    resource: WorkspaceMaterialViewSchema,
    currentRevision: WorkspaceMaterialRevisionSummarySchema.nullable(),
    inclusionState: z.enum(['included', 'excluded']),
    latestQueuedRevisionId: MaterialRevisionIdSchema.nullable(),
    lastWorkerSeenRevisionId: MaterialRevisionIdSchema.nullable(),
    currentTurnRevisionId: MaterialRevisionIdSchema.nullable(),
  })
  .strict();

/** App API response listing Workspace Materials. */
export const ListWorkspaceMaterialsResponseSchema = z
  .object({ materials: z.array(WorkspaceMaterialViewSchema) })
  .strict();

/** App API response reading one Workspace Material. */
export const GetWorkspaceMaterialResponseSchema = z
  .object({ material: WorkspaceMaterialViewSchema })
  .strict();

/** App API response listing immutable revisions for one Workspace Material. */
export const ListWorkspaceMaterialRevisionsResponseSchema = z
  .object({ revisions: z.array(WorkspaceMaterialRevisionSummarySchema) })
  .strict();

/** App API response reading one exact Workspace Material revision. */
export const GetWorkspaceMaterialRevisionResponseSchema = z
  .object({ revision: WorkspaceMaterialRevisionViewSchema })
  .strict();

/** App API response reading the singular Material projection for one Thread. */
export const GetThreadMaterialResponseSchema = z
  .object({ material: ThreadMaterialViewSchema.nullable() })
  .strict();

/** App API response listing version-keyed Artifact Reviews. */
export const ListArtifactReviewsResponseSchema = z
  .object({ reviews: z.array(ArtifactReviewViewSchema) })
  .strict();

/** Request payload for importing one immutable Workspace Artifact version. */
export const ImportWorkspaceArtifactRequestSchema = z
  .object({
    requestId: requestIdSchema,
    title: z.string().min(1).max(1024),
    mediaType: ArtifactMediaTypeSchema,
    contentDigest: contentDigestSchema,
    byteLength: z.number().int().min(0).max(MAX_ARTIFACT_FILE_BYTES),
  })
  .strict();

/** Most bytes of a file that travels inside one JSON request or answer. */
export const INLINE_ARTIFACT_MAX_BYTES = 1_048_576;

/** Number of bytes of a canonical base64 text, or null for any other text. */
function canonicalBase64Length(text: string): number | null {
  try {
    const decoded = atob(text);
    return btoa(decoded) === text ? decoded.length : null;
  } catch {
    return null;
  }
}

/** Request payload for importing one small file whose bytes travel inside the request. */
export const ImportInlineArtifactRequestSchema = ImportWorkspaceArtifactRequestSchema.safeExtend({
  requestId: RequestIdSchema,
  byteLength: z.number().int().min(0).max(INLINE_ARTIFACT_MAX_BYTES),
  contentBase64: z.string().max(4 * Math.ceil(INLINE_ARTIFACT_MAX_BYTES / 3)),
}).superRefine(({ byteLength, contentBase64 }, context) => {
  const length = canonicalBase64Length(contentBase64);
  if (length === byteLength) return;
  context.addIssue({
    code: 'custom',
    path: ['contentBase64'],
    message:
      length === null
        ? 'The content must be canonical base64.'
        : 'The content does not have the named byte length.',
  });
});

/** Response payload with the exact bytes of one small immutable Artifact version. */
export const ReadArtifactFileResponseSchema = z.strictObject({
  version: ArtifactVersionSchema,
  mediaType: z.string().min(1),
  byteLength: z.number().int().min(0).max(INLINE_ARTIFACT_MAX_BYTES),
  contentBase64: z.string(),
});

/** Response payload after importing one immutable Workspace Artifact version. */
export const ImportWorkspaceArtifactResponseSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    artifactVersion: z.literal(1),
  })
  .strict();

/** Request payload for introducing one exact Artifact version into a Thread. */
export const IntroduceWorkspaceArtifactRequestSchema = z
  .object({
    requestId: requestIdSchema,
    expectedArtifactVersion: z.number().int().positive(),
  })
  .strict();

/** Response payload after introducing one exact Artifact version into a Thread. */
export const IntroduceWorkspaceArtifactResponseSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    artifactVersion: z.number().int().positive(),
    turnId: TurnIdSchema,
    itemId: ItemIdSchema,
  })
  .strict();

/** Response payload retaining all choice facts on the same version-owned Review. */
export const SelectArtifactReviewCandidateResponseSchema = z
  .object({ review: ArtifactReviewViewSchema })
  .strict();

/** Updated existing Review after an exact candidate choice. */
export type SelectArtifactReviewCandidateResponse = z.infer<
  typeof SelectArtifactReviewCandidateResponseSchema
>;

/** Closed public projection of one Workspace Material. */
export type WorkspaceMaterialView = z.infer<typeof WorkspaceMaterialViewSchema>;
/** Closed public summary of one immutable Workspace Material revision. */
export type WorkspaceMaterialRevisionSummary = z.infer<
  typeof WorkspaceMaterialRevisionSummarySchema
>;
/** Closed public view of one immutable Workspace Material revision. */
export type WorkspaceMaterialRevisionView = z.infer<typeof WorkspaceMaterialRevisionViewSchema>;
/** Singular Material projection for one Thread. */
export type ThreadMaterialView = z.infer<typeof ThreadMaterialViewSchema>;
/** App API response listing Workspace Materials. */
export type ListWorkspaceMaterialsResponse = z.infer<typeof ListWorkspaceMaterialsResponseSchema>;
/** App API response reading one Workspace Material. */
export type GetWorkspaceMaterialResponse = z.infer<typeof GetWorkspaceMaterialResponseSchema>;
/** App API response listing immutable revisions for one Workspace Material. */
export type ListWorkspaceMaterialRevisionsResponse = z.infer<
  typeof ListWorkspaceMaterialRevisionsResponseSchema
>;
/** App API response reading one exact Workspace Material revision. */
export type GetWorkspaceMaterialRevisionResponse = z.infer<
  typeof GetWorkspaceMaterialRevisionResponseSchema
>;
/** App API response reading the singular Material projection for one Thread. */
export type GetThreadMaterialResponse = z.infer<typeof GetThreadMaterialResponseSchema>;
/** App API response listing version-keyed Artifact Reviews. */
export type ListArtifactReviewsResponse = z.infer<typeof ListArtifactReviewsResponseSchema>;
/** Request payload for importing one immutable Workspace Artifact version. */
export type ImportWorkspaceArtifactRequest = z.infer<typeof ImportWorkspaceArtifactRequestSchema>;
/** Response payload after importing one immutable Workspace Artifact version. */
export type ImportWorkspaceArtifactResponse = z.infer<typeof ImportWorkspaceArtifactResponseSchema>;
/** Request payload for introducing one exact Artifact version into a Thread. */
export type IntroduceWorkspaceArtifactRequest = z.infer<
  typeof IntroduceWorkspaceArtifactRequestSchema
>;
/** Response payload after introducing one exact Artifact version into a Thread. */
export type IntroduceWorkspaceArtifactResponse = z.infer<
  typeof IntroduceWorkspaceArtifactResponseSchema
>;

/** One paged, validated file member of a disposable exact-source ZIP snapshot. */
export const ArtifactFolderEntrySchema = z
  .object({
    relativePath: z.string().min(1).max(4096),
    byteLength: z.number().int().nonnegative().max(4_000_000_000),
    contentDigest: contentDigestSchema,
  })
  .strict();

/** Truthful cache availability; the original Artifact remains its sole durable source. */
export const ArtifactFolderSnapshotResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ready'),
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
      originalDigest: contentDigestSchema,
      originalRetained: z.literal(true),
      processor: z.literal('openkit.zip.v1'),
      representationDigest: contentDigestSchema,
      expandedBytes: z.number().int().nonnegative().max(4_000_000_000),
      fileCount: z.number().int().nonnegative().max(100_000),
      directoryCount: z.number().int().nonnegative().max(131_072),
      entries: z.array(ArtifactFolderEntrySchema).max(100),
      nextOffset: z.number().int().nonnegative().nullable(),
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
      originalDigest: contentDigestSchema,
      originalRetained: z.literal(true),
      reason: z.enum(['not_extracted', 'extraction_failed']),
    })
    .strict(),
]);

/** Bounded source-bound folder projection used by API and Web consumers. */
export type ArtifactFolderSnapshotResponse = z.infer<typeof ArtifactFolderSnapshotResponseSchema>;
