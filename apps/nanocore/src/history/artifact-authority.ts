import type { ArtifactVersion, ArtifactVersionRecord } from '@openkit/protocol';

/** Derives public metadata from the single retained snapshot and its producing facts. */
export function projectArtifactVersion(record: ArtifactVersionRecord): ArtifactVersion {
  const { artifact, version } = record;
  return {
    artifactId: artifact.id,
    workspaceId: artifact.workspaceId,
    artifactVersion: artifact.version,
    title: artifact.title,
    summary: artifact.summary,
    contentDigest: artifact.contentDigest,
    ...version,
    parentVersion: artifact.version === 1 ? null : artifact.version - 1,
    requestId: artifact.lastMutationRequestId,
    recordedAt: artifact.updatedAt,
  };
}
