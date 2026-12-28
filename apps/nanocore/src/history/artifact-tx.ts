import type { ActorRef, ArtifactVersionRecord, Item } from '@openkit/protocol';
import type { z } from 'zod';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import {
  type ArtifactReviewRecord,
  addReviewJudgement,
  createArtifactReview,
  listArtifactReviewRecords,
  readArtifactReview,
} from './artifact-review-storage-operations.js';
import {
  type ArtifactRequest,
  artifactReference,
  artifactRequestShape,
  configurationOutcomeArtifactId,
  createArtifact,
  type FirstArtifactVersion,
  isReviewBackingArtifact,
  mayReadArtifact,
  parseArtifactInput,
} from './artifact-storage-operations.js';
import {
  type ArtifactStore,
  artifactOriginThread,
  contentDigestOf,
  currentArtifactVersion,
  readArtifactVersion,
} from './artifact-version-records.js';

/*
 * Public in-transaction Artifact and Review entry owned by History (`A-PRT-80`–`A-PRT-83`,
 * `A-STO-10`, `A-STO-42`).
 *
 * Serves M7 (`files/`), M8 (`evaluation/`), `config/`, and `runtime/` inside their owning
 * Workspace SQLite transactions without importing private Artifact storage or version files.
 */

export type ArtifactRecord = ArtifactVersionRecord['artifact'];

export type { ArtifactRequest, ArtifactReviewRecord, ArtifactStore, FirstArtifactVersion };

/** Validates an in-transaction Artifact operation input against its closed schema. */
export function parseArtifactInputInTx<T>(schema: z.ZodType<T>, payload: unknown): T {
  return parseArtifactInput(schema, payload);
}

/** Shared Zod shape for Workspace Artifact request headers (`workspaceId`, `workspaceRoot`, `caller`). */
export function artifactRequestShapeInTx() {
  return artifactRequestShape;
}

/** Opens an `ArtifactStore` handle bound to the caller's SQLite transaction. */
export function openArtifactStoreInTx<T extends StorageReadTx>(
  tx: T,
  request: Pick<ArtifactRequest, 'workspaceId' | 'workspaceRoot'>
): ArtifactStore<T> {
  return { tx, workspaceId: request.workspaceId, workspaceRoot: request.workspaceRoot };
}

/** Reads the originating Thread id of an Artifact (`null` for imports, `undefined` if missing). */
export function readArtifactOriginThreadInTx(
  tx: StorageReadTx,
  artifactId: string
): string | null | undefined {
  return artifactOriginThread(tx, artifactId);
}

/** Reads the latest accepted version number of an Artifact, or null when absent. */
export function readCurrentArtifactVersionInTx(
  tx: StorageReadTx,
  artifactId: string
): number | null {
  return currentArtifactVersion(tx, artifactId);
}

/** Reads one accepted Artifact version (or the latest when `version` is null) inside `tx`. */
export function readArtifactVersionInTx(
  store: ArtifactStore,
  artifactId: string,
  version: number | null = null
): ArtifactVersionRecord | null {
  return readArtifactVersion(store, artifactId, version);
}

/** Computes the canonical `sha256:<hex>` content digest of exact Artifact bytes. */
export function artifactContentDigestInTx(content: string | Uint8Array): string {
  return contentDigestOf(content);
}

/** Checks whether the caller in `request` may read an Artifact under its originating Thread audience. */
export function mayReadArtifactInTx(
  tx: StorageReadTx,
  request: Pick<ArtifactRequest, 'workspaceId' | 'caller'>,
  artifactId: string
): boolean {
  return mayReadArtifact(tx, request, artifactId);
}

/** Whether an Artifact exists solely as the backing candidate of a Workspace review. */
export function isReviewBackingArtifactInTx(tx: StorageReadTx, artifactId: string): boolean {
  return isReviewBackingArtifact(tx, artifactId);
}

/** Derives the deterministic Item id for presenting an Artifact in a Turn. */
export function artifactReferenceItemIdInTx(artifactId: string, turnId: string): string {
  return artifactReferenceItemId(artifactId, turnId);
}

/** Derives the deterministic Artifact id for a configuration outcome. */
export function configurationOutcomeArtifactIdInTx(input: {
  readonly actor: ActorRef;
  readonly workspaceId: string;
  readonly requestId: string;
}): string {
  return configurationOutcomeArtifactId(input);
}

/** Builds the `artifact-reference` protocol Item linking an accepted Artifact version to a Turn. */
export function buildArtifactReferenceInTx(
  artifact: ArtifactRecord,
  place: Parameters<typeof artifactReference>[1]
): Item {
  return artifactReference(artifact, place) as Item;
}

/** Creates the first accepted version of an Artifact inside the caller's write transaction. */
export function createArtifactInTx(
  tx: StorageWriteTx,
  request: ArtifactRequest,
  input: FirstArtifactVersion,
  at: string
): ArtifactRecord {
  return createArtifact(tx, request, input, at);
}

/** Lists all Artifact review records in the Workspace inside the caller's read transaction. */
export function listArtifactReviewRecordsInTx(tx: StorageReadTx): ArtifactReviewRecord[] {
  return listArtifactReviewRecords(tx);
}

/** Reads the Review of one exact Artifact version inside the caller's read transaction. */
export function readArtifactReviewInTx(
  tx: StorageReadTx,
  artifactId: string,
  artifactVersion: number
): ArtifactReviewRecord | null {
  return readArtifactReview(tx, artifactId, artifactVersion);
}

/** Opens the Review of an accepted Artifact version inside the caller's write transaction. */
export function createArtifactReviewInTx(
  tx: StorageWriteTx,
  request: ArtifactRequest,
  input: Parameters<typeof createArtifactReview>[2]
): void {
  createArtifactReview(tx, request, input);
}

/** Appends one immutable human judgement to an Artifact review inside the caller's transaction. */
export function addReviewJudgementInTx(
  tx: StorageWriteTx,
  judgement: Parameters<typeof addReviewJudgement>[1]
): void {
  addReviewJudgement(tx, judgement);
}
