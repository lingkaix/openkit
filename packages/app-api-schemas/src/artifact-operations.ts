import {
  ArtifactIdSchema,
  GetArtifactResponseSchema,
  ListArtifactsResponseSchema,
  ThreadIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  SelectArtifactReviewCandidateRequestSchema,
  SubmitArtifactReviewDecisionRequestSchema,
  SubmitArtifactReviewDecisionResponseSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  ArtifactFolderSnapshotResponseSchema,
  CommitArtifactFileVersionRequestSchema,
  CommitArtifactVersionRequestSchema,
  CommitArtifactVersionResponseSchema,
  ImportInlineArtifactRequestSchema,
  ImportWorkspaceArtifactRequestSchema,
  ImportWorkspaceArtifactResponseSchema,
  IntroduceWorkspaceArtifactRequestSchema,
  IntroduceWorkspaceArtifactResponseSchema,
  ListArtifactReviewsResponseSchema,
  ListArtifactVersionsResponseSchema,
  ReadArtifactFileResponseSchema,
  ReadArtifactVersionResponseSchema,
  SelectArtifactReviewCandidateResponseSchema,
} from './material.js';
import type { OperationDefinition } from './operation-contract.js';

/** Credentials already used by the public Workspace, Thread and Turn families. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

const workspaceSelector = { workspaceId: WorkspaceIdSchema };
const threadSelector = { ...workspaceSelector, threadId: ThreadIdSchema };

/** Sole public contracts for Artifact inventory, immutable content, import, introduction and version-owned Review decisions. */
export const ARTIFACT_OPERATION_DEFINITIONS = {
  'artifact.version-list': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List retained immutable versions of one visible Artifact.',
    inputSchema: z.object({ ...workspaceSelector, artifactId: ArtifactIdSchema }).strict(),
    outputSchema: ListArtifactVersionsResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.version-read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the exact retained state and producing lineage of one Artifact version.',
    inputSchema: z
      .object({
        ...workspaceSelector,
        artifactId: ArtifactIdSchema,
        artifactVersion: z.number().int().positive(),
      })
      .strict(),
    outputSchema: ReadArtifactVersionResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.version-commit': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Commit one immutable inline Artifact version in an idle Thread.',
    inputSchema: CommitArtifactVersionRequestSchema.extend({
      ...threadSelector,
      artifactId: ArtifactIdSchema,
    }),
    outputSchema: CommitArtifactVersionResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'artifact.version-file-commit': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Commit one exact arbitrary-byte Artifact version in an idle Thread.',
    inputSchema: CommitArtifactFileVersionRequestSchema.extend({
      ...threadSelector,
      artifactId: ArtifactIdSchema,
    }),
    outputSchema: CommitArtifactVersionResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'artifact.list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List visible submitted outputs and directly imported files.',
    inputSchema: z.object(workspaceSelector).strict(),
    outputSchema: ListArtifactsResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Artifact descriptor and immutable origin.',
    inputSchema: z.object({ ...workspaceSelector, artifactId: ArtifactIdSchema }).strict(),
    outputSchema: GetArtifactResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.import': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    description: 'Import one immutable Workspace Artifact version.',
    inputSchema: ImportWorkspaceArtifactRequestSchema.safeExtend({ ...workspaceSelector }),
    outputSchema: ImportWorkspaceArtifactResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
    successStatus: 201,
  },
  'artifact.import-inline': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    description:
      'Import one small file as an immutable Workspace Artifact, with its bytes as base64 in the request.',
    inputSchema: ImportInlineArtifactRequestSchema.safeExtend({ ...workspaceSelector }),
    outputSchema: ImportWorkspaceArtifactResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
    successStatus: 201,
  },
  'artifact.file-read': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the exact bytes of one small immutable Artifact version as base64.',
    inputSchema: z.strictObject({
      ...workspaceSelector,
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
    }),
    outputSchema: ReadArtifactFileResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.download': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Download the exact original bytes of one immutable Artifact version.',
    inputSchema: z
      .object({
        ...workspaceSelector,
        artifactId: ArtifactIdSchema,
        artifactVersion: z.number().int().positive(),
      })
      .strict(),
    outputSchema: z.unknown(),
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.folder-read': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read a verified paged folder inventory.',
    inputSchema: z
      .object({
        ...workspaceSelector,
        artifactId: ArtifactIdSchema,
        artifactVersion: z.number().int().positive(),
        offset: z.number().int().min(0).max(100_000).default(0),
      })
      .strict(),
    outputSchema: ArtifactFolderSnapshotResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.folder-extract': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Explicitly extract a bounded ZIP folder snapshot; preserve the original.',
    inputSchema: z
      .object({
        ...workspaceSelector,
        artifactId: ArtifactIdSchema,
        artifactVersion: z.number().int().positive(),
        offset: z.number().int().min(0).max(100_000).default(0),
      })
      .strict(),
    outputSchema: ArtifactFolderSnapshotResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.introduce': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    description: 'Introduce one exact imported Artifact version into an idle Thread.',
    inputSchema: IntroduceWorkspaceArtifactRequestSchema.extend({
      ...threadSelector,
      artifactId: ArtifactIdSchema,
    }),
    outputSchema: IntroduceWorkspaceArtifactResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    successStatus: 201,
  },
  'artifact.review-list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List version-keyed Reviews for one visible Artifact.',
    inputSchema: z.object({ ...workspaceSelector, artifactId: ArtifactIdSchema }).strict(),
    outputSchema: ListArtifactReviewsResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.review.select': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Record an attributable choice of one exact available Artifact candidate.',
    inputSchema: SelectArtifactReviewCandidateRequestSchema.extend({
      ...workspaceSelector,
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
    }),
    outputSchema: SelectArtifactReviewCandidateResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'artifact.review.decide': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Decide one exact version-owned Artifact Review.',
    inputSchema: SubmitArtifactReviewDecisionRequestSchema.safeExtend({
      ...workspaceSelector,
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
    }),
    outputSchema: SubmitArtifactReviewDecisionResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;
