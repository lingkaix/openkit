import type { ArtifactVersion, ArtifactVersionRecord } from '@openkit/protocol';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceLiveDir } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { artifactStorageOperations } from './artifact-storage-operations.js';
import type {
  CommitArtifactVersionInput,
  ConfigurationOutcomeInput,
  ImportArtifactInput,
  IntroduceArtifactInput,
  OutputArtifactInput,
} from './artifacts.js';
import type { WorkspaceHistoryScope } from './work-history.js';

const { ops } = artifactStorageOperations;

type Scoped = 'workspaceId' | 'caller' | 'workspaceRoot' | 'contentRoot';

/** Opens the Workspace of a request and names what every Artifact operation needs. */
export async function connectArtifacts(scope: WorkspaceHistoryScope, access: 'read' | 'write') {
  const { workspaceId } = scope.owner;
  return {
    client: getCoreStorageClient(scope.dataRoot),
    target: await workspaceTarget(scope.dataRoot, workspaceId, { access, signal: scope.signal }),
    request: {
      workspaceId,
      caller: scope.caller,
      workspaceRoot: workspaceLiveDir(scope.dataRoot, workspaceId),
    },
    options: { signal: scope.signal },
  };
}

/** Lists the outputs and imported files that the caller may see, at their current versions. */
export async function listArtifacts(
  scope: WorkspaceHistoryScope
): Promise<ArtifactVersionRecord['artifact'][]> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.list, request, options);
}

/** Searches visible Artifacts off the main loop inside the storage worker. */
export async function searchArtifacts(
  scope: WorkspaceHistoryScope,
  query: string,
  limit = 50
): Promise<{
  readonly items: readonly {
    readonly id: string;
    readonly title: string;
    readonly threadId?: string | undefined;
  }[];
  readonly truncated: boolean;
}> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.search, { ...request, query, limit }, options);
}

/** Reads one version, or the current one. An Artifact that the caller may not see is not found. */
export async function readArtifact(
  scope: WorkspaceHistoryScope,
  artifactId: string,
  artifactVersion: number | null = null
): Promise<ArtifactVersionRecord> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.read, { ...request, artifactId, artifactVersion }, options);
}

/** Lists every version of one Artifact in order. */
export async function listArtifactVersions(
  scope: WorkspaceHistoryScope,
  artifactId: string
): Promise<ArtifactVersion[]> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(
    target,
    ops.versions,
    { ...request, artifactId, artifactVersion: null },
    options
  );
}

/** Tells whether the caller may see an Artifact. */
export async function mayReadArtifact(
  scope: WorkspaceHistoryScope,
  artifactId: string
): Promise<boolean> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(
    target,
    ops.mayRead,
    { ...request, artifactId, artifactVersion: null },
    options
  );
}

/** Accepts an uploaded file as a new Artifact. */
export async function importArtifact(
  scope: WorkspaceHistoryScope,
  input: Omit<ImportArtifactInput, Scoped>
): Promise<{ artifactId: string; artifactVersion: 1 }> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  return (await client.write(target, ops.import, { ...request, ...input }, options)).value;
}

/** Accepts the next version of an Artifact and presents it in an idle Thread. */
export async function commitArtifactVersion(
  scope: WorkspaceHistoryScope,
  input: Omit<CommitArtifactVersionInput, Scoped>
): Promise<ArtifactVersionRecord> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (await client.write(target, ops.commit, { ...request, contentRoot, ...input }, options))
    .value;
}

/** Stores what a running Assistant Turn produced and shows it in that Turn. Core only. */
export async function outputArtifact(
  scope: WorkspaceHistoryScope,
  input: Omit<OutputArtifactInput, Scoped>
): Promise<ArtifactVersionRecord['artifact']> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (await client.write(target, ops.output, { ...request, contentRoot, ...input }, options))
    .value;
}

/** Keeps the outcome of a confirmed configuration change, and shows it in the Thread that prepared it. */
export async function keepConfigurationOutcome(
  scope: WorkspaceHistoryScope,
  input: Omit<ConfigurationOutcomeInput, Scoped>
): Promise<{ artifactId: string; artifactVersion: 1 }> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (
    await client.write(
      target,
      ops.configurationOutcome,
      { ...request, contentRoot, ...input },
      options
    )
  ).value;
}

/** Presents an imported Artifact in an idle Thread. */
export async function introduceArtifact(
  scope: WorkspaceHistoryScope,
  input: Omit<IntroduceArtifactInput, Scoped>
) {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (await client.write(target, ops.introduce, { ...request, contentRoot, ...input }, options))
    .value;
}
