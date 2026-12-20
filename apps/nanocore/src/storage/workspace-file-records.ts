import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTimelineMain } from 'node:timers/promises';
import { KnowledgeProposalPageIdSchema, KnowledgeSourceSchema } from '@openkit/protocol/retained';
import { artifactReferenceItemId } from '../lib/artifact-reference-id.js';
import { OperationError } from '../operation-error-core.js';
import { type PendingRequestRecord, readPendingRequest } from '../runtime/pending-requests.js';
import { readActiveThreadTurnSnapshot } from './control-store-product-records.js';
import { readSingleFileSnapshot } from './lifecycle-commit-p03.js';
import { reserveMainScopeReadAcquisition } from './main-read-handles.js';
import {
  type CurrentThreadItems,
  readCurrentThreadItemPositions,
  readLastTurnEventTime,
  readNavigationMessageItemIds,
  readPendingItemAssociations,
  readThreadNavigationPositions,
  readThreadTurnRanks,
} from './thread-dashboard-records.js';
import { assertSafeWorkspacePathSegment } from './workspace-path-segment.js';

export { assertSafeWorkspacePathSegment } from './workspace-path-segment.js';

import {
  assertCanonicalDirectory,
  assertCanonicalRegularFile,
  CanonicalPublicationError,
  createPrivateTreeSync,
  ensureCanonicalDirectory,
  listCanonicalDirectoryNames as listDirectoryNames,
  listCanonicalFileNames as listFileNames,
  measureCanonicalFile,
  publishCanonicalPath,
  readCanonicalFile,
  readCanonicalPathIdentity,
  readCanonicalTextFile,
  removePrivateTreeSync,
  removeUnkeptCanonicalDirectories as removeStaleDirectories,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
  throwCanonicalLinkError,
} from '@openkit/storage';

export {
  assertCanonicalDirectory,
  assertCanonicalRegularFile,
  ensureCanonicalDirectory,
  listCanonicalDirectoryNames as listDirectoryNames,
  measureCanonicalFile,
  measureCanonicalFileDescriptor,
  publishCanonicalPath,
  publishCanonicalPathAsync,
  readCanonicalFile,
  readCanonicalTextFile,
  syncCanonicalDirectory,
  syncCanonicalTree,
  syncCanonicalTreeAsync,
} from '@openkit/storage';

import {
  readWorkspaceNotebookSelection,
  type WorkspaceNotebookSelection,
} from '../knowledge/notebook-workspace-selection.js';
import { readControlKnowledgeProposal } from './control-store-knowledge-heads.js';
import { readImmutableContentBytes } from './immutable-content-read.js';
import {
  KnowledgeProposalRecordSchema,
  KnowledgeProposalReviewFileSchema,
  KnowledgeProposalReviewRecordSchema,
  knowledgeProposalId,
  retainedProposal,
  serializeKnowledgeProposalRecord,
} from './knowledge-proposal-codecs.js';

export { syncCanonicalDirectoryAsync } from '@openkit/storage';
export {
  ActorRefReaderSchema,
  KnowledgeProposalRecordSchema,
  KnowledgeProposalReviewFileSchema,
  KnowledgeProposalReviewRecordSchema,
  serializeKnowledgeProposalRecord,
} from './knowledge-proposal-codecs.js';

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { lstat as lstatAsync, readFile as readFileAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackageSnapshotRecord as AppApiAgentEnvironmentPackageSnapshotRecord } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  RetainedAgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import {
  type ArtifactSchema,
  type ArtifactVersionRecord,
  ArtifactVersionRecordSchema,
  compareCodeUnits,
  type ItemSchema,
  ItemTypeSchema,
  isRecoveryRewritableTurnStatus,
  isSealedTurnTerminal,
  KnowledgeNotebookPageSchema,
  LaunchIdSchema,
  PermissionDecisionIdSchema,
  PolicyDecisionV1Schema,
  type PolicyDocumentV1,
  readRetainedV1,
  responsibleUserIdForActor,
  type ServerTurnEventEnvelope,
  type SseEventEnvelopeSchema,
  ThreadIdSchema,
  ThreadSchema,
  TimestampSchema,
  TurnIdSchema,
  TurnSchema,
  type TurnSchema as TurnSchemaType,
  WorkerStorageTargetIdSchema,
  WorkspaceIdSchema,
  WorkspaceRecordSchema,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type CaptureCoverageBinding,
  CaptureCoverageBindingSchema,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import { z } from 'zod';
import { evaluateThreadVisibility } from '../auth/policy-port.js';
import { isScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import {
  parseOkfDocument,
  stringFrontmatterField,
  stringListFrontmatterField,
  validateOpenKitKnowledgeProfile,
} from '../knowledge/okf.js';
import { decodeSourcePointer, readSourcePointers } from '../knowledge/source-pointers.js';
import type {
  KnowledgeProposalRecord,
  KnowledgeProposalReviewRecord,
  KnowledgeSourceRecord,
} from '../lib/store.js';
import {
  publishWorkspaceArtifactVersion,
  readArtifactVersionRecord,
  stageArtifactVersionRecord,
} from './artifacts/artifact-version-records.js';
import { artifactFilePayloadPath } from './artifacts/file-records.js';
import { reserveCanonicalFileWrite, writeFileAtomic } from './canonical-write-capacity.js';
import { CONTROL_PRODUCT_LIMITS } from './control-product-limits.js';
import { ControlProductPreconditionError } from './control-product-writer.js';
import {
  type ControlProductContentMount,
  type ControlProductKind,
  type ControlProductOwner,
  type ControlProductSnapshot,
  type ControlStoreProductReadHandle,
  type ControlThreadTurnSnapshot,
  getWorkspaceProductReadHandle,
  openControlStoreProductReadHandle,
  readArtifactVersionCommits,
  readItemLineage,
  readThreadAdmissionHead,
  readThreadCatchUpPosition,
  readThreadItemPosition,
  readThreadTurnSnapshot,
  readThreadTurnWindow,
  readTurnItemHead,
  readTurnItemPositions,
  type ThreadItemPosition,
  type ThreadTurnWindow,
} from './control-store-product-records.js';
import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
import type { WorkspaceDb } from './db.js';
import {
  assertWorkspaceWorkOwner,
  ensureLayoutDirectories,
  ensureWorkspaceLayoutRoot,
  WorkOwnershipViolationError,
  workspaceDbPath,
  workspaceFileDbPath,
  workspaceGenerationPath,
  workspaceProductStatus,
} from './fs-layout.js';
import { isPendingPlanStageName, readImmutableProductJson } from './immutable-content.js';
import {
  closeWorkspaceProductReadHandles,
  hasActiveWorkspaceMainReadHandle,
} from './main-read-handles.js';
import { StoredServerEventV1Schema } from './retained-server-work-v1.js';
import {
  StoredArtifactSnapshotV1Schema,
  StoredEventPayloadV1Schema,
  StoredEventV1Schema,
  StoredThreadSnapshotV1Schema,
  StoredTurnSnapshotV1Schema,
  StoredWorkspaceSnapshotV1Schema,
} from './retained-work-events-v1.js';
import { StoredItemPayloadV1Schema } from './retained-work-items-v1.js';
import {
  StoredArtifactV1Schema,
  StoredTurnV1Schema,
  StoredWorkspaceV1Schema,
} from './retained-work-metadata-v1.js';
import { assertServerTurnEventLineage } from './server-turn-event-lineage.js';

type WorkspaceRecord = import('zod').infer<typeof WorkspaceRecordSchema>;
type KnowledgeNotebookPage = import('zod').infer<typeof KnowledgeNotebookPageSchema>;
type Thread = import('zod').infer<typeof ThreadSchema>;
type Turn = import('zod').infer<typeof TurnSchema>;
type Item = import('zod').infer<typeof ItemSchema>;
type Artifact = import('zod').infer<typeof ArtifactSchema>;
type SseEventEnvelope = import('zod').infer<typeof SseEventEnvelopeSchema>;

/** Admission-time resolved capture pair retained on native Turn metadata. */
export type { CaptureCoverageBinding };
/** Admission-time resolved capture pair retained on native Turn metadata. */
export { CaptureCoverageBindingSchema };

const CanonicalTimestampSchema = z.string().datetime();
/** Canonical history projects fixed retained v1 payloads without their native headers. */
const ItemReaderSchema = StoredItemPayloadV1Schema;
/** Retained Turn snapshots validate attribution and Item relationships independently of wire schemas. */
export const TurnReaderSchema = StoredTurnSnapshotV1Schema;
/** Body-bearing retained projections preserve immutable Artifact lineage. */
export const ArtifactReaderSchema = StoredArtifactSnapshotV1Schema;
/** Historical event meaning is independent of the live protocol version. */
const SseEventReaderSchema = StoredEventPayloadV1Schema;
/** System metadata excludes the editable name and derived counts. */
export const WorkspaceSystemRecordSchema = StoredWorkspaceV1Schema.omit({ schemaVersion: true });
export const KnowledgeSourceRecordSchema = KnowledgeSourceSchema.extend({
  capturedAt: CanonicalTimestampSchema,
  createdAt: CanonicalTimestampSchema,
  updatedAt: CanonicalTimestampSchema,
}).strip();
/** Original attachment provenance; an absent generation remains unknown and grants no authority. */
export const LaunchRetainedStorageSchema = z
  .object({
    storageRef: WorkerStorageTargetIdSchema,
    workSlotRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    attachmentGeneration: z.number().int().positive().optional(),
  })
  .strip();

/** Maximum canonical replay window retained in memory after reload. */
export const TURN_STREAM_EVENT_WINDOW_SIZE = 100;

/**
 * Lists unresolved user-input request Item ids from the latest canonical revisions.
 *
 * @param itemRevisions Full append-order Item revision history.
 * @returns Sorted request Item ids without a completed response in the same Turn lineage.
 */
export function listUnresolvedUserInputRequestItemIds(itemRevisions: readonly Item[]): string[] {
  const currentItems = new Map<string, Item>();

  for (const item of itemRevisions) {
    currentItems.set(item.id, item);
  }

  const completedResponses = new Set(
    [...currentItems.values()]
      .filter(
        (item): item is Extract<Item, { type: 'user-input-response' }> =>
          item.type === 'user-input-response' && item.status === 'completed'
      )
      .map((item) =>
        JSON.stringify([
          workspaceIdForOwner(item.owner),
          item.threadId,
          item.turnId,
          item.userInputRequestId,
          item.actor.id,
        ])
      )
  );

  return [...currentItems.values()]
    .filter(
      (item): item is Extract<Item, { type: 'user-input-request' }> =>
        item.type === 'user-input-request' &&
        !completedResponses.has(
          JSON.stringify([
            workspaceIdForOwner(item.owner),
            item.threadId,
            item.turnId,
            item.userInputRequestId,
            item.responsibleUserId,
          ])
        )
    )
    .map((item) => item.id)
    .sort();
}

/**
 * Rejects a valid revision that rewrites immutable human attribution.
 *
 * @param previousRecord Previous canonical Item revision.
 * @param nextRecord Proposed later revision for the same Item.
 * @throws Error when owner, actor, responsible user, or command causation changes.
 */
export function assertImmutableItemAttribution(previousRecord: Item, nextRecord: Item): void {
  const previous = ItemReaderSchema.parse(previousRecord);
  const next = ItemReaderSchema.parse(nextRecord);
  const actorChanged =
    ((previous.type === 'user-message' && next.type === 'user-message') ||
      (previous.type === 'approval-decision' && next.type === 'approval-decision') ||
      (previous.type === 'user-input-response' && next.type === 'user-input-response')) &&
    JSON.stringify(previous.actor) !== JSON.stringify(next.actor);
  const responsibleUserChanged =
    previous.type === 'user-input-request' &&
    next.type === 'user-input-request' &&
    previous.responsibleUserId !== next.responsibleUserId;
  const causationChanged =
    ((previous.type === 'approval-decision' && next.type === 'approval-decision') ||
      (previous.type === 'user-input-response' && next.type === 'user-input-response')) &&
    previous.causationId !== next.causationId;

  const ownerChanged =
    previous.owner.kind !== next.owner.kind ||
    (previous.owner.kind === 'workspace' &&
      next.owner.kind === 'workspace' &&
      previous.owner.workspaceId !== next.owner.workspaceId);
  if (
    ownerChanged ||
    actorChanged ||
    responsibleUserChanged ||
    causationChanged ||
    previous.ingress !== next.ingress
  ) {
    throw new Error(`Item attribution cannot change: ${next.id}.`);
  }
}

/**
 * Parses and validates the canonical record graph shared by persistence and portability.
 *
 * @param input Raw workspace history and optional app-local record families.
 * @returns Parsed records with verified ownership, identity, revision, and event lineage.
 * @throws Error when records collide, disagree, or reference missing workspace state.
 */
export function parseCanonicalWorkspaceHistory(input: {
  workspace: unknown;
  threads: readonly unknown[];
  turns: readonly unknown[];
  itemRevisions: readonly unknown[];
  artifacts: readonly unknown[];
  knowledgeProposals?: readonly unknown[] | undefined;
  knowledgeProposalReviews?: readonly unknown[] | undefined;
  knowledgeSources?: readonly unknown[] | undefined;
  turnEvents: readonly (readonly [string, readonly unknown[]])[];
}): {
  workspace: WorkspaceRecord;
  threads: Thread[];
  turns: Turn[];
  itemRevisions: Item[];
  artifacts: Artifact[];
  knowledgeProposals: KnowledgeProposalRecord[];
  knowledgeProposalReviews: KnowledgeProposalReviewRecord[];
  knowledgeSources: KnowledgeSourceRecord[];
  turnEvents: Array<[string, SseEventEnvelope[]]>;
} {
  const workspace = StoredWorkspaceSnapshotV1Schema.parse(input.workspace);
  const retained = <T>(record: unknown, known: T): T =>
    preserveDescriptiveRecord(record, known, known) as T;
  const threads = input.threads.map((record) =>
    retained(record, StoredThreadSnapshotV1Schema.parse(record))
  );
  const turns = input.turns.map((record) => retained(record, TurnReaderSchema.parse(record)));
  const itemRevisions = input.itemRevisions.map((record) =>
    retained(record, ItemReaderSchema.parse(record))
  );
  const artifacts = input.artifacts.map((record) => ArtifactReaderSchema.parse(record));
  const knowledgeProposals = (input.knowledgeProposals ?? []).map((record) =>
    parseRetainedKnowledgeProposal(record)
  );
  const knowledgeProposalReviews = (input.knowledgeProposalReviews ?? []).map((record) =>
    KnowledgeProposalReviewRecordSchema.parse(record)
  );
  const knowledgeSources = (input.knowledgeSources ?? []).map((record) =>
    KnowledgeSourceRecordSchema.parse(record)
  );
  const turnEvents = input.turnEvents.map(
    ([turnId, events]) =>
      [turnId, events.map((event) => retained(event, SseEventReaderSchema.parse(event)))] as [
        string,
        SseEventEnvelope[],
      ]
  );
  const threadIds = new Set<string>();
  const turnIds = new Set<string>();
  const artifactIds = new Set<string>();
  const proposalIds = new Set<string>();
  const proposalReviewIds = new Set<string>();
  const sourceIds = new Set<string>();
  const threadsById = new Map<string, Thread>();
  const turnsById = new Map<string, Turn>();
  const artifactsById = new Map<string, Artifact>();
  const proposalsById = new Map<string, KnowledgeProposalRecord>();
  const proposalReviewsById = new Map<string, KnowledgeProposalReviewRecord[]>();
  const itemOrder: string[] = [];
  const latestItems = new Map<string, Item>();

  for (const thread of threads) {
    claimGlobalId(threadIds, thread.id, 'thread');
    if (workspaceIdForOwner(thread.owner) !== workspace.id) {
      throw new Error(`Thread ${thread.id} has invalid lineage.`);
    }
    threadsById.set(thread.id, thread);
  }
  for (const turn of turns) {
    claimGlobalId(turnIds, turn.id, 'turn');
    const thread = threadsById.get(turn.threadId);
    if (
      !thread ||
      workspaceIdForOwner(turn.owner) !== workspace.id ||
      workspaceIdForOwner(thread.owner) !== workspace.id
    ) {
      throw new Error(`Turn ${turn.id} has invalid lineage.`);
    }
    turnsById.set(turn.id, turn);
  }
  for (const item of itemRevisions) {
    const turn = turnsById.get(item.turnId);
    const previous = latestItems.get(item.id);
    if (
      !turn ||
      workspaceIdForOwner(item.owner) !== workspace.id ||
      item.threadId !== turn.threadId ||
      (previous &&
        (workspaceIdForOwner(previous.owner) !== workspaceIdForOwner(item.owner) ||
          previous.threadId !== item.threadId ||
          previous.turnId !== item.turnId ||
          previous.type !== item.type ||
          previous.createdAt !== item.createdAt))
    ) {
      throw new Error(`Item revision ${item.id} has invalid lineage.`);
    }
    if (previous) {
      assertImmutableItemAttribution(previous, item);
    }
    if (!previous) {
      itemOrder.push(item.id);
    }
    latestItems.set(item.id, item);
  }
  for (const turn of turns) {
    const expectedItems = itemOrder
      .map((itemId) => latestItems.get(itemId) as Item)
      .filter((item) => item.turnId === turn.id);
    if (
      new Set(turn.items.map((item) => item.id)).size !== turn.items.length ||
      turn.items.length !== expectedItems.length ||
      turn.items.some(
        (item, index) => JSON.stringify(item) !== JSON.stringify(expectedItems[index])
      )
    ) {
      throw new Error('Turn items must equal the latest canonical item revisions.');
    }
  }
  const artifactReferences = new Map<
    string,
    Array<Extract<Item, { type: 'artifact-reference' }>>
  >();
  const artifactReferenceTurns = new Set<string>();
  for (const item of latestItems.values()) {
    if (item.type !== 'artifact-reference') {
      continue;
    }
    const turnKey = JSON.stringify([item.artifactId, item.turnId]);
    if (artifactReferenceTurns.has(turnKey)) {
      throw new Error(
        `Artifact ${item.artifactId} has duplicate artifact-reference Items for Turn ${item.turnId}.`
      );
    }
    artifactReferenceTurns.add(turnKey);
    artifactReferences.set(item.artifactId, [
      ...(artifactReferences.get(item.artifactId) ?? []),
      item,
    ]);
  }
  for (const artifact of artifacts) {
    claimGlobalId(artifactIds, artifact.id, 'artifact');
    const thread = artifact.threadId ? threadsById.get(artifact.threadId) : null;
    const turn = artifact.turnId ? turnsById.get(artifact.turnId) : null;
    const references = artifactReferences.get(artifact.id) ?? [];
    const liveReferences = references.filter((reference) => reference.status !== 'declined');
    const completedReferences = liveReferences.filter(
      (reference) => reference.status === 'completed'
    );
    const producingReferences = completedReferences.filter(
      (reference) =>
        artifact.origin.kind === 'turn-output' &&
        reference.turnId === artifact.origin.turnId &&
        reference.artifactVersion === 1 &&
        reference.lastMutationRequestId === artifact.origin.requestId
    );
    const currentReferences = completedReferences.filter(
      (reference) =>
        reference.artifactVersion === artifact.version &&
        reference.lastMutationRequestId === artifact.lastMutationRequestId &&
        reference.title === artifact.title &&
        reference.summary === artifact.summary
    );
    const requiresCurrentReference = artifact.origin.kind === 'turn-output' || artifact.version > 1;
    // File identity is verified against its version-owned payload when loaded or
    // transferred; this record-only validator has no source filesystem authority.
    const contentDigest =
      artifact.content.format === 'file'
        ? artifact.contentDigest
        : `sha256:${createHash('sha256').update(artifact.content.body, 'utf8').digest('hex')}`;
    if (
      artifact.workspaceId !== workspace.id ||
      artifact.contentDigest !== contentDigest ||
      (artifact.threadId === null) !== (artifact.turnId === null) ||
      (artifact.threadId !== null && !thread) ||
      (artifact.turnId !== null &&
        (!turn ||
          artifact.threadId !== turn.threadId ||
          artifact.workspaceId !== workspaceIdForOwner(turn.owner))) ||
      (artifact.origin.kind === 'turn-output' && producingReferences.length !== 1) ||
      currentReferences.length > 1 ||
      (requiresCurrentReference && currentReferences.length !== 1)
    ) {
      throw new Error(`Artifact ${artifact.id} has invalid artifact-reference lineage.`);
    }
    artifactsById.set(artifact.id, artifact);
  }
  for (const references of artifactReferences.values()) {
    for (const reference of references) {
      if (reference.status === 'declined') {
        continue;
      }
      const artifact = artifactsById.get(reference.artifactId);
      const turn = turnsById.get(reference.turnId);
      if (reference.id !== artifactReferenceItemId(reference.artifactId, reference.turnId)) {
        throw new Error(
          `Artifact reference ${reference.id} does not use its deterministic identity.`
        );
      }
      if (
        !artifact ||
        workspaceIdForOwner(reference.owner) !== artifact.workspaceId ||
        !turn ||
        workspaceIdForOwner(turn.owner) !== artifact.workspaceId ||
        reference.threadId !== turn.threadId ||
        reference.artifactVersion > artifact.version
      ) {
        throw new Error(`Artifact reference ${reference.id} has invalid lineage.`);
      }
    }
  }
  for (const proposal of knowledgeProposals) {
    claimGlobalId(proposalIds, proposal.id, 'knowledge proposal');
    if (proposal.workspaceId !== workspace.id) {
      throw new Error(`Knowledge proposal ${proposal.id} has invalid lineage.`);
    }
    proposalsById.set(proposal.id, proposal);
  }
  for (const review of knowledgeProposalReviews) {
    claimGlobalId(proposalReviewIds, review.reviewId, 'knowledge proposal review');
    const proposal = proposalsById.get(review.proposalId);
    if (!proposal || !knowledgeProposalReviewMatches(proposal, review)) {
      throw new Error(`Knowledge proposal review ${review.reviewId} has invalid lineage.`);
    }
    proposalReviewsById.set(review.proposalId, [
      ...(proposalReviewsById.get(review.proposalId) ?? []),
      review,
    ]);
  }
  for (const [proposalId, decisions] of proposalReviewsById) {
    KnowledgeProposalReviewFileSchema.parse({
      proposalId,
      ownerScope: { kind: 'workspace', workspaceId: workspace.id },
      decisions,
    });
  }
  for (const source of knowledgeSources) {
    claimGlobalId(sourceIds, source.id, 'knowledge source');
    const thread = source.originatingThreadId ? threadsById.get(source.originatingThreadId) : null;
    const turn = source.originatingTurnId ? turnsById.get(source.originatingTurnId) : null;
    if (
      source.workspaceId !== workspace.id ||
      (source.originatingThreadId !== null && !thread) ||
      (source.originatingTurnId !== null && (!turn || turn.threadId !== source.originatingThreadId))
    ) {
      throw new Error(`Knowledge source ${source.id} has invalid lineage.`);
    }
  }
  const eventTurnIds = new Set<string>();
  for (const [turnId, events] of turnEvents) {
    const turn = turnsById.get(turnId);
    if (!turn || eventTurnIds.has(turnId)) {
      throw new Error(`Turn events reference missing or duplicate canonical turn: ${turnId}`);
    }
    eventTurnIds.add(turnId);
    const turnItemIds = new Set(turn.items.map((item) => item.id));
    for (const [index, event] of events.entries()) {
      if (
        event.sequence !== index + 1 ||
        event.workspaceId !== workspace.id ||
        event.threadId !== turn.threadId ||
        event.turnId !== turn.id
      ) {
        throw new Error(`Turn event ${event.event} has invalid lineage for ${turnId}.`);
      }
      assertTurnEventPayloadLineage(event, workspace.id, turn.threadId, turn.id, turnItemIds);
      if (
        ((event.data.type === 'artifact-created' || event.data.type === 'artifact-updated') &&
          !artifactsById.has(event.data.artifact.id)) ||
        (event.data.type === 'item-delta' &&
          event.data.deltaKind === 'artifact-updated' &&
          !artifactsById.has(event.data.artifactId))
      ) {
        throw new Error(`Turn event ${event.event} references missing canonical state.`);
      }
    }
  }

  return {
    workspace,
    threads,
    turns,
    itemRevisions,
    artifacts,
    knowledgeProposals,
    knowledgeProposalReviews,
    knowledgeSources,
    turnEvents,
  };
}

/**
 * Reads exact canonical Knowledge Page bytes from one published immutable notebook revision.
 *
 * @param workspaceRoot Published workspace root.
 * @param knowledgePageId Slash-separated Knowledge Page id.
 * @param notebookRevision Exact published revision, or the revision pinned at this read.
 * @returns Exact UTF-8 page bytes, or null when the page is absent.
 */
export function readWorkspaceKnowledgePage(
  selection: WorkspaceNotebookSelection,
  knowledgePageId: string,
  notebookRevision?: string
): string | null {
  const notebook = selection.notebook;
  const pinned = notebookRevision ?? selection.head.notebookCommit;
  if (notebookRevision !== undefined) notebook.history({ revision: pinned, limit: 1 });
  const path = `${knowledgePageId}.md`;
  if (!Object.hasOwn(notebook.inspectRevision(pinned).entries, path)) return null;
  return notebook.readRevision(pinned, [path]).files[path] ?? null;
}

/** Complete Workspace history projection joining native products and independently file-owned resources. */
export interface WorkspaceFileRecords {
  /** Workspace metadata. */
  readonly workspace: WorkspaceRecord;
  /** Exact canonical Notebook pages from the published Git revision. */
  readonly knowledge: readonly KnowledgeNotebookPage[];
  /** Workspace threads. */
  readonly threads: readonly Thread[];
  /** Workspace turns with reconstructed current items. */
  readonly turns: readonly Turn[];
  /** Full append-order item revision history. */
  readonly itemRevisions: readonly Item[];
  /** Workspace artifacts with reconstructed content bodies. */
  readonly artifacts: readonly Artifact[];
  /** Knowledge proposals. */
  readonly knowledgeProposals: readonly KnowledgeProposalRecord[];
  /** Knowledge proposal review decisions. */
  readonly knowledgeProposalReviews: readonly KnowledgeProposalReviewRecord[];
  /** Knowledge source registry records. */
  readonly knowledgeSources: readonly KnowledgeSourceRecord[];
  /** Retained turn event windows keyed by turn id. */
  readonly streamEvents: readonly (readonly [string, readonly SseEventEnvelope[]])[];
  /** Admission-time capture pairs keyed by Turn id; omitted Turns were never recorded. */
  readonly turnCaptureCoverage?: ReadonlyMap<string, CaptureCoverageBinding>;
}

/** File-owned resources exclude all activated native product metadata and histories. */
type FileOwnedWorkspaceRecords = Pick<WorkspaceFileRecords, 'workspace' | 'artifacts'>;

/** One published Turn identity read without repairing canonical files. */
export interface PublishedTurnIdentity {
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceId: string;
}

/** Actual physical product and content binding; the locator never selects another owner. */
export interface NativeProductScope {
  readonly path: string;
  readonly owner: ControlProductOwner;
  readonly contentMount: ControlProductContentMount;
  /** Optional admitted connection, borrowed without opening or closing another handle. */
  readonly sqlite?: Database.Database;
}

/** Resolves only native owner selectors; metadata reads do not require a content grant or byte mount. */
export function nativeProductMetadataScope(
  dataRoot: string,
  owner: ControlProductOwner,
  workspaceRoot?: string
): Pick<NativeProductScope, 'path' | 'owner'> {
  const root =
    owner.kind === 'workspace'
      ? (workspaceRoot ?? join(dataRoot, 'workspaces', owner.workspaceId))
      : join(dataRoot, 'server');
  return {
    path:
      owner.kind === 'workspace'
        ? workspaceRoot === undefined
          ? workspaceDbPath(dataRoot, owner.workspaceId)
          : workspaceFileDbPath(workspaceRoot, owner.workspaceId)
        : join(root, 'db', 'core.sqlite'),
    owner,
  };
}

/** Exact source MOVE identity retained on one Workspace product row. */
export interface WorkspaceMoveMarker {
  readonly backupId: string;
  readonly manifestDigest: string;
}

/** Reads the original product bytes for a caller's retained lifecycle decision. */
export function readWorkspaceMoveRecord(sqlite: Database.Database, workspaceId: string) {
  const row = sqlite
    .prepare('SELECT revision, record_json FROM control_workspaces WHERE id=?')
    .get(workspaceId) as { revision: number; record_json: string } | undefined;
  if (!row) return undefined;
  const record = JSON.parse(row.record_json) as Record<string, unknown> & {
    movedOut?: WorkspaceMoveMarker;
  };
  return { revision: row.revision, movedOut: record.movedOut ?? undefined };
}

/** Updates only the MOVE marker on the original Workspace revision. */
export function writeWorkspaceMoveMarkerRevision(
  sqlite: Database.Database,
  workspaceId: string,
  expectedRevision: number,
  movedOut: WorkspaceMoveMarker | null
): void {
  if (!sqlite.inTransaction || sqlite.readonly) throw new ControlProductPreconditionError();
  const updated = sqlite
    .prepare(
      'UPDATE control_workspaces SET revision=revision+1,record_json=json_patch(record_json,?) WHERE id=? AND revision=?'
    )
    .run(JSON.stringify({ movedOut }), workspaceId, expectedRevision);
  if (updated.changes !== 1) throw new ControlProductPreconditionError();
}

/** Installs one Workspace product revision inside its original writer transaction. */
export function writeWorkspaceProductRevision(
  sqlite: Database.Database,
  workspaceId: string,
  expectedRevision: number,
  record: Record<string, unknown>
): void {
  if (!sqlite.inTransaction || sqlite.readonly || record.id !== workspaceId)
    throw new ControlProductPreconditionError();
  const recordJson = JSON.stringify(record);
  if (expectedRevision === 0) {
    sqlite
      .prepare(
        'INSERT INTO control_workspaces (id,schema_version,revision,record_json) VALUES (?,1,1,?)'
      )
      .run(workspaceId, recordJson);
    return;
  }
  const updated = sqlite
    .prepare(
      'UPDATE control_workspaces SET revision=revision+1,record_json=? WHERE id=? AND revision=?'
    )
    .run(recordJson, workspaceId, expectedRevision);
  if (updated.changes !== 1) throw new ControlProductPreconditionError();
}

/** Resolves the existing native retained-work byte binding; canonical product retention does not depend on capture enablement or Knowledge authority. */
export function nativeProductScope(
  dataRoot: string,
  owner: ControlProductOwner,
  workspaceRoot?: string,
  selectedWorkspaceGeneration?: number
): NativeProductScope {
  const root =
    owner.kind === 'workspace'
      ? (workspaceRoot ?? join(dataRoot, 'workspaces', owner.workspaceId))
      : join(dataRoot, 'server');
  return {
    path:
      owner.kind === 'workspace'
        ? selectedWorkspaceGeneration !== undefined
          ? workspaceGenerationPath(root, owner.workspaceId, selectedWorkspaceGeneration)
          : workspaceRoot === undefined
            ? workspaceDbPath(dataRoot, owner.workspaceId)
            : workspaceFileDbPath(workspaceRoot, owner.workspaceId)
        : join(root, 'db', 'core.sqlite'),
    owner,
    contentMount: {
      root: join(root, 'evidence', 'backend'),
      mount: 'backend-evidence',
      knowledgeBaseId: null,
    },
  };
}

/**
 * Revalidates an unchanged Workspace projection under its active recovery freeze without
 * reloading Thread, Turn, Item, or Artifact history on the Main thread.
 */
export function revalidateRecoveredWorkspaceProjection(
  projection: {
    readonly dataRoot: string | null;
    readonly workspaces: ReadonlyMap<string, Pick<WorkspaceRecord, 'id' | 'createdAt'>>;
    readonly workspaceResources: ReadonlyMap<string, unknown>;
    readonly unacknowledgedWorkspaces: ReadonlySet<string>;
    readonly installedWorkspaceDbPaths: ReadonlyMap<string, string>;
    readonly getClient: typeof getControlStoreWorkerClient;
  },
  workspaceId: string,
  freeze: Parameters<ReturnType<typeof getControlStoreWorkerClient>['ownsWorkspaceFreeze']>[2],
  expected: {
    readonly generation: number;
    readonly workspace: { readonly id: string; readonly createdAt: string };
  }
): void {
  WorkspaceIdSchema.parse(workspaceId);
  if (
    !projection.dataRoot ||
    !projection.getClient().ownsWorkspaceFreeze(projection.dataRoot, workspaceId, freeze)
  )
    throw new Error('Workspace recovery freeze is not current.');
  const installed = projection.workspaces.get(workspaceId);
  if (
    !installed ||
    !projection.workspaceResources.has(workspaceId) ||
    projection.unacknowledgedWorkspaces.has(workspaceId)
  )
    throw new Error('Workspace projection is unavailable.');
  const root = join(projection.dataRoot, 'workspaces', workspaceId);
  const expectedPath = workspaceGenerationPath(root, workspaceId, expected.generation);
  if (
    projection.installedWorkspaceDbPaths.get(workspaceId) !== expectedPath ||
    installed.id !== expected.workspace.id ||
    installed.createdAt !== expected.workspace.createdAt
  )
    throw new Error('Workspace projection does not match current generation.');
  closeWorkspaceProductReadHandles(root);
}

/** Verifies and synchronizes gen1 before the Core writer can select it. */
export async function verifyInitialWorkspaceGeneration(
  dataRoot: string,
  workspaceId: string,
  workspaceRoot: string
): Promise<void> {
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId }, workspaceRoot, 1);
  await syncCanonicalTreeAsync(workspaceRoot);
  if (!readNativeProduct(scope, 'workspace', workspaceId))
    throw new Error('First Workspace generation is unavailable.');
}

/** Materializes validated metadata in the borrowed connection or an owned short read snapshot. */
export function readNativeProduct(
  scope: Pick<NativeProductScope, 'path' | 'owner' | 'sqlite'>,
  kind: ControlProductKind,
  id: string,
  existingReader?: ControlStoreProductReadHandle
): ControlProductSnapshot | undefined {
  const borrowedShared =
    !existingReader &&
    !scope.sqlite &&
    scope.owner.kind === 'workspace' &&
    hasActiveWorkspaceMainReadHandle(scope.path);
  const reader =
    existingReader ??
    (borrowedShared
      ? getWorkspaceProductReadHandle(scope.path, scope.owner)
      : openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite));
  const sqlite = reader.sqlite;
  try {
    const execute = () => {
      const decoded = reader.getWithRawRecord(kind, id);
      if (!decoded) return undefined;
      const rawRecord = decoded.rawRecord;
      if (kind === 'turn') {
        // Collection state belongs only to the native observation owner.
        delete rawRecord.observationCounter;
        delete rawRecord.observationCutoff;
      }
      return {
        revision: decoded.revision,
        record: preserveDescriptiveRecord(rawRecord, decoded.record, decoded.record) as Record<
          string,
          unknown
        >,
      };
    };
    return kind === 'turn' && !sqlite.inTransaction ? sqlite.transaction(execute)() : execute();
  } finally {
    if (!existingReader && !borrowedShared) reader.close();
  }
}

/** Reads bounded metadata pages in the supplied snapshot, or owns and closes its read handle. */
export function listNativeProducts(
  scope: Pick<NativeProductScope, 'path' | 'owner' | 'sqlite'>,
  kind: ControlProductKind
): ControlProductSnapshot[] {
  const result: ControlProductSnapshot[] = [];
  for (const page of readNativeProductPages(scope, kind)) result.push(...page);
  return result;
}

/**
 * Materializes bounded metadata pages with their original descriptive fields and headers.
 * Each page transaction ends before yielding; cooperative callers must not hold an enclosing
 * transaction. Closing the generator releases its owned read handle, never a borrowed connection.
 */
export function* readNativeProductPages(
  scope: Pick<NativeProductScope, 'path' | 'owner' | 'sqlite'>,
  kind: ControlProductKind
): Generator<readonly ControlProductSnapshot[], void, void> {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  const sqlite = reader.sqlite;
  try {
    let after = '';
    for (;;) {
      const page = readSingleFileSnapshot(sqlite, () => {
        const known = reader.list(kind, after);
        const table = {
          workspace: 'control_workspaces',
          thread: 'control_threads',
          turn: 'control_turns',
        }[kind];
        const rows = sqlite
          .prepare(`SELECT id,record_json FROM ${table} WHERE id>? ORDER BY id LIMIT ?`)
          .all(after, CONTROL_PRODUCT_LIMITS.pageRows) as { id: string; record_json: string }[];
        const raw = new Map(rows.map((row) => [row.id, JSON.parse(row.record_json)]));
        return known.map((row) => ({
          revision: row.revision,
          record: preserveDescriptiveRecord(
            raw.get(row.record.id as string),
            row.record,
            row.record
          ) as Record<string, unknown>,
        }));
      });
      if (!page.length) return;
      after = page.at(-1)!.record.id as string;
      yield page;
    }
  } finally {
    reader.close();
  }
}

/** Reads bounded Thread metadata pages in durable admission order, releasing each read cut before yielding. */
export function* readNativeThreadTurnPages(
  scope: Pick<NativeProductScope, 'path' | 'owner' | 'sqlite'>,
  threadId: string,
  afterAdmissionOrder = 0
): Generator<readonly ControlThreadTurnSnapshot[], void, void> {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  try {
    for (;;) {
      const page = reader.sqlite.transaction(() =>
        reader.threadTurns(threadId, afterAdmissionOrder).map((known) => ({
          ...readNativeProduct(scope, 'turn', known.record.id as string, reader)!,
          admissionOrder: known.admissionOrder,
        }))
      )();
      if (!page.length) return;
      afterAdmissionOrder = page.at(-1)!.admissionOrder;
      yield page;
    }
  } finally {
    reader.close();
  }
}

/** Resolves only indexed Item source lineage; the caller must admit its Thread before reading bytes. */
export function readNativeItemLineage(scope: NativeProductScope, itemId: string) {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  try {
    return readItemLineage(reader.sqlite, scope.owner, itemId);
  } finally {
    reader.close();
  }
}

/** Verifies one exact current Item's immutable bytes only after its indexed Thread selector matches. */
export function readNativeThreadItem(
  scope: NativeProductScope,
  threadId: string,
  itemId: string,
  existingReader?: ControlStoreProductReadHandle
): Item | undefined {
  const reader =
    existingReader ?? openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  try {
    const entry = reader.threadItem(threadId, itemId);
    if (!entry) return undefined;
    const value = readImmutableProductJson(scope.contentMount, scope.owner, entry.content);
    const item = readRetainedV1(value, StoredItemPayloadV1Schema.parse);
    if (scope.owner.kind === 'workspace') assertWorkspaceWorkOwner(item, scope.owner.workspaceId);
    if (
      !isDeepStrictEqual(item.owner, scope.owner) ||
      item.id !== itemId ||
      item.threadId !== threadId ||
      item.turnId !== entry.turnId ||
      (value &&
        typeof value === 'object' &&
        'requiredFeatures' in value &&
        (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0))
    )
      throw new Error('Native Item content lineage is recovery_required.');
    const { schemaVersion: _header, ...raw } = value as Record<string, unknown>;
    return preserveDescriptiveRecord(raw, item, item) as Item;
  } finally {
    if (!existingReader) reader.close();
  }
}

/** Verifies one addressed historical Item revision without opening another read cut. */
function readTimelineRevision(
  scope: NativeProductScope,
  threadId: string,
  turnId: string,
  entry: { id: string; content: Parameters<typeof readImmutableProductJson>[2] }
): Item | null {
  // Digest history reads never load an unbounded command output or plan body.
  if (entry.content.byteLength > 65_536) return null;
  const value = readImmutableProductJson(scope.contentMount, scope.owner, entry.content);
  const item = readRetainedV1(value, StoredItemPayloadV1Schema.parse);
  if (scope.owner.kind === 'workspace') assertWorkspaceWorkOwner(item, scope.owner.workspaceId);
  if (
    !isDeepStrictEqual(item.owner, scope.owner) ||
    item.id !== entry.id ||
    item.threadId !== threadId ||
    item.turnId !== turnId ||
    (value &&
      typeof value === 'object' &&
      'requiredFeatures' in value &&
      (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0))
  )
    throw new Error('Native Item content lineage is recovery_required.');
  return item;
}

/** Returns kind counts from one Turn's original Item identities, without reading body content. */
export function readNativeTurnItemCounts(
  scope: NativeProductScope,
  threadId: string,
  turnId: string
) {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  try {
    return reader.turnItemCounts(threadId, turnId);
  } finally {
    reader.close();
  }
}

/** Bounded, version-checked observations; these values confer no execution authority. */
export interface TimelinePolicyEvidence {
  callId: string;
  providerRef: string | null;
  serviceRef: string | null;
  decisions: Array<{
    decision: {
      decisionId: string;
      ownerScope: string;
      workspaceId: string | null;
      action: string;
      result: string;
      contextSummary: Record<string, unknown> | null;
      resourceSummary: Record<string, unknown> | null;
      mediation: z.infer<typeof PolicyDecisionV1Schema> | undefined;
      approvalId: string | null;
      auditEventId: string;
    };
    audit: {
      workspaceId: string | null;
      threadId: string | null;
      turnId: string | null;
      itemId: string | null;
      capabilityCallId: string | null;
      permissionDecisionId: string | null;
    };
    pending: Array<{
      requestId: string;
      workspaceId: string;
      threadId: string;
      turnId: string;
      policyDecisionId: string | null;
      serverId: string | null;
      toolName: string | null;
      state: string;
      responsibleUserId: string;
      requestItem: Item | null;
    }>;
  }>;
}

/** Exact reciprocal MCP lineage, selected by call PK before bounded policy metadata reads. */
function readTimelinePolicyEvidence(
  scope: NativeProductScope,
  reader: ControlStoreProductReadHandle,
  threadId: string,
  item: Item
): TimelinePolicyEvidence | null {
  if (scope.owner.kind !== 'workspace' || item.type !== 'tool-call' || !item.causationId)
    return null;
  const workspaceId = scope.owner.workspaceId;
  const call = reader.sqlite
    .prepare(`SELECT schema_version,call_id,provider_ref,service_ref FROM capability_calls
    WHERE call_id=? AND workspace_id=? AND thread_id=? AND turn_id=? AND item_id=?
      AND family='mcp' AND capability_id='mcp.call-tool' AND operation='mcp.call-tool'`)
    .get(item.causationId, workspaceId, threadId, item.turnId, item.id) as
    | {
        schema_version: number;
        call_id: string;
        provider_ref: string | null;
        service_ref: string | null;
      }
    | undefined;
  if (!call) return null;
  readRetainedV1({ schemaVersion: call.schema_version }, () => undefined);
  const selected = reader.sqlite
    .prepare(`SELECT d.decision_id,
    coalesce(length(CAST(d.subject_summary_json AS BLOB)),0)+coalesce(length(CAST(d.resource_summary_json AS BLOB)),0)+
    coalesce(length(CAST(d.context_summary_json AS BLOB)),0)+coalesce(length(CAST(d.mediation_json AS BLOB)),0) AS bytes
    FROM audit_events a JOIN permission_decisions d ON d.audit_event_id=a.audit_event_id
    WHERE a.capability_call_id=? AND a.workspace_id=? AND a.thread_id=? AND a.turn_id=?
    AND d.workspace_id=? AND d.action='tool.use' LIMIT 17`)
    .all(call.call_id, workspaceId, threadId, item.turnId, workspaceId) as Array<{
    decision_id: string;
    bytes: number;
  }>;
  if (selected.length > 16 || selected.some((row) => row.bytes > 65_536)) return null;
  return {
    callId: call.call_id,
    providerRef: call.provider_ref,
    serviceRef: call.service_ref,
    decisions: selected.map(({ decision_id }) => {
      const row = reader.sqlite
        .prepare(`SELECT schema_version,decision_id,owner_scope,workspace_id,action,result,
        context_summary_json,resource_summary_json,mediation_json,approval_id,audit_event_id
        FROM permission_decisions WHERE decision_id=?`)
        .get(decision_id) as Record<string, unknown>;
      const decision = readRetainedV1({ schemaVersion: row.schema_version }, () => ({
        decisionId: PermissionDecisionIdSchema.parse(row.decision_id),
        ownerScope: z.string().parse(row.owner_scope),
        workspaceId: WorkspaceIdSchema.nullable().parse(row.workspace_id),
        action: z.string().parse(row.action),
        result: z.string().parse(row.result),
        contextSummary: z
          .record(z.string(), z.unknown())
          .nullable()
          .parse(JSON.parse(String(row.context_summary_json))),
        resourceSummary: z
          .record(z.string(), z.unknown())
          .nullable()
          .parse(JSON.parse(String(row.resource_summary_json))),
        mediation:
          row.mediation_json == null
            ? undefined
            : PolicyDecisionV1Schema.parse(JSON.parse(String(row.mediation_json))),
        approvalId: z.string().nullable().parse(row.approval_id),
        auditEventId: z.string().parse(row.audit_event_id),
      }));
      const audit = reader.sqlite
        .prepare(`SELECT schema_version,workspace_id,thread_id,turn_id,item_id,capability_call_id,permission_decision_id
        FROM audit_events WHERE audit_event_id=?`)
        .get(decision.auditEventId) as {
        schema_version: number;
        workspace_id: string | null;
        thread_id: string | null;
        turn_id: string | null;
        item_id: string | null;
        capability_call_id: string | null;
        permission_decision_id: string | null;
      };
      readRetainedV1({ schemaVersion: audit.schema_version }, () => undefined);
      const pending = reader.sqlite
        .prepare(`SELECT schema_version,request_id,workspace_id,thread_id,raising_turn_id,request_item_id,
        policy_decision_id,server_id,tool_name,state,responsible_user_id FROM pending_requests
        WHERE workspace_id=? AND thread_id=? AND raising_turn_id=? AND policy_decision_id=? AND kind='approval' LIMIT 2`)
        .all(workspaceId, threadId, item.turnId, decision.decisionId) as Array<{
        schema_version: number;
        request_id: string;
        workspace_id: string;
        thread_id: string;
        raising_turn_id: string;
        request_item_id: string;
        policy_decision_id: string | null;
        server_id: string | null;
        tool_name: string | null;
        state: string;
        responsible_user_id: string;
      }>;
      return {
        decision,
        audit: {
          workspaceId: audit.workspace_id,
          threadId: audit.thread_id,
          turnId: audit.turn_id,
          itemId: audit.item_id,
          capabilityCallId: audit.capability_call_id,
          permissionDecisionId: audit.permission_decision_id,
        },
        pending: pending.map((row) => {
          readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
          const entry = reader.threadItem(threadId, row.request_item_id);
          return {
            requestId: row.request_id,
            workspaceId: row.workspace_id,
            threadId: row.thread_id,
            turnId: row.raising_turn_id,
            policyDecisionId: row.policy_decision_id,
            serverId: row.server_id,
            toolName: row.tool_name,
            state: row.state,
            responsibleUserId: row.responsible_user_id,
            requestItem:
              entry && entry.turnId === item.turnId
                ? readTimelineRevision(scope, threadId, item.turnId, {
                    id: row.request_item_id,
                    content: entry.content,
                  })
                : null,
          };
        }),
      };
    }),
  };
}

/** Specialized read capabilities bound to one Thread and one SQLite snapshot. */
export interface ThreadTimelineSnapshot {
  readonly upperOrder: number;
  policyEvidence(item: Item): TimelinePolicyEvidence | null;
  planRevisions(turnId: string): Array<{ sequence: number; revision: number; item: Item | null }>;
  segmentCounts(
    turnId: string,
    after: number,
    before: number | null
  ): Partial<Record<Item['type'], number>>;
  activeTurn(): ControlThreadTurnSnapshot | undefined;
  turns(window: ThreadTurnWindow): ControlThreadTurnSnapshot[];
  turn(turnId: string): ControlThreadTurnSnapshot | undefined;
  position(itemId: string): ThreadItemPosition | undefined;
  positions(
    turnId: string,
    input: Parameters<typeof readTurnItemPositions>[3]
  ): ThreadItemPosition[];
  item(itemId: string): Item | undefined;
  /** Budgeted current Item read under the original immutable authority; oversize/missing is unknown. */
  itemWithinBytes(
    itemId: string,
    maximumBytes: number
  ): { item: Item; byteLength: number } | undefined;
  /** Verified carried creation fact; never opens the immutable Item body. */
  itemCreatedAt(itemId: string): string | undefined;
  itemHead(turnId: string): number;
  counts(turnId: string): Partial<Record<Item['type'], number>>;
  /** Current failed identities only; revisions and body sizes do not inflate or load this aggregate. */
  failures(turnId: string): Partial<Record<Item['type'], number>>;
  /** Indexed tail of all revisions, not only first-publication positions. */
  revisionHead(turnId: string): number;
  /** Bounded append positions include revisions, so a changed plan after B is not lost. */
  revisions(
    turnId: string,
    after: number,
    limit: number
  ): Array<{ sequence: number; revision: number; item: Item | null }>;
  /** An exact predecessor lookup is independent of the number of later revisions. */
  revision(turnId: string, itemId: string, revision: number): Item | null | undefined;
  catchUp(userId: string, receipts: readonly string[]): ThreadItemPosition | undefined;
  /** All current message identities only when the 64-candidate proof is exhaustive. */
  navigationMessageIds(): string[] | null;
  currentPositions(input: CurrentThreadItems): ThreadItemPosition[];
  turnRanks(turnId: string): ReturnType<typeof readThreadTurnRanks>;
  pendingAssociations(
    requestId: string,
    requestItemId: string
  ): ReturnType<typeof readPendingItemAssociations>;
  lastEventAt(turnId: string): string | null;
  /** Exact original Pending record from this existing native read cut; never a display projection. */
  pendingRequest(requestId: string): PendingRequestRecord | null;
}

/** Reads one navigation row's bounded metadata and indexed timestamp endpoints in a released cut. */
export function readNativeThreadNavigationFacts(scope: NativeProductScope, threadId: string) {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  try {
    return reader.sqlite.transaction(() => {
      const positions = readThreadNavigationPositions(reader.sqlite, threadId);
      const activeTurn = readActiveThreadTurnSnapshot(reader.sqlite, scope.owner, threadId);
      const latestTurn =
        activeTurn ??
        (positions.latestTurnId
          ? readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, positions.latestTurnId)
          : undefined);
      return {
        activeTurn: activeTurn ?? null,
        latestTurn: latestTurn ?? null,
        lastActivityAt: positions.lastActivityAt,
      };
    })();
  } finally {
    reader.close();
  }
}

/** Constructs only the existing bounded queries on the caller-owned read connection. */
function threadTimelineSnapshot(
  scope: NativeProductScope,
  threadId: string,
  reader: ReturnType<typeof openControlStoreProductReadHandle>
): ThreadTimelineSnapshot {
  return {
    upperOrder: readThreadAdmissionHead(reader.sqlite, threadId),
    policyEvidence: (item) => readTimelinePolicyEvidence(scope, reader, threadId, item),
    planRevisions: (turnId) => {
      if (!readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId)) return [];
      const rows = reader.sqlite
        .prepare(`SELECT sequence,revision FROM control_product_entries
            WHERE kind='item' AND turn_id=? AND json_extract(identity_json,'$.type')='plan'
            ORDER BY sequence DESC LIMIT 11`)
        .all(turnId) as Array<{ sequence: number; revision: number }>;
      return rows.reverse().map((row, index) => {
        if (rows.length > 10 && index === 0) return { ...row, item: null };
        const entry = reader.entries(turnId, 'item', row.sequence - 1, 1)[0]!;
        return {
          sequence: row.sequence,
          revision: row.revision,
          item: readTimelineRevision(scope, threadId, turnId, entry),
        };
      });
    },
    segmentCounts: (turnId, after, before) => {
      if (!readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId)) return {};
      const rows = reader.sqlite
        .prepare(`SELECT json_extract(identity_json,'$.type') AS type,count(*) AS count
            FROM control_product_entries WHERE kind='item' AND turn_id=? AND revision=1 AND sequence>?
            AND (? IS NULL OR sequence<?) GROUP BY json_extract(identity_json,'$.type')`)
        .all(turnId, after, before, before) as Array<{ type: Item['type']; count: number }>;
      return Object.fromEntries(rows.map((row) => [ItemTypeSchema.parse(row.type), row.count]));
    },
    activeTurn: () => readActiveThreadTurnSnapshot(reader.sqlite, scope.owner, threadId),
    itemCreatedAt: (itemId) => {
      const row = reader.sqlite
        .prepare(`SELECT json_extract(e.read_metadata_json,'$.createdAt') AS createdAt
            FROM control_product_entries e JOIN control_turns t ON t.id=e.turn_id
            WHERE e.kind='item' AND e.id=? AND e.revision=1 AND e.schema_version=1 AND t.thread_id=?`)
        .get(itemId, threadId) as { createdAt: unknown } | undefined;
      return typeof row?.createdAt === 'string' ? row.createdAt : undefined;
    },
    navigationMessageIds: () => readNavigationMessageItemIds(reader.sqlite, threadId),
    currentPositions: (input) => readCurrentThreadItemPositions(reader.sqlite, threadId, input),
    turnRanks: (turnId) => readThreadTurnRanks(reader.sqlite, threadId, turnId),
    pendingAssociations: (requestId, itemId) =>
      readPendingItemAssociations(reader.sqlite, requestId, itemId),
    lastEventAt: (turnId) => readLastTurnEventTime(reader.sqlite, turnId),
    pendingRequest: (requestId) => {
      const record = readPendingRequest(reader.sqlite, requestId);
      if (
        record &&
        (scope.owner.kind !== 'workspace' ||
          record.workspaceId !== scope.owner.workspaceId ||
          record.threadId !== threadId)
      )
        throw new TypeError('Pending source does not belong to this native read cut.');
      return record;
    },
    turns: (window) => readThreadTurnWindow(reader.sqlite, scope.owner, threadId, window),
    turn: (turnId) => readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId),
    position: (itemId) => readThreadItemPosition(reader.sqlite, threadId, itemId),
    positions: (turnId, input) => readTurnItemPositions(reader.sqlite, threadId, turnId, input),
    item: (itemId) => readNativeThreadItem(scope, threadId, itemId, reader),
    itemWithinBytes: (itemId, maximumBytes) => {
      if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > 65_536)
        throw new TypeError('Invalid bounded timeline Item allowance.');
      const row = reader.sqlite
        .prepare(`SELECT json_extract(e.content_json,'$.byteLength') AS bytes
            FROM control_product_entries e INDEXED BY control_product_current_idx JOIN control_turns t ON t.id=e.turn_id
            WHERE e.kind='item' AND e.is_current=1 AND e.schema_version=1 AND e.id=? AND t.thread_id=?`)
        .get(itemId, threadId) as { bytes: unknown } | undefined;
      if (
        typeof row?.bytes !== 'number' ||
        !Number.isSafeInteger(row.bytes) ||
        row.bytes < 0 ||
        row.bytes > maximumBytes
      )
        return undefined;
      const item = readNativeThreadItem(scope, threadId, itemId, reader);
      return item ? { item, byteLength: row.bytes } : undefined;
    },
    itemHead: (turnId) => readTurnItemHead(reader.sqlite, threadId, turnId),
    counts: (turnId) => reader.turnItemCounts(threadId, turnId) ?? {},
    failures: (turnId) => {
      if (!readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId)) return {};
      const rows = reader.sqlite
        .prepare(`SELECT json_extract(identity_json,'$.type') AS type,count(*) AS count
            FROM control_product_entries WHERE kind='item' AND is_current=1 AND turn_id=?
            AND json_extract(read_metadata_json,'$.failed')=1 GROUP BY json_extract(identity_json,'$.type')`)
        .all(turnId) as Array<{ type: Item['type']; count: number }>;
      return Object.fromEntries(rows.map((row) => [ItemTypeSchema.parse(row.type), row.count]));
    },
    revisionHead: (turnId) => {
      if (!readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId)) return 0;
      return (
        reader.sqlite
          .prepare(`SELECT coalesce(max(sequence),0) AS head
            FROM control_product_entries WHERE kind='item' AND turn_id=?`)
          .get(turnId) as { head: number }
      ).head;
    },
    revisions: (turnId, after, limit) => {
      const turn = readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId);
      if (!turn) return [];
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
        throw new TypeError('Invalid timeline revision window.');
      return reader.entries(turnId, 'item', after, limit).map((entry) => ({
        sequence: entry.sequence,
        revision: entry.revision,
        item: readTimelineRevision(scope, threadId, turnId, entry),
      }));
    },
    revision: (turnId, itemId, revision) => {
      if (!Number.isSafeInteger(revision) || revision < 1)
        throw new TypeError('Invalid timeline revision.');
      if (!readThreadTurnSnapshot(reader.sqlite, scope.owner, threadId, turnId)) return undefined;
      const row = reader.sqlite
        .prepare(`SELECT sequence FROM control_product_entries
            WHERE kind='item' AND id=? AND turn_id=? AND revision=?`)
        .get(itemId, turnId, revision) as { sequence: number } | undefined;
      if (!row) return undefined;
      const entry = reader.entries(turnId, 'item', row.sequence - 1, 1)[0];
      if (!entry || entry.id !== itemId || entry.revision !== revision)
        throw new Error('Native Item revision lineage is recovery_required.');
      return readTimelineRevision(scope, threadId, turnId, entry);
    },
    catchUp: (userId, receipts) =>
      readThreadCatchUpPosition(reader.sqlite, threadId, userId, receipts),
  };
}

/** Keeps every selected metadata row and immutable descriptor in one existing Workspace read cut. */
export function withNativeThreadTimelineSnapshot<T>(
  scope: NativeProductScope,
  threadId: string,
  read: (snapshot: ThreadTimelineSnapshot) => T
): T {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  try {
    return reader.sqlite.transaction(() => read(threadTimelineSnapshot(scope, threadId, reader)))();
  } finally {
    reader.close();
  }
}

let activeTimelineReadCuts = 0;
const timelineReadCutWaiters: Array<() => void> = [];

function timelineReadUnavailable() {
  return new OperationError(
    'operation_storage_unavailable',
    'Storage is busy. Inspect the original request outcome before retrying.',
    503
  );
}

/** The scoped reader pool bounds private connections; it retains no read result. */
async function acquireTimelineReadCut(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw timelineReadUnavailable();
  if (activeTimelineReadCuts >= 2) {
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        signal.removeEventListener('abort', abort);
        activeTimelineReadCuts++;
        resolve();
      };
      const abort = () => {
        signal.removeEventListener('abort', abort);
        const index = timelineReadCutWaiters.indexOf(ready);
        if (index >= 0) timelineReadCutWaiters.splice(index, 1);
        reject(timelineReadUnavailable());
      };
      timelineReadCutWaiters.push(ready);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  } else activeTimelineReadCuts++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTimelineReadCuts--;
    timelineReadCutWaiters.shift()?.();
  };
}

/** A physical-close failure is retryable, never proof that the private permit is free. */
function closeTimelineReader(
  reader: ReturnType<typeof openControlStoreProductReadHandle> | undefined
): void {
  try {
    reader?.close();
  } catch {
    throw timelineReadUnavailable();
  }
}

/**
 * Scoped COORD exception: one private query-only snapshot may cross cooperative releases.
 * At most two cuts exist, waiters share the same two-second wall cap, and no result is cached.
 */
export async function withNativeThreadTimelineSnapshotCooperative<T>(
  scope: NativeProductScope,
  threadId: string,
  read: (snapshot: ThreadTimelineSnapshot) => Generator<void, T, void>,
  abort?: AbortSignal
): Promise<T> {
  const expires = performance.now() + 2000;
  const timeout = AbortSignal.timeout(2000);
  const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
  // Retirement must drain an accepted queued acquisition before closing its original writer.
  const releaseAcquisition = reserveMainScopeReadAcquisition(scope.path);
  let release: (() => void) | undefined;
  let reader: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
  let steps: Generator<void, T, void> | undefined;
  const check = () => {
    if (signal.aborted || performance.now() >= expires) throw timelineReadUnavailable();
  };
  try {
    release = await acquireTimelineReadCut(signal);
    check();
    // No borrowed/cached connection: no other request can touch this read transaction.
    reader = openControlStoreProductReadHandle(scope.path, scope.owner);
    reader.sqlite.exec('BEGIN DEFERRED');
    steps = read(threadTimelineSnapshot({ ...scope, sqlite: reader.sqlite }, threadId, reader));
    for (;;) {
      check();
      const step = steps.next();
      check();
      if (step.done) return step.value;
      // Each producer step is bounded; release before starting the next one.
      try {
        await yieldTimelineMain(undefined, { signal });
      } catch (error) {
        if (signal.aborted) throw timelineReadUnavailable();
        throw error;
      }
    }
  } finally {
    try {
      steps?.return(undefined as T);
    } finally {
      try {
        if (reader?.sqlite.inTransaction) reader.sqlite.exec('ROLLBACK');
      } finally {
        try {
          closeTimelineReader(reader);
        } finally {
          try {
            // An unknown physical close retains its original exclusion; never allocate reader three.
            if (!reader || !reader.sqlite.open) release?.();
          } finally {
            releaseAcquisition();
          }
        }
      }
    }
  }
}

/** Completes a paged product read for callers that already own the synchronous cut. */
export function completeProductRead<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Reads a complete native revision or transcript stream, with exact immutable proof on every row. */
export function readNativeProductEntries(
  scope: NativeProductScope,
  turnId: string,
  kind: 'item' | 'event'
) {
  return completeProductRead(readNativeProductEntriesSteps(scope, turnId, kind));
}

/**
 * Verifies the complete native stream, yielding after descriptor pages and immutable entries.
 * Every SELECT ends before byte verification or a yield. Cooperative callers must not hold an
 * enclosing transaction; closing the generator releases only its own read resources.
 */
export function* readNativeProductEntriesSteps(
  scope: NativeProductScope,
  turnId: string,
  kind: 'item' | 'event'
): Generator<
  void,
  Array<{ sequence: number; id: string; revision: number; value: unknown }>,
  void
> {
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  const entries: Array<{ sequence: number; id: string; revision: number; value: unknown }> = [];
  try {
    const turn = reader.get('turn', turnId);
    if (!turn) return entries;
    let after = 0;
    for (;;) {
      const page = reader.entries(turnId, kind, after);
      if (!page.length) return entries;
      // The page SELECT has ended before any byte reads. Its descriptors remain immutable.
      yield;
      for (const row of page) {
        if (row.sequence !== after + 1)
          throw new Error('Control product sequence is recovery_required.');
        const value = readImmutableProductJson(scope.contentMount, scope.owner, row.content);
        if (kind === 'item') {
          const item = readRetainedV1(value, StoredItemPayloadV1Schema.parse);
          if (scope.owner.kind === 'workspace')
            assertWorkspaceWorkOwner(item, scope.owner.workspaceId);
          if (
            !isDeepStrictEqual(item.owner, scope.owner) ||
            item.id !== row.id ||
            item.turnId !== turnId ||
            item.threadId !== turn.record.threadId
          )
            throw new Error('Native Item content lineage is recovery_required.');
        } else {
          const event = readRetainedV1<
            z.infer<typeof StoredServerEventV1Schema> | z.infer<typeof StoredEventV1Schema>
          >(value, (record) =>
            scope.owner.kind === 'server'
              ? StoredServerEventV1Schema.parse(record)
              : StoredEventV1Schema.parse(record)
          );
          if (
            event.turnId !== turnId ||
            event.threadId !== turn.record.threadId ||
            event.sequence !== row.sequence ||
            row.id !== `${turnId}:${event.sequence}` ||
            (scope.owner.kind === 'workspace'
              ? !('workspaceId' in event) || event.workspaceId !== scope.owner.workspaceId
              : !('owner' in event) || !isDeepStrictEqual(event.owner, scope.owner))
          )
            throw new Error('Native event content lineage is recovery_required.');
        }
        if (
          value &&
          typeof value === 'object' &&
          'requiredFeatures' in value &&
          (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0)
        )
          throw new Error('Native product required semantics are unsupported.');
        entries.push({ sequence: row.sequence, id: row.id, revision: row.revision, value });
        after = row.sequence;
        yield;
      }
    }
  } finally {
    reader.close();
  }
}

const turnWriteHeadStatements = new WeakMap<
  ControlStoreProductReadHandle,
  { tail: Database.Statement; item: Database.Statement }
>();

/** Reads fresh addressed append heads on the retained Workspace reader; Server reads retain their owned lifetime. */
export function readNativeTurnWriteHead(
  scope: NativeProductScope,
  turnId: string,
  itemId?: string
) {
  const reader =
    scope.owner.kind === 'workspace'
      ? getWorkspaceProductReadHandle(scope.path, scope.owner, scope.sqlite)
      : openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  let snapshot: ControlProductSnapshot | undefined;
  let sequence = 0;
  let eventSequence = 0;
  let entry: ReturnType<ControlStoreProductReadHandle['entries']>[number] | undefined;
  try {
    reader.sqlite.transaction(() => {
      snapshot = readNativeProduct(scope, 'turn', turnId, reader);
      if (!snapshot) return;
      let prepared = turnWriteHeadStatements.get(reader);
      if (!prepared) {
        prepared = {
          tail: reader.sqlite.prepare(
            'SELECT max(sequence) AS sequence FROM control_product_entries WHERE kind=? AND turn_id=?'
          ),
          item: reader.sqlite.prepare(
            "SELECT turn_id,sequence FROM control_product_entries WHERE kind='item' AND id=? ORDER BY revision DESC LIMIT 1"
          ),
        };
        turnWriteHeadStatements.set(reader, prepared);
      }
      const { tail } = prepared;
      sequence = (tail.get('item', turnId) as { sequence: number | null }).sequence ?? 0;
      eventSequence = (tail.get('event', turnId) as { sequence: number | null }).sequence ?? 0;
      if (itemId) {
        const row = prepared.item.get(itemId) as { turn_id: string; sequence: number } | undefined;
        if (row) {
          if (row.turn_id !== turnId) throw new Error(`Item already exists: ${itemId}`);
          entry = reader.entries(turnId, 'item', row.sequence - 1, 1)[0];
          if (!entry || entry.id !== itemId || entry.sequence !== row.sequence)
            throw new Error('Native Item head is recovery_required.');
        }
      }
    })();
  } finally {
    if (scope.owner.kind === 'server' || scope.sqlite) reader.close();
  }
  if (!snapshot) return undefined;
  const metadata = StoredTurnV1Schema.parse(snapshot.record);
  // Sealed replay retains full history; a new addressed Item needs only fresh append heads.
  if (isSealedTurnTerminal(metadata.status) && (!itemId || entry !== undefined)) {
    const history = readNativeTurnHistory(scope, turnId);
    return history
      ? {
          ...history,
          itemRevision: history.itemRevisions.filter((item) => item.id === itemId).length,
          itemSequence: history.itemRevisions.length,
          eventSequence,
        }
      : undefined;
  }
  // All SQL snapshots end before immutable bytes are read or preparation can await.
  const items: Item[] = [];
  if (entry) {
    const value = readImmutableProductJson(scope.contentMount, scope.owner, entry.content);
    if (
      value &&
      typeof value === 'object' &&
      'requiredFeatures' in value &&
      (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0)
    )
      throw new Error('Native product required semantics are unsupported.');
    const parsed = readRetainedV1(value, StoredItemPayloadV1Schema.parse);
    const { schemaVersion: _header, ...payload } = value as Record<string, unknown>;
    const item = preserveDescriptiveRecord(payload, parsed, parsed) as Item;
    if (
      !isDeepStrictEqual(item.owner, scope.owner) ||
      item.id !== itemId ||
      item.turnId !== turnId ||
      item.threadId !== metadata.threadId
    )
      throw new Error('Native Item head lineage is recovery_required.');
    items.push(item);
  }
  const {
    schemaVersion: _header,
    captureCoverage: _coverage,
    requiredFeatures: _features,
    ...payload
  } = snapshot.record;
  const turn = { ...payload, items } as Turn;
  TurnReaderSchema.parse(turn);
  return {
    revision: snapshot.revision,
    metadata: snapshot.record,
    turn,
    itemRevisions: items,
    itemRevision: entry?.revision ?? 0,
    itemSequence: sequence,
    eventSequence,
  };
}

/** Reconstructs current Items in original first-seen order and retains every native revision. */
export function readNativeTurnHistory(scope: NativeProductScope, turnId: string) {
  return completeProductRead(readNativeTurnHistorySteps(scope, turnId));
}

/**
 * Reconstructs the original complete Turn history through the shared entry steps.
 * Metadata selection ends before yielding; revision, attribution and final Turn validation retain
 * their existing owners. Cooperative callers must not hold an enclosing transaction.
 */
export function* readNativeTurnHistorySteps(
  scope: NativeProductScope,
  turnId: string
): Generator<
  void,
  | {
      revision: number;
      metadata: ControlProductSnapshot['record'];
      turn: Turn;
      itemRevisions: Item[];
      captureCoverage: CaptureCoverageBinding | null;
    }
  | undefined,
  void
> {
  const snapshot = readNativeProduct(scope, 'turn', turnId);
  if (!snapshot) return undefined;
  const metadata = StoredTurnV1Schema.parse(snapshot.record);
  yield;
  const items = new Map<string, Item>();
  const revisions: Item[] = [];
  const counts = new Map<string, number>();
  const entries = yield* readNativeProductEntriesSteps(scope, turnId, 'item');
  for (const row of entries) {
    const parsed = readRetainedV1(row.value, StoredItemPayloadV1Schema.parse);
    const { schemaVersion: _header, ...payload } = row.value as Record<string, unknown>;
    const item = preserveDescriptiveRecord(payload, parsed, parsed) as Item;
    const previous = items.get(item.id);
    if (
      !isDeepStrictEqual(item.owner, scope.owner) ||
      item.turnId !== turnId ||
      item.threadId !== metadata.threadId ||
      row.id !== item.id ||
      row.revision !== (counts.get(item.id) ?? 0) + 1 ||
      (previous && (previous.type !== item.type || previous.createdAt !== item.createdAt))
    )
      throw new Error('Native Item revision lineage is recovery_required.');
    if (previous) assertImmutableItemAttribution(previous, item);
    if (
      item.type === 'user-input-request' &&
      item.responsibleUserId !== responsibleUserIdForActor(metadata.triggerActor)
    )
      throw new Error('Native user-input request attribution is recovery_required.');
    if (item.type === 'user-input-response') {
      const request = [...items.values()].find(
        (candidate) =>
          candidate.type === 'user-input-request' &&
          candidate.userInputRequestId === item.userInputRequestId
      );
      if (request?.type === 'user-input-request' && request.responsibleUserId !== item.actor.id)
        throw new Error('Native user-input response attribution is recovery_required.');
    }
    items.set(item.id, item);
    counts.set(item.id, row.revision);
    revisions.push(item);
    yield;
  }
  const turn = nativeTurnWithVerifiedItems(snapshot.record, [...items.values()]);
  return {
    revision: snapshot.revision,
    metadata: snapshot.record,
    turn,
    itemRevisions: revisions,
    captureCoverage: metadata.captureCoverage ?? null,
  };
}

/** Repeats the retained Turn decoder for verified Items and the selected native metadata. */
/**
 * The Turn this reader reconstructs once one admission writes this exact record and these first
 * Item revisions, for a grouped decision that closes the Turn in the same rollback boundary.
 */
export function plannedNativeTurn(
  record: ControlProductSnapshot['record'],
  retained: readonly Record<string, unknown>[]
): Turn {
  const items = retained.map((value) => {
    const parsed = readRetainedV1(value, StoredItemPayloadV1Schema.parse);
    const { schemaVersion: _header, ...payload } = value;
    return preserveDescriptiveRecord(payload, parsed, parsed) as Item;
  });
  return nativeTurnWithVerifiedItems(record, items);
}

function nativeTurnWithVerifiedItems(
  record: ControlProductSnapshot['record'],
  items: Item[]
): Turn {
  const {
    schemaVersion: _header,
    captureCoverage: _coverage,
    requiredFeatures: _features,
    runOccurrenceId: _runOccurrenceId,
    agentScope: _agentScope,
    cancel_reason: _cancelReason,
    abort_deadline_at: _abortDeadline,
    effectItemRef: _effectItem,
    terminalReason: _terminalReason,
    ...payload
  } = record;
  const turn = { ...payload, items } as Turn;
  TurnReaderSchema.parse(turn);
  return turn;
}

/** Request-local verified history; its caller must keep the original borrowed connection open. */
export interface PreparedNativeTurnHistoryRead {
  /** Reads only current SQL metadata and descriptors; changed history or attribution refuses. */
  readonly readCurrent: () => Turn;
}

/**
 * Prepares the complete existing history outside SQL, then binds it to its native descriptor vector.
 * Requires an open borrowed connection and no enclosing transaction during cooperative preparation.
 * An initially missing Turn returns undefined; a changed or missing prepared Turn throws.
 * The capability owns no connection, permission, durable state or filesystem read during readCurrent.
 */
export async function prepareNativeTurnHistoryRead(
  scope: NativeProductScope,
  turnId: string
): Promise<PreparedNativeTurnHistoryRead | undefined> {
  const sqlite = scope.sqlite;
  if (!sqlite?.open || sqlite.inTransaction)
    throw new Error('Native Turn history preparation requires a borrowed connection outside SQL.');
  const boundScope: NativeProductScope = {
    path: scope.path,
    owner: structuredClone(scope.owner),
    contentMount: structuredClone(scope.contentMount),
    sqlite,
  };
  const reader = openControlStoreProductReadHandle(boundScope.path, boundScope.owner, sqlite);
  const readSet = sqlite.transaction(() => {
    const snapshot = readNativeProduct(boundScope, 'turn', turnId, reader);
    if (!snapshot) return undefined;
    const descriptors: ReturnType<ControlStoreProductReadHandle['entries']> = [];
    let after = 0;
    for (;;) {
      const page = reader.entries(turnId, 'item', after);
      if (!page.length) return { snapshot, descriptors };
      for (const row of page) {
        if (row.sequence !== after + 1)
          throw new Error('Native Turn history descriptor sequence is recovery_required.');
        descriptors.push(row);
        after = row.sequence;
      }
    }
  });
  const identity = (record: ControlProductSnapshot['record']) => {
    const metadata = StoredTurnV1Schema.parse(record);
    return {
      id: metadata.id,
      owner: metadata.owner,
      threadId: metadata.threadId,
      triggerActor: metadata.triggerActor,
    };
  };
  try {
    const before = readSet();
    if (!before) {
      reader.close();
      return undefined;
    }
    const originalIdentity = identity(before.snapshot.record);
    const steps = readNativeTurnHistorySteps(boundScope, turnId);
    let history: ReturnType<typeof readNativeTurnHistory>;
    try {
      for (;;) {
        if (!sqlite.open || sqlite.inTransaction)
          throw new Error(
            'Native Turn history preparation requires a borrowed connection outside SQL.'
          );
        const step = steps.next();
        if (step.done) {
          history = step.value;
          break;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      steps.return(undefined);
    }
    const after = readSet();
    if (
      !history ||
      !after ||
      !isDeepStrictEqual(before.descriptors, after.descriptors) ||
      !isDeepStrictEqual(originalIdentity, identity(history.metadata)) ||
      !isDeepStrictEqual(originalIdentity, identity(after.snapshot.record))
    )
      throw new Error('Native Turn history changed during preparation.');
    const items = structuredClone(history.turn.items);
    return Object.freeze({
      readCurrent(): Turn {
        if (!sqlite.open) throw new Error('Native Turn history borrowed connection is closed.');
        const current = readSet();
        if (
          !current ||
          !isDeepStrictEqual(originalIdentity, identity(current.snapshot.record)) ||
          !isDeepStrictEqual(before.descriptors, current.descriptors)
        )
          throw new Error('Native Turn history prepared read set changed.');
        // Metadata revisions can advance without changing the verified immutable history.
        return nativeTurnWithVerifiedItems(current.snapshot.record, structuredClone(items));
      },
    });
  } catch (error) {
    reader.close();
    throw error;
  }
}

/** Reads only the retained SSE suffix and its addressed lineage in one fresh native read cut. */
export function readNativeTurnEventWindow(
  scope: NativeProductScope,
  turnId: string
): { turn: Omit<Turn, 'items'>; events: SseEventEnvelope[] } | undefined {
  const owner = scope.owner;
  if (owner.kind !== 'workspace') throw new Error('Workspace Turn stream required.');
  const reader = getWorkspaceProductReadHandle(scope.path, owner, scope.sqlite);
  try {
    return reader.sqlite.transaction(() => {
      const snapshot = readNativeProduct(scope, 'turn', turnId, reader);
      if (!snapshot) return undefined;
      const { items: _items, ...turn } = TurnReaderSchema.parse({ ...snapshot.record, items: [] });
      if (
        turn.id !== turnId ||
        turn.owner.kind !== 'workspace' ||
        turn.owner.workspaceId !== owner.workspaceId
      )
        throw new Error('Native Turn stream lineage is recovery_required.');
      const head = (
        reader.sqlite
          .prepare(
            "SELECT coalesce(max(sequence),0) AS sequence FROM control_product_entries WHERE kind='event' AND turn_id=?"
          )
          .get(turnId) as { sequence: number }
      ).sequence;
      if (!Number.isSafeInteger(head) || head < 0)
        throw new Error('Native Turn stream sequence is recovery_required.');
      let after = Math.max(0, head - TURN_STREAM_EVENT_WINDOW_SIZE);
      const events: SseEventEnvelope[] = [];
      const itemIds = new Set<string>();
      while (after < head) {
        const page = reader.entries(
          turnId,
          'event',
          after,
          Math.min(CONTROL_PRODUCT_LIMITS.pageRows, head - after)
        );
        if (!page.length) throw new Error('Native Turn stream suffix is recovery_required.');
        for (const row of page) {
          if (
            row.sequence !== after + 1 ||
            row.revision !== 1 ||
            row.id !== `${turnId}:${row.sequence}`
          )
            throw new Error('Native Turn stream sequence is recovery_required.');
          const value = readImmutableProductJson(scope.contentMount, owner, row.content);
          if (
            value &&
            typeof value === 'object' &&
            'requiredFeatures' in value &&
            (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0)
          )
            throw new Error('Native product required semantics are unsupported.');
          const event = readRetainedV1(value, StoredEventV1Schema.parse);
          if (
            event.sequence !== row.sequence ||
            event.workspaceId !== owner.workspaceId ||
            event.threadId !== turn.threadId ||
            event.turnId !== turnId ||
            event.event !== event.data.type.replaceAll('-', '.')
          )
            throw new Error('Native Turn stream lineage is recovery_required.');
          const data = event.data;
          const itemId =
            data.type === 'item-created'
              ? data.item.id
              : data.type === 'item-completed' || data.type === 'item-delta'
                ? data.itemId
                : undefined;
          if (itemId && !itemIds.has(itemId)) {
            if (reader.threadItem(turn.threadId, itemId)?.turnId !== turnId)
              throw new Error('Native Turn stream Item lineage is recovery_required.');
            itemIds.add(itemId);
          }
          assertTurnEventPayloadLineage(
            event as SseEventEnvelope,
            owner.workspaceId,
            turn.threadId,
            turnId,
            itemIds
          );
          const { schemaVersion: _header, ...payload } = value as Record<string, unknown>;
          const { schemaVersion: _knownHeader, ...known } = event;
          events.push(preserveDescriptiveRecord(payload, known, known) as SseEventEnvelope);
          after = row.sequence;
        }
      }
      return { turn, events };
    })();
  } finally {
    if (scope.sqlite) reader.close();
  }
}

/** Reads complete ordered native transcript history and validates retained lineage. */
export function readNativeTurnEvents(
  scope: NativeProductScope,
  turn: Turn
): Array<SseEventEnvelope | ServerTurnEventEnvelope> {
  const itemIds = new Set(turn.items.map((item) => item.id));
  return readNativeProductEntries(scope, turn.id, 'event').map((row) => {
    const event = readRetainedV1<
      z.infer<typeof StoredServerEventV1Schema> | z.infer<typeof StoredEventV1Schema>
    >(row.value, (value) =>
      scope.owner.kind === 'server'
        ? StoredServerEventV1Schema.parse(value)
        : StoredEventV1Schema.parse(value)
    );
    if (
      row.revision !== 1 ||
      row.id !== `${turn.id}:${row.sequence}` ||
      event.sequence !== row.sequence ||
      event.threadId !== turn.threadId ||
      event.turnId !== turn.id ||
      event.event !== event.data.type.replaceAll('-', '.')
    )
      throw new Error('Native transcript lineage is recovery_required.');
    if (scope.owner.kind === 'workspace') {
      if (!('workspaceId' in event) || event.workspaceId !== scope.owner.workspaceId)
        throw new Error('Native transcript Workspace is recovery_required.');
      assertTurnEventPayloadLineage(
        event as SseEventEnvelope,
        scope.owner.workspaceId,
        turn.threadId,
        turn.id,
        itemIds
      );
    } else {
      if (!('owner' in event) || !isDeepStrictEqual(event.owner, scope.owner))
        throw new Error('Native transcript owner is recovery_required.');
      assertServerTurnEventLineage(
        event as Parameters<typeof assertServerTurnEventLineage>[0],
        turn
      );
    }
    const { schemaVersion: _header, ...payload } = row.value as Record<string, unknown>;
    const { schemaVersion: _knownHeader, ...known } = event;
    return preserveDescriptiveRecord(payload, known, known) as
      | SseEventEnvelope
      | ServerTurnEventEnvelope;
  });
}

/** Read-only result of scanning published Turn files. */
export type PublishedTurnIdentityRead =
  | { readonly status: 'readable'; readonly turns: readonly PublishedTurnIdentity[] }
  | { readonly status: 'unreadable' };

/** Reads native Turn selectors without body disclosure, file repair or layout creation. */
export function readPublishedTurnIdentities(dataRoot: string): PublishedTurnIdentityRead {
  try {
    const turns: PublishedTurnIdentity[] = [];
    for (const workspaceId of listDirectoryNames(join(dataRoot, 'workspaces'))) {
      if (workspaceId === '.staging') continue;
      const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
      if (!readNativeProduct(scope, 'workspace', workspaceId)) return { status: 'unreadable' };
      for (const row of listNativeProducts(scope, 'turn'))
        turns.push({
          workspaceId,
          threadId: row.record.threadId as string,
          turnId: row.record.id as string,
        });
    }
    return { status: 'readable', turns };
  } catch {
    return { status: 'unreadable' };
  }
}

/** Reads an admitted Turn from native metadata and exact immutable revision history. */
export function readPublishedTurnFileRecords(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string
): {
  readonly turn: Turn;
  readonly itemRevisions: readonly Item[];
  readonly captureCoverage: CaptureCoverageBinding | null;
} | null {
  const history = readNativeTurnHistory(
    nativeProductScope(dataRoot, { kind: 'workspace', workspaceId }),
    turnId
  );
  if (!history || history.turn.threadId !== threadId) return null;
  verifyTurnFileInputs(join(dataRoot, 'workspaces', workspaceId), history.turn);
  return {
    turn: history.turn,
    itemRevisions: history.itemRevisions,
    captureCoverage: history.captureCoverage,
  };
}

/**
 * Loads admitted published Workspaces from canonical file records, refusing invalid scopes in place.
 *
 * @param dataRoot Data root that owns the Workspace tree.
 * @returns Valid records in directory order; disputed global identities exclude both owners.
 * @throws When the shared container or a Workspace identity is unsafe rather than an attributable record failure.
 */
export function loadWorkspaceFileRecords(
  dataRoot: string,
  workspaceId?: string
): WorkspaceFileRecords[] {
  // Snapshot validation owns one already-admitted target. Ordinary discovery retains the complete collision census below.
  if (workspaceId !== undefined) {
    assertSafeWorkspacePathSegment(workspaceId, 'Workspace id');
    if (!isScopeAdmitted(dataRoot, 'workspace', workspaceId))
      throw new Error('Workspace authority is refused.');
    return [
      loadWorkspace(
        join(dataRoot, 'workspaces', workspaceId),
        workspaceId,
        workspaceDbPath(dataRoot, workspaceId)
      ),
    ];
  }
  const workspacesRoot = join(dataRoot, 'workspaces');
  if (!lstatSync(workspacesRoot, { throwIfNoEntry: false })) return [];
  assertCanonicalDirectory(workspacesRoot);
  const records: WorkspaceFileRecords[] = [];
  for (const workspaceId of listDirectoryNames(workspacesRoot).filter(
    (name) => name !== '.staging'
  )) {
    assertSafeWorkspacePathSegment(workspaceId, 'Workspace id');
    if (!isScopeAdmitted(dataRoot, 'workspace', workspaceId)) continue;
    try {
      records.push(
        loadWorkspace(
          join(workspacesRoot, workspaceId),
          workspaceId,
          workspaceDbPath(dataRoot, workspaceId)
        )
      );
    } catch (error) {
      if (error instanceof WorkOwnershipViolationError) throw error;
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'records' });
    }
  }

  refuseWorkspaceIdentityConflicts(
    dataRoot,
    records.map((record) => [record.workspace.id, workspaceFileRecordIdentities(record)])
  );
  return records.filter((record) => isScopeAdmitted(dataRoot, 'workspace', record.workspace.id));
}

/** Enumerates the canonical global identity families used by boot and explicit scoped recovery. */
export function workspaceFileRecordIdentities(record: WorkspaceFileRecords): string[] {
  return [
    ...record.threads.map(({ id }) => `thread:${id}`),
    ...record.turns.flatMap((turn) => [
      `turn:${turn.id}`,
      ...turn.items.map(({ id }) => `item:${id}`),
    ]),
    ...record.artifacts.map(({ id }) => `artifact:${id}`),
    ...record.knowledgeProposals.map(({ id }) => `proposal:${id}`),
    ...record.knowledgeSources.map(({ id }) => `source:${id}`),
  ];
}

/** Refuses both Workspace claims for a proved collision; never chooses the last-loaded owner. */
export function refuseWorkspaceIdentityConflicts(
  dataRoot: string,
  claims: Iterable<readonly [string, Iterable<string>]>
): boolean {
  const owners = new Map<string, string>();
  let conflict = false;
  for (const [workspaceId, identities] of claims) {
    for (const identity of identities) {
      const previous = owners.get(identity);
      if (previous !== undefined) {
        conflict = true;
        refuseScope(dataRoot, { scope: 'workspace', id: previous, check: 'records' });
        refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'records' });
      } else owners.set(identity, workspaceId);
    }
  }
  return conflict;
}

/** Discards abandoned private staging at Store startup, before any live admission. Read-only canonical inspection must never delete a concurrent capture. */
export function discardAbandonedWorkspaceStaging(dataRoot: string): void {
  const root = ensureLayoutDirectories(dataRoot).workspaces;
  assertCanonicalDirectory(root);
  rmSync(join(root, '.staging'), { recursive: true, force: true });
  const scopes = [
    join(dataRoot, 'server'),
    ...readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          WorkspaceIdSchema.safeParse(entry.name).success &&
          isScopeAdmitted(dataRoot, 'workspace', entry.name)
      )
      .map((entry) => join(root, entry.name)),
  ];
  for (const scope of scopes) {
    let directory = scope;
    // Only exact native roots are cleanup capabilities; links and refused scopes retain their bytes.
    for (const part of ['evidence', 'backend', 'sha256']) {
      const metadata = lstatSync(directory, { throwIfNoEntry: false });
      if (!metadata?.isDirectory() || metadata.isSymbolicLink()) break;
      directory = join(directory, part);
      const current = lstatSync(directory, { throwIfNoEntry: false });
      if (!current?.isDirectory() || current.isSymbolicLink()) break;
      if (part === 'backend' || part === 'sha256') {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (part === 'backend' && entry.isDirectory() && isPendingPlanStageName(entry.name))
            removePrivateTreeSync(join(directory, entry.name));
          if (
            entry.isFile() &&
            /^\.[0-9a-f]{64}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(
              entry.name
            )
          )
            rmSync(join(directory, entry.name));
        }
      }
    }
  }
}

/**
 * Writes only still-file-owned configuration and Artifacts under a resolved root.
 *
 * @param workspaceRoot Resolved workspace root.
 * @param records Current workspace records.
 * @param updateWorkspaceConfigName Whether Core may refresh its owned config name.
 * @param initialArtifact Actual admitted v1 record and optional original for one initial directory publication.
 */
export function writeWorkspaceFileRecords(
  workspaceRoot: string,
  records: FileOwnedWorkspaceRecords,
  updateWorkspaceConfigName = false,
  initialArtifact?: { readonly record: ArtifactVersionRecord; readonly payloadPath?: string }
): void {
  assertSafeWorkspaceFileRecordIds(records);
  assertExistingWorkspaceDirectoryParents(workspaceRoot);
  ensureWorkspaceLayoutRoot(workspaceRoot);
  assertExistingWorkspaceDirectoryParents(workspaceRoot);
  writeWorkspaceConfiguration(workspaceRoot, records.workspace, updateWorkspaceConfigName);
  writeArtifacts(workspaceRoot, records, initialArtifact);
}

/** Completes interrupted Files publication before the synchronous Workspace loader validates its projection. */
export async function recoverArtifactVersions(
  dataRoot: string,
  target?: { workspaceId: string; workspaceRoot: string; databasePath: string }
): Promise<void> {
  const root = join(dataRoot, 'workspaces');
  const scopes = target
    ? [target]
    : listDirectoryNames(root)
        .filter(
          (workspaceId) =>
            workspaceId !== '.staging' && isScopeAdmitted(dataRoot, 'workspace', workspaceId)
        )
        .map((workspaceId) => ({
          workspaceId,
          workspaceRoot: join(root, workspaceId),
          databasePath: workspaceDbPath(dataRoot, workspaceId),
        }));
  for (const { workspaceId, workspaceRoot, databasePath } of scopes) {
    try {
      assertExistingWorkspaceDirectoryParents(workspaceRoot);
      const owner = { kind: 'workspace' as const, workspaceId };
      const reader = getWorkspaceProductReadHandle(databasePath, owner);
      const scope = { ...nativeProductScope(dataRoot, owner, workspaceRoot), path: databasePath };
      for (const commit of readArtifactVersionCommits(reader.sqlite)) {
        const path = join(workspaceRoot, 'artifacts', commit.artifactId, 'artifact.json');
        const head = (await readCanonicalPathIdentity(path))
          ? readRetainedV1(JSON.parse(readCanonicalTextFile(path)), (value) =>
              StoredArtifactV1Schema.parse(value)
            )
          : undefined;
        if (head && head.version >= commit.version) continue;
        if (commit.turnId) {
          const history = readNativeTurnHistory(scope, commit.turnId);
          if (
            !history?.itemRevisions.some(
              (item) =>
                item.id === commit.referenceId &&
                item.threadId === commit.threadId &&
                item.turnId === commit.turnId &&
                item.type === 'artifact-reference' &&
                item.status === 'completed' &&
                item.artifactId === commit.artifactId &&
                item.artifactVersion === commit.version
            )
          )
            throw new Error('Accepted Artifact version has no producing Item.');
        }
        await publishWorkspaceArtifactVersion({ workspaceRoot, commit });
      }
    } catch (error) {
      if (target) throw error;
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'records' });
    }
  }
}

/**
 * Loads one Workspace and every owned record family after the caller admits its root.
 *
 * @param workspaceRoot Published or caller-admitted private Workspace root.
 * @param workspaceId Workspace directory id.
 * @returns Loaded canonical workspace records.
 */
export function loadWorkspace(
  workspaceRoot: string,
  workspaceId: string,
  databasePath = workspaceFileDbPath(workspaceRoot, workspaceId)
): WorkspaceFileRecords {
  assertExistingWorkspaceDirectoryParents(workspaceRoot);
  const retiredWorkspacePath = join(workspaceRoot, 'workspace.json');
  const workspaceConfigPath = join(workspaceRoot, 'config', 'workspace.jsonc');

  if (existsSync(retiredWorkspacePath)) {
    throw new Error(`Unsupported canonical workspace file workspace.json: ${workspaceId}.`);
  }
  if (!existsSync(workspaceConfigPath)) {
    throw new Error(
      `Canonical workspace directory is missing config/workspace.jsonc: ${workspaceId}.`
    );
  }

  const productReader = openControlStoreProductReadHandle(databasePath, {
    kind: 'workspace',
    workspaceId,
  });
  let workspaceRecord: z.infer<typeof WorkspaceSystemRecordSchema>;
  const threads: Thread[] = [];
  try {
    const native = productReader.get('workspace', workspaceId);
    if (!native)
      throw new Error(`Canonical Workspace metadata is missing from SQLite: ${workspaceId}.`);
    workspaceRecord = WorkspaceSystemRecordSchema.parse(native.record);
    let afterId = '';
    for (;;) {
      const page = productReader.list('thread', afterId);
      if (page.length === 0) break;
      for (const nativeThread of page) {
        assertWorkspaceWorkOwner(nativeThread.record, workspaceId);
        const thread = ThreadSchema.parse(nativeThread.record);
        if (workspaceIdForOwner(thread.owner) !== workspaceId) {
          throw new Error(`Thread record ${thread.id} has invalid workspace lineage.`);
        }
        threads.push(thread);
        afterId = thread.id;
      }
    }
  } finally {
    productReader.close();
  }
  const workspaceConfig = readRetainedV1(
    parseJsoncObject(readCanonicalTextFile(workspaceConfigPath), workspaceConfigPath),
    WorkspaceConfigSchema.parse
  );

  if (workspaceRecord.id !== workspaceId) {
    throw new Error(
      `Workspace record ${workspaceRecord.id} does not match its directory ${workspaceId}.`
    );
  }

  const scope = {
    ...nativeProductScope(
      dirname(dirname(workspaceRoot)),
      { kind: 'workspace', workspaceId },
      workspaceRoot
    ),
    path: databasePath,
  };
  const turns: Turn[] = [];
  const itemRevisions: Item[] = [];
  const streamEvents: Array<readonly [string, readonly SseEventEnvelope[]]> = [];
  const turnCaptureCoverage = new Map<string, CaptureCoverageBinding>();
  for (const snapshot of listNativeProducts(scope, 'turn')) {
    const history = readNativeTurnHistory(scope, snapshot.record.id as string)!;
    verifyTurnFileInputs(workspaceRoot, history.turn);
    turns.push(history.turn);
    itemRevisions.push(...history.itemRevisions);
    if (history.captureCoverage) turnCaptureCoverage.set(history.turn.id, history.captureCoverage);
    streamEvents.push([
      history.turn.id,
      readNativeTurnEvents(scope, history.turn) as SseEventEnvelope[],
    ]);
  }

  const threadIds = new Set(threads.map((thread) => thread.id));
  const turnsById = new Map(turns.map((turn) => [turn.id, turn]));
  const artifacts = readWorkspaceArtifacts(workspaceRoot, workspaceId, threadIds, turnsById);
  const acceptedVersions = readArtifactVersionCommits(
    getWorkspaceProductReadHandle(databasePath, { kind: 'workspace', workspaceId }).sqlite
  );
  const latestAccepted = new Map(acceptedVersions.map((commit) => [commit.artifactId, commit]));
  for (const [artifactId, commit] of latestAccepted) {
    const artifact = artifacts.find(({ id }) => id === artifactId);
    if (artifact?.version !== commit.version || artifact.contentDigest !== commit.contentDigest)
      throw new Error('Artifact head does not match the accepted History version.');
  }
  // Published scopes select their current SQL authority. Missing heads never authorize a file fallback.
  const knowledgeDb = {
    scope: 'workspace' as const,
    workspaceId,
    sqlite: getWorkspaceProductReadHandle(databasePath, { kind: 'workspace', workspaceId }).sqlite,
  };
  const selection = readAdmittedWorkspaceKnowledgeSelection(
    workspaceRoot,
    workspaceId,
    knowledgeDb
  );
  const knowledge = readWorkspaceKnowledgePages(workspaceRoot, selection);
  const { knowledgeProposals, knowledgeProposalReviews } = readWorkspaceKnowledgeProposalInventory(
    workspaceRoot,
    workspaceId,
    knowledgeDb
  );
  const knowledgeSources = loadKnowledgeSources(
    workspaceRoot,
    workspaceId,
    threadIds,
    turnsById,
    selection
  );
  const workspace = WorkspaceRecordSchema.parse({
    ...workspaceRecord,
    status: workspaceProductStatus(workspaceRoot, workspaceId),
    name: workspaceConfig.workspace.name,
    counts: {
      threadCount: threads.length,
      artifactCount: artifacts.length,
      knowledgeEntryCount: knowledge.length,
    },
  });
  const history = parseCanonicalWorkspaceHistory({
    workspace,
    threads,
    turns,
    itemRevisions,
    artifacts,
    knowledgeProposals,
    knowledgeProposalReviews,
    knowledgeSources,
    turnEvents: streamEvents,
  });

  return {
    workspace: history.workspace,
    knowledge,
    threads: history.threads,
    turns: history.turns.map((turn) => TurnReaderSchema.parse(turn)),
    itemRevisions: history.itemRevisions.map((item) => ItemReaderSchema.parse(item)),
    artifacts: history.artifacts,
    knowledgeProposals: history.knowledgeProposals,
    knowledgeProposalReviews: history.knowledgeProposalReviews,
    knowledgeSources: history.knowledgeSources,
    streamEvents: history.turnEvents.map(([turnId, events]) => [
      turnId,
      events
        .slice(-TURN_STREAM_EVENT_WINDOW_SIZE)
        .map((event) => SseEventReaderSchema.parse(event)),
    ]),
    turnCaptureCoverage,
  };
}

/** Writes only authored Workspace configuration; native system metadata belongs to its separate SQL owner. */
export function writeWorkspaceConfiguration(
  workspaceRoot: string,
  workspace: WorkspaceRecord,
  updateWorkspaceConfigName: boolean
): void {
  const retiredWorkspacePath = join(workspaceRoot, 'workspace.json');
  const workspaceConfigPath = join(workspaceRoot, 'config', 'workspace.jsonc');

  if (existsSync(retiredWorkspacePath)) {
    throw new Error(`Unsupported canonical workspace file workspace.json: ${workspace.id}.`);
  }

  const configExists = existsSync(workspaceConfigPath);
  if (!configExists) {
    writeJsonAtomic(
      workspaceConfigPath,
      writeRetainedV1({
        workspace: {
          name: workspace.name,
          defaultAgentId: null,
        },
      })
    );
  } else if (updateWorkspaceConfigName) {
    const source = readCanonicalTextFile(workspaceConfigPath);
    const config = readRetainedV1(
      parseJsoncObject(source, workspaceConfigPath),
      WorkspaceConfigSchema.parse
    );
    if (config.workspace.name !== workspace.name) {
      const updated = applyEdits(
        source,
        modify(source, ['workspace', 'name'], workspace.name, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      WorkspaceConfigSchema.parse(parseJsoncObject(updated, workspaceConfigPath));
      writeFileAtomic(workspaceConfigPath, updated);
    }
  }
}

/**
 * Projects one public Workspace read model into its system-owned canonical record.
 *
 * @param workspace Joined public Workspace read model.
 * @returns System-owned Workspace record without editable or derived fields.
 */
export function projectWorkspaceSystemRecord(workspace: WorkspaceRecord) {
  const { name: _name, counts: _counts, status: _status, ...record } = workspace;
  const known = WorkspaceSystemRecordSchema.parse(record);
  return preserveDescriptiveRecord(record, known, known) as typeof known;
}

/** Reads the complete transcript from the selected native Workspace scope. */
export function readWorkspaceTurnEvents(scope: NativeProductScope, turn: Turn): SseEventEnvelope[] {
  if (
    scope.owner.kind !== 'workspace' ||
    turn.owner.kind !== 'workspace' ||
    scope.owner.workspaceId !== turn.owner.workspaceId
  )
    throw new Error('Workspace transcript requires its owning Workspace.');
  return readNativeTurnEvents(scope, turn) as SseEventEnvelope[];
}

/**
 * Verifies that identity-bearing event payloads match their owning turn log.
 *
 * @param event Validated event envelope.
 * @param workspaceId Owning workspace id.
 * @param threadId Owning thread id.
 * @param turnId Owning turn id.
 * @param itemIds Item ids owned by the turn.
 * @throws Error when a nested payload crosses canonical lineage.
 */
export function assertTurnEventPayloadLineage(
  event: SseEventEnvelope,
  workspaceId: string,
  threadId: string,
  turnId: string,
  itemIds: ReadonlySet<string>
): void {
  const data = event.data;
  let valid = true;

  switch (data.type) {
    case 'workspace-updated':
      valid = data.workspace.id === workspaceId;
      break;
    case 'thread-created':
    case 'thread-updated':
      valid = workspaceIdForOwner(data.thread.owner) === workspaceId && data.thread.id === threadId;
      break;
    case 'turn-started':
      valid = data.turnId === turnId;
      break;
    case 'turn-updated':
    case 'turn-completed':
      valid =
        workspaceIdForOwner(data.turn.owner) === workspaceId &&
        data.turn.threadId === threadId &&
        data.turn.id === turnId;
      break;
    case 'item-created':
      valid =
        workspaceIdForOwner(data.item.owner) === workspaceId &&
        data.item.threadId === threadId &&
        data.item.turnId === turnId &&
        itemIds.has(data.item.id);
      break;
    case 'item-completed':
      valid =
        workspaceIdForOwner(data.item.owner) === workspaceId &&
        data.item.threadId === threadId &&
        data.item.turnId === turnId &&
        data.itemId === data.item.id &&
        itemIds.has(data.item.id);
      break;
    case 'item-delta':
      valid = itemIds.has(data.itemId);
      break;
    case 'approval-requested':
    case 'approval-resolved':
      valid =
        data.approval.workspaceId === workspaceId &&
        data.approval.threadId === threadId &&
        data.approval.turnId === turnId;
      break;
    case 'artifact-created':
    case 'artifact-updated':
      valid =
        data.artifact.workspaceId === workspaceId &&
        data.artifact.threadId === threadId &&
        data.artifact.turnId === turnId;
      break;
    case 'error':
      break;
  }

  if (!valid) {
    throw new Error(`Turn event ${event.event} has invalid nested payload lineage for ${turnId}.`);
  }
}

/**
 * Reads one owned Knowledge Page without projecting or changing its canonical Markdown.
 *
 * @param path Bundle-relative page path used for validation diagnostics.
 * @param knowledgePageId Expected bundle-relative page id.
 * @param content Exact page bytes.
 * @returns Canonical page identity, bytes and exact-byte digest.
 * @throws Error when the file is not a valid owned page for the expected id.
 */
export function parseOwnedKnowledgePage(
  path: string,
  knowledgePageId: string,
  content: string
): KnowledgeNotebookPage {
  const parsed = parseOkfDocument({ path, content });
  const id = parsed.document?.frontmatter.openkit_entry_id;

  if (
    !parsed.ok ||
    !KnowledgeProposalPageIdSchema.safeParse(knowledgePageId).success ||
    path !== `${knowledgePageId}.md` ||
    (id !== undefined && id !== knowledgePageId) ||
    parsed.document.conceptId !== knowledgePageId
  ) {
    throw new Error(`Knowledge page ${knowledgePageId} is not a valid owned record.`);
  }

  const profile = validateOpenKitKnowledgeProfile(parsed.document);
  if (profile.conformance !== 'OpenKit-profile-valid' || profile.errors.length > 0) {
    throw new Error(`Knowledge page ${knowledgePageId} violates the OpenKit Knowledge Profile.`);
  }
  const sourceReferences = stringListFrontmatterField(parsed.document, 'source_refs');
  if (!sourceReferences || sourceReferences.some((reference) => reference.length === 0)) {
    throw new Error(`Knowledge page ${knowledgePageId} has invalid source_refs.`);
  }
  return KnowledgeNotebookPageSchema.parse({
    id: knowledgePageId,
    path,
    content,
    contentDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
  });
}

/**
 * Lists bundle-relative Knowledge Page ids without following directory links.
 *
 * @param pagesRoot Current canonical directory to inspect.
 * @param prefix Bundle-relative directory prefix.
 * @returns Sorted page ids below the directory.
 */
export function listKnowledgePageIds(pagesRoot: string, prefix = ''): string[] {
  const direct = listFileNames(pagesRoot)
    .filter((name) => name.endsWith('.md') && name !== 'index.md' && name !== 'log.md')
    .map((name) => `${prefix}${name.slice(0, -'.md'.length)}`);
  const nested = listDirectoryNames(pagesRoot).flatMap((name) =>
    listKnowledgePageIds(join(pagesRoot, name), `${prefix}${name}/`)
  );

  const ids = [...direct, ...nested].sort();
  for (const id of ids) {
    if (!KnowledgeProposalPageIdSchema.safeParse(id).success) {
      throw new Error(`Knowledge Page id is invalid: ${id}.`);
    }
  }
  return ids;
}

/**
 * Reads the exact pages from one current immutable Notebook revision.
 *
 * @param workspaceRoot Published workspace root.
 * @returns Canonical pages in file-name order.
 */
export function readWorkspaceKnowledgePages(
  workspaceRoot: string,
  selection: WorkspaceNotebookSelection
): KnowledgeNotebookPage[] {
  if (selection.workspaceRoot !== workspaceRoot)
    throw new Error('Workspace Knowledge binding is recovery_required.');
  const notebook = selection.notebook;
  const revision = selection.head.notebookCommit;
  return Object.entries(notebook.readRevision(revision).files)
    .filter(([path]) => !['index.md', 'log.md'].includes(path.split('/').at(-1)!))
    .map(([path, content]) => parseOwnedKnowledgePage(path, path.slice(0, -3), content));
}

/** Selects exact SQL Knowledge authority on the borrowed Workspace connection or retained read handle. */
export function readAdmittedWorkspaceKnowledgeSelection(
  workspaceRoot: string,
  workspaceId: string,
  workspaceDb?: Pick<WorkspaceDb, 'scope' | 'workspaceId' | 'sqlite'>,
  // Immutable content only; the physical handle, default KB and SQL head remain current reads.
  preparedSelection?: WorkspaceNotebookSelection
): WorkspaceNotebookSelection {
  const owner = { kind: 'workspace' as const, workspaceId };
  const sqlite =
    workspaceDb?.sqlite ??
    getWorkspaceProductReadHandle(workspaceFileDbPath(workspaceRoot, workspaceId), owner).sqlite;
  if (workspaceDb && (workspaceDb.scope !== 'workspace' || workspaceDb.workspaceId !== workspaceId))
    throw new Error('Workspace Knowledge binding is recovery_required.');
  const config = readRetainedV1(
    parseJsoncObject(readCanonicalTextFile(join(workspaceRoot, 'config', 'workspace.jsonc'))),
    WorkspaceConfigSchema.parse
  );
  const knowledgeBaseId = config.workspace.defaultKnowledgeBaseId;
  if (!knowledgeBaseId) throw new Error('Workspace Knowledge binding is recovery_required.');
  return readWorkspaceNotebookSelection({
    workspaceRoot,
    workspaceDb: { scope: 'workspace', workspaceId, sqlite },
    knowledgeBaseId,
    preparedSelection,
  });
}

/** Reads original Proposal/Review rows on the borrowed Workspace connection or retained read handle. */
export function readWorkspaceKnowledgeProposalInventory(
  workspaceRoot: string,
  workspaceId: string,
  workspaceDb?: Pick<WorkspaceDb, 'scope' | 'workspaceId' | 'sqlite'>
): {
  knowledgeProposals: KnowledgeProposalRecord[];
  knowledgeProposalReviews: KnowledgeProposalReviewRecord[];
} {
  const steps = readWorkspaceKnowledgeProposalInventoryWithOwners(
    workspaceRoot,
    workspaceId,
    workspaceDb,
    true
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * Reads every original Proposal and ordered Review through bounded id pages and the same verifiers.
 * SQL selection ends before each yield or document/Git verification; no audience grant or atomic
 * cross-family snapshot is created. Cooperative callers must not hold an enclosing transaction.
 */
export function* readWorkspaceKnowledgeProposalInventorySteps(
  workspaceRoot: string,
  workspaceId: string,
  workspaceDb?: Pick<WorkspaceDb, 'scope' | 'workspaceId' | 'sqlite'>
): Generator<
  void,
  {
    knowledgeProposals: KnowledgeProposalRecord[];
    knowledgeProposalReviews: KnowledgeProposalReviewRecord[];
  },
  void
> {
  return yield* readWorkspaceKnowledgeProposalInventoryWithOwners(
    workspaceRoot,
    workspaceId,
    workspaceDb,
    false
  );
}

/** Select original ids together before separate addressed SQL/document/Review verification. */
function* readWorkspaceKnowledgeProposalInventoryWithOwners(
  workspaceRoot: string,
  workspaceId: string,
  workspaceDb: Pick<WorkspaceDb, 'scope' | 'workspaceId' | 'sqlite'> | undefined,
  synchronousIdSelection: boolean
): Generator<void, ReturnType<typeof readWorkspaceKnowledgeProposalInventory>, void> {
  if (workspaceDb && (workspaceDb.scope !== 'workspace' || workspaceDb.workspaceId !== workspaceId))
    throw new Error('Workspace Knowledge Proposal binding is recovery_required.');
  const sqlite =
    workspaceDb?.sqlite ??
    getWorkspaceProductReadHandle(workspaceFileDbPath(workspaceRoot, workspaceId), {
      kind: 'workspace',
      workspaceId,
    }).sqlite;
  const db = { scope: 'workspace' as const, workspaceId, sqlite };
  const knowledgeProposals: KnowledgeProposalRecord[] = [];
  const knowledgeProposalReviews: KnowledgeProposalReviewRecord[] = [];
  const selectedIds = synchronousIdSelection
    ? (sqlite
        .prepare('SELECT proposal_id FROM knowledge_notebook_proposals ORDER BY proposal_id')
        .all() as { proposal_id: string }[])
    : undefined;
  let after: string | undefined;
  for (;;) {
    const rows =
      selectedIds ??
      ((after === undefined
        ? sqlite
            .prepare(
              'SELECT proposal_id FROM knowledge_notebook_proposals ORDER BY proposal_id LIMIT ?'
            )
            .all(CONTROL_PRODUCT_LIMITS.pageRows)
        : sqlite
            .prepare(
              'SELECT proposal_id FROM knowledge_notebook_proposals WHERE proposal_id > ? ORDER BY proposal_id LIMIT ?'
            )
            .all(after, CONTROL_PRODUCT_LIMITS.pageRows)) as { proposal_id: string }[]);
    if (!rows.length) return { knowledgeProposals, knowledgeProposalReviews };
    yield;
    for (const row of rows) {
      const selected = readControlKnowledgeProposal(db, row.proposal_id);
      if (!selected) throw new Error('Workspace Knowledge Proposal is recovery_required.');
      yield;
      const content = selected.proposal.documentContent;
      const bytes = readImmutableContentBytes(
        {
          root: join(workspaceRoot, 'knowledge', 'content'),
          knowledgeBaseId: selected.proposal.knowledgeBaseId,
          mount: content.reference.locator.mount,
        },
        { kind: 'workspace', workspaceId },
        content,
        content.byteLength
      );
      const proposal = parseWorkspaceKnowledgeProposalDocument(
        workspaceRoot,
        workspaceId,
        row.proposal_id,
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      );
      if (
        proposal.baseRevision !== selected.proposal.baseRevision ||
        proposal.candidateRevision !== selected.proposal.candidateRevision ||
        proposal.contentDigest !== selected.proposal.contentDigest
      )
        throw new Error('Workspace Knowledge Proposal is recovery_required.');
      knowledgeProposals.push(proposal);
      knowledgeProposalReviews.push(...selected.reviews);
      yield;
    }
    if (selectedIds) return { knowledgeProposals, knowledgeProposalReviews };
    after = rows.at(-1)!.proposal_id;
  }
}

/** Verifies the exact original Proposal document and its immutable Git candidate through the one parser. */
export function parseWorkspaceKnowledgeProposalDocument(
  workspaceRoot: string,
  workspaceId: string,
  id: string,
  content: string,
  prepared?: {
    readonly notebook: KnowledgeNotebook;
    readonly candidate: Awaited<ReturnType<KnowledgeNotebook['retainedCandidateAsync']>>;
  }
): KnowledgeProposalRecord {
  const fileName = `${id}.md`;
  const path = join(workspaceRoot, 'knowledge', 'proposals', fileName);
  const parsed = parseOkfDocument({ path, content });

  if (!parsed.ok) {
    throw new Error(`Knowledge proposal ${fileName} is invalid.`);
  }

  const sourceReferences = stringListFrontmatterField(parsed.document, 'source_references');
  const producerValue = parsed.document.frontmatter.producer;
  const confidenceValue = parsed.document.frontmatter.confidence;
  if (
    parsed.document.frontmatter.type !== 'proposal' ||
    parsed.document.frontmatter.operation !== 'notebook-change' ||
    parsed.document.frontmatter.review_required !== true ||
    sourceReferences === null ||
    typeof producerValue !== 'object' ||
    producerValue === null ||
    (parsed.document.frontmatter.changes === undefined && typeof confidenceValue !== 'number')
  ) {
    throw new Error(`Knowledge proposal ${id} has invalid immutable metadata.`);
  }

  const notebook =
    prepared?.notebook ??
    new KnowledgeNotebook({
      repositoryPath: join(workspaceRoot, 'knowledge', 'notebook.git'),
    });
  const candidateRevision = requiredFrontmatterString(parsed.document, 'candidate_revision', path);
  const baseRevision = requiredFrontmatterString(parsed.document, 'base_revision', path);
  const changedMetadata = parsed.document.frontmatter.changes;
  if (
    changedMetadata !== undefined &&
    (Object.hasOwn(parsed.document.frontmatter, 'knowledge_page_id') ||
      confidenceValue !== undefined)
  )
    throw new Error('Knowledge Proposal mixes candidate forms.');
  const knowledgePageId =
    changedMetadata === undefined
      ? requiredFrontmatterString(parsed.document, 'knowledge_page_id', path)
      : undefined;
  const candidate = prepared?.candidate ?? notebook.retainedCandidate(id);
  if (
    candidate.revision !== candidateRevision ||
    candidate.parentRevision !== baseRevision ||
    candidate.metadata.authority.kind !== 'proposal' ||
    candidate.metadata.authority.proposalId !== id ||
    knowledgeProposalId(
      { kind: 'workspace', workspaceId },
      candidate.metadata.changeRequest.requestId
    ) !== id
  )
    throw new Error('Knowledge Proposal retained candidate is unavailable.');
  const baseFiles = notebook.readContent(baseRevision);
  const candidateContent = notebook.readContent(candidateRevision);
  const changes =
    changedMetadata === undefined
      ? undefined
      : [...new Set([...Object.keys(baseFiles), ...Object.keys(candidateContent)])]
          .sort()
          .filter((path) => baseFiles[path] !== candidateContent[path])
          .map((path) => ({ path, content: candidateContent[path] ?? null }));
  if (
    changes &&
    !isDeepStrictEqual(
      changedMetadata,
      changes.map(({ path, content }) => ({ path, removed: content === null }))
    )
  )
    throw new Error('Knowledge Proposal changed paths contradict its candidate.');
  // readContent already verifies every exact Page and Source blob in this revision.
  const canonicalPageBytes = knowledgePageId
    ? candidateContent[`${knowledgePageId}.md`]
    : undefined;
  const proposal = KnowledgeProposalRecordSchema.parse({
    id,
    workspaceId,
    operation: 'notebook-change',
    ownerScope: parsed.document.frontmatter.owner_scope,
    baseRevision,
    candidateRevision,
    ...(changes ? { changes } : { knowledgePageId, canonicalPageBytes }),
    contentDigest: requiredFrontmatterString(parsed.document, 'content_digest', path),
    sourceReferences,
    rationale: requiredFrontmatterString(parsed.document, 'rationale', path),
    ...(changes ? {} : { confidence: confidenceValue }),
    producer: producerValue,
    createdAt: requiredFrontmatterString(parsed.document, 'created_at', path),
  });
  const candidateDigest = `sha256:${createHash('sha256')
    .update(
      proposal.changes ? JSON.stringify(proposal.changes) : proposal.canonicalPageBytes!,
      'utf8'
    )
    .digest('hex')}`;
  if (
    proposal.contentDigest !== candidateDigest ||
    !isDeepStrictEqual(proposal.ownerScope, { kind: 'workspace', workspaceId }) ||
    !isDeepStrictEqual(candidate.metadata.producer, proposal.producer)
  ) {
    throw new Error(`Knowledge proposal ${id} does not preserve its canonical bytes.`);
  }
  Object.defineProperty(proposal, retainedProposal, {
    value: { bytes: content, core: structuredClone(proposal) },
  });
  return proposal;
}

/** Checks the same immutable Proposal tuple for canonical inventory and imported history. */
function knowledgeProposalReviewMatches(
  proposal: KnowledgeProposalRecord,
  review: KnowledgeProposalReviewRecord
): boolean {
  return (
    review.workspaceId === proposal.workspaceId &&
    review.knowledgePageId === proposal.knowledgePageId &&
    review.contentDigest === proposal.contentDigest &&
    isDeepStrictEqual(
      review.changedPageIds,
      proposal.changes?.map(({ path }) => path.slice(0, -3))
    ) &&
    review.proposalDigest ===
      `sha256:${createHash('sha256')
        .update(serializeKnowledgeProposalRecord(proposal), 'utf8')
        .digest('hex')}`
  );
}

/**
 * Loads knowledge source registry JSON records.
 *
 * @param workspaceRoot Published workspace root.
 * @param workspaceId Owning workspace id.
 * @param threadIds Known thread ids.
 * @param turnsById Known turns by id.
 * @returns Knowledge source records in file-name order.
 */
function loadKnowledgeSources(
  workspaceRoot: string,
  workspaceId: string,
  threadIds: ReadonlySet<string>,
  turnsById: ReadonlyMap<string, Turn>,
  selection?: WorkspaceNotebookSelection
): KnowledgeSourceRecord[] {
  const owner = {
    dataRoot: dirname(dirname(workspaceRoot)),
    ownerScope: { kind: 'workspace' as const, workspaceId },
  };
  const predecessor = selection
    ? undefined
    : new KnowledgeNotebook({ repositoryPath: join(workspaceRoot, 'knowledge', 'notebook.git') });
  const pointers = selection
    ? readSourcePointers(owner, undefined, selection)
    : new Map(
        Object.entries(predecessor!.readSourcePointers(predecessor!.publishedRevision())).map(
          ([id, content]) => [
            id,
            decodeSourcePointer({
              ownerScope: owner.ownerScope,
              knowledgeBaseId: WorkspaceConfigSchema.parse(
                parseJsoncObject(
                  readCanonicalTextFile(join(workspaceRoot, 'config', 'workspace.jsonc'))
                )
              ).workspace.defaultKnowledgeBaseId!,
              scopeSchemaText: readCanonicalTextFile(
                join(workspaceRoot, 'knowledge', 'schema', 'scope-schema.yaml')
              ),
              id,
              content,
            }),
          ]
        )
      );
  const sources = [...pointers.values()].map(({ source }) =>
    KnowledgeSourceRecordSchema.parse({ ...source, workspaceId })
  );
  for (const source of sources)
    if (
      (source.originatingThreadId !== null && !threadIds.has(source.originatingThreadId)) ||
      (source.originatingTurnId !== null &&
        turnsById.get(source.originatingTurnId)?.threadId !== source.originatingThreadId)
    )
      throw new Error(`Knowledge Source ${source.id} has invalid lineage.`);

  return sources;
}

/**
 * Loads artifacts and reconstructs their content bodies.
 *
 * @param workspaceRoot Published workspace root.
 * @param workspaceId Owning workspace id.
 * @param threadIds Known thread ids.
 * @param turnsById Known turns by id.
 * @returns Artifacts in directory-name order.
 */
export function readWorkspaceArtifacts(
  workspaceRoot: string,
  workspaceId: string,
  threadIds: ReadonlySet<string>,
  turnsById: ReadonlyMap<string, Turn>
): Artifact[] {
  const root = join(workspaceRoot, 'artifacts');

  return listDirectoryNames(root).map((artifactId) => {
    const artifactRoot = join(root, artifactId);
    const metadataPath = join(artifactRoot, 'artifact.json');

    if (!existsSync(metadataPath)) {
      throw new Error(`Canonical artifact directory is missing artifact.json: ${artifactId}.`);
    }

    const rawMetadata = readRetainedV1(
      readJson(metadataPath),
      (record) => record as Record<string, unknown>
    );
    const metadataContent = rawMetadata.content as { body?: unknown; format?: unknown } | undefined;
    const format = metadataContent?.format;

    if (metadataContent && Object.hasOwn(metadataContent, 'body')) {
      throw new Error(`Canonical artifact metadata must not embed content body: ${artifactId}.`);
    }

    if (format !== 'markdown' && format !== 'text' && format !== 'json' && format !== 'file') {
      throw new Error(`Artifact ${artifactId} has an invalid content format.`);
    }

    const metadata = StoredArtifactV1Schema.parse(rawMetadata);
    // Disposable projections can be absent, but retained paths must still be canonical.
    if (format !== 'file') {
      const filesRoot = join(artifactRoot, 'files');
      if (lstatSync(filesRoot, { throwIfNoEntry: false })) {
        assertCanonicalDirectory(filesRoot);
        const projectionPath = join(filesRoot, artifactContentFileName(format));
        if (lstatSync(projectionPath, { throwIfNoEntry: false }))
          assertCanonicalRegularFile(projectionPath);
      }
    }
    const selectedVersion = metadata.version;
    if (!Number.isSafeInteger(selectedVersion) || Number(selectedVersion) < 1)
      throw new Error(`Artifact ${artifactId} has an invalid current version.`);
    let artifact: Artifact;
    try {
      const retained = readArtifactVersionRecord(
        workspaceRoot,
        artifactId,
        Number(selectedVersion)
      ).artifact;
      artifact = ArtifactReaderSchema.parse({
        ...metadata,
        content:
          format === 'file'
            ? metadataContent
            : {
                ...metadataContent,
                body: retained.content.format === 'file' ? undefined : retained.content.body,
              },
      });
      if (
        !isDeepStrictEqual(
          { ...retained, status: artifact.status, updatedAt: artifact.updatedAt },
          artifact
        )
      )
        throw new Error(`Artifact ${artifactId} current-head projection is contradictory.`);
    } catch (cause) {
      throw Object.assign(
        new Error('The retained Artifact version history is unavailable or contradictory.', {
          cause,
        }),
        { code: 'recovery_required' }
      );
    }

    if (
      artifact.id !== artifactId ||
      artifact.workspaceId !== workspaceId ||
      (artifact.threadId !== null && !threadIds.has(artifact.threadId)) ||
      (artifact.turnId !== null && turnsById.get(artifact.turnId)?.threadId !== artifact.threadId)
    ) {
      throw new Error(`Artifact ${artifactId} has invalid lineage.`);
    }

    return artifact;
  });
}

/**
 * Validates every record id used to derive a canonical file or directory path.
 *
 * @param records Workspace records about to be published.
 * @throws Error when an id is not a safe canonical owner path.
 */
function assertSafeWorkspaceFileRecordIds(records: FileOwnedWorkspaceRecords): void {
  assertSafeWorkspacePathSegment(records.workspace.id, 'Workspace id');
  for (const artifact of records.artifacts)
    assertSafeWorkspacePathSegment(artifact.id, 'Artifact id');
}

/**
 * Rejects canonical directory parents that would redirect writes through a link.
 *
 * @param workspaceRoot Resolved workspace root.
 * @throws Error when an existing canonical directory parent is a link or non-directory.
 */
function assertExistingWorkspaceDirectoryParents(workspaceRoot: string): void {
  for (const path of [
    workspaceRoot,
    join(workspaceRoot, 'threads'),
    join(workspaceRoot, 'knowledge'),
    join(workspaceRoot, 'sources'),
    join(workspaceRoot, 'artifacts'),
    join(workspaceRoot, 'reviews'),
    join(workspaceRoot, 'runtime'),
    join(workspaceRoot, 'runtime', 'launches'),
  ]) {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      assertCanonicalDirectory(path);
    }
  }
}

/**
 * Publishes one absent record directory by renaming a same-filesystem staging directory.
 *
 * A crash before the rename leaves only `workspaces/.staging`, which the next load deletes.
 * Callers update an existing destination in place. This function does not delete a destination.
 *
 * @param workspaceRoot Resolved workspace root. Staging is created beside that root.
 * @param destination Absent canonical directory.
 * @param writeContents Writes the complete directory under the staging path.
 */
export function publishNewRecordDirectory(
  workspaceRoot: string,
  destination: string,
  writeContents: (directory: string) => void
): void {
  const stagingRoot = join(dirname(workspaceRoot), '.staging', `record-${randomUUID()}`);
  const stagingParent = dirname(stagingRoot);

  mkdirSync(stagingParent, { recursive: true });
  assertCanonicalDirectory(stagingParent);
  try {
    mkdirSync(stagingRoot, { mode: 0o700 });
    assertCanonicalDirectory(stagingRoot);
    try {
      writeContents(stagingRoot);
    } catch (error) {
      // A staged leaf is not a published record. Its failure leaves the canonical owner absent.
      if (error instanceof CanonicalPublicationError) throw error.cause;
      throw error;
    }
    publishCanonicalPath(stagingRoot, destination);
  } catch (error) {
    rmSync(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Publishes only original inputs before native Turn admission; metadata and histories never enter files. */
export function publishTurnFileInputs(
  workspaceRoot: string,
  turn: Turn,
  sources?: readonly string[]
): void {
  if (!turn.fileInputs?.length) return;
  if (!sources || sources.length !== turn.fileInputs.length)
    throw new Error('Turn input publication requires its exact private originals.');
  const root = join(workspaceRoot, 'threads', turn.threadId, 'turns', turn.id);
  ensureCanonicalDirectory(dirname(root));
  if (existsSync(root))
    throw new Error('Turn input destination already exists; inspection is required.');
  publishNewRecordDirectory(workspaceRoot, root, (stage) => {
    for (const [ordinal, input] of turn.fileInputs!.entries()) {
      const measured = measureCanonicalFile(sources[ordinal]!);
      if (measured.byteLength !== input.sizeBytes || measured.contentDigest !== input.contentDigest)
        throw new Error('Turn original input is recovery_required.');
      const destination = join(stage, 'inputs', String(ordinal), 'payload');
      ensureCanonicalDirectory(dirname(destination));
      publishCanonicalPath(sources[ordinal]!, destination);
    }
  });
  verifyTurnFileInputs(workspaceRoot, turn);
}

/** Resolves one stable input ordinal under its exact receiving Turn. Names are never path segments. */
export function turnFilePayloadPath(
  workspaceRoot: string,
  threadId: string,
  turnId: string,
  ordinal: number
): string {
  assertSafeWorkspacePathSegment(threadId, 'Input Thread id');
  assertSafeWorkspacePathSegment(turnId, 'Input Turn id');
  if (!Number.isSafeInteger(ordinal) || ordinal < 0)
    throw new Error('Turn input ordinal is invalid.');
  return join(
    workspaceRoot,
    'threads',
    threadId,
    'turns',
    turnId,
    'inputs',
    String(ordinal),
    'payload'
  );
}

/** Proves exactly one addressed canonical original, without rescanning other Turn inputs. */
export function verifyTurnFileInput(workspaceRoot: string, turn: Turn, ordinal: number): void {
  const input =
    Number.isSafeInteger(ordinal) && ordinal >= 0 ? turn.fileInputs?.[ordinal] : undefined;
  if (!input) throw new Error('Turn input original is unavailable.');
  const path = turnFilePayloadPath(workspaceRoot, turn.threadId, turn.id, ordinal);
  let parent = dirname(path);
  for (let level = 0; level < 7; level += 1) {
    assertCanonicalDirectory(parent);
    parent = dirname(parent);
  }
  assertCanonicalRegularFile(path);
  if (lstatSync(path).nlink !== 1)
    throw new Error('Turn input original must have one canonical owner.');
  const measured = measureCanonicalFile(path);
  if (measured.byteLength !== input.sizeBytes || measured.contentDigest !== input.contentDigest)
    throw new Error('Turn original input is recovery_required.');
}

/** Proves retained originals before replay, restart, export, or imported publication can use their inventory. */
export function verifyTurnFileInputs(workspaceRoot: string, turn: Turn): void {
  for (const ordinal of (turn.fileInputs ?? []).keys())
    verifyTurnFileInput(workspaceRoot, turn, ordinal);
}

/** Installs a complete Artifact and its immutable v1 together on the synchronous Files path. */
export function publishArtifactFileRecord(input: {
  readonly workspaceRoot: string;
  readonly record: ArtifactVersionRecord;
  readonly payloadPath?: string;
}): void {
  const record = ArtifactVersionRecordSchema.parse(input.record);
  const artifact = record.artifact;
  if (artifact.version !== 1)
    throw new Error('Initial Artifact publication requires its exact admitted v1 record.');
  const validated = artifactFilePayloadPath(input.workspaceRoot, artifact.id, 1);
  const artifactRoot = dirname(dirname(dirname(validated)));
  ensureCanonicalDirectory(dirname(artifactRoot));
  if (lstatSync(artifactRoot, { throwIfNoEntry: false }))
    throw new Error('The immutable Artifact already exists.');
  const stagingRoot = join(dirname(input.workspaceRoot), '.staging');
  ensureCanonicalDirectory(stagingRoot);
  const stage = createPrivateTreeSync(stagingRoot, 'artifact-version-');
  try {
    stageArtifactVersionRecord(join(stage, 'versions', '1'), record, input.payloadPath);
    writeArtifactDirectory(stage, artifact);
    publishCanonicalPath(stage, artifactRoot);
  } finally {
    removePrivateTreeSync(stage);
  }
}

/**
 * Writes one Artifact directory's metadata and body.
 *
 * @param artifactRoot Existing Artifact directory, either canonical or staged.
 * @param artifact Artifact record to write.
 */
function writeArtifactDirectory(artifactRoot: string, artifact: Artifact): void {
  if (artifact.content.format === 'file') {
    ensureCanonicalDirectory(artifactRoot);
    const payload = join(artifactRoot, 'versions', String(artifact.version), 'payload');
    assertCanonicalRegularFile(payload);
    if (lstatSync(payload).size !== artifact.content.byteLength) {
      throw new Error('The Artifact file payload length is inconsistent.');
    }
    writeRetainedDescriptiveJson(
      join(artifactRoot, 'artifact.json'),
      artifact,
      StoredArtifactV1Schema
    );
    return;
  }
  const filesRoot = join(artifactRoot, 'files');
  const contentFileName = artifactContentFileName(artifact.content.format);

  ensureCanonicalDirectory(artifactRoot);
  ensureCanonicalDirectory(filesRoot);
  for (const staleFileName of ['content.md', 'content.txt', 'content.json']) {
    if (staleFileName !== contentFileName) {
      rmSync(join(filesRoot, staleFileName), { force: true });
    }
  }
  writeRetainedDescriptiveJson(
    join(artifactRoot, 'artifact.json'),
    {
      ...artifact,
      content: { format: artifact.content.format },
    },
    StoredArtifactV1Schema
  );
  writeFileAtomic(join(filesRoot, contentFileName), artifact.content.body);
}

/** Normalizes a Proposal without losing its already verified immutable source bytes. */
function parseRetainedKnowledgeProposal(value: unknown): KnowledgeProposalRecord {
  const proposal = KnowledgeProposalRecordSchema.parse(value);
  if (typeof value === 'object' && value !== null) {
    const retained = (value as { [retainedProposal]?: unknown })[retainedProposal];
    if (retained) Object.defineProperty(proposal, retainedProposal, { value: retained });
  }
  return proposal;
}

/**
 * Writes artifact metadata and bodies.
 *
 * @param workspaceRoot Resolved workspace root.
 * @param records Current workspace records.
 * @param initialArtifact Actual admitted v1 record for an absent Artifact directory.
 */
function writeArtifacts(
  workspaceRoot: string,
  records: FileOwnedWorkspaceRecords,
  initialArtifact?: { readonly record: ArtifactVersionRecord; readonly payloadPath?: string }
): void {
  const artifactsRoot = join(workspaceRoot, 'artifacts');
  const expectedArtifactIds = new Set(records.artifacts.map((artifact) => artifact.id));

  ensureCanonicalDirectory(artifactsRoot);
  removeStaleDirectories(artifactsRoot, expectedArtifactIds);

  if (initialArtifact) {
    const record = ArtifactVersionRecordSchema.parse(initialArtifact.record);
    if (
      record.artifact.version !== 1 ||
      record.artifact.workspaceId !== records.workspace.id ||
      !records.artifacts.some((artifact) => isDeepStrictEqual(artifact, record.artifact))
    )
      throw new Error('Initial Artifact publication requires its exact admitted v1 record.');
    if (lstatSync(join(artifactsRoot, record.artifact.id), { throwIfNoEntry: false }))
      throw new Error('The immutable Artifact already exists.');
  }
  for (const artifact of records.artifacts) {
    const artifactRoot = join(artifactsRoot, artifact.id);
    if (lstatSync(artifactRoot, { throwIfNoEntry: false })) {
      const publishedHead = readRetainedV1(
        readJson(join(artifactRoot, 'artifact.json')),
        StoredArtifactV1Schema.parse
      );
      if (publishedHead.version > artifact.version) continue;
      const retained = readArtifactVersionRecord(
        workspaceRoot,
        artifact.id,
        artifact.version
      ).artifact;
      if (
        !isDeepStrictEqual(
          { ...retained, status: artifact.status, updatedAt: artifact.updatedAt },
          artifact
        )
      )
        throw new Error('The Artifact current-head projection is contradictory.');
      writeArtifactDirectory(artifactRoot, {
        ...retained,
        status: artifact.status,
        updatedAt: artifact.updatedAt,
      });
      continue;
    }
    if (!initialArtifact || initialArtifact.record.artifact.id !== artifact.id)
      throw new Error('Initial Artifact publication requires its admitted immutable version.');
    publishArtifactFileRecord({
      workspaceRoot,
      record: initialArtifact.record,
      ...(initialArtifact.payloadPath && { payloadPath: initialArtifact.payloadPath }),
    });
  }
}

/**
 * Returns the canonical content file for one artifact format.
 *
 * @param format Artifact content format.
 * @returns Artifact content file name.
 */
export function artifactContentFileName(format: Artifact['content']['format']): string {
  return format === 'markdown' ? 'content.md' : format === 'text' ? 'content.txt' : 'content.json';
}

/**
 * Reads one JSON file.
 *
 * @param path JSON file path.
 * @returns Parsed JSON value.
 */
function readJson(path: string): unknown {
  return JSON.parse(readCanonicalTextFile(path)) as unknown;
}

/**
 * Reads non-empty JSONL rows from one optional file.
 *
 * @param path JSONL file path.
 * @param repairFinalFragment Whether to drop one syntactically incomplete final fragment.
 * @returns Parsed row values.
 */
export function readCanonicalJsonLines(path: string, repairFinalFragment = false): unknown[] {
  const metadata = lstatSync(path, { throwIfNoEntry: false });

  if (!metadata) {
    return [];
  }

  const content = readCanonicalFile(path);
  const values: unknown[] = [];
  let rowStart = 0;

  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== 0x0a) {
      continue;
    }
    const row = content.subarray(rowStart, index);
    if (row.length > 0) {
      values.push(JSON.parse(row.toString('utf8')) as unknown);
    }
    rowStart = index + 1;
  }

  if (rowStart < content.length) {
    const finalRow = content.subarray(rowStart);
    const finalRowText = finalRow.toString('utf8');
    try {
      values.push(JSON.parse(finalRowText) as unknown);
    } catch (error) {
      if (!repairFinalFragment || !isIncompleteJsonFragment(error, finalRowText)) {
        throw error;
      }
      writeFileAtomic(path, content.subarray(0, rowStart));
      return values;
    }

    if (repairFinalFragment) {
      writeFileAtomic(path, Buffer.concat([content, Buffer.from('\n')]));
    }
  }

  return values;
}

/**
 * Distinguishes an interrupted JSON tail from a complete malformed token.
 *
 * @param error JSON parser error.
 * @param fragment Unterminated final row text.
 * @returns True only when parsing stopped at the physical end of the fragment.
 */
function isIncompleteJsonFragment(error: unknown, fragment: string): boolean {
  if (!(error instanceof SyntaxError)) {
    return false;
  }
  if (/unexpected end|unterminated/i.test(error.message)) {
    return true;
  }
  const position = /position (\d+)/i.exec(error.message)?.[1];
  return position !== undefined && Number(position) >= fragment.length;
}

/**
 * Ensures an existing append log ends at a complete newline-delimited record.
 *
 * @param path Canonical append-log path.
 */
function normalizeAppendBoundary(path: string): void {
  const metadata = lstatSync(path, { throwIfNoEntry: false });

  if (!metadata) {
    return;
  }

  assertCanonicalRegularFile(path);
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  let incomplete = false;
  try {
    const current = fstatSync(descriptor);
    if (!current.isFile()) throw new Error(`Canonical path must be a regular file: ${path}.`);
    // Completed logs need only their last byte; full parsing is reserved for tail recovery.
    if (current.size > 0) {
      const tail = Buffer.allocUnsafe(1);
      if (readSync(descriptor, tail, 0, 1, current.size - 1) !== 1)
        throw new Error(`Canonical append boundary could not be read: ${path}.`);
      incomplete = tail[0] !== 0x0a;
    }
  } finally {
    closeSync(descriptor);
  }
  if (incomplete) {
    readCanonicalJsonLines(path, true);
  }
}

/**
 * Appends canonical text without following a symbolic-link target.
 *
 * @param path Target append-log path.
 * @param content Complete text to append.
 */
export function appendCanonicalTextFile(path: string, content: string): void {
  const bytes = Buffer.from(content);
  const reservation = reserveCanonicalFileWrite(bytes.byteLength);
  let descriptor: number | undefined;
  let safeToRelease = true;
  try {
    normalizeAppendBoundary(path);
    const metadata = lstatSync(path, { throwIfNoEntry: false });
    if (metadata) assertCanonicalRegularFile(path);
    try {
      descriptor = openSync(
        path,
        constants.O_WRONLY |
          constants.O_APPEND |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
        0o600
      );
    } catch (error) {
      throwCanonicalLinkError(path, error);
    }
    safeToRelease = false;
    if (!fstatSync(descriptor).isFile())
      throw new Error(`Canonical path must be a regular file: ${path}.`);
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error(`Canonical append made no progress: ${path}.`);
      reservation?.recordWritten(written);
      offset += written;
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    syncCanonicalDirectory(dirname(path));
    reservation?.assertAvailable();
    safeToRelease = true;
  } finally {
    try {
      if (descriptor !== undefined) closeSync(descriptor);
    } finally {
      if (safeToRelease) reservation?.release();
    }
  }
}

/** Preserves owned annotations while replacing known fields; append-order arrays retain their member annotations. */
export function preserveDescriptiveRecord(raw: unknown, previous: unknown, next: unknown): unknown {
  if (Array.isArray(next)) {
    return next.map((value, index) =>
      preserveDescriptiveRecord(
        Array.isArray(raw) ? raw[index] : undefined,
        Array.isArray(previous) ? previous[index] : undefined,
        value
      )
    );
  }
  if (
    typeof next !== 'object' ||
    next === null ||
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    typeof previous !== 'object' ||
    previous === null ||
    Array.isArray(previous)
  )
    return next;
  const old = previous as Record<string, unknown>;
  const replacement = next as Record<string, unknown>;
  if (['kind', 'type', 'id'].some((key) => old[key] !== undefined && old[key] !== replacement[key]))
    return next;
  const retained = { ...raw } as Record<string, unknown>;
  for (const key of Object.keys(old)) delete retained[key];
  for (const [key, value] of Object.entries(replacement))
    Object.defineProperty(retained, key, {
      value: preserveDescriptiveRecord((raw as Record<string, unknown>)[key], old[key], value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return retained;
}

/** Adds the retained marker and checks existing versions before the ordinary annotation-preserving rewrite. */
function writeRetainedDescriptiveJson(path: string, next: object, schema: z.ZodType): void {
  writeOwnedDescriptiveJson(
    path,
    writeRetainedV1(next),
    z.preprocess((record) => readRetainedV1(record, (value) => value), schema)
  );
}

/** Validates an existing owned record before preserving annotations on its normal rewrite. */
export function writeOwnedDescriptiveJson(path: string, next: unknown, schema: z.ZodType): void {
  const previous = existsSync(path) ? readJson(path) : undefined;
  const core = schema.parse(next);
  const oldCore = previous === undefined ? undefined : schema.parse(previous);
  if (previous !== undefined && isDeepStrictEqual(oldCore, core)) return;
  writeJsonAtomic(path, preserveDescriptiveRecord(previous, oldCore, core));
}

/**
 * Writes formatted JSON through an atomic same-directory rename.
 *
 * @param path Target JSON path.
 * @param value JSON-compatible record.
 */
function writeJsonAtomic(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Claims one id inside a globally keyed in-memory record family.
 *
 * @param ids Already claimed ids.
 * @param id Candidate id.
 * @param family Human-readable record family.
 * @throws Error when the id already belongs to another canonical record.
 */
function claimGlobalId(ids: Set<string>, id: string, family: string): void {
  if (ids.has(id)) {
    throw new Error(`Duplicate global ${family} id: ${id}.`);
  }
  ids.add(id);
}

/**
 * Reads one required string frontmatter field.
 *
 * @param document Parsed OKF document.
 * @param field Required field name.
 * @param path Source Markdown path.
 * @returns Non-empty string field.
 */
function requiredFrontmatterString(
  document: Parameters<typeof stringFrontmatterField>[0],
  field: string,
  path: string
): string {
  const value = stringFrontmatterField(document, field);

  if (!value) {
    throw new Error(`Canonical Markdown record ${path} is missing ${field}.`);
  }

  return value;
}

/** Fixed outer v1 metadata; the embedded versioned AEP retains its own safety and digest checks. */
const StoredAgentEnvironmentSnapshotV1Schema = z
  .object({
    snapshotId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    turnId: TurnIdSchema,
    threadId: ThreadIdSchema,
    launchId: LaunchIdSchema,
    agentId: z.string().min(1),
    packageId: z.string().min(1),
    runtimeKind: z.string().min(1),
    backendKind: z.string().min(1),
    contentDigest: z.string().min(1),
    snapshot: z.record(z.string(), z.any()),
    createdAt: TimestampSchema,
  })
  .strip();

/** Durable Workspace-owned AEP snapshot record with its validated known-field V4 view. */
export type AgentEnvironmentPackageSnapshotRecord = Omit<
  AppApiAgentEnvironmentPackageSnapshotRecord,
  'snapshot'
> & { readonly snapshot: AgentEnvironmentPackage };

/** Ledger read with digest-verified original JSON for integrity and owned same-identity serialization, excluded from public projections. */
export type AgentEnvironmentPackageSnapshotReadRecord = AgentEnvironmentPackageSnapshotRecord & {
  /** Known core has passed the current schema; ignored stored content remains for integrity, same-identity storage and evidence export. */
  readonly retainedSnapshot: AgentEnvironmentPackage;
};

/** Local write-intent failure whose decoder cause stays private at publication. */
export class AgentEnvironmentSnapshotPreparationError extends Error {
  /** @param cause Private construction or validation failure. */
  constructor(cause: unknown) {
    super('The agent environment snapshot could not be prepared.', { cause });
  }
}

/** Established retained-file decoding failure, separate from snapshot preparation. */
export class AgentEnvironmentSnapshotReadError extends Error {
  /** @param cause Private retained-file decoder failure. */
  constructor(cause: unknown) {
    super('The retained record could not be read.', { cause });
  }
}

/**
 * Lists redacted AEP snapshots for workspace export.
 *
 * @param workspaceDb Open workspace database.
 * @param workspaceId Workspace id.
 * @returns Exportable snapshot records in stable storage order.
 */
export function listExportableAgentEnvironmentPackageSnapshots(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): AgentEnvironmentPackageSnapshotReadRecord[] {
  assertWorkspaceOwner(workspaceDb, workspaceId);
  const root = launchesRoot(workspaceDb);

  if (!existsSync(root)) {
    return [];
  }
  if (!lstatSync(root).isDirectory()) {
    throw new Error('Agent environment package session root must be a directory.');
  }

  const records: AgentEnvironmentPackageSnapshotReadRecord[] = [];
  for (const sessionEntry of readdirSync(root, { withFileTypes: true })) {
    if (sessionEntry.isSymbolicLink()) {
      throw new Error(`Agent environment package session path is symbolic: ${sessionEntry.name}`);
    }
    if (!sessionEntry.isDirectory()) {
      continue;
    }

    const snapshotsRoot = join(root, sessionEntry.name, 'aep-snapshots');
    if (!existsSync(snapshotsRoot)) {
      continue;
    }
    if (!lstatSync(snapshotsRoot).isDirectory()) {
      throw new Error(
        `Agent environment package snapshot root must be a directory: ${sessionEntry.name}`
      );
    }

    for (const snapshotEntry of readdirSync(snapshotsRoot, { withFileTypes: true })) {
      if (snapshotEntry.isSymbolicLink()) {
        throw new Error(
          `Agent environment package snapshot path is symbolic: ${snapshotEntry.name}`
        );
      }
      if (!snapshotEntry.isFile() || !snapshotEntry.name.endsWith('.json')) {
        continue;
      }

      const snapshotId = snapshotEntry.name.slice(0, -'.json'.length);
      records.push(
        readSnapshotRecord(
          workspaceDb,
          join(snapshotsRoot, snapshotEntry.name),
          sessionEntry.name,
          snapshotId
        )
      );
    }
  }

  records.sort(
    (left, right) =>
      compareCodeUnits(left.createdAt, right.createdAt) ||
      compareCodeUnits(left.snapshotId, right.snapshotId)
  );

  const snapshotIds = new Set<string>();
  for (const record of records) {
    if (snapshotIds.has(record.snapshotId)) {
      throw new Error(`Duplicate agent environment package snapshot: ${record.snapshotId}`);
    }
    snapshotIds.add(record.snapshotId);
  }

  return records;
}

/**
 * Reads and validates one canonical snapshot file.
 *
 * @param workspaceDb Workspace that owns the snapshot.
 * @param path Canonical snapshot file path.
 * @param launchId Parent launch directory name.
 * @param snapshotId Snapshot file name without extension.
 * @returns Validated snapshot record.
 */
export function readSnapshotRecord(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  path: string,
  launchId: string,
  snapshotId: string
): AgentEnvironmentPackageSnapshotReadRecord {
  if (!lstatSync(path).isFile()) {
    throw new Error(`Agent environment package snapshot is not a regular file: ${snapshotId}`);
  }
  let record: AgentEnvironmentPackageSnapshotReadRecord;
  // Marker refusal is a retained decode failure, with the same private cause as malformed JSON.
  try {
    record = readRetainedV1(JSON.parse(readFileSync(path, 'utf8')), (value) =>
      validateSnapshotRecord(workspaceDb, value)
    );
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError || cause instanceof TypeError) {
      throw new AgentEnvironmentSnapshotReadError(cause);
    }
    throw cause;
  }

  if (record.launchId !== launchId || record.snapshotId !== snapshotId) {
    throw new Error(`Agent environment package snapshot path mismatch: ${snapshotId}`);
  }

  return record;
}

/** Off-loop async variant of {@link readSnapshotRecord} that keeps disk I/O off the control loop. */
export async function readSnapshotRecordAsync(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  path: string,
  launchId: string,
  snapshotId: string
): Promise<AgentEnvironmentPackageSnapshotReadRecord> {
  if (!(await lstatAsync(path)).isFile()) {
    throw new Error(`Agent environment package snapshot is not a regular file: ${snapshotId}`);
  }
  const raw = await readFileAsync(path, 'utf8');
  let record: AgentEnvironmentPackageSnapshotReadRecord;
  try {
    record = readRetainedV1(JSON.parse(raw), (value) => validateSnapshotRecord(workspaceDb, value));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError || cause instanceof TypeError) {
      throw new AgentEnvironmentSnapshotReadError(cause);
    }
    throw cause;
  }

  if (record.launchId !== launchId || record.snapshotId !== snapshotId) {
    throw new Error(`Agent environment package snapshot path mismatch: ${snapshotId}`);
  }

  return record;
}

/**
 * Parses one retained snapshot record and verifies its original digest and complete AEP lineage.
 *
 * @param workspaceDb Workspace that owns the snapshot.
 * @param value Candidate snapshot record.
 * @returns Validated record with a parsed Agent Environment Package.
 * @throws Error for unsafe original evidence, invalid integrity or lineage, or changed retained core.
 */
export function validateSnapshotRecord(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  value: unknown
): AgentEnvironmentPackageSnapshotReadRecord {
  const candidate = value as AgentEnvironmentPackageSnapshotReadRecord;
  const hasRetainedSnapshot =
    candidate &&
    typeof candidate === 'object' &&
    Object.getOwnPropertyDescriptor(candidate, 'retainedSnapshot')?.enumerable === false;
  const parsed = StoredAgentEnvironmentSnapshotV1Schema.parse(
    hasRetainedSnapshot ? { ...candidate, snapshot: candidate.retainedSnapshot } : value
  );
  // Retained identity covers the stored value; normalization may discard ignored extensions.
  if (parsed.contentDigest !== snapshotDigest(parsed.snapshot)) {
    throw new Error(`Agent environment package snapshot digest mismatch: ${parsed.snapshotId}`);
  }
  const snapshot = RetainedAgentEnvironmentPackageSchema.parse(parsed.snapshot);
  if (
    hasRetainedSnapshot &&
    !isDeepStrictEqual(snapshot, RetainedAgentEnvironmentPackageSchema.parse(candidate.snapshot))
  ) {
    throw new Error(
      `Agent environment package snapshot retained core mismatch: ${parsed.snapshotId}`
    );
  }
  // Check the original before granting preservation eligibility; normalization hides unknown unsafe fields.
  if (
    !isDeepStrictEqual(
      parsed.snapshot,
      redactAgentEnvironmentPackageSnapshot(parsed.snapshot as AgentEnvironmentPackage)
    )
  ) {
    throw new Error(`Agent environment package snapshot is not redacted: ${parsed.snapshotId}`);
  }
  const record: AgentEnvironmentPackageSnapshotRecord = { ...parsed, snapshot };

  assertWorkspaceOwner(workspaceDb, record.workspaceId);
  assertPathSegment(record.launchId, 'launch ID');
  assertPathSegment(record.snapshotId, 'snapshot id');

  if (
    record.snapshotId !== snapshot.snapshotId ||
    record.workspaceId !== snapshot.scope.workspaceId ||
    record.turnId !== snapshot.scope.turnId ||
    record.threadId !== snapshot.scope.threadId ||
    record.launchId !== snapshot.scope.launchId ||
    record.agentId !== snapshot.agent.agentId ||
    record.packageId !== snapshot.packageId ||
    record.runtimeKind !== snapshot.agent.runtimeKind ||
    record.backendKind !== snapshot.backend.preferred
  ) {
    throw new Error(`Agent environment package snapshot lineage mismatch: ${record.snapshotId}`);
  }

  // Same-identity storage and evidence export retain this digest-covered representation.
  // Execution and public consumers use only the normalized snapshot.
  return Object.defineProperty(record, 'retainedSnapshot', {
    value: parsed.snapshot,
  }) as AgentEnvironmentPackageSnapshotReadRecord;
}

/**
 * Resolves the workspace-owned launch directory.
 *
 * @param workspaceDb Workspace ownership metadata.
 * @returns Absolute launch root.
 */
export function launchesRoot(workspaceDb: WorkspaceDb): string {
  return launchesRootAtDatabasePath(workspaceDb.sqlite.name);
}

/** Resolves only the immutable-file namespace; this path grants no database ownership. */
export function launchesRootAtDatabasePath(databasePath: string): string {
  return join(dirname(dirname(databasePath)), 'runtime', 'launches');
}

/**
 * Hashes one stored snapshot value using the existing public digest format.
 *
 * @param snapshot Stored snapshot value before package-reader normalization.
 * @returns Lowercase SHA-256 digest.
 */
export function snapshotDigest(snapshot: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

/**
 * Verifies that one API workspace scope matches the open workspace owner.
 *
 * @param workspaceDb Open workspace database metadata.
 * @param workspaceId Workspace id supplied by the record or caller.
 */
export function assertWorkspaceOwner(
  workspaceDb: Pick<WorkspaceDb, 'workspaceId'>,
  workspaceId: string
): void {
  if (workspaceId !== workspaceDb.workspaceId) {
    throw new Error(`Agent environment package snapshot workspace mismatch: ${workspaceId}`);
  }
}

/**
 * Rejects ids that would create nested or escaped canonical paths.
 *
 * @param value Candidate file or directory id.
 * @param label Human-readable id label.
 */
export function assertPathSegment(value: string, label: string): void {
  if (value === '.' || value === '..' || /[\\/\0]/.test(value)) {
    throw new Error(`Agent environment package ${label} is not a safe path segment.`);
  }
}

/** Minimal serializable Artifact origin facts passed into off-Main Workspace product projections (MT-05). */
export interface WorkspaceProjectionArtifactOriginInput {
  readonly id: string;
  readonly originKind: 'imported' | 'turn-output';
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly originThreadId: string | null;
  readonly originTurnId: string | null;
  readonly updatedAt: string;
  readonly summary: string | null;
}

/** Input to the off-Main Storage Read Worker Workspace product projection (MT-05). */
export interface WorkspaceProductProjectionInput {
  readonly workspaceId: string;
  readonly mode: 'metadata' | 'list' | 'read' | 'dashboard';
  readonly viewer?: {
    readonly userId: string;
    readonly administratorEligible: boolean;
    readonly personalWorkspaceId?: string | undefined;
    readonly policy: PolicyDocumentV1 | null;
    readonly hasPolicyProjection: boolean;
    readonly policyUnavailable?: boolean | undefined;
    readonly approvalDecisionAuthorized?: boolean | undefined;
    readonly turnDecisionAuthorized?: boolean | undefined;
    readonly artifactOrigins?: readonly WorkspaceProjectionArtifactOriginInput[] | undefined;
  };
}

/** Fully materialized Workspace metadata + bounded projection returned by the Storage Read Worker (MT-05). */
export type WorkspaceProductProjectionResult =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'ready';
      readonly metadata: Omit<z.infer<typeof WorkspaceRecordSchema>, 'counts'>;
      readonly totalThreadCount?: number | undefined;
      readonly visibleThreadCount?: number | undefined;
      readonly visibleOutputArtifactIds?: readonly string[] | undefined;
      readonly dashboard?:
        | {
            readonly recentThreads: readonly z.infer<typeof ThreadSchema>[];
            readonly activeWork: readonly {
              readonly threadId: string;
              readonly title: string;
              readonly status: z.infer<typeof TurnSchemaType>['status'];
              readonly agentId: string | null;
              readonly summary: string | null;
              readonly updatedAt: string;
            }[];
            readonly recentCompletions: readonly {
              readonly threadId: string;
              readonly title: string;
              readonly turnId: string;
              readonly completedAt: string;
              readonly artifactCount: number;
              readonly summary: string | null;
            }[];
            readonly attentionNeeded: readonly {
              readonly threadId: string;
              readonly title: string;
              readonly turnId: string;
              readonly kind: 'approval' | 'question' | 'failed' | 'interrupted' | 'cancelled';
              readonly itemId: string | null;
              readonly summary: string;
              readonly updatedAt: string;
            }[];
          }
        | undefined;
    };

const EMPTY_PROJECTION_POLICY_DOCUMENT: PolicyDocumentV1 = {
  schemaVersion: 1,
  statements: [],
};

function insertBoundedTop<T>(
  list: T[],
  candidate: T,
  limit: number,
  compare: (left: T, right: T) => number
): void {
  let index = list.length;
  for (let i = 0; i < list.length; i += 1) {
    if (compare(candidate, list[i]!) < 0) {
      index = i;
      break;
    }
  }
  if (index >= limit) return;
  list.splice(index, 0, candidate);
  if (list.length > limit) list.length = limit;
}

/**
 * Evaluates Workspace metadata, list counts, or viewer-filtered read/dashboard projections
 * inside one verified Storage Read Worker snapshot without materializing every record on Main (MT-05).
 */
export function readWorkspaceProductProjectionInWorker(
  dataRoot: string,
  sqlite: Database.Database,
  input: WorkspaceProductProjectionInput,
  reviewArtifactIds: ReadonlySet<string>
): WorkspaceProductProjectionResult {
  const { workspaceId, mode } = input;
  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  const scope: NativeProductScope = {
    ...nativeProductScope(dataRoot, { kind: 'workspace', workspaceId }),
    sqlite,
  };
  const native = readNativeProduct(scope, 'workspace', workspaceId);
  if (!native) return { kind: 'missing' };
  const system = WorkspaceSystemRecordSchema.parse(native.record);
  const config = WorkspaceConfigSchema.parse(
    parseJsonc(readCanonicalTextFile(join(workspaceRoot, 'config', 'workspace.jsonc')))
  );
  const metadata: Omit<z.infer<typeof WorkspaceRecordSchema>, 'counts'> = {
    ...system,
    status: workspaceProductStatus(workspaceRoot, workspaceId),
    name: config.workspace.name,
  };
  if (mode === 'metadata') {
    return { kind: 'ready', metadata };
  }
  if (mode === 'list') {
    let totalThreadCount = 0;
    for (const page of readNativeProductPages(scope, 'thread')) {
      totalThreadCount += page.length;
    }
    return { kind: 'ready', metadata, totalThreadCount };
  }
  const viewer = input.viewer;
  if (!viewer) {
    throw new Error(`Workspace product projection mode ${mode} requires viewer context.`);
  }
  const authoredPolicy = config.workspace.policy?.mediation ?? EMPTY_PROJECTION_POLICY_DOCUMENT;
  const failClosedAllThreads =
    viewer.policyUnavailable === true ||
    (viewer.policy === null && viewer.hasPolicyProjection && authoredPolicy.statements.length > 0);
  const effectivePolicy: PolicyDocumentV1 =
    viewer.policy !== null ? viewer.policy : EMPTY_PROJECTION_POLICY_DOCUMENT;
  const personalWorkspaceId = metadata.kind === 'personal' ? viewer.personalWorkspaceId : undefined;
  const threadCache = new Map<string, z.infer<typeof ThreadSchema>>();
  const getThreadInSnapshot = (targetWorkspaceId: string, threadId: string) => {
    if (targetWorkspaceId !== workspaceId) {
      throw new Error(`Thread not found: ${threadId}`);
    }
    const cached = threadCache.get(threadId);
    if (cached) return cached;
    const found = readNativeProduct(scope, 'thread', threadId);
    if (!found) throw new Error(`Thread not found: ${threadId}`);
    const parsed = ThreadSchema.parse(found.record);
    if (parsed.owner.kind !== 'workspace' || parsed.owner.workspaceId !== workspaceId) {
      throw new Error(`Thread not found: ${threadId}`);
    }
    threadCache.set(threadId, parsed);
    return parsed;
  };

  const artifactOrigins = viewer.artifactOrigins ?? [];
  const referencedArtifactThreadIds = new Set<string>();
  for (const artifact of artifactOrigins) {
    if (
      artifact.originKind === 'turn-output' &&
      artifact.originThreadId &&
      artifact.threadId === artifact.originThreadId &&
      artifact.turnId === artifact.originTurnId &&
      !reviewArtifactIds.has(artifact.id)
    ) {
      referencedArtifactThreadIds.add(artifact.originThreadId);
    }
  }
  const visibleArtifactThreadIds = new Set<string>();

  type Ranked<T> = {
    readonly primaryTs: string;
    readonly threadUpdatedAt: string;
    readonly threadId: string;
    readonly tieIndex: number;
    readonly value: T;
  };
  const compareRanked = <T>(left: Ranked<T>, right: Ranked<T>): number =>
    compareCodeUnits(right.primaryTs, left.primaryTs) ||
    compareCodeUnits(right.threadUpdatedAt, left.threadUpdatedAt) ||
    compareCodeUnits(left.threadId, right.threadId) ||
    left.tieIndex - right.tieIndex;

  const recentThreads: z.infer<typeof ThreadSchema>[] = [];
  const activeWork: Ranked<{
    readonly threadId: string;
    readonly title: string;
    readonly status: z.infer<typeof TurnSchemaType>['status'];
    readonly agentId: string | null;
    readonly summary: string | null;
    readonly updatedAt: string;
  }>[] = [];
  const recentCompletions: Ranked<{
    readonly threadId: string;
    readonly title: string;
    readonly turnId: string;
    readonly completedAt: string;
    readonly artifactCount: number;
    readonly summary: string | null;
  }>[] = [];
  const attentionNeeded: Ranked<{
    readonly threadId: string;
    readonly title: string;
    readonly turnId: string;
    readonly kind: 'approval' | 'question' | 'failed' | 'interrupted' | 'cancelled';
    readonly itemId: string | null;
    readonly summary: string;
    readonly updatedAt: string;
  }>[] = [];

  const artifactsByThreadId = new Map<string, WorkspaceProjectionArtifactOriginInput[]>();
  if (mode === 'dashboard') {
    for (const artifact of artifactOrigins) {
      if (
        artifact.originKind === 'turn-output' &&
        artifact.originThreadId &&
        artifact.threadId === artifact.originThreadId &&
        artifact.turnId === artifact.originTurnId &&
        !reviewArtifactIds.has(artifact.id)
      ) {
        const list = artifactsByThreadId.get(artifact.originThreadId) ?? [];
        list.push(artifact);
        artifactsByThreadId.set(artifact.originThreadId, list);
      }
    }
  }

  const selectNewestOrigin = (
    list: readonly WorkspaceProjectionArtifactOriginInput[]
  ): WorkspaceProjectionArtifactOriginInput | null => {
    let newest: WorkspaceProjectionArtifactOriginInput | null = null;
    for (const item of list) {
      if (newest === null || compareCodeUnits(item.updatedAt, newest.updatedAt) > 0) {
        newest = item;
      }
    }
    return newest;
  };

  let visibleThreadCount = 0;
  if (!failClosedAllThreads)
    for (const page of readNativeProductPages(scope, 'thread')) {
      for (const row of page) {
        const parsedThread = ThreadSchema.safeParse(row.record);
        if (!parsedThread.success) continue;
        const thread = parsedThread.data;
        if (thread.parentThreadId) threadCache.set(thread.id, thread);
        const visible = evaluateThreadVisibility({
          thread,
          workspaceId,
          userId: viewer.userId,
          administratorEligible: viewer.administratorEligible,
          personalWorkspaceId,
          policy: effectivePolicy,
          operation: 'thread.read',
          getThread: getThreadInSnapshot,
        });
        if (!visible) continue;
        visibleThreadCount += 1;
        if (referencedArtifactThreadIds.has(thread.id)) {
          visibleArtifactThreadIds.add(thread.id);
        }
        if (mode !== 'dashboard') continue;

        insertBoundedTop(
          recentThreads,
          thread,
          10,
          (left, right) =>
            compareCodeUnits(right.updatedAt, left.updatedAt) || compareCodeUnits(left.id, right.id)
        );

        const turnsInAdmissionOrder: z.infer<typeof TurnSchemaType>[] = [];
        for (const turnPage of readNativeThreadTurnPages(scope, thread.id)) {
          for (const turnRow of turnPage) {
            const history = readNativeTurnHistory(scope, turnRow.record.id as string);
            if (!history) continue;
            const parsedTurn = TurnSchema.parse(history.turn);
            if (
              workspaceIdForOwner(parsedTurn.owner) === workspaceId &&
              parsedTurn.threadId === thread.id
            ) {
              turnsInAdmissionOrder.push(parsedTurn);
            }
          }
        }
        const turnIds = new Set(turnsInAdmissionOrder.map((turn) => turn.id));
        const turns = [...turnsInAdmissionOrder].sort((left, right) =>
          compareCodeUnits(left.startedAt ?? '', right.startedAt ?? '')
        );
        const items = turnsInAdmissionOrder.flatMap((turn) => turn.items);
        const threadArtifacts = artifactsByThreadId.get(thread.id) ?? [];
        const newestArtifact = selectNewestOrigin(threadArtifacts);
        const title = thread.name ?? thread.preview ?? thread.id;

        const activeTurn = [...turns]
          .reverse()
          .find((turn) => isRecoveryRewritableTurnStatus(turn.status));
        if (activeTurn) {
          const updatedAt = activeTurn.startedAt ?? thread.updatedAt;
          insertBoundedTop(
            activeWork,
            {
              primaryTs: updatedAt,
              threadUpdatedAt: thread.updatedAt,
              threadId: thread.id,
              tieIndex: 0,
              value: {
                threadId: thread.id,
                title,
                status: activeTurn.status,
                agentId: activeTurn.agentId ?? null,
                summary: thread.preview ?? null,
                updatedAt,
              },
            },
            5,
            compareRanked
          );
        }

        let completionIndex = 0;
        for (const turn of turns) {
          if (turn.status === 'completed' && turn.completedAt) {
            const turnArtifacts = threadArtifacts.filter((artifact) => artifact.turnId === turn.id);
            const latestTurnArtifact = selectNewestOrigin(turnArtifacts) ?? newestArtifact;
            insertBoundedTop(
              recentCompletions,
              {
                primaryTs: turn.completedAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: completionIndex++,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: turn.id,
                  completedAt: turn.completedAt,
                  artifactCount: turnArtifacts.length,
                  summary: latestTurnArtifact?.summary ?? thread.preview ?? null,
                },
              },
              5,
              compareRanked
            );
          }
        }

        let attentionAdded = false;
        if (viewer.approvalDecisionAuthorized) {
          const decidedApprovalIds = new Set(
            items
              .filter(
                (
                  item
                ): item is Extract<z.infer<typeof ItemSchema>, { type: 'approval-decision' }> =>
                  item.type === 'approval-decision'
              )
              .map((item) => item.approvalRequestId)
          );
          const pendingApproval = items.find(
            (item): item is Extract<z.infer<typeof ItemSchema>, { type: 'approval-request' }> =>
              item.type === 'approval-request' &&
              item.status === 'completed' &&
              !decidedApprovalIds.has(item.approvalRequestId) &&
              workspaceIdForOwner(item.owner) === workspaceId &&
              item.threadId === thread.id &&
              turnIds.has(item.turnId)
          );
          if (pendingApproval) {
            insertBoundedTop(
              attentionNeeded,
              {
                primaryTs: pendingApproval.createdAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: 0,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: pendingApproval.turnId,
                  kind: 'approval',
                  itemId: pendingApproval.id,
                  summary: pendingApproval.title,
                  updatedAt: pendingApproval.createdAt,
                },
              },
              5,
              compareRanked
            );
            attentionAdded = true;
          }
        }

        if (!attentionAdded && viewer.turnDecisionAuthorized) {
          const respondedQuestionIds = new Set(
            items
              .filter(
                (
                  item
                ): item is Extract<z.infer<typeof ItemSchema>, { type: 'user-input-response' }> =>
                  item.type === 'user-input-response'
              )
              .map((item) => item.userInputRequestId)
          );
          const pendingQuestion = items.find(
            (item): item is Extract<z.infer<typeof ItemSchema>, { type: 'user-input-request' }> => {
              if (item.type !== 'user-input-request') return false;
              const questionIds = item.questions.map((question) => question.id);
              return (
                item.status === 'completed' &&
                item.responsibleUserId === viewer.userId &&
                !respondedQuestionIds.has(item.userInputRequestId) &&
                !item.questions.some((question) => question.isSecret) &&
                new Set(questionIds).size === questionIds.length &&
                workspaceIdForOwner(item.owner) === workspaceId &&
                item.threadId === thread.id &&
                turnIds.has(item.turnId)
              );
            }
          );
          if (pendingQuestion) {
            insertBoundedTop(
              attentionNeeded,
              {
                primaryTs: pendingQuestion.createdAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: 0,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: pendingQuestion.turnId,
                  kind: 'question',
                  itemId: pendingQuestion.id,
                  summary: pendingQuestion.prompt,
                  updatedAt: pendingQuestion.createdAt,
                },
              },
              5,
              compareRanked
            );
            attentionAdded = true;
          }
        }

        if (!attentionAdded) {
          const attentionTurn = [...turns]
            .reverse()
            .find((turn) => isSealedTurnTerminal(turn.status) && turn.status !== 'completed');
          if (
            attentionTurn &&
            (attentionTurn.status === 'failed' ||
              attentionTurn.status === 'interrupted' ||
              attentionTurn.status === 'cancelled')
          ) {
            const updatedAt =
              attentionTurn.completedAt ?? attentionTurn.startedAt ?? thread.updatedAt;
            insertBoundedTop(
              attentionNeeded,
              {
                primaryTs: updatedAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: 0,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: attentionTurn.id,
                  kind: attentionTurn.status,
                  itemId: null,
                  summary:
                    attentionTurn.error?.message ?? `${attentionTurn.status} turn needs review.`,
                  updatedAt,
                },
              },
              5,
              compareRanked
            );
          }
        }
      }
    }

  const visibleOutputArtifactIds: string[] = [];
  for (const artifact of artifactOrigins) {
    if (reviewArtifactIds.has(artifact.id)) continue;
    if (artifact.originKind === 'imported') {
      if (artifact.threadId === null && artifact.turnId === null) {
        visibleOutputArtifactIds.push(artifact.id);
      }
      continue;
    }
    if (
      artifact.originThreadId !== null &&
      artifact.threadId === artifact.originThreadId &&
      artifact.turnId === artifact.originTurnId &&
      visibleArtifactThreadIds.has(artifact.originThreadId)
    ) {
      visibleOutputArtifactIds.push(artifact.id);
    }
  }

  return {
    kind: 'ready',
    metadata,
    visibleThreadCount,
    visibleOutputArtifactIds,
    ...(mode === 'dashboard'
      ? {
          dashboard: {
            recentThreads,
            activeWork: activeWork.map((entry) => entry.value),
            recentCompletions: recentCompletions.map((entry) => entry.value),
            attentionNeeded: attentionNeeded.map((entry) => entry.value),
          },
        }
      : {}),
  };
}
