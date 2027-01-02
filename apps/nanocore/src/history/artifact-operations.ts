import { Readable } from 'node:stream';
import {
  type ARTIFACT_OPERATION_DEFINITIONS,
  INLINE_ARTIFACT_MAX_BYTES,
} from '@openkit/app-api-schemas';
import {
  contentFacts,
  fileRefusal,
  openArtifactContent,
  withUploadedFile,
} from '../files/artifacts.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { projectArtifactVersion } from './artifact-authority.js';
import { readArtifactFolder } from './artifact-folders.js';
import type { createReviewFollowUp } from './artifact-review-follow-up.js';
import { asksForMoreWork } from './artifact-review-storage-operations.js';
import {
  decideArtifactReview,
  listArtifactReviews,
  selectReviewCandidate,
} from './artifact-reviews.js';
import { type WorkspaceHistoryScope, workspaceHistory } from './work-history.js';
import {
  commitArtifactVersion,
  importArtifact,
  introduceArtifact,
  listArtifacts,
  listArtifactVersions,
  readArtifact,
} from './workspace-artifacts.js';

type ArtifactFamily = Pick<
  FamilyImplementations<typeof ARTIFACT_OPERATION_DEFINITIONS>,
  | 'artifact.list'
  | 'artifact.read'
  | 'artifact.version-list'
  | 'artifact.version-read'
  | 'artifact.version-commit'
  | 'artifact.import-inline'
  | 'artifact.file-read'
  | 'artifact.introduce'
  | 'artifact.folder-read'
  | 'artifact.folder-extract'
  | 'artifact.review-list'
  | 'artifact.review.select'
  | 'artifact.review.decide'
>;

/** Reads and commands of Artifacts that are plain JSON. A large file goes through the routes. */
export function createArtifactOperations(
  dataRoot: string,
  fileAdmission: FileStorageAdmission,
  askForMoreWork: ReturnType<typeof createReviewFollowUp>
): ArtifactFamily {
  const scopeOf = (
    { workspaceId }: { readonly workspaceId: string },
    context: AdmittedOperationContext
  ): WorkspaceHistoryScope => ({
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  });
  return {
    'artifact.list': async (input, context) => ({
      items: await listArtifacts(scopeOf(input, context)),
    }),
    'artifact.read': async (input, context) =>
      (await readArtifact(scopeOf(input, context), input.artifactId)).artifact,
    'artifact.version-list': async (input, context) => ({
      items: await listArtifactVersions(scopeOf(input, context), input.artifactId),
    }),
    'artifact.version-read': async (input, context) => {
      const record = await readArtifact(
        scopeOf(input, context),
        input.artifactId,
        input.artifactVersion
      );
      return { artifact: record.artifact, version: projectArtifactVersion(record) };
    },
    'artifact.import-inline': async ({ workspaceId, contentBase64, ...file }, context) => {
      const { contentDigest, byteLength } = file;
      return await withUploadedFile(
        {
          dataRoot,
          workspaceId,
          admission: fileAdmission,
          source: Readable.from([Buffer.from(contentBase64, 'base64')]),
          byteLength,
          contentDigest,
          signal: context.signal,
        },
        async (payloadPath) => {
          // The file was written meanwhile, so the caller is checked again before it counts.
          await context.recheckAdmission?.();
          return await importArtifact(scopeOf({ workspaceId }, context), {
            ...file,
            actor: context.actorRef,
            authentication: context.authentication,
            payloadPath,
          });
        }
      ).catch((error: unknown) => {
        throw fileRefusal(error) ?? error;
      });
    },
    'artifact.file-read': async (input, context) => {
      const scope = scopeOf(input, context);
      const record = await readArtifact(scope, input.artifactId, input.artifactVersion);
      const facts = contentFacts(record.artifact);
      if (facts.byteLength > INLINE_ARTIFACT_MAX_BYTES)
        throw new OperationError(
          'file_too_large',
          'This file does not fit into an answer. Download it in the Web App or with artifact.download.',
          413
        );
      const parts: Buffer[] = [];
      for await (const part of await openArtifactContent(scope, record)) parts.push(part);
      return {
        version: projectArtifactVersion(record),
        ...facts,
        contentBase64: Buffer.concat(parts).toString('base64'),
      };
    },
    'artifact.version-commit': async ({ workspaceId, ...input }, context) => {
      const record = await commitArtifactVersion(scopeOf({ workspaceId }, context), {
        ...input,
        actor: context.actorRef,
        authentication: context.authentication,
      });
      return { artifact: record.artifact, version: projectArtifactVersion(record) };
    },
    'artifact.introduce': ({ workspaceId, ...input }, context) =>
      introduceArtifact(scopeOf({ workspaceId }, context), { ...input, actor: context.actorRef }),
    'artifact.folder-read': (input, context) => readArtifactFolder(scopeOf(input, context), input),
    'artifact.folder-extract': (input, context) =>
      readArtifactFolder(scopeOf(input, context), input, { admission: fileAdmission }),
    'artifact.review-list': async (input, context) => ({
      reviews: await listArtifactReviews(scopeOf(input, context), input.artifactId),
    }),
    'artifact.review.select': async ({ workspaceId, reason, ...input }, context) => ({
      review: await selectReviewCandidate(scopeOf({ workspaceId }, context), {
        ...input,
        reason: reason ?? null,
        actor: context.actorRef,
      }),
    }),
    'artifact.review.decide': async (input, context) => {
      const { workspaceId, feedback, rangeFeedback, ...version } = input;
      const scope = scopeOf({ workspaceId }, context);
      const request = {
        ...version,
        feedback: feedback ?? null,
        rangeFeedback: rangeFeedback ?? null,
        actor: context.actorRef,
      };
      if (asksForMoreWork(request.decision)) return await askForMoreWork(scope, request, context);
      return (await decideArtifactReview(scope, request)).response;
    },
  };
}
