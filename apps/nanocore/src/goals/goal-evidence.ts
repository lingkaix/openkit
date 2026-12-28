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
import { contentMount } from '../storage/content-body.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalFact, readGoal } from '../storage/lifecycle-bindings-agents.js';
import { isOpenToEveryMember, mayPassOn, type StorageCaller } from '../storage/storage-caller.js';
import { type GoalAttempt, type GoalCard, readTaskLink, readTaskLinks } from './goal-cards.js';

type EvidenceName = Pick<z.output<typeof GoalEvidenceSchema>, 'kind' | 'id'>;
export type GoalUpstreamInput = z.output<typeof GoalUpstreamInputSchema>;
interface FoundEvidence {
  readonly digest: string;
  /** The Thread that it belongs to. Null means that it belongs to the whole Workspace. */
  readonly threadId: string | null;
}

/** Standard Point 34 write-boundary refusal when material is narrower than the whole Workspace. */
export function workspaceVisibilityRefusal(check: string): StorageOperationRefusalError {
  return new StorageOperationRefusalError('goal_workspace_visibility_required', {
    owner: 'History',
    check,
    stage: 'execute',
  });
}

/**
 * Checks on the full Workspace facts (independent of caller membership in any restriction) whether
 * `threadId` and every ancestor Thread are Workspace-visible and unrestricted for every member.
 */
export function isThreadOpenToWholeWorkspaceInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
): boolean {
  const owner = { kind: 'workspace' as const, workspaceId };
  let cursor: string | null = threadId;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const thread: Thread | undefined = readThreadRow(tx, owner, cursor)?.thread;
    if (!thread) return false;
    if (thread.visibility !== 'workspace') return false;
    if (!isOpenToEveryMember(thread, caller)) return false;
    cursor = thread.parentThreadId ?? null;
  }
  return true;
}

/**
 * Refuses with `goal_workspace_visibility_required` unless `threadId` is readable by the whole
 * Workspace on the full facts.
 */
export function assertThreadOpenToWholeWorkspaceInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller,
  check: string
): void {
  if (!isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, threadId, caller)) {
    throw workspaceVisibilityRefusal(check);
  }
}

/**
 * Checks whether a Thread is available on a Goal uniformly for every reader of that Goal:
 * for an open Goal, the Thread must be open to the whole Workspace; for an existing RC8 restricted
 * Goal, the Thread must be Workspace-visible and open to every reader of that Goal (`mayPassOn`).
 */
export function isThreadAvailableOnGoalInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalThread: Thread,
  threadId: string,
  caller: StorageCaller
): boolean {
  if (isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, goalThread.id, caller)) {
    return isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, threadId, caller);
  }
  const owner = { kind: 'workspace' as const, workspaceId };
  let cursor: string | null = threadId;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const thread: Thread | undefined = readThreadRow(tx, owner, cursor)?.thread;
    if (!thread || thread.visibility !== 'workspace') return false;
    if (!mayPassOn(thread, goalThread, caller)) return false;
    if (cursor === goalThread.id) return true;
    cursor = thread.parentThreadId ?? null;
  }
  return true;
}

/** Full-facts status of one Goal completion evidence record. */
export type GoalEvidenceStatus =
  | { readonly status: 'available'; readonly digest: string }
  | { readonly status: 'narrower' }
  | { readonly status: 'missing' };

/**
 * Checks one Goal evidence record on the full Workspace facts. Every member of the Workspace must
 * be able to read it; narrower records report `{ status: 'narrower' }` without disclosing details.
 */
export function goalEvidenceStatusInTx(
  tx: StorageReadTx,
  { workspaceId }: Pick<GoalFact, 'workspaceId'>,
  evidence: EvidenceName,
  caller: StorageCaller
): GoalEvidenceStatus {
  const found = find(tx, evidence);
  if (!found) return { status: 'missing' };
  if (
    found.threadId !== null &&
    !isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, found.threadId, caller)
  ) {
    return { status: 'narrower' };
  }
  if (evidence.kind === 'artifact') {
    const origin = artifactOriginThread(tx, evidence.id);
    if (
      typeof origin === 'string' &&
      !isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, origin, caller)
    ) {
      return { status: 'narrower' };
    }
  }
  return { status: 'available', digest: found.digest };
}

/**
 * The digest that identifies one record as it is now, or null when it is missing or not open to
 * the whole Workspace.
 */
export function goalEvidenceDigest(
  tx: StorageReadTx,
  goal: GoalFact,
  evidence: EvidenceName,
  caller: StorageCaller
): string | null {
  const status = goalEvidenceStatusInTx(tx, goal, evidence, caller);
  return status.status === 'available' ? status.digest : null;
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
  /** Goal Thread for write-time Workspace-wide boundary checks or RC8 restricted-Goal reads. */
  readonly goalThreadId?: string | undefined;
  /** When reading an existing RC8 restricted Goal, allows Threads matching the Goal's own readers. */
  readonly goalThread?: Thread | undefined;
}

export interface VerifiedUpstreamInput {
  readonly readable: boolean;
  readonly workspaceWide: boolean;
  readonly exists: boolean;
  readonly digestMatches: boolean;
  /** Plain text for an Item input, or null for an Artifact or unreadable/missing Item. */
  readonly text: string | null;
  /** The physical keeper. The pin itself still addresses the original Item and Turn. */
  readonly turn: Pick<Turn, 'id' | 'threadId' | 'fileInputs'> | null;
}

function isInputThreadAdmitted(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller,
  goalThread?: Thread
): boolean {
  if (goalThread) {
    return isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, threadId, caller);
  }
  return isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, threadId, caller);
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

/** Verifies that one exact historical Worker delivery has a unique workspace-wide acceptance verdict. */
function hasAcceptedDeliveryVerdictInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalId: string,
  cardId: string,
  attempt: GoalAttempt,
  delivery: VerifiedWorkerDelivery,
  caller: StorageCaller,
  goalThread?: Thread
): boolean {
  const goal = readGoal(tx, { workspaceId, goalId })?.goal;
  if (!goal) return false;
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadIds = [goal.threadId, ...readTaskLinks(tx, goalId).map((link) => link.threadId)];
  const outcomes: string[] = [];
  for (const threadId of new Set(threadIds)) {
    if (!isInputThreadAdmitted(tx, workspaceId, threadId, caller, goalThread)) continue;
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
 * on the full Workspace facts (Point 34): existence, digest integrity, and Workspace-wide
 * readability. Narrower Threads fail closed regardless of whether the caller can read them.
 */
export function verifyUpstreamInputInTx(
  tx: StorageReadTx,
  workspaceId: string,
  pin: GoalUpstreamInput,
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): VerifiedUpstreamInput {
  const owner = { kind: 'workspace' as const, workspaceId };
  const goalThread = options?.goalThread;
  const narrower = {
    readable: false,
    workspaceWide: false,
    exists: true,
    digestMatches: false,
    text: null,
    turn: null,
  };
  const missing = {
    readable: false,
    workspaceWide: false,
    exists: false,
    digestMatches: false,
    text: null,
    turn: null,
  };
  if (pin.kind === 'artifact') {
    const versionRow = artifactVersionInfo(tx, pin.artifactId, pin.artifactVersion);
    const originThreadId = artifactOriginThread(tx, pin.artifactId);
    if (!versionRow) return missing;
    if (
      versionRow.threadId !== null &&
      !isInputThreadAdmitted(tx, workspaceId, versionRow.threadId, caller, goalThread)
    ) {
      return narrower;
    }
    if (
      typeof originThreadId === 'string' &&
      !isInputThreadAdmitted(tx, workspaceId, originThreadId, caller, goalThread)
    ) {
      return narrower;
    }
    if (pin.sourceCardId !== null || pin.sourceDeliveryItemId !== null) {
      const invalidCitation = {
        readable: false,
        workspaceWide: true,
        exists: false,
        digestMatches: false,
        text: null,
        turn: null,
      };
      if (pin.sourceCardId === null || pin.sourceDeliveryItemId === null) {
        return invalidCitation;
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
        (sourceCard && link.goalId !== sourceCard.goalId)
      ) {
        return invalidCitation;
      }
      if (!isInputThreadAdmitted(tx, workspaceId, deliveryEntry.threadId, caller, goalThread)) {
        return narrower;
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
        return invalidCitation;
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
          goalThread
        )
      ) {
        return invalidCitation;
      }
    }
    return {
      readable: true,
      workspaceWide: true,
      exists: true,
      digestMatches: versionRow.contentDigest === pin.digest,
      text: null,
      turn: null,
    };
  }

  const threadRow = readThreadRow(tx, owner, pin.threadId)?.thread;
  if (!threadRow) return missing;
  if (!isInputThreadAdmitted(tx, workspaceId, pin.threadId, caller, goalThread)) {
    return narrower;
  }
  const entry = readItemEntry(tx, owner, pin.itemId)?.entry;
  const rawTurn = readTurnRow(tx, owner, pin.turnId);
  const turnRow = rawTurn?.turn ?? null;
  if (!entry || !turnRow || turnRow.threadId !== pin.threadId) {
    return {
      readable: true,
      workspaceWide: true,
      exists: false,
      digestMatches: false,
      text: null,
      turn: null,
    };
  }
  const entryTurnId = 'value' in entry ? entry.value.turnId : entry.file.turnId;
  if (entryTurnId !== pin.turnId) {
    return {
      readable: true,
      workspaceWide: true,
      exists: false,
      digestMatches: false,
      text: null,
      turn: null,
    };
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
    return {
      readable: true,
      workspaceWide: true,
      exists: true,
      digestMatches: false,
      text: null,
      turn: null,
    };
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
  let receiving = rawTurn;
  if (message) {
    // Task Mode records the original words in the conversation and the files in the receiving Task.
    const handoff = readItemEntry(tx, owner, handoffItemId(pin.turnId));
    if (handoff) {
      const item = 'value' in handoff.entry ? handoff.entry.value : null;
      if (handoff.turnId !== pin.turnId || item?.type !== 'status' || !item.causationId)
        return narrower;
      const receiver = readTurnRow(tx, owner, item.causationId);
      if (
        !receiver ||
        !isInputThreadAdmitted(tx, workspaceId, receiver.turn.threadId, caller, goalThread)
      )
        return narrower;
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
        !isInputThreadAdmitted(tx, workspaceId, named.threadId, caller, goalThread) ||
        !isDeepStrictEqual(keeper.turn.fileInputs, receiving.turn.fileInputs)))
  )
    return narrower;
  return {
    readable: true,
    workspaceWide: true,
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

/**
 * Refuses any pinned upstream input that is narrower than the whole Workspace (Point 34), missing,
 * or digest-mismatched. Also refuses new links onto an existing restricted Goal.
 */
export function assertValidUpstreamInputsInTx(
  tx: StorageReadTx,
  workspaceId: string,
  inputs: readonly GoalUpstreamInput[],
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): void {
  if (inputs.length === 0) return;
  if (options?.goalThreadId) {
    assertThreadOpenToWholeWorkspaceInTx(
      tx,
      workspaceId,
      options.goalThreadId,
      caller,
      'goal-thread-workspace-wide'
    );
  }
  for (const pin of inputs) {
    const result = verifyUpstreamInputInTx(tx, workspaceId, pin, caller, {
      ...options,
      goalThread: undefined,
    });
    if (result.exists && !result.workspaceWide) {
      throw workspaceVisibilityRefusal('goal-upstream-input-workspace-wide');
    }
    if (!result.readable || !result.exists || !result.digestMatches) {
      throw unavailableUpstreamInput();
    }
  }
}

/**
 * Validates one card upstream-input replacement: every kept or newly added pin in `next` must pass
 * full Workspace-wide verification, while pins explicitly removed from `prior` are always allowed
 * so a gone or later-narrowed attachment can be removed from the card.
 */
export function assertValidUpstreamInputChangeInTx(
  tx: StorageReadTx,
  workspaceId: string,
  _prior: readonly GoalUpstreamInput[],
  next: readonly GoalUpstreamInput[],
  caller: StorageCaller,
  options?: UpstreamInputVerificationOptions
): void {
  assertValidUpstreamInputsInTx(tx, workspaceId, next, caller, options);
}

/**
 * Defense-in-depth storage-worker check for `designatedKnowledgePages` links: refuses new links on
 * a restricted Goal and refuses any page with an active suppression in SQLite. Full Git-origin and
 * sensitivity validation runs at the Main-thread boundary (`assertWorkspaceWideKnowledgePages`).
 */
export function assertKnowledgePagesAdmissibleInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalThreadId: string,
  pages: readonly string[],
  caller: StorageCaller
): void {
  if (pages.length === 0) return;
  assertThreadOpenToWholeWorkspaceInTx(
    tx,
    workspaceId,
    goalThreadId,
    caller,
    'goal-knowledge-workspace-wide'
  );
  const suppressed = new Set(
    tx
      .all<{ page_id: string }>('SELECT page_id FROM notebook_suppressions WHERE lifted_at IS NULL')
      .map((entry) => entry.page_id)
  );
  for (const pageRef of pages) {
    const id = pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;
    if (suppressed.has(id)) {
      throw workspaceVisibilityRefusal('goal-knowledge-suppressed');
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
