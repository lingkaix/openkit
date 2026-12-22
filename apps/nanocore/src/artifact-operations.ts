import type { ARTIFACT_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { projectArtifactVersion } from './artifact-authority.js';
import { readArtifactFolder } from './artifact-folders.js';
import {
  commitArtifactVersion,
  introduceArtifact,
  listArtifacts,
  listArtifactVersions,
  readArtifact,
} from './artifacts.js';
import type { AdmittedOperationContext, FamilyImplementations } from './operation-contract.js';
import { type WorkspaceHistoryScope, workspaceHistory } from './runtime/work-history.js';
import type { FileStorageAdmission } from './storage/artifacts/file-admission.js';

type ArtifactFamily = Pick<
  FamilyImplementations<typeof ARTIFACT_OPERATION_DEFINITIONS>,
  | 'artifact.list'
  | 'artifact.read'
  | 'artifact.version-list'
  | 'artifact.version-read'
  | 'artifact.version-commit'
  | 'artifact.introduce'
  | 'artifact.folder-read'
  | 'artifact.folder-extract'
>;

/** Reads and commands of Artifacts that are plain JSON. Uploads and downloads are routes. */
export function createArtifactOperations(
  dataRoot: string,
  fileAdmission: FileStorageAdmission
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
    'artifact.version-commit': async ({ workspaceId, ...input }, context) => {
      const record = await commitArtifactVersion(scopeOf({ workspaceId }, context), {
        ...input,
        actor: context.actorRef,
      });
      return { artifact: record.artifact, version: projectArtifactVersion(record) };
    },
    'artifact.introduce': ({ workspaceId, ...input }, context) =>
      introduceArtifact(scopeOf({ workspaceId }, context), { ...input, actor: context.actorRef }),
    'artifact.folder-read': (input, context) => readArtifactFolder(scopeOf(input, context), input),
    'artifact.folder-extract': (input, context) =>
      readArtifactFolder(scopeOf(input, context), input, { admission: fileAdmission }),
  };
}
