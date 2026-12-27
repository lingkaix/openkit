import { isDeepStrictEqual } from 'node:util';
import { GoalBoardChangeAuditSchema, type Item, type Thread, type Turn } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { GoalEvidenceSchema, GoalUpstreamInputSchema } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { findCapabilityCallByIdInTx } from '../capability/gateway-storage.js';
import { artifactOriginThread } from '../history/artifact-version-records.js';
import { conversationMessageId, handoffItemId, workerInputId } from '../history/core-run-turns.js';
import { decodeStoredItem, readStoredItem } from '../history/history-events.js';
import {
  listThreadTurnRows,
  listTurnItems,
  readItemDigest,
  readItemEntry,
  readThreadRow,
  readTurnRow,
  stripProtectedBoardAuditOperations,
} from '../history/history-records.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
import { contentMount } from '../storage/content-body.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalFact, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { type GoalAttempt, type GoalCard, readTaskLink, readTaskLinks } from './goal-cards.js';

type EvidenceName = Pick<z.output<typeof GoalEvidenceSchema>, 'kind' | 'id'>;
export type GoalUpstreamInput = z.output<typeof GoalUpstreamInputSchema>;
interface FoundEvidence {
  readonly digest: string;
  /** The Thread that it belongs to. Null means that it belongs to the whole Workspace. */
  readonly threadId: string | null;
}

/**
 * The digest that identifies one record as it is now, or null when it cannot serve as evidence of
 * this Goal. Everybody who can read the Goal must be able to read its evidence, so a record from a
 * Thread with a smaller audience does not count.
 */
export function goalEvidenceDigest(
  tx: StorageReadTx,
  { workspaceId, threadId }: GoalFact,
  evidence: EvidenceName,
  caller: StorageCaller
): string | null {
  const found = find(tx, evidence);
  if (!found) return null;
  const owner = { kind: 'workspace' as const, workspaceId };
  const output = readThreadRow(tx, owner, threadId)?.thread;
  if (!output) return null;
  const destination = { output, isForEveryMember: false };
  if (
    found.threadId !== null &&
    !canReadOrTransferThread(tx, workspaceId, found.threadId, caller, destination)
  )
    return null;
  if (evidence.kind === 'artifact') {
    const origin = artifactOriginThread(tx, evidence.id);
    if (
      typeof origin === 'string' &&
      !canReadOrTransferThread(tx, workspaceId, origin, caller, destination)
    )
      return null;
  }
  return found.digest;
}

function find(tx: StorageReadTx, { kind, id }: EvidenceName): FoundEvidence | null {
  switch (kind) {
    case 'item':
      return readItemDigest(tx, id);
    case 'artifact':
      return (
        tx.get<FoundEvidence>(
          `SELECT content_digest AS digest, thread_id AS threadId FROM artifact_version_heads
           WHERE artifact_id = ? ORDER BY accepted_version_id DESC LIMIT 1`,
          id
        ) ?? null
      );
    case 'capability-call':
      return digested(findCapabilityCallByIdInTx(tx, id));
    case 'evidence-bundle':
      return digested(
        tx.get<{ thread_id: string | null }>(
          `SELECT * FROM evidence_bundles
           WHERE evidence_bundle_id = ? AND import_status NOT IN ('quarantined', 'expired')`,
          id
        )
      );
    case 'knowledge-source':
      // Sources are files of the Knowledge owner. No transaction can prove what one says.
      return null;
  }
}

/** Reads the latest accepted version number and owning Thread ID of one Artifact, if present. */
export function artifactHeadInfo(
  tx: StorageReadTx,
  artifactId: string
): { readonly latestVersion: number; readonly threadId: string | null } | null {
  return (
    tx.get<{ readonly latestVersion: number; readonly threadId: string | null }>(
      `SELECT accepted_version_id AS latestVersion, thread_id AS threadId FROM artifact_version_heads
       WHERE artifact_id = ? ORDER BY accepted_version_id DESC LIMIT 1`,
      artifactId
    ) ?? null
  );
}

/** Reads one exact accepted Artifact version row, including its content digest and owning Thread. */
export function artifactVersionInfo(
  tx: StorageReadTx,
  artifactId: string,
  version: number
): {
  readonly version: number;
  readonly contentDigest: string;
  readonly threadId: string | null;
} | null {
  return (
    tx.get<{
      readonly version: number;
      readonly contentDigest: string;
      readonly threadId: string | null;
    }>(
      `SELECT accepted_version_id AS version, content_digest AS contentDigest, thread_id AS threadId
       FROM artifact_version_heads
       WHERE artifact_id = ? AND accepted_version_id = ?`,
      artifactId,
      version
    ) ?? null
  );
}

function itemPlainTextForInput(item: Item): string {
  if ('text' in item && typeof item.text === 'string') return item.text;
  if (item.type === 'status') {
    if (item.goalEntry && 'body' in item.goalEntry && typeof item.goalEntry.body === 'string') {
      return item.goalEntry.body;
    }
    return item.summary ? `${item.title}\n\n${item.summary}` : item.title;
  }
  return JSON.stringify(item);
}

export function goalContentRoot(dataRoot: string | undefined, workspaceId: string) {
  return dataRoot ? contentMount(dataRoot, { kind: 'workspace', workspaceId }).root : null;
}

/** Resolve immutable History bytes only after verifying the source Thread's audience. */
export function readGoalItemFile(
  tx: StorageReadTx,
  workspaceId: string,
  itemId: string,
  contentRoot: string | null = null
): Item | null {
  if (!contentRoot) return null;
  const row = readStoredItem(tx, itemId);
  if (!row) return null;
  try {
    return decodeStoredItem({ tx, owner: { kind: 'workspace', workspaceId }, contentRoot }, row);
  } catch {
    // A broken descriptor, missing file or wrong digest is not evidence for this delivery.
    return null;
  }
}

export interface UpstreamInputVerificationOptions {
  readonly contentRoot?: string | null | undefined;
  readonly cardsById?: ReadonlyMap<string, GoalCard>;
  readonly destination?: { readonly output: Thread; readonly isForEveryMember: boolean };
}

export interface VerifiedUpstreamInput {
  readonly readable: boolean;
  readonly exists: boolean;
  readonly digestMatches: boolean;
  /** Plain text for an Item input, or null for an Artifact or unreadable/missing Item. */
  readonly text: string | null;
  /** The physical keeper. The pin itself still addresses the original Item and Turn. */
  readonly turn: Pick<Turn, 'id' | 'threadId' | 'fileInputs'> | null;
}

function canReadOrTransferThread(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller,
  destination?: { readonly output: Thread; readonly isForEveryMember: boolean }
): boolean {
  const owner = { kind: 'workspace' as const, workspaceId };
  const thread = readThreadRow(tx, owner, threadId)?.thread;
  return !!thread && mayUseThreadForDestination(thread, caller, destination ?? {});
}

interface VerifiedWorkerDelivery {
  readonly itemId: string;
  readonly digest: string;
  readonly resultRefs: readonly {
    readonly artifactId: string;
    readonly artifactVersion: number;
    readonly digest: string;
  }[];
}

/** Resolves the completed Worker Turn's exact final delivery Item and Artifact result refs. */
function resolveWorkerDeliveryInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  attempt: GoalAttempt,
  contentRoot: string | null = null
): VerifiedWorkerDelivery | null {
  if (attempt.role !== 'worker') return null;
  const owner = { kind: 'workspace' as const, workspaceId };
  const turn = readTurnRow(tx, owner, attempt.turnId)?.turn;
  if (!turn?.agentId || turn.threadId !== threadId || turn.status !== 'completed') return null;
  let answer: Item | undefined;
  let artifact: Item | undefined;
  const resultRefs: {
    readonly artifactId: string;
    readonly artifactVersion: number;
    readonly digest: string;
  }[] = [];
  let after = 0;
  for (;;) {
    const page = listTurnItems(tx, owner, turn.id, after);
    for (const entry of page.items) {
      let item: Item | null;
      if ('value' in entry) {
        if (entry.value.type !== 'assistant-message' && entry.value.type !== 'artifact-reference') {
          continue;
        }
        item = entry.value;
      } else {
        const row = tx.get<{ type: string }>(
          `SELECT json_extract(identity_json, '$.type') AS type FROM control_product_entries WHERE kind='item' AND id=? AND is_current=1`,
          entry.file.id
        );
        if (row && row.type !== 'assistant-message' && row.type !== 'artifact-reference') {
          continue;
        }
        item = readGoalItemFile(tx, workspaceId, entry.file.id, contentRoot);
        if (!item || item.type !== row?.type) return null;
      }
      if (item.status !== 'completed') continue;
      if (item.type === 'assistant-message') answer = item;
      if (item.type === 'artifact-reference') {
        const version = artifactVersionInfo(tx, item.artifactId, item.artifactVersion);
        if (!version) return null;
        resultRefs.push({
          artifactId: item.artifactId,
          artifactVersion: item.artifactVersion,
          digest: version.contentDigest,
        });
        artifact = item;
      }
    }
    if (page.next === null) break;
    after = page.next;
  }
  const final = answer ?? artifact;
  if (!final) return null;
  return {
    itemId: final.id,
    digest: `sha256:${sha256CanonicalJson(final)}`,
    resultRefs,
  };
}

/** Verifies that one exact historical Worker delivery has a unique readable acceptance verdict. */
function hasAcceptedDeliveryVerdictInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalId: string,
  cardId: string,
  attempt: GoalAttempt,
  delivery: VerifiedWorkerDelivery,
  caller: StorageCaller,
  destination?: { readonly output: Thread; readonly isForEveryMember: boolean }
): boolean {
  const goal = readGoal(tx, { workspaceId, goalId })?.goal;
  if (!goal) return false;
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadIds = [goal.threadId, ...readTaskLinks(tx, goalId).map((link) => link.threadId)];
  const outcomes: string[] = [];
  for (const threadId of new Set(threadIds)) {
    if (!canReadOrTransferThread(tx, workspaceId, threadId, caller, destination)) continue;
    for (const { turn } of listThreadTurnRows(tx, owner, threadId)) {
      let after = 0;
      for (;;) {
        const page = listTurnItems(tx, owner, turn.id, after);
        for (const entry of page.items) {
          if (!('value' in entry) || entry.value.type !== 'status') continue;
          const review = entry.value.goalEntry;
          if (
            review?.kind !== 'review' ||
            review.outcome === 'finding' ||
            review.goalId !== goalId ||
            review.cardId !== cardId ||
            review.deliveryItemId !== delivery.itemId ||
            review.cardRevision !== attempt.cardRevision ||
            review.requirementRevision !== attempt.requirementRevision ||
            review.deliveryDigest !== delivery.digest ||
            !isDeepStrictEqual(review.artifactRefs ?? [], delivery.resultRefs)
          ) {
            continue;
          }
          outcomes.push(review.outcome);
        }
        if (page.next === null) break;
        after = page.next;
      }
    }
  }
  return outcomes.length === 1 && outcomes[0] === 'accept';
}

/**
 * Verifies one Point 25 pinned upstream input (exact Artifact version or conversation/card Item)
 * for existence, digest integrity, caller readability, and optional destination audience transfer.
 * Nonexistent Threads fail closed (never treated as public). Only a `user-message` Item carries
 * its Turn's `fileInputs` (and verifies `fileInputsTurn` keeper Thread audience when present).
 */
export function verifyUpstreamInputInTx(
  tx: StorageReadTx,
  workspaceId: string,
  pin: GoalUpstreamInput,
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): VerifiedUpstreamInput {
  const owner = { kind: 'workspace' as const, workspaceId };
  if (pin.kind === 'artifact') {
    const versionRow = artifactVersionInfo(tx, pin.artifactId, pin.artifactVersion);
    const originThreadId = artifactOriginThread(tx, pin.artifactId);
    if (!versionRow) {
      return { readable: false, exists: false, digestMatches: false, text: null, turn: null };
    }
    if (
      versionRow.threadId !== null &&
      !canReadOrTransferThread(tx, workspaceId, versionRow.threadId, caller, options?.destination)
    ) {
      return { readable: false, exists: true, digestMatches: false, text: null, turn: null };
    }
    if (
      typeof originThreadId === 'string' &&
      !canReadOrTransferThread(tx, workspaceId, originThreadId, caller, options?.destination)
    ) {
      return { readable: false, exists: true, digestMatches: false, text: null, turn: null };
    }
    if (pin.sourceCardId !== null || pin.sourceDeliveryItemId !== null) {
      const closed = {
        readable: false,
        exists: true,
        digestMatches: false,
        text: null,
        turn: null,
      };
      if (pin.sourceCardId === null || pin.sourceDeliveryItemId === null) {
        return closed;
      }
      const sourceCard = options?.cardsById?.get(pin.sourceCardId);
      const deliveryEntry = readItemEntry(tx, owner, pin.sourceDeliveryItemId);
      const link = deliveryEntry && readTaskLink(tx, deliveryEntry.threadId);
      const attempt = link?.attempts.find(
        (candidate) => candidate.turnId === deliveryEntry?.turnId && candidate.role === 'worker'
      );
      if (
        (options?.cardsById && !sourceCard) ||
        !deliveryEntry ||
        !link ||
        !attempt ||
        link.cardId !== pin.sourceCardId ||
        (sourceCard && link.goalId !== sourceCard.goalId) ||
        !canReadOrTransferThread(
          tx,
          workspaceId,
          deliveryEntry.threadId,
          caller,
          options?.destination
        )
      ) {
        return closed;
      }
      const delivery = resolveWorkerDeliveryInTx(
        tx,
        workspaceId,
        deliveryEntry.threadId,
        attempt,
        options?.contentRoot ?? null
      );
      if (
        !delivery ||
        delivery.itemId !== pin.sourceDeliveryItemId ||
        !delivery.resultRefs.some(
          (ref) =>
            ref.artifactId === pin.artifactId &&
            ref.artifactVersion === pin.artifactVersion &&
            ref.digest === versionRow.contentDigest
        )
      ) {
        return closed;
      }
      const destLink = options?.destination
        ? readTaskLink(tx, options.destination.output.id)
        : null;
      const isReviewTarget =
        destLink !== null &&
        destLink.goalId === link.goalId &&
        destLink.cardId === link.cardId &&
        destLink.role === 'reviewer' &&
        destLink.deliveryItemId === delivery.itemId;
      if (
        !isReviewTarget &&
        !hasAcceptedDeliveryVerdictInTx(
          tx,
          workspaceId,
          link.goalId,
          link.cardId,
          attempt,
          delivery,
          caller,
          options?.destination
        )
      ) {
        return closed;
      }
    }
    return {
      readable: true,
      exists: true,
      digestMatches: versionRow.contentDigest === pin.digest,
      text: null,
      turn: null,
    };
  }

  if (!canReadOrTransferThread(tx, workspaceId, pin.threadId, caller, options?.destination)) {
    return { readable: false, exists: false, digestMatches: false, text: null, turn: null };
  }
  const entry = readItemEntry(tx, owner, pin.itemId)?.entry;
  const rawTurn = readTurnRow(tx, owner, pin.turnId);
  const turnRow = rawTurn?.turn ?? null;
  if (!entry || !turnRow || turnRow.threadId !== pin.threadId) {
    return { readable: true, exists: false, digestMatches: false, text: null, turn: null };
  }
  const entryTurnId = 'value' in entry ? entry.value.turnId : entry.file.turnId;
  if (entryTurnId !== pin.turnId) {
    return { readable: true, exists: false, digestMatches: false, text: null, turn: null };
  }
  const value =
    'value' in entry
      ? entry.value
      : readGoalItemFile(tx, workspaceId, pin.itemId, options?.contentRoot);
  const itemDigest = readItemDigest(tx, pin.itemId)?.digest ?? null;
  const digestMatches =
    itemDigest === pin.digest ||
    (value !== null && `sha256:${sha256CanonicalJson(value)}` === pin.digest);
  if (!value || !digestMatches || !rawTurn) {
    return { readable: true, exists: true, digestMatches: false, text: null, turn: null };
  }
  // Only the original message owns attachments. A later steer in that Turn does not.
  const message =
    value.type === 'user-message' &&
    (pin.itemId === conversationMessageId(pin.turnId) ||
      pin.itemId === workerInputId(pin.turnId) ||
      (rawTurn.stored.fileInputsTurn !== undefined &&
        tx.get<{ id: string }>(
          `SELECT id FROM control_product_entries WHERE kind='item' AND turn_id=? AND is_current=1
         AND json_extract(identity_json,'$.type')='user-message' ORDER BY item_order LIMIT 1`,
          pin.turnId
        )?.id === pin.itemId));
  const closed = { readable: false, exists: true, digestMatches: false, text: null, turn: null };
  let receiving = rawTurn;
  if (message) {
    // Task Mode records the original words in the conversation and the files in the receiving Task.
    const handoff = readItemEntry(tx, owner, handoffItemId(pin.turnId));
    if (handoff) {
      const item = 'value' in handoff.entry ? handoff.entry.value : null;
      if (handoff.turnId !== pin.turnId || item?.type !== 'status' || !item.causationId)
        return closed;
      const receiver = readTurnRow(tx, owner, item.causationId);
      if (
        !receiver ||
        !canReadOrTransferThread(
          tx,
          workspaceId,
          receiver.turn.threadId,
          caller,
          options?.destination
        )
      )
        return closed;
      receiving = receiver;
    }
  }
  const named = message ? receiving.stored.fileInputsTurn : null;
  const keeper = named ? readTurnRow(tx, owner, named.id) : receiving;
  if (
    !keeper ||
    (named &&
      (keeper.turn.threadId !== named.threadId ||
        keeper.stored.fileInputsTurn ||
        !canReadOrTransferThread(tx, workspaceId, named.threadId, caller, options?.destination) ||
        !isDeepStrictEqual(keeper.turn.fileInputs, receiving.turn.fileInputs)))
  )
    return closed;
  return {
    readable: true,
    exists: true,
    digestMatches,
    text: itemPlainTextForInput(value),
    turn: {
      id: keeper.turn.id,
      threadId: keeper.turn.threadId,
      fileInputs: message ? (keeper.turn.fileInputs ?? []) : [],
    },
  };
}

function unavailableUpstreamInput(): StorageOperationRefusalError {
  return new StorageOperationRefusalError('goal_evidence_unavailable', {
    owner: 'History',
    check: 'goal-upstream-input',
    stage: 'execute',
  });
}

function assertMayRemoveUpstreamInputInTx(
  tx: StorageReadTx,
  workspaceId: string,
  pin: GoalUpstreamInput,
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): void {
  const owner = { kind: 'workspace' as const, workspaceId };
  if (pin.kind === 'artifact') {
    const versionRow = artifactVersionInfo(tx, pin.artifactId, pin.artifactVersion);
    const originThreadId = artifactOriginThread(tx, pin.artifactId);
    if (
      versionRow?.threadId !== undefined &&
      versionRow.threadId !== null &&
      !canReadOrTransferThread(tx, workspaceId, versionRow.threadId, caller, options?.destination)
    ) {
      throw unavailableUpstreamInput();
    }
    if (
      typeof originThreadId === 'string' &&
      !canReadOrTransferThread(tx, workspaceId, originThreadId, caller, options?.destination)
    ) {
      throw unavailableUpstreamInput();
    }
    if (pin.sourceDeliveryItemId !== null) {
      const delivery = readItemEntry(tx, owner, pin.sourceDeliveryItemId);
      if (
        delivery &&
        !canReadOrTransferThread(tx, workspaceId, delivery.threadId, caller, options?.destination)
      ) {
        throw unavailableUpstreamInput();
      }
    }
    return;
  }

  if (!canReadOrTransferThread(tx, workspaceId, pin.threadId, caller, options?.destination)) {
    throw unavailableUpstreamInput();
  }
  const rawTurn = readTurnRow(tx, owner, pin.turnId);
  if (!rawTurn) return;
  let receiving = rawTurn;
  const handoff = readItemEntry(tx, owner, handoffItemId(pin.turnId));
  if (handoff) {
    const item = 'value' in handoff.entry ? handoff.entry.value : null;
    if (handoff.turnId !== pin.turnId || item?.type !== 'status' || !item.causationId) {
      throw unavailableUpstreamInput();
    }
    const receiver = readTurnRow(tx, owner, item.causationId);
    if (
      !receiver ||
      !canReadOrTransferThread(
        tx,
        workspaceId,
        receiver.turn.threadId,
        caller,
        options?.destination
      )
    ) {
      throw unavailableUpstreamInput();
    }
    receiving = receiver;
  }
  const named = receiving.stored.fileInputsTurn;
  if (
    named &&
    !canReadOrTransferThread(tx, workspaceId, named.threadId, caller, options?.destination)
  ) {
    throw unavailableUpstreamInput();
  }
}

/** Refuses any missing, digest-mismatched, or unreadable pinned upstream input. */
export function assertValidUpstreamInputsInTx(
  tx: StorageReadTx,
  workspaceId: string,
  inputs: readonly GoalUpstreamInput[],
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): void {
  for (const pin of inputs) {
    const result = verifyUpstreamInputInTx(tx, workspaceId, pin, caller, options);
    if (!result.readable || !result.exists || !result.digestMatches) {
      throw unavailableUpstreamInput();
    }
  }
}

/**
 * Validates one card upstream-input replacement: every kept or newly added pin in `next` must pass
 * full verification, while pins explicitly removed from `prior` only check caller readability so a
 * pin whose backing file or version is gone can be removed without bypassing read boundaries.
 */
export function assertValidUpstreamInputChangeInTx(
  tx: StorageReadTx,
  workspaceId: string,
  prior: readonly GoalUpstreamInput[],
  next: readonly GoalUpstreamInput[],
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): void {
  assertValidUpstreamInputsInTx(tx, workspaceId, next, caller, options);
  const nextKeys = new Set(next.map((pin) => sha256CanonicalJson(pin)));
  for (const pin of prior) {
    if (!nextKeys.has(sha256CanonicalJson(pin))) {
      assertMayRemoveUpstreamInputInTx(tx, workspaceId, pin, caller, options);
    }
  }
}

/** A shared Item identifies the card revision. Its audience never gets protected pins or page IDs. */
export function sanitizeAuditOperationsForGoalThread(
  operations: readonly Record<string, unknown>[]
) {
  return GoalBoardChangeAuditSchema.shape.operations.parse(
    stripProtectedBoardAuditOperations(operations)
  );
}

/** A record of one row is the row itself: any change of it gives another digest. */
function digested(row: { readonly thread_id: string | null } | undefined): FoundEvidence | null {
  return row ? { digest: sha256CanonicalJson(row), threadId: row.thread_id } : null;
}
