import { isDeepStrictEqual } from 'node:util';
import { GoalBoardChangeAuditSchema, type Item, type Thread, type Turn } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { GoalEvidenceSchema, GoalUpstreamInputSchema } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { findCapabilityCallByIdInTx } from '../capability/gateway-storage.js';
import { artifactOriginThread } from '../history/artifact-version-records.js';
import {
  conversationHandoffItemId,
  conversationMessageId,
  workerInputId,
} from '../history/core-run-turns.js';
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

/** Standard write-boundary refusal (`A-POL-53`) when material is narrower than the whole Workspace. */
export function workspaceVisibilityRefusal(check: string): StorageOperationRefusalError {
  return new StorageOperationRefusalError('goal_workspace_visibility_required', {
    owner: 'History',
    check,
    stage: 'execute',
  });
}

function walkThreadChain(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  allow: (thread: Thread) => boolean,
  stopAt?: string
): boolean {
  const owner = { kind: 'workspace' as const, workspaceId };
  let cursor: string | null = threadId;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const thread: Thread | undefined = readThreadRow(tx, owner, cursor)?.thread;
    if (!thread || thread.visibility !== 'workspace' || !allow(thread)) return false;
    if (cursor === stopAt) return true;
    cursor = thread.parentThreadId ?? null;
  }
  return true;
}

/** Checks on full Workspace facts whether `threadId` and every ancestor are open to every member. */
export function isThreadOpenToWholeWorkspaceInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
): boolean {
  return walkThreadChain(tx, workspaceId, threadId, (thread) =>
    isOpenToEveryMember(thread, caller)
  );
}

/** Refuses with `goal_workspace_visibility_required` unless `threadId` is open to the whole Workspace. */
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
 * Checks whether `threadId` is available on a Goal uniformly for every reader of that Goal:
 * open Goals require whole-Workspace visibility; existing RC8 restricted Goals require `mayPassOn`
 * to every reader of `goalThread`.
 */
export function isThreadAvailableOnGoalInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalThread: Thread | null | undefined,
  threadId: string,
  caller: StorageCaller
): boolean {
  if (!goalThread || isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, goalThread.id, caller)) {
    return isThreadOpenToWholeWorkspaceInTx(tx, workspaceId, threadId, caller);
  }
  return walkThreadChain(
    tx,
    workspaceId,
    threadId,
    (thread) => mayPassOn(thread, goalThread, caller),
    goalThread.id
  );
}

/**
 * Single deciding predicate (`A-POL-53`, `A-WRK-37`) for whether an accepted card delivery is
 * currently available on a Goal: the delivery Thread, the accepting review verdict Thread, and
 * every result Artifact's origin Thread must all be available on the Goal.
 */
export function isAcceptedDeliveryAvailableInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalThread: Thread | null | undefined,
  caller: StorageCaller,
  result: {
    readonly threadId: string;
    readonly resultRefs: readonly { readonly artifactId: string }[];
  },
  verdict: { readonly threadId: string } | undefined
): boolean {
  if (!verdict) return false;
  if (!isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, result.threadId, caller))
    return false;
  if (!isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, verdict.threadId, caller))
    return false;
  return result.resultRefs.every((ref) => {
    const origin = artifactOriginThread(tx, ref.artifactId);
    return (
      origin === null ||
      (typeof origin === 'string' &&
        isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, origin, caller))
    );
  });
}

/** Full-facts status of one Goal completion evidence record. */
export type GoalEvidenceStatus =
  | { readonly status: 'available'; readonly digest: string }
  | { readonly status: 'narrower' }
  | { readonly status: 'missing' };

/** Checks one Goal evidence record on full Workspace (or RC8 restricted-Goal) facts. */
export function goalEvidenceStatusInTx(
  tx: StorageReadTx,
  { workspaceId }: Pick<GoalFact, 'workspaceId'>,
  evidence: EvidenceName,
  caller: StorageCaller,
  goalThread?: Thread | null
): GoalEvidenceStatus {
  const found = find(tx, evidence);
  if (!found) return { status: 'missing' };
  const threadAllowed = (tid: string) =>
    isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, tid, caller);
  if (found.threadId !== null && !threadAllowed(found.threadId)) return { status: 'narrower' };
  if (evidence.kind === 'artifact') {
    const origin = artifactOriginThread(tx, evidence.id);
    if (typeof origin === 'string' && !threadAllowed(origin)) return { status: 'narrower' };
  }
  return { status: 'available', digest: found.digest };
}

/** The current digest of one Workspace-wide evidence record, or null when missing or narrower. */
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
    return null;
  }
}

export interface UpstreamInputVerificationOptions {
  readonly contentRoot?: string | null | undefined;
  readonly cardsById?: ReadonlyMap<string, GoalCard>;
  /** Reviewer Task Thread ID when verifying a card's own review target before acceptance. */
  readonly reviewThreadId?: string | undefined;
  /** Goal Thread ID for write-time Workspace-wide checks. */
  readonly goalThreadId?: string | undefined;
  /** Existing RC8 restricted Goal Thread on read. */
  readonly goalThread?: Thread | undefined;
  /** Refusal code when an input is narrower than the whole Workspace (default: link-time visibility refusal). */
  readonly onNarrower?:
    | 'goal_workspace_visibility_required'
    | 'goal_attachment_unavailable'
    | undefined;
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

const unverified = (flags: Partial<VerifiedUpstreamInput> = {}): VerifiedUpstreamInput => ({
  readable: false,
  workspaceWide: true,
  exists: false,
  digestMatches: false,
  text: null,
  turn: null,
  ...flags,
});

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
  for (let after = 0; ; ) {
    const page = listTurnItems(tx, owner, turn.id, after);
    for (const entry of page.items) {
      let item: Item | null;
      if ('value' in entry) {
        if (entry.value.type !== 'assistant-message' && entry.value.type !== 'artifact-reference')
          continue;
        item = entry.value;
      } else {
        const row = tx.get<{ type: string }>(
          `SELECT json_extract(identity_json, '$.type') AS type FROM control_product_entries WHERE kind='item' AND id=? AND is_current=1`,
          entry.file.id
        );
        if (row && row.type !== 'assistant-message' && row.type !== 'artifact-reference') continue;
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
  return final
    ? { itemId: final.id, digest: `sha256:${sha256CanonicalJson(final)}`, resultRefs }
    : null;
}

/** Verifies that one exact historical Worker delivery has a unique available acceptance verdict. */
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
    if (!isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, threadId, caller)) continue;
    for (const { turn } of listThreadTurnRows(tx, owner, threadId)) {
      for (let after = 0; ; ) {
        const page = listTurnItems(tx, owner, turn.id, after);
        for (const entry of page.items) {
          if (!('value' in entry) || entry.value.type !== 'status') continue;
          const review = entry.value.goalEntry;
          if (
            review?.kind === 'review' &&
            review.outcome !== 'finding' &&
            review.goalId === goalId &&
            review.cardId === cardId &&
            review.deliveryItemId === delivery.itemId &&
            review.cardRevision === attempt.cardRevision &&
            review.requirementRevision === attempt.requirementRevision &&
            review.deliveryDigest === delivery.digest &&
            isDeepStrictEqual(review.artifactRefs ?? [], delivery.resultRefs)
          ) {
            outcomes.push(review.outcome);
          }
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
 * on full Workspace (or RC8 restricted-Goal) facts: existence, digest integrity, and audience.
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
  const admitted = (tid: string) =>
    isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, tid, caller);
  const narrower = unverified({ workspaceWide: false, exists: true });
  const missing = unverified({ workspaceWide: false });

  if (pin.kind === 'artifact') {
    const versionRow = artifactVersionInfo(tx, pin.artifactId, pin.artifactVersion);
    if (!versionRow) return missing;
    const originThreadId = artifactOriginThread(tx, pin.artifactId);
    if (
      (versionRow.threadId !== null && !admitted(versionRow.threadId)) ||
      (typeof originThreadId === 'string' && !admitted(originThreadId))
    ) {
      return narrower;
    }
    if (pin.sourceCardId !== null || pin.sourceDeliveryItemId !== null) {
      if (pin.sourceCardId === null || pin.sourceDeliveryItemId === null) return unverified();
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
        return unverified();
      }
      if (!admitted(deliveryEntry.threadId)) return narrower;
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
        return unverified();
      }
      const destLink = options?.reviewThreadId ? readTaskLink(tx, options.reviewThreadId) : null;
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
        return unverified();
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

  if (!readThreadRow(tx, owner, pin.threadId)?.thread) return missing;
  if (!admitted(pin.threadId)) return narrower;
  const entry = readItemEntry(tx, owner, pin.itemId)?.entry;
  const rawTurn = readTurnRow(tx, owner, pin.turnId);
  const turnRow = rawTurn?.turn ?? null;
  const entryTurnId = entry ? ('value' in entry ? entry.value.turnId : entry.file.turnId) : null;
  if (!entry || !turnRow || turnRow.threadId !== pin.threadId || entryTurnId !== pin.turnId) {
    return unverified({ readable: true });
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
    return unverified({ readable: true, exists: true });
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
    const handoff = readItemEntry(tx, owner, conversationHandoffItemId(pin.turnId));
    if (handoff) {
      const item = 'value' in handoff.entry ? handoff.entry.value : null;
      const receiver =
        handoff.turnId === pin.turnId && item?.type === 'status' && item.causationId
          ? readTurnRow(tx, owner, item.causationId)
          : null;
      if (!receiver || !admitted(receiver.turn.threadId)) return narrower;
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
        !admitted(named.threadId) ||
        !isDeepStrictEqual(keeper.turn.fileInputs, receiving.turn.fileInputs)))
  ) {
    return narrower;
  }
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

/**
 * Refuses any pinned upstream input that is narrower than the whole Workspace (`A-POL-53`), missing,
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
      if (options?.onNarrower === 'goal_attachment_unavailable') {
        throw new StorageOperationRefusalError('goal_attachment_unavailable', {
          owner: 'History',
          check: 'goal-upstream-input-unavailable',
          stage: 'execute',
        });
      }
      throw workspaceVisibilityRefusal('goal-upstream-input-workspace-wide');
    }
    if (!result.readable || !result.exists || !result.digestMatches) {
      throw new StorageOperationRefusalError('goal_evidence_unavailable', {
        owner: 'History',
        check: 'goal-upstream-input',
        stage: 'execute',
      });
    }
  }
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
  caller: StorageCaller,
  options?: { readonly onSuppressed?: 'goal_attachment_unavailable' | undefined }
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
      if (options?.onSuppressed === 'goal_attachment_unavailable') {
        throw new StorageOperationRefusalError('goal_attachment_unavailable', {
          owner: 'History',
          check: 'goal-knowledge-suppressed',
          stage: 'execute',
        });
      }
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
