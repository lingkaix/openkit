import { isAbsolute } from 'node:path';
import {
  type ActorRef,
  type ArtifactVersionRecord,
  type AuditEvent,
  deriveEntityId,
  type Item,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import {
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import { CONFIGURATION_OUTCOME, loadRefusal, ownerOf } from './artifact-review-records.js';
import {
  type ArtifactStore,
  acceptArtifactVersion,
  artifactOriginThread,
} from './artifact-version-records.js';
import { readThreadRow } from './history-records.js';

export {
  type ArtifactReviewRecord,
  addReviewJudgement,
  createArtifactReview,
  listArtifactReviewRecords,
  readArtifactReview,
} from './artifact-review-records.js';
export type {
  CommitArtifactVersionInput,
  ConfigurationOutcomeInput,
  ImportArtifactInput,
  IntroduceArtifactInput,
  OutputArtifactInput,
} from './artifact-storage-operations.js';

type Artifact = ArtifactVersionRecord['artifact'];

/** Which Workspace an Artifact operation addresses, for whom, and where its files are. */
export interface ArtifactRequest {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly workspaceRoot: string;
}

const directory = z.string().refine(isAbsolute);
/** Fields that every Artifact operation has. */
export const artifactRequestShape = {
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directory,
};

/** Reads the payload of an Artifact operation; one that does not match is an invalid request. */
export function parseArtifactInput<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : loadRefusal('invalid_request', 'artifact-input');
}

/** The Artifacts of the Workspace that a request addresses. */
export function artifactStore<T extends StorageReadTx>(
  tx: T,
  { workspaceId, workspaceRoot }: ArtifactRequest
): ArtifactStore<T> {
  return { tx, workspaceId, workspaceRoot };
}

/**
 * Tells whether the caller may see an Artifact. Everybody in the Workspace sees an imported file.
 * What a Turn produced has the audience of its Thread, wherever the Artifact is shown.
 */
export function mayReadArtifact(
  tx: StorageReadTx,
  request: Pick<ArtifactRequest, 'workspaceId' | 'caller'>,
  artifactId: string
): boolean {
  const threadId = artifactOriginThread(tx, artifactId);
  if (threadId === undefined) return false;
  if (threadId === null) return true;
  const row = readThreadRow(tx, ownerOf(request), threadId);
  return row !== null && row !== undefined && mayReadThreadRecord(row.thread, request.caller);
}

/** Tells whether an Artifact only carries the evidence of a Workspace Sync Review. */
export function isReviewBackingArtifact(tx: StorageReadTx, artifactId: string): boolean {
  return (
    tx.get('SELECT 1 FROM staged_workspace_reviews WHERE artifact_id = ? LIMIT 1', artifactId) !==
    undefined
  );
}

/**
 * Identity of the outcome of one confirmed configuration change. Its command name keeps it apart
 * from a file that the same person imports with the same request ID.
 */
export function configurationOutcomeArtifactId(input: {
  readonly actor: ActorRef;
  readonly workspaceId: string;
  readonly requestId: string;
}): string {
  const { actor, workspaceId, requestId } = input;
  return deriveEntityId('ar', [actor, workspaceId, CONFIGURATION_OUTCOME, requestId]);
}

/** The Item that shows one Artifact version in a Turn. */
export function artifactReference(
  artifact: Artifact,
  place: {
    readonly owner: ReturnType<typeof ownerOf>;
    readonly threadId: string;
    readonly turnId: string;
    readonly at: string;
  }
) {
  const { owner, threadId, turnId, at } = place;
  return {
    id: artifactReferenceItemId(artifact.id, turnId),
    owner,
    threadId,
    turnId,
    type: 'artifact-reference',
    status: 'completed',
    artifactId: artifact.id,
    artifactVersion: artifact.version,
    lastMutationRequestId: artifact.lastMutationRequestId,
    title: artifact.title,
    summary: artifact.summary,
    createdAt: at,
    completedAt: at,
  } satisfies Item;
}

/** What a first version is, before the rules that every Artifact has. */
export interface FirstArtifactVersion {
  readonly artifactId: string;
  readonly kind: Artifact['kind'];
  readonly title: string;
  readonly content: Artifact['content'];
  readonly contentDigest: string;
  readonly origin: Artifact['origin'];
  /** Who produced it. For a Turn's output this is the actor of that Turn. */
  readonly producer: ActorRef;
  readonly payloadPath?: string | undefined;
  /** What the producing request asked for, when a repeat of it has to be recognized. */
  readonly inputHash?: string | undefined;
  /** A private History command, never supplied by a generic Artifact operation. */
  readonly commandKey?: string;
  readonly authentication?: AuditEvent['authentication'];
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
  readonly capabilityCallId?: string | null | undefined;
}

/**
 * Accepts the first version of an Artifact in the caller's transaction.
 *
 * For the output of a Turn the caller puts the `artifact-reference` Item in the same transaction.
 */
export function createArtifact(
  tx: StorageWriteTx,
  request: ArtifactRequest,
  input: FirstArtifactVersion,
  at: string
): Artifact {
  const { origin } = input;
  const lineage =
    origin.kind === 'turn-output'
      ? { threadId: origin.threadId, turnId: origin.turnId }
      : { threadId: null, turnId: null };
  const artifact: Artifact = {
    id: input.artifactId,
    workspaceId: request.workspaceId,
    ...lineage,
    kind: input.kind,
    title: input.title,
    status: 'ready',
    summary: null,
    version: 1,
    content: input.content,
    contentDigest: input.contentDigest,
    lastMutationRequestId: origin.requestId,
    origin,
    createdAt: at,
    updatedAt: at,
  };
  acceptArtifactVersion(artifactStore(tx, request), {
    record: { artifact, version: { actor: input.producer, ...lineage } },
    commandKey: input.commandKey ?? `artifact:${artifact.id}:1:${origin.requestId}`,
    inputHash:
      input.inputHash ??
      sha256CanonicalJson({ artifactId: artifact.id, contentDigest: input.contentDigest }),
    referenceId: lineage.turnId ? artifactReferenceItemId(artifact.id, lineage.turnId) : null,
    payloadPath: input.payloadPath,
    authentication: input.authentication,
    agentId: input.agentId,
    launchId: input.launchId,
    capabilityCallId: input.capabilityCallId,
  });
  return artifact;
}
