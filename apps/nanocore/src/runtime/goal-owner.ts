import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  GOAL_OPERATION_DEFINITIONS,
  type GoalCard,
  GoalCardSchema,
  type GoalPlanVersion,
  GoalPlanVersionSchema,
  type GoalRecord,
  GoalRecordSchema,
  GoalTaskLinkSchema,
  type GoalView,
  type OperationInput,
} from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  type CapabilityCall,
  canonicalIdentifierName,
  deriveEntityId,
  type Item,
  ItemSchema,
  isSealedTurnTerminal,
  PolicyDelegationV1Schema,
  readRetainedV1,
  ThreadSchema,
  TurnSchema,
  verifyLifecycleGate,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { ZodError, type z } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { readThreadPolicyAncestors, readThreadPolicyFacts } from '../auth/thread-visibility.js';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { listWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import { commandRequestKey, type FsStore, quickChatWorkspaceIdForUser } from '../lib/store.js';
import { scheduleThreadTitle } from '../llm/thread-title-schedule.js';
import { type GoalDomainPolicyService, goalDomainSupportError } from '../policy/goal-domains.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import {
  mapCommandRequestRow,
  readCommandRequestRecordsFromSqlite,
  recordControlCommandRequestRecordInDb,
} from '../storage/command-request-records.js';
import { prepareControlPendingCommands } from '../storage/control-store-pending.js';
import {
  type ControlProductContentMount,
  ControlProductEntrySchema,
  ControlProductPreconditionError,
  openControlStoreProductReadHandle,
  readProduct,
} from '../storage/control-store-product-records.js';
import type { ControlContentPreparation } from '../storage/control-store-products.js';
import {
  applyControlProducts,
  assertControlProductWriter,
  type PreparedControlEntry,
  prepareControlEntries,
  prepareRetainedControlEntries,
  readPreparedControlEntry,
} from '../storage/control-store-products.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { prepareRetainedProductJson } from '../storage/immutable-content.js';
import { readPendingItemAssociations } from '../storage/thread-dashboard-records.js';
import { agentScopeKey } from '../storage/workspace-agent-native.js';
import {
  type ScopedAgentTurnOwner,
  stopWorkspaceAgent,
} from '../storage/workspace-agent-transitions.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  beginWorkspaceTaskStop,
  captureTaskWorkspaceObligations,
  isTaskTerminal,
  readWorkspaceTasks,
} from '../storage/workspace-task-native.js';
import {
  type ControlGoalCommandInput,
  ControlGoalCommandInputSchema,
  type ControlGoalCommandResult,
  type ControlGoalInput,
  ControlGoalInputSchema,
} from './goal-codecs.js';
import { GoalCommandError } from './goal-error.js';
import { advanceGoalForThread, now, readGoalState } from './goal-native.js';
import {
  StoredGoalCardTaskV1Schema,
  StoredGoalCardV1Schema,
  StoredGoalCommitmentV1Schema,
  StoredGoalCompletionCandidateV1Schema,
  StoredGoalPlanVersionV1Schema,
  StoredGoalV1Schema,
} from './goal-retained-v1.js';
import {
  commandInputHash,
  IdempotencyKeyConflictError,
  type IdempotentCommandReceipt,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './idempotent-command.js';
import { projectApprovalEffect } from './pending-request-disclosure.js';
import {
  applyControlPendingCommand,
  assistantPendingOutcomeSourceHash,
  claimCommandIntentGrant,
  denyPendingRequest,
  finishPendingExecution,
  grantCommandIntentRequest,
  invalidateGoalPendingRequests,
  isCommandIntentApproval,
  isReadyOutcome,
  listThreadPendingRequests,
  type PendingRequestRecord,
  type PreparedControlPendingCommand,
  pendingRequestItemId,
  projectApprovalRequest,
  raisePendingRequest,
  readPendingRequest,
  refuseCommandIntentGrant,
  validateCanonicalLoad,
} from './pending-requests.js';

type Turn = z.infer<typeof TurnSchema>;
type Intersect<U> = (U extends unknown ? (value: U) => void : never) extends (
  value: infer I
) => void
  ? I
  : never;
type GoalArguments = Intersect<{ [K in GoalOperationId]: OperationInput<K> }[GoalOperationId]>;

/** Exact Goal family ids. */
export type GoalOperationId = keyof typeof GOAL_OPERATION_DEFINITIONS;
/** Trusted authenticated context; the Coordinator identity is bound to its ordinary Turn. */
export interface GoalOwnerContext {
  readonly actor: Actor;
  readonly coordinatorTurnId?: string;
  /** Existing caller-owned Turn receives origin publication without another admission. */
  readonly originTurnId?: string;
  /** Receipt-free create bound by the Assistant's frozen, confirmed pending outcome. */
  readonly assistantHandoff?: {
    readonly originThreadId: string;
    readonly originTurnId: string;
    readonly sourceHash: string;
  };
}
/** Process and current authority owners; optional callbacks are supplied by app assembly. */
export interface GoalOwnerServices {
  /** Current containment gate for person- or Assistant-initiated Goal creation. */
  readonly agentWorkPaused?: () => boolean;
  readonly coreDb?: CoreDb;
  readonly inflightCommands?: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly wake?: (workspaceId: string, goalId: string) => void | Promise<void>;
  readonly interrupt?: (turn: Turn) => void;
  readonly grantAuthority?: (record: PendingRequestRecord) => boolean;
  /** Native publication uses the recorded deciding credential and the caller-owned DB lifetime. */
  readonly goalDomain?: {
    readonly forActor: (actor: Actor, db: WorkspaceDb) => GoalDomainPolicyService;
    readonly currentRevision: () => string;
  };
}
const inflight = new WeakMap<FsStore, Map<string, InflightIdempotentCommand>>();
/** Restores a stored non-secret credential identity without undefined optional properties. */
export function goalActor(goal: GoalRecord): Actor {
  const value = goal.responsibleActorContext;
  return {
    userId: value.userId,
    kind: value.kind,
    ...(value.tokenId ? { tokenId: value.tokenId } : {}),
    ...(value.tokenScope ? { tokenScope: value.tokenScope } : {}),
    ...(value.tokenWorkspaceIds ? { tokenWorkspaceIds: value.tokenWorkspaceIds } : {}),
    ...(value.adminTokenId ? { adminTokenId: value.adminTokenId } : {}),
  };
}
/** Fixed-format digest over the exact immutable Plan bytes. */
export function goalPlanDigest(bytes: string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}
/** Reads a validated record without using any historical Goal store. */
function readRecord<T>(
  db: Pick<WorkspaceDb, 'sqlite'>,
  table: string,
  key: string,
  id: string,
  schema: z.ZodType<T>
): T | null {
  const row = db.sqlite
    .prepare(`SELECT schema_version AS schemaVersion,payload_json FROM ${table} WHERE ${key} = ?`)
    .get(id) as { schemaVersion: unknown; payload_json: string } | undefined;
  return row ? readRetainedV1(row, () => schema.parse(JSON.parse(row.payload_json))) : null;
}
/**
 * Stopping ends use immediately. Terminal disposition waits for retirement proof.
 * @param goal Current Goal from the Workspace owner.
 * @param card Current card when the use is bound to a Task.
 * @returns Whether the lifecycle still permits use, not a grant of permission.
 */
function goalAllowsUse(goal: GoalRecord, card?: GoalCard): boolean {
  return (
    goal.disposition === null &&
    !goal.stopping &&
    (!card || (card.goalId === goal.goalId && !card.cancelled && !card.stopping))
  );
}

/** Goal eligibility stays with its effect owner before either public approval surface records a grant. */
export function checkGoalCommandIntent(
  sqlite: WorkspaceDb['sqlite'],
  request: PendingRequestRecord
): void {
  if (request.requesterKind !== 'coordinator') return;
  const db = { sqlite };
  const goal = readRecord(
    db,
    'goals',
    'goal_id',
    String(request.governedIntent?.goalId),
    StoredGoalV1Schema
  );
  if (
    !goal ||
    !goalAllowsUse(goal) ||
    goal.workspaceId !== request.workspaceId ||
    goal.threadId !== request.threadId ||
    goal.responsibleUserId !== request.responsibleUserId
  )
    throw new GoalCommandError('approval_conflict', 'The open Goal command source is unavailable.');
  if (request.governedIntent?.operation === 'goal.plan.approve') {
    const exact = request.governedIntent;
    const plan = readRecord(
      db,
      'goal_plan_versions',
      'plan_version_id',
      String(exact.planVersionId),
      StoredGoalPlanVersionV1Schema
    );
    const active = goal.activePlanVersionId
      ? readRecord(
          db,
          'goal_plan_versions',
          'plan_version_id',
          goal.activePlanVersionId,
          StoredGoalPlanVersionV1Schema
        )
      : null;
    if (
      !plan ||
      plan.goalId !== goal.goalId ||
      plan.pendingRequestId !== request.requestId ||
      plan.bytes !== exact.bytes ||
      plan.digest !== exact.digest ||
      goalPlanDigest(plan.bytes) !== plan.digest ||
      JSON.stringify(plan.commitment) !== plan.bytes ||
      (goal.activePlanVersionId && !active) ||
      (active && active.sequence > plan.sequence)
    )
      throw new GoalCommandError(
        'approval_conflict',
        'The exact eligible Plan version is unavailable or changed.'
      );
  } else if (request.governedIntent?.operation !== 'goal.completion.accept')
    throw new GoalCommandError('approval_conflict', 'The captured Goal operation is unavailable.');
}
/** Writes only the already validated owning record. */
function saveGoal(db: Pick<WorkspaceDb, 'sqlite'>, goal: GoalRecord): void {
  const previous = readRecord(db, 'goals', 'goal_id', goal.goalId, StoredGoalV1Schema);
  db.sqlite
    .prepare(
      'INSERT INTO goals (goal_id,thread_id,payload_json,schema_version) VALUES (?, ?, ?, ?) ON CONFLICT(goal_id) DO UPDATE SET payload_json=excluded.payload_json,schema_version=excluded.schema_version'
    )
    .run(
      goal.goalId,
      goal.threadId,
      JSON.stringify(StoredGoalV1Schema.parse({ ...previous, ...goal })),
      writeRetainedV1({}).schemaVersion
    );
}
/** Advances the existing two-field marker in the caller's fact transaction. */
export function advanceGoalRevision(db: Pick<WorkspaceDb, 'sqlite'>, goalId: string): void {
  const goal = readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema);
  if (goal) saveGoal(db, { ...goal, changeRevision: goal.changeRevision + 1, updatedAt: now() });
}
/** Lists only the new owner records addressing an ordinary Coordinator Thread. */
export function listGoalsForThread(db: WorkspaceDb, threadId: string): GoalRecord[] {
  return (
    db.sqlite
      .prepare('SELECT schema_version AS schemaVersion,payload_json FROM goals WHERE thread_id=?')
      .all(threadId) as {
      schemaVersion: unknown;
      payload_json: string;
    }[]
  ).map((row) => readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payload_json))));
}
/** Resolves only active attention-bearing linked Tasks; retained owners prove every selected link. */
export function readGoalAttentionScope(db: WorkspaceDb, threadId: string) {
  const goal = listGoalsForThread(db, threadId)[0];
  if (!goal) return { threadIds: [threadId], more: false };
  if (goal.workspaceId !== db.workspaceId || goal.threadId !== threadId)
    throw new TypeError('Goal attention scope lineage mismatch.');
  const candidates = [
    ...db.sqlite
      .prepare(`SELECT thread_id AS threadId FROM pending_requests
      WHERE workspace_id=? AND read_goal_id=? AND state='pending'
      ORDER BY created_at,request_id LIMIT 33`)
      .all(db.workspaceId, goal.goalId),
    ...db.sqlite
      .prepare(`SELECT source_thread_id AS threadId FROM artifact_reviews
      WHERE workspace_id=? AND read_goal_id=? AND decision IS NULL
      ORDER BY created_at,review_id LIMIT 33`)
      .all(db.workspaceId, goal.goalId),
  ] as { threadId: string }[];
  const admitted = new Set([threadId]);
  for (const candidate of candidates) {
    if (candidate.threadId === threadId) continue;
    const link = readRecord(
      db,
      'goal_card_tasks',
      'thread_id',
      candidate.threadId,
      StoredGoalCardTaskV1Schema
    );
    if (link?.goalId === goal.goalId && link.threadId === candidate.threadId)
      admitted.add(link.threadId);
  }
  return { threadIds: [...admitted], more: candidates.length >= 33 };
}
/** Captures native Goal and Task history for export; an unsupported SQL format never becomes current import input. */
export function listExportableGoalState(db: WorkspaceDb) {
  const readFamily = <T>(table: string, schema: z.ZodType<T>): T[] =>
    (
      db.sqlite
        .prepare(`SELECT schema_version AS schemaVersion,payload_json FROM ${table}`)
        .all() as {
        schemaVersion: unknown;
        payload_json: string;
      }[]
    ).map((row) => readRetainedV1(row, () => schema.parse(JSON.parse(row.payload_json))));
  return {
    goals: readFamily('goals', StoredGoalV1Schema),
    cards: readFamily('goal_cards', StoredGoalCardV1Schema),
    versions: readFamily('goal_plan_versions', StoredGoalPlanVersionV1Schema),
    tasks: readFamily('goal_card_tasks', StoredGoalCardTaskV1Schema),
  };
}

/** Projects authoritative SQL products; the retained Store argument is not a read authority. */
export function readGoalView(_store: FsStore, db: WorkspaceDb, goalId: string): GoalView {
  return readNativeGoalView(db, goalId);
}
/**
 * Reads the original native Goal. History remains visible after use ends.
 * @param db Owning Workspace.
 * @param goalId Exact Goal identity.
 * @param purpose Select current Goal or card authority for use, or the complete historical view.
 * @returns The selected Goal view, empty when the requested authority is unavailable.
 */
export function readNativeGoalView(
  db: WorkspaceDb,
  goalId: string,
  purpose: 'history' | 'use' | { readonly useCardId: string } = 'history'
): GoalView {
  const goal = readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema);
  if (!goal) return { goal: null, cards: [], versions: [], tasks: [], requests: [] };
  const rows = <T>(table: string, schema: z.ZodType<T>) =>
    (
      db.sqlite
        .prepare(
          `SELECT schema_version AS schemaVersion,payload_json FROM ${table} WHERE goal_id=?`
        )
        .all(goalId) as {
        schemaVersion: unknown;
        payload_json: string;
      }[]
    ).map((row) => readRetainedV1(row, () => schema.parse(JSON.parse(row.payload_json))));
  const cards = rows('goal_cards', StoredGoalCardV1Schema).map((row) => GoalCardSchema.parse(row));
  if (purpose !== 'history') {
    const card =
      purpose === 'use' ? undefined : cards.find((row) => row.cardId === purpose.useCardId);
    if ((purpose !== 'use' && !card) || !goalAllowsUse(goal, card))
      return { goal: null, cards: [], versions: [], tasks: [], requests: [] };
  }
  return {
    goal: GoalRecordSchema.parse(goal),
    cards,
    versions: rows('goal_plan_versions', StoredGoalPlanVersionV1Schema)
      .map((row) => GoalPlanVersionSchema.parse(row))
      .sort((a, b) => a.sequence - b.sequence),
    tasks: rows('goal_card_tasks', StoredGoalCardTaskV1Schema).map((row) => {
      const link = GoalTaskLinkSchema.parse(row);
      const missing = !readProduct(
        db.sqlite,
        { kind: 'workspace', workspaceId: goal.workspaceId },
        'thread',
        link.threadId
      );
      const turns = missing ? [] : nativeTurns(db, link.threadId);
      return {
        ...link,
        // Historical reservation timestamps are not admission evidence; the Task Turn owns time.
        admittedAt: turns[0]?.startedAt ?? null,
        missing,
        turns: turns.map((turn) => ({
          turnId: turn.id,
          status: turn.status,
          completedAt: turn.completedAt ?? null,
        })),
      };
    }),
    requests: listThreadPendingRequests(db.sqlite, goal.workspaceId, goal.threadId)
      .filter((r) => r.governedIntent?.goalId === goalId)
      .map((r) => ({
        requestId: r.requestId,
        operation: String(r.governedIntent?.operation),
        state: r.state,
        resolution: r.resolution,
        reason: r.invalidatingEvent ?? r.dispositionReason,
        decidingActorId: r.decidingActor?.id ?? null,
        claim: r.claim,
        disposition: r.disposition,
        exactIntent: { ...r.governedIntent },
      })),
  };
}
/** Current record availability and CAS belong to Goal, not the invocation join. */
function requireOpen(goal: GoalRecord | null): GoalRecord {
  if (!goal) throw new GoalCommandError('not_found', 'Goal not found.', 404);
  if (!goalAllowsUse(goal)) throw new GoalCommandError('goal_closed', 'The Goal has ended.');
  return goal;
}
/** Rejects a stale owning revision before any mutation. */
function checkRevision(actual: number, expected: number): void {
  if (actual !== expected)
    throw new GoalCommandError(
      'revision_conflict',
      'The record changed; read its current revision.'
    );
}
/** Verifies Coordinator identity and returns a live Turn only for current work. */
function coordinatorTurn(
  context: GoalOwnerContext,
  db: WorkspaceDb,
  goal: GoalRecord,
  native?: ControlGoalCommandInput
): Turn | null {
  if (!context.coordinatorTurnId) return null;
  const turn = nativeTurn(db, context.coordinatorTurnId);
  // Stop can retire the Coordinator between Main admission and the native claim.
  // Only consumeGrant may record the refusal; no live Turn is returned for it.
  const command = native?.command;
  const refusalOnly =
    native?.grantAdmission &&
    command &&
    (command.operation === 'goal.plan.approve' || command.operation === 'goal.completion.accept') &&
    command.arguments.pendingRequestId === native.grantAdmission.requestId &&
    !goalAllowsUse(goal);
  if (
    workspaceIdForOwner(turn.owner) !== goal.workspaceId ||
    turn.threadId !== goal.threadId ||
    turn.agentId !== 'goal-coordinator' ||
    (!refusalOnly && turn.status !== 'running') ||
    context.actor.userId !== goal.responsibleUserId
  )
    throw new GoalCommandError(
      'coordinator_authority_denied',
      'Coordinator Turn authority is unavailable.',
      403
    );
  return refusalOnly ? null : turn;
}
/** Validates the exact live Coordinator binding before a read can supply shared Goal input. */
export function requireCoordinatorGoal(
  _store: FsStore,
  db: WorkspaceDb,
  binding: { actor: Actor; goalId: string; workspaceId: string; threadId: string; turnId: string }
): GoalRecord {
  return requireNativeCoordinatorGoal(db, binding);
}
/** Validates the native Goal/Thread/Turn tuple without a Main Store dependency. */
export function requireNativeCoordinatorGoal(
  db: WorkspaceDb,
  binding: { actor: Actor; goalId: string; workspaceId: string; threadId: string; turnId: string }
): GoalRecord {
  const goal = requireOpen(readRecord(db, 'goals', 'goal_id', binding.goalId, StoredGoalV1Schema));
  if (
    goal.workspaceId !== binding.workspaceId ||
    goal.threadId !== binding.threadId ||
    readProduct(
      db.sqlite,
      { kind: 'workspace', workspaceId: goal.workspaceId },
      'thread',
      goal.threadId
    )?.record.visibility !== 'workspace'
  )
    throw new GoalCommandError(
      'coordinator_authority_denied',
      'Coordinator source is unavailable.',
      403
    );
  coordinatorTurn({ actor: binding.actor, coordinatorTurnId: binding.turnId }, db, goal);
  return goal;
}
type GoalItemDescriptor = {
  readonly id: string;
  readonly turnId: string;
  readonly sequence: number;
  readonly revision: number;
  readonly contentJson: string;
};

type GoalApprovalSource = Pick<PendingRequestRecord, 'requestId' | 'requestItemId' | 'threadId'>;

/** Selects the current descriptor of one immutable Item. */
function readGoalItemDescriptor(db: WorkspaceDb, id: string): GoalItemDescriptor | undefined {
  return db.sqlite
    .prepare(
      `SELECT id,turn_id AS turnId,sequence,revision,content_json AS contentJson
       FROM control_product_entries WHERE kind='item' AND id=? AND is_current=1`
    )
    .get(id) as GoalItemDescriptor | undefined;
}

/** Selects the expected decision and every competing decision associated with this request on its Thread. */
function readGoalDecisionDescriptors(
  db: WorkspaceDb,
  request: GoalApprovalSource
): GoalItemDescriptor[] {
  const ids = new Set([pendingRequestItemId(request.requestId, 'decision')]);
  const associated = readPendingItemAssociations(
    db.sqlite,
    request.requestId,
    request.requestItemId
  );
  for (const item of associated)
    if (item.threadId === request.threadId && item.type === 'approval-decision')
      ids.add(item.itemId);
  return [...ids].sort().flatMap((id) => {
    const descriptor = readGoalItemDescriptor(db, id);
    return descriptor ? [descriptor] : [];
  });
}

/** Native-only preparation. SQL rechecks the Item descriptors and the approval decision set. */
export interface PreparedControlGoalCommand {
  readonly workOwner?: ScopedAgentTurnOwner;
  readonly pendingAdmission?: PreparedControlPendingCommand;
  readonly entries: readonly PreparedControlEntry[];
  readonly items: readonly {
    readonly item: Item;
    readonly descriptor: GoalItemDescriptor;
  }[];
  readonly decisions?: {
    readonly request: GoalApprovalSource;
    readonly descriptors: readonly GoalItemDescriptor[];
    readonly contradictory: boolean;
  };
}
/** Verifies actual immutable references before the caller enters its SQL savepoint; never runs file I/O inside SQL. */
export async function prepareControlGoalCommand(
  db: WorkspaceDb,
  input: ControlGoalInput,
  mount?: ControlProductContentMount,
  newDirectories?: ControlContentPreparation
): Promise<PreparedControlGoalCommand> {
  if (db.sqlite.inTransaction)
    throw new GoalCommandError('invalid_request', 'Goal content preparation must precede SQL.');
  if ('kind' in input) return { entries: [], items: [] };
  const owner = { kind: 'workspace', workspaceId: db.workspaceId } as const;
  const args = input.command.arguments as GoalArguments;
  const request = args.pendingRequestId
    ? readPendingRequest(db.sqlite, args.pendingRequestId)
    : null;
  const decisions = request
    ? { request, descriptors: readGoalDecisionDescriptors(db, request), contradictory: false }
    : undefined;
  const decisionDescriptors = new Map(decisions?.descriptors.map((row) => [row.id, row] as const));
  const ids = new Set(decisionDescriptors.keys());
  if (request) ids.add(request.requestItemId);
  const candidate =
    request?.governedIntent?.operation === 'goal.completion.accept'
      ? StoredGoalCompletionCandidateV1Schema.parse(request.governedIntent.candidate)
      : null;
  for (const evidence of candidate?.evidence ?? [])
    if (evidence.kind === 'item') ids.add(evidence.id);
  const binding = mount ?? (input.pendingItem || ids.size > 0 ? goalContentMount(db) : undefined);
  const entries = await prepareControlEntries(
    owner,
    binding,
    input.pendingItem ? [input.pendingItem.entry] : [],
    newDirectories
  );
  const items: PreparedControlGoalCommand['items'][number][] = [];
  for (const id of ids) {
    const descriptor = decisionDescriptors.get(id) ?? readGoalItemDescriptor(db, id);
    if (!descriptor) continue;
    try {
      const entry = ControlProductEntrySchema.parse({
        kind: 'item',
        turnId: descriptor.turnId,
        sequence: descriptor.sequence,
        expectedRevision: descriptor.revision - 1,
        content: JSON.parse(descriptor.contentJson),
      });
      const [retained] = await prepareRetainedControlEntries(db, binding, [entry]);
      const item = readRetainedV1(readPreparedControlEntry(retained!), (value) =>
        ItemSchema.parse(value)
      );
      if (item.id !== id)
        throw new GoalCommandError('recovery_required', 'Goal Item identity is contradictory.');
      items.push({ item, descriptor });
    } catch (error) {
      if (
        !decisions ||
        !decisionDescriptors.has(id) ||
        !(error instanceof ControlProductPreconditionError || error instanceof ZodError)
      )
        throw error;
      // A missing required field or a byte mismatch is a confirmed integrity failure.
      // The transaction rechecks this descriptor, then closes the grant. Storage I/O still retries.
      decisions.contradictory = true;
    }
  }
  let pendingAdmission: PreparedControlPendingCommand | undefined;
  if (input.pendingAdmission) {
    if (
      input.command.operation !== 'goal.plan.propose' ||
      input.context.coordinatorTurnId ||
      !input.proposalTurnId ||
      input.pendingAdmission.pending.some(
        (command) =>
          command.action !== 'freeze' ||
          command.turnId !== input.proposalTurnId ||
          command.workspaceId !== db.workspaceId ||
          command.executor !== 'coordinator' ||
          command.agentId !== 'goal-coordinator'
      )
    )
      throw new GoalCommandError(
        'invalid_request',
        'Pending admission requires the exact proposal Turn.'
      );
    pendingAdmission = await prepareControlPendingCommands(
      db,
      input.pendingAdmission.pending,
      binding,
      input.pendingAdmission.entries,
      undefined,
      newDirectories
    );
  }
  const stopRelated =
    input.command.operation === 'goal.cancel' ||
    input.command.operation === 'goal.card.cancel' ||
    (input.command.operation === 'goal.completion.accept' && Boolean(args.pendingRequestId));
  return {
    entries,
    items,
    ...(stopRelated
      ? {
          workOwner: await import('../storage/work-turn-transition-native.js').then(
            ({ transitionTurnLifecycleInTransaction }) => ({
              transitionTurn: transitionTurnLifecycleInTransaction,
            })
          ),
        }
      : {}),
    ...(decisions ? { decisions } : {}),
    ...(pendingAdmission ? { pendingAdmission } : {}),
  };
}
/** Reads one current native Turn without introducing a Store or a second connection. */
function nativeTurn(db: WorkspaceDb, turnId: string, items: readonly Item[] = []): Turn {
  const row = readProduct(
    db.sqlite,
    { kind: 'workspace', workspaceId: db.workspaceId },
    'turn',
    turnId
  );
  if (!row) throw new GoalCommandError('not_found', 'Turn not found.', 404);
  return TurnSchema.parse({ ...row.record, items: items.filter((item) => item.turnId === turnId) });
}
/** Enumerates the selected Thread's native Turns in admitted order. */
function nativeTurns(db: WorkspaceDb, threadId: string, items: readonly Item[] = []): Turn[] {
  return (
    db.sqlite
      .prepare('SELECT id FROM control_turns WHERE thread_id=? ORDER BY rowid')
      .all(threadId) as { id: string }[]
  ).map(({ id }) => nativeTurn(db, id, items));
}
/** Rechecks current scoped audience facts; the admitted configuration is a distinct authority domain. */
function nativeThreadVisible(
  db: WorkspaceDb,
  input: ControlGoalCommandInput,
  threadId: string,
  actor: Actor
): boolean {
  const owner = { kind: 'workspace', workspaceId: db.workspaceId } as const;
  const thread = readProduct(db.sqlite, owner, 'thread', threadId);
  const workspace = readProduct(db.sqlite, owner, 'workspace', db.workspaceId);
  if (!thread || !workspace) return false;
  return (
    evaluatePolicyKernel(
      readThreadPolicyFacts({
        thread: ThreadSchema.parse(thread.record),
        ancestorThreadIds: readThreadPolicyAncestors(
          {
            getThread: (_workspaceId, id) =>
              ThreadSchema.parse(readProduct(db.sqlite, owner, 'thread', id)?.record),
          },
          ThreadSchema.parse(thread.record)
        ),
        workspaceId: db.workspaceId,
        userId: actor.userId,
        administrator: input.administrator?.userId === actor.userId,
        personalWorkspaceId:
          workspace.record.kind === 'personal'
            ? quickChatWorkspaceIdForUser(actor.userId, db.dataRoot)
            : undefined,
        operation: 'thread.read',
        policy: input.resourcePolicy,
      })
    ).effect === 'allow'
  );
}
/** Captures the Pending Request and its already-synchronized immutable Item in the same native tuple. */
function raiseIntent(
  db: WorkspaceDb,
  goal: GoalRecord,
  input: ControlGoalCommandInput,
  prepared: PreparedControlGoalCommand,
  exact: Readonly<Record<string, unknown>>,
  requestId: string,
  title: string
): void {
  const turn =
    coordinatorTurn(input.context, db, goal) ??
    (input.proposalTurnId ? nativeTurn(db, input.proposalTurnId) : null);
  if (!turn || !input.pendingItem || prepared.entries.length !== 1)
    throw new GoalCommandError('recovery_required', 'The proposal Item was not prepared.');
  const description =
    exact.operation === 'goal.plan.approve'
      ? 'Approve the exact Plan and typed Goal domain.'
      : 'Approve the exact captured commitment.';
  const at = input.receipt?.createdAt;
  if (!at)
    throw new GoalCommandError('invalid_request', 'A proposal requires its original receipt.');
  const item = ItemSchema.parse({
    id: input.pendingItem.id,
    owner: { kind: 'workspace', workspaceId: goal.workspaceId },
    threadId: goal.threadId,
    turnId: turn.id,
    type: 'approval-request',
    approvalRequestId: requestId,
    kind: 'permission',
    status: 'completed',
    completedAt: at,
    title,
    description,
    createdAt: at,
  });
  const bytes = JSON.stringify(writeRetainedV1(item));
  if (
    input.pendingItem.entry.content.reference.contentDigest !==
      `sha256:${createHash('sha256').update(bytes).digest('hex')}` ||
    prepared.entries[0]?.id !== item.id ||
    !isDeepStrictEqual(prepared.entries[0].input, input.pendingItem.entry)
  )
    throw new GoalCommandError('recovery_required', 'The exact proposal Item is unavailable.');
  raisePendingRequest(db.sqlite, {
    requestId,
    workspaceId: goal.workspaceId,
    threadId: goal.threadId,
    raisingTurnId: turn.id,
    requestItemId: item.id,
    kind: 'approval',
    requesterKind: 'coordinator',
    agentId: 'goal-coordinator',
    responsibleUserId: goal.responsibleUserId,
    governedIntent: exact,
    approval: { kind: 'permission', title, description },
    now: at,
  });
  const last = db.sqlite
    .prepare(
      "SELECT max(sequence) AS sequence FROM control_product_entries WHERE kind='item' AND turn_id=?"
    )
    .get(turn.id) as { sequence: number | null };
  applyControlProducts(
    db.sqlite,
    { kind: 'workspace', workspaceId: goal.workspaceId },
    [],
    [
      {
        ...prepared.entries[0]!,
        input: {
          ...input.pendingItem.entry,
          sequence: (last.sequence ?? 0) + 1,
          expectedRevision: 0,
        },
      },
    ]
  );
}
/** Records the completed source view; execution can recheck Main authority after open without sending a callback to the worker. */
export async function recordGoalConsideredRevision(
  db: WorkspaceDb,
  goal: GoalRecord,
  turnId: string,
  beforeSubmit?: () => void
): Promise<void> {
  const client = getControlStoreWorkerClient();
  const path = workspaceDbPath(db.dataRoot, goal.workspaceId);
  const database = `workspace:${path}`;
  await client.open({
    database,
    path,
    dataRoot: db.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: { kind: 'workspace', workspaceId: goal.workspaceId },
    contentMount: goalContentMount(db),
  });
  beforeSubmit?.();
  await client.goal(database, {
    kind: 'considered',
    workspaceId: goal.workspaceId,
    goalId: goal.goalId,
    threadId: goal.threadId,
    turnId,
    actor: goalActor(goal),
    readRevision: goal.changeRevision,
  });
}
/** Uses the existing native work-byte owner without inventing a Knowledge grant or changing product retention. */
function goalContentMount(db: WorkspaceDb): ControlProductContentMount {
  return nativeProductScope(db.dataRoot, { kind: 'workspace', workspaceId: db.workspaceId })
    .contentMount;
}
/** Publishes the exact pending Item through the existing staged Storage handoff before SQL admission. */
async function publishGoalPendingItem(
  db: WorkspaceDb,
  id: Exclude<GoalOperationId, 'goal.read'>,
  input: GoalArguments,
  context: GoalOwnerContext,
  goal: GoalRecord,
  receipt: IdempotentCommandReceipt,
  proposalTurnId: string | null
): Promise<NonNullable<ControlGoalCommandInput['pendingItem']>> {
  const turnId = context.coordinatorTurnId ?? proposalTurnId;
  if (!turnId)
    throw new GoalCommandError('coordinator_required', 'A Coordinator captures completion.', 403);
  const mount = goalContentMount(db);
  const owner = { kind: 'workspace', workspaceId: goal.workspaceId } as const;
  const item = ItemSchema.parse({
    id: allocateEntityId('it'),
    owner,
    threadId: goal.threadId,
    turnId,
    type: 'approval-request',
    approvalRequestId: `ap_${input.requestId}`,
    kind: 'permission',
    status: 'completed',
    completedAt: receipt.createdAt,
    title: id === 'goal.plan.propose' ? 'Approve Goal Plan' : 'Accept exact Goal completion',
    description:
      id === 'goal.plan.propose'
        ? 'Approve the exact Plan and typed Goal domain.'
        : 'Approve the exact captured commitment.',
    createdAt: receipt.createdAt,
  });
  const content = await prepareRetainedProductJson(
    mount,
    owner,
    join(db.dataRoot, 'workspaces', db.workspaceId, 'runtime', 'staging'),
    writeRetainedV1(item)
  );
  return {
    id: item.id,
    entry: { kind: 'item', turnId, sequence: 1, expectedRevision: 0, ...content },
  };
}
/** Pins the typed proposal to native Plan lineage before the human sees either effect. */
function captureGoalDomain(
  input: OperationInput<'goal.plan.propose'>['goalDomain'],
  goal: GoalRecord,
  version: GoalPlanVersion,
  context: GoalOwnerContext
): { statement: z.infer<typeof PolicyDelegationV1Schema>; digest: string } {
  const statement = PolicyDelegationV1Schema.parse({
    ...input,
    kind: 'delegation',
    state: 'inactive',
    purpose: 'goal-domain',
    delegate: { kind: 'agent', id: 'goal-coordinator' },
    author: { kind: 'human', id: context.actor.userId },
    authority: { kind: 'human', userId: context.actor.userId },
    authoredAt: version.createdAt,
    source: {
      workspaceId: goal.workspaceId,
      goalId: goal.goalId,
      planVersionId: version.planVersionId,
      planDigest: version.digest,
      approvalRequestId: version.pendingRequestId,
    },
  });
  return {
    statement,
    digest: `sha256:${createHash('sha256').update(canonicalIdentifierName(statement)).digest('hex')}`,
  };
}

/** Sends Stop to each original child Task, not to arbitrary work sharing a Thread. */
function stopGoalTasks(
  db: WorkspaceDb,
  goal: GoalRecord,
  workOwner: ScopedAgentTurnOwner | undefined,
  input: { cardId?: string; reason: string; originalKey: string; timestamp: string; actor: Actor }
): void {
  for (const link of readNativeGoalView(db, goal.goalId).tasks) {
    if (input.cardId && input.cardId !== link.cardId) continue;
    for (const task of readWorkspaceTasks(db.sqlite, goal.workspaceId, link.threadId)) {
      if (
        task.parent.kind !== 'goal' ||
        task.parent.goalId !== goal.goalId ||
        task.parent.cardId !== link.cardId ||
        isTaskTerminal(task) ||
        task.state === 'Stopping'
      )
        continue;
      beginWorkspaceTaskStop(db.sqlite, task, {
        ...input,
        target: 'Cancelled',
        workspaceObligations: captureTaskWorkspaceObligations(db.sqlite, task),
      });
      for (const request of listThreadPendingRequests(db.sqlite, goal.workspaceId, task.threadId)) {
        if (request.kind === 'approval' && request.state === 'pending')
          denyPendingRequest(
            db.sqlite,
            request.requestId,
            { kind: 'user', id: input.actor.userId },
            input.timestamp,
            input.actor
          );
      }
      stopWorkspaceAgent(db.sqlite, workOwner, {
        ...input,
        workspaceId: goal.workspaceId,
        threadId: task.threadId,
        scopeKey: task.agentScopeKey,
      });
    }
    advanceGoalForThread(db.sqlite, link.threadId, 'stop-barrier');
  }
}

/** Stores the real target and stops the original coordinator and linked Tasks. */
function stopGoal(
  db: WorkspaceDb,
  goal: GoalRecord,
  workOwner: ScopedAgentTurnOwner | undefined,
  stop: NonNullable<ReturnType<typeof StoredGoalV1Schema.parse>['stopping']>,
  actor: Actor,
  originalKey: string
): void {
  const from = readGoalState(db.sqlite, db.workspaceId, goal.goalId);
  if (from !== 'Active' && from !== 'Blocked')
    throw new GoalCommandError('goal_closed', 'The Goal has ended.');
  verifyLifecycleGate({
    ownerModule: 'History',
    object: 'Goal',
    edgeId: from === 'Active' ? 'G3_' : 'G4_',
    originalKey,
    currentState: from,
    nextState: 'Stopping',
    liveAuthority: true,
    versionEvidence: {
      kind: 'revision',
      expected: goal.changeRevision,
      actual: goal.changeRevision,
    },
  });
  saveGoal(db, { ...goal, stopping: stop });
  invalidateGoalPendingRequests(
    db.sqlite,
    goal.goalId,
    stop.reason,
    { kind: 'user', id: actor.userId },
    stop.at
  );
  stopWorkspaceAgent(db.sqlite, workOwner, {
    workspaceId: goal.workspaceId,
    threadId: goal.threadId,
    scopeKey: agentScopeKey(db.sqlite, goal.workspaceId, 'goal', goal.goalId),
    originalKey,
    reason: stop.reason,
    timestamp: stop.at,
  });
  stopGoalTasks(db, goal, workOwner, {
    reason: stop.reason,
    originalKey,
    timestamp: stop.at,
    actor,
  });
  // A legacy work Turn can schedule a later recheck. Its status never decides the barrier.
  if (!nativeTurns(db, goal.threadId).some((turn) => !isSealedTurnTerminal(turn.status)))
    advanceGoalForThread(db.sqlite, goal.threadId, 'stop-barrier');
}

/** Re-evaluates exact authority synchronously before CAS. */
function consumeGrant(
  db: WorkspaceDb,
  goal: GoalRecord,
  request: PendingRequestRecord,
  input: ControlGoalCommandInput,
  prepared: PreparedControlGoalCommand,
  workOwner?: ScopedAgentTurnOwner
): GoalRecord {
  let reason: string | null = goalAllowsUse(goal) ? null : 'The Goal is stopping or terminal.';
  if (
    prepared.decisions?.contradictory ||
    validateCanonicalLoad(
      request,
      nativeTurns(
        db,
        goal.threadId,
        prepared.items.map((row) => row.item)
      ),
      readCommandRequestRecordsFromSqlite(db.sqlite)
    )
  )
    reason ??=
      'The pending request is contradictory. Read the current Goal and request a new approval.';
  if (
    request.state !== 'resolved' ||
    request.resolution !== 'granted' ||
    request.claim !== 'unclaimed' ||
    request.disposition ||
    request.governedIntent?.goalId !== goal.goalId
  )
    reason ??= 'The grant is no longer eligible.';
  if (
    !input.grantAdmission ||
    input.grantAdmission.requestId !== request.requestId ||
    input.grantAdmission.sourceHash !== commandInputHash(request)
  )
    reason ??= 'The exact deciding credential was not admitted.';
  else reason ??= input.grantAdmission.failure;
  const exact = request.governedIntent;
  let version: GoalPlanVersion | null = null;
  if (exact?.operation === 'goal.plan.approve') {
    version = readRecord(
      db,
      'goal_plan_versions',
      'plan_version_id',
      String(exact.planVersionId),
      StoredGoalPlanVersionV1Schema
    );
    if (
      !version ||
      version.goalId !== goal.goalId ||
      version.bytes !== exact.bytes ||
      version.pendingRequestId !== request.requestId ||
      version.digest !== exact.digest ||
      goalPlanDigest(version.bytes) !== version.digest ||
      JSON.stringify(version.commitment) !== version.bytes
    )
      reason ??= 'The exact Plan version is unavailable or changed.';
    const active = goal.activePlanVersionId
      ? readRecord(
          db,
          'goal_plan_versions',
          'plan_version_id',
          goal.activePlanVersionId,
          StoredGoalPlanVersionV1Schema
        )
      : null;
    if (goal.activePlanVersionId && !active)
      reason ??= 'The current active Plan version is unavailable.';
    if (version && active && active.sequence > version.sequence)
      reason ??= 'An obsolete proposal cannot replace a later active version.';
  } else if (exact?.operation === 'goal.completion.accept') {
    const candidate = StoredGoalCompletionCandidateV1Schema.parse(exact.candidate);
    if (
      candidate.intent !== goal.intent ||
      candidate.intentRevision !== goal.intentRevision ||
      candidate.planVersionId !== goal.activePlanVersionId
    )
      reason ??= 'The completion candidate no longer matches current intent and Plan.';
    for (const evidence of candidate.evidence) {
      const external =
        evidence.kind === 'artifact' || evidence.kind === 'knowledge-source'
          ? input.externalEvidence.find(
              (row) => row.kind === evidence.kind && row.id === evidence.id
            )
          : undefined;
      const current =
        evidence.kind === 'capability-call'
          ? listWorkspaceCapabilityCalls(db, goal.workspaceId).find((row) => row.id === evidence.id)
          : evidence.kind === 'evidence-bundle'
            ? listWorkspaceEvidenceBundles(db, goal.workspaceId).find(
                (row) => row.id === evidence.id
              )
            : evidence.kind === 'item'
              ? prepared.items.find((row) => row.item.id === evidence.id)?.item
              : undefined;
      const sourceWorkspaceId =
        external?.workspaceId ??
        (current &&
          ('owner' in current
            ? workspaceIdForOwner((current as Item | CapabilityCall).owner)
            : current.workspaceId));
      const threadId = external?.threadId ?? current?.threadId;
      const digest = external?.digest ?? (current ? commandInputHash(current) : null);
      const actor = request.decidingActorContext;
      if (
        (!external && !current) ||
        sourceWorkspaceId !== goal.workspaceId ||
        (threadId && (!actor || !nativeThreadVisible(db, input, threadId, actor))) ||
        digest !== evidence.digest
      )
        reason ??= 'The named evidence is unavailable, unauthorized or changed.';
    }
  } else reason ??= 'The captured Goal operation is unavailable.';
  if (reason) {
    if (refuseCommandIntentGrant(db.sqlite, request.requestId, reason, now()))
      advanceGoalRevision(db, goal.goalId);
    // The native caller returns the refusal after commit, without a success receipt.
    throw new GoalCommandError('grant_conflict', reason);
  }
  if (!claimCommandIntentGrant(db.sqlite, request.requestId, now()))
    throw new GoalCommandError('grant_conflict', 'Invalidation won before the claim.');
  const next: GoalRecord =
    exact?.operation === 'goal.plan.approve'
      ? {
          ...goal,
          activePlanVersionId: version!.planVersionId,
          proposedPlanVersionId:
            goal.proposedPlanVersionId === version!.planVersionId
              ? null
              : goal.proposedPlanVersionId,
        }
      : goal;
  finishPendingExecution(
    db.sqlite,
    request.requestId,
    'approved-executed',
    null,
    { goalId: goal.goalId },
    now()
  );
  if (exact?.operation === 'goal.completion.accept') {
    stopGoal(
      db,
      goal,
      workOwner,
      {
        reason: 'Goal completion approved.',
        actorId: request.decidingActor!.id,
        at: now(),
        target_terminal: 'Completed',
        completion: {
          candidate: StoredGoalCompletionCandidateV1Schema.parse(exact.candidate),
          pendingRequestId: request.requestId,
        },
      },
      request.decidingActorContext!,
      request.requestId
    );
    return readRecord(db, 'goals', 'goal_id', goal.goalId, StoredGoalV1Schema)!;
  }
  saveGoal(db, next);
  return next;
}
/** Applies Goal-owned mutations only after the original receipt and current native lineage are checked. */
function applyNativeGoalMutation(
  db: WorkspaceDb,
  nativeInput: ControlGoalCommandInput,
  prepared: PreparedControlGoalCommand,
  workOwner?: ScopedAgentTurnOwner
): GoalView {
  const id = nativeInput.command.operation;
  const input = nativeInput.command.arguments as GoalArguments;
  const context = nativeInput.context;
  const commandInput = input as GoalArguments & { requestId: string };
  const goalId = typeof input.goalId === 'string' ? input.goalId : `g_${commandInput.requestId}`;
  const owner = { kind: 'workspace', workspaceId: input.workspaceId } as const;
  let goal: GoalRecord | null = readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema);
  if (id === 'goal.plan.propose' && !context.coordinatorTurnId) {
    goal = requireOpen(goal);
    checkRevision(goal.changeRevision, input.expectedRevision);
    if (
      !nativeInput.proposalTurnId ||
      !nativeInput.captureCoverage ||
      nativeTurns(db, goal.threadId).some((turn) => !isSealedTurnTerminal(turn.status))
    )
      throw new GoalCommandError('thread_busy', 'The Goal Thread already has a Turn in flight.');
    if (
      listThreadPendingRequests(db.sqlite, goal.workspaceId, goal.threadId).some(
        (request) => request.requesterKind === 'coordinator' && isReadyOutcome(request)
      ) &&
      !nativeInput.pendingAdmission?.pending.length
    )
      throw new GoalCommandError(
        'recovery_required',
        'The Coordinator Turn requires complete native pending-outcome admission.'
      );
    applyControlProducts(
      db.sqlite,
      owner,
      [
        {
          kind: 'turn',
          expectedRevision: 0,
          agentAdmission: { threadId: goal.threadId, scopeKind: 'goal', scopeRef: goal.goalId },
          record: writeRetainedV1({
            id: nativeInput.proposalTurnId,
            owner,
            threadId: goal.threadId,
            triggerActor: { kind: 'user', id: context.actor.userId },
            triggerSource: { kind: 'user-input', summary: 'Propose a Goal Plan' },
            agentId: 'goal-coordinator',
            captureCoverage: nativeInput.captureCoverage,
            error: null,
            configVersion: null,
            startedAt: nativeInput.receipt?.createdAt ?? now(),
            completedAt: null,
            durationMs: null,
            status: 'running',
          }),
        },
      ],
      prepared.pendingAdmission?.entries ?? []
    );
    if (nativeInput.pendingAdmission) {
      if (!prepared.pendingAdmission)
        throw new GoalCommandError('recovery_required', 'Pending admission was not prepared.');
      for (const command of nativeInput.pendingAdmission.pending)
        applyControlPendingCommand(db, command, prepared.pendingAdmission);
    }
  }
  if (id === 'goal.create' && 'intent' in input) {
    if (goal) throw new GoalCommandError('revision_conflict', 'Goal already exists.');
    const origin = 'originThreadId' in input ? input.originThreadId : undefined;
    if (origin && !nativeThreadVisible(db, nativeInput, origin, context.actor))
      throw new GoalCommandError('not_found', 'Origin Thread not found.', 404);
    const thread = ThreadSchema.parse({
      id: deriveEntityId('th', ['goal', commandInput.requestId]),
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
      name: input.intent.slice(0, 100),
      preview: input.intent.slice(0, 100),
      status: 'active',
      entryPath: 'conversation',
      threadSource: 'conversation',
      visibility: 'workspace',
      ...(context.assistantHandoff?.originThreadId || origin
        ? { parentThreadId: context.assistantHandoff?.originThreadId ?? origin }
        : {}),
      createdAt: now(),
      updatedAt: now(),
    });
    const workspace = readProduct(db.sqlite, owner, 'workspace', input.workspaceId);
    if (!workspace) throw new GoalCommandError('not_found', 'Workspace not found.', 404);
    applyControlProducts(
      db.sqlite,
      owner,
      [
        {
          kind: 'workspace',
          expectedRevision: workspace.revision,
          record: { ...workspace.record, updatedAt: thread.createdAt },
        },
        { kind: 'thread', expectedRevision: 0, record: writeRetainedV1(thread) },
      ],
      [],
      undefined,
      {
        threadId: thread.id,
        scopeKind: 'goal',
        scopeRef: goalId,
        originalKey: nativeInput.receipt?.key,
      }
    );
    const at = now();
    goal = {
      goalId,
      workspaceId: input.workspaceId,
      threadId: thread.id,
      responsibleUserId: context.actor.userId,
      responsibleActorContext: context.actor,
      intent: input.intent,
      intentRevision: 0,
      intentHistory: [{ revision: 0, intent: input.intent, actorId: context.actor.userId, at }],
      proposedPlanVersionId: null,
      activePlanVersionId: null,
      disposition: null,
      changeRevision: 0,
      consideredRevision: 0,
      createdAt: at,
      updatedAt: at,
    };
    saveGoal(db, goal);
  } else if (
    context.coordinatorTurnId &&
    (id === 'goal.plan.approve' || id === 'goal.completion.accept') &&
    input.pendingRequestId
  ) {
    const request = readPendingRequest(db.sqlite, input.pendingRequestId);
    if (!request || !goal)
      throw new GoalCommandError('not_found', 'Exact Goal request not found.', 404);
    if (
      request.governedIntent?.operation !== id ||
      request.governedIntent.goalId !== goal.goalId ||
      request.workspaceId !== goal.workspaceId ||
      request.threadId !== goal.threadId ||
      request.responsibleUserId !== goal.responsibleUserId
    )
      throw new GoalCommandError(
        'approval_conflict',
        'The request does not capture this exact Goal operation.'
      );
    if (request.state === 'pending')
      throw new GoalCommandError(
        'coordinator_self_approval_denied',
        'The Coordinator cannot resolve its own approval.',
        403
      );
    // A new explicit publication attempt uses the committed outcome without consuming the grant again or restoring an obsolete Plan pointer.
    if (
      id === 'goal.plan.approve' &&
      goalAllowsUse(goal) &&
      goal.activePlanVersionId === request.governedIntent.planVersionId &&
      request.state === 'resolved' &&
      request.resolution === 'granted' &&
      request.claim === 'finished' &&
      request.disposition === 'approved-executed'
    )
      return readNativeGoalView(db, goalId);
    goal = consumeGrant(db, goal, request, nativeInput, prepared, workOwner);
  } else {
    goal = requireOpen(readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema));
    if (id === 'goal.intent.revise' && 'intent' in input && 'expectedRevision' in input) {
      if (context.coordinatorTurnId)
        throw new GoalCommandError(
          'coordinator_authority_denied',
          'Only a person may revise Goal intent.',
          403
        );
      checkRevision(goal.intentRevision, input.expectedRevision);
      const at = now();
      goal = {
        ...goal,
        intent: input.intent,
        intentRevision: goal.intentRevision + 1,
        intentHistory: [
          ...goal.intentHistory,
          {
            revision: goal.intentRevision + 1,
            intent: input.intent,
            actorId: context.actor.userId,
            at,
          },
        ],
      };
      saveGoal(db, goal);
    } else if (id === 'goal.card.create' && 'description' in input && 'priority' in input) {
      const card: GoalCard = {
        cardId: `gc_${commandInput.requestId}`,
        goalId,
        description: input.description,
        priority: input.priority,
        revision: 0,
        cancelled: false,
        cancellationReason: null,
        createdAt: now(),
        updatedAt: now(),
      };
      db.sqlite
        .prepare(
          'INSERT INTO goal_cards (card_id,goal_id,payload_json,schema_version) VALUES (?,?,?,?)'
        )
        .run(
          card.cardId,
          goalId,
          JSON.stringify(StoredGoalCardV1Schema.parse(card)),
          writeRetainedV1({}).schemaVersion
        );
    } else if ((id === 'goal.card.edit' || id === 'goal.card.cancel') && 'cardId' in input) {
      const card = readRecord(db, 'goal_cards', 'card_id', input.cardId, StoredGoalCardV1Schema);
      if (!card || card.goalId !== goalId)
        throw new GoalCommandError('not_found', 'Card not found.', 404);
      checkRevision(card.revision, input.expectedRevision);
      if (card.cancelled || card.stopping)
        throw new GoalCommandError('card_cancelled', 'Card is stopping or cancelled.');
      const at = now();
      const linked =
        id === 'goal.card.cancel' &&
        readNativeGoalView(db, goalId).tasks.some((task) => task.cardId === card.cardId);
      const next =
        id === 'goal.card.cancel'
          ? {
              ...card,
              cancelled: !linked,
              cancellationReason: linked ? null : input.reason,
              ...(linked
                ? { stopping: { reason: input.reason, at, actorId: context.actor.userId } }
                : {}),
              revision: card.revision + 1,
              updatedAt: at,
            }
          : {
              ...card,
              description: input.description,
              priority: input.priority,
              revision: card.revision + 1,
              updatedAt: at,
            };
      db.sqlite
        .prepare('UPDATE goal_cards SET payload_json=?,schema_version=? WHERE card_id=?')
        .run(
          JSON.stringify(StoredGoalCardV1Schema.parse(next)),
          writeRetainedV1({}).schemaVersion,
          card.cardId
        );
      if (id === 'goal.card.cancel' && linked)
        stopGoalTasks(db, goal, workOwner, {
          cardId: card.cardId,
          reason: input.reason,
          timestamp: at,
          originalKey: nativeInput.receipt!.key,
          actor: context.actor,
        });
    } else if (id === 'goal.plan.propose' && 'commitment' in input) {
      checkRevision(goal.changeRevision, input.expectedRevision);
      const commitment = StoredGoalCommitmentV1Schema.parse(input.commitment);
      const versions = readNativeGoalView(db, goalId).versions;
      const bytes = JSON.stringify(commitment);
      const version: GoalPlanVersion = {
        planVersionId: `gp_${commandInput.requestId}`,
        goalId,
        sequence: (versions.at(-1)?.sequence ?? 0) + 1,
        bytes,
        digest: goalPlanDigest(bytes),
        commitment,
        pendingRequestId: `ap_${commandInput.requestId}`,
        createdAt: now(),
      };
      // Main validates domain semantics at submission; native-owned references must still be current in this transaction.
      for (const resource of input.goalDomain.scope.resources) {
        if (resource.kind === 'mcp-tool') {
          if (resource.workspaceId !== goal.workspaceId)
            throw new GoalCommandError(
              'invalid_request',
              'Goal domain belongs to another Workspace.',
              400
            );
          continue;
        }
        const container = resource.container;
        let valid =
          container.owner.kind === 'workspace' && container.owner.workspaceId === goal.workspaceId;
        if (valid) {
          if (container.kind === 'goal') valid = container.id === goal.goalId;
          else if (container.kind === 'workspace') valid = container.id === goal.workspaceId;
          else if (container.kind === 'thread')
            valid = nativeThreadVisible(db, nativeInput, container.id, context.actor);
          else if (container.kind === 'turn') {
            try {
              valid = nativeThreadVisible(
                db,
                nativeInput,
                nativeTurn(db, container.id).threadId,
                context.actor
              );
            } catch {
              valid = false;
            }
          } else valid = false;
        }
        if (!valid)
          throw new GoalCommandError(
            'invalid_request',
            'goalDomain.scope.resources.container must reference this Goal, Workspace, or a currently visible Thread or Turn.',
            400
          );
      }
      const goalDomain = captureGoalDomain(input.goalDomain, goal, version, context);
      invalidateGoalPendingRequests(
        db.sqlite,
        goalId,
        'Superseded by a newer Plan proposal.',
        { kind: 'user', id: context.actor.userId },
        now(),
        true
      );
      db.sqlite
        .prepare(
          'INSERT INTO goal_plan_versions (plan_version_id,goal_id,payload_json,schema_version) VALUES (?,?,?,?)'
        )
        .run(
          version.planVersionId,
          goalId,
          JSON.stringify(StoredGoalPlanVersionV1Schema.parse(version)),
          writeRetainedV1({}).schemaVersion
        );
      saveGoal(db, { ...goal, proposedPlanVersionId: version.planVersionId });
      raiseIntent(
        db,
        goal,
        nativeInput,
        prepared,
        {
          operation: 'goal.plan.approve',
          goalId,
          planVersionId: version.planVersionId,
          digest: version.digest,
          bytes,
          goalDomain,
        },
        version.pendingRequestId,
        'Approve Goal Plan'
      );
    } else if (id === 'goal.cancel' && 'reason' in input) {
      checkRevision(goal.changeRevision, input.expectedRevision);
      stopGoal(
        db,
        goal,
        workOwner,
        {
          reason: input.reason,
          actorId: context.actor.userId,
          at: now(),
          target_terminal: 'Cancelled',
        },
        context.actor,
        nativeInput.receipt!.key
      );
    } else if (id === 'goal.completion.accept' && 'candidate' in input && input.candidate) {
      if (!coordinatorTurn(context, db, goal))
        throw new GoalCommandError(
          'coordinator_required',
          'A Coordinator captures completion; a person resolves its exact request.',
          403
        );
      raiseIntent(
        db,
        goal,
        nativeInput,
        prepared,
        {
          operation: 'goal.completion.accept',
          goalId,
          candidate: StoredGoalCompletionCandidateV1Schema.parse(input.candidate),
        },
        `ap_${commandInput.requestId}`,
        'Accept exact Goal completion'
      );
    } else if (
      (id === 'goal.plan.approve' || id === 'goal.completion.accept') &&
      'pendingRequestId' in input &&
      input.pendingRequestId &&
      input.decision
    ) {
      if (context.coordinatorTurnId)
        throw new GoalCommandError(
          'coordinator_self_approval_denied',
          'The Coordinator cannot resolve its own approval.',
          403
        );
      const request = readPendingRequest(db.sqlite, input.pendingRequestId);
      if (
        !request ||
        request.governedIntent?.goalId !== goalId ||
        request.governedIntent.operation !== id
      )
        throw new GoalCommandError('not_found', 'Exact Goal request not found.', 404);
      resolveNativeGoalApproval(db, nativeInput, prepared, request, input.decision);
    } else
      throw new GoalCommandError(
        'invalid_request',
        'The operation arguments do not select one valid effect.',
        400
      );
  }
  advanceGoalRevision(db, goalId);
  return readNativeGoalView(db, goalId);
}

/** Rechecks the Pending Request's current SQL identity and admitted immutable source Items before granting. */
function resolveNativeGoalApproval(
  db: WorkspaceDb,
  input: ControlGoalCommandInput,
  prepared: PreparedControlGoalCommand,
  request: PendingRequestRecord,
  decision: 'granted' | 'denied'
): void {
  const actor = input.context.actor;
  const turns = nativeTurns(
    db,
    request.threadId,
    prepared.items.map((row) => row.item)
  );
  if (
    !isCommandIntentApproval(request) ||
    prepared.decisions?.contradictory ||
    validateCanonicalLoad(request, turns, readCommandRequestRecordsFromSqlite(db.sqlite))
  )
    throw new GoalCommandError('recovery_required', 'The pending request is contradictory.');
  if (actor.userId !== request.responsibleUserId && input.administrator?.userId !== actor.userId)
    throw new GoalCommandError('workspace_access_denied', 'Workspace access denied.', 403);
  if (request.state !== 'pending')
    throw new GoalCommandError('request_not_pending', 'The request is no longer pending.');
  if (decision === 'granted') {
    if (
      !nativeThreadVisible(db, input, request.threadId, actor) ||
      !request.governedIntent ||
      Buffer.byteLength(JSON.stringify(request.governedIntent)) > 524288
    )
      throw new GoalCommandError(
        'approval_preview_unavailable',
        'Exact effect unavailable; approval disabled'
      );
    checkGoalCommandIntent(db.sqlite, request);
  }
  const decider = { kind: 'user' as const, id: actor.userId };
  const result =
    decision === 'granted'
      ? grantCommandIntentRequest(db.sqlite, request.requestId, decider, now(), actor)
      : denyPendingRequest(db.sqlite, request.requestId, decider, now(), actor);
  if (!result)
    throw new GoalCommandError('request_not_pending', 'The request is no longer pending.');
}

/**
 * Applies the complete deciding Goal body on the caller's ONE native WorkspaceDb and active savepoint.
 *
 * The worker must call prepareControlGoalCommand before SQL and pass its result for commands that read or create Items. This function performs no file I/O, opens no sibling handle, never commits, and returns only materialized facts. Outer FULL COMMIT acknowledgement remains with the worker.
 */
export function applyControlGoalCommand(
  db: WorkspaceDb,
  value: ControlGoalInput,
  prepared: PreparedControlGoalCommand = { entries: [], items: [] },
  workOwner?: ScopedAgentTurnOwner
): ControlGoalCommandResult {
  assertControlProductWriter(db.sqlite);
  const input = ControlGoalInputSchema.parse(value);
  if ('kind' in input) {
    const goal = requireNativeCoordinatorGoal(db, {
      actor: input.actor,
      workspaceId: input.workspaceId,
      goalId: input.goalId,
      threadId: input.threadId,
      turnId: input.turnId,
    });
    if (input.readRevision > goal.changeRevision)
      throw new GoalCommandError(
        'revision_conflict',
        'The considered revision was not read from this Goal.'
      );
    // A later source change remains pending; a delayed ACK never moves the marker backwards.
    db.sqlite
      .prepare(
        "UPDATE goals SET payload_json=json_set(payload_json, '$.consideredRevision', ?),schema_version=? WHERE goal_id=?"
      )
      .run(
        Math.max(goal.consideredRevision, input.readRevision),
        writeRetainedV1({}).schemaVersion,
        input.goalId
      );
    return { view: readNativeGoalView(db, input.goalId), replayed: false, refusal: null };
  }
  if (input.assistantOrigin && !input.context.assistantHandoff)
    throw new GoalCommandError(
      'invalid_request',
      'Assistant source facts require their exact handoff.',
      400
    );
  const args = input.command.arguments;
  const goalId = 'goalId' in args ? args.goalId : `g_${args.requestId}`;
  if (db.workspaceId !== args.workspaceId)
    throw new GoalCommandError(
      'invalid_request',
      'Goal command belongs to another Workspace.',
      400
    );
  if (
    input.context.coordinatorTurnId &&
    (input.command.operation === 'goal.create' || input.command.operation === 'goal.cancel')
  )
    throw new GoalCommandError(
      'coordinator_authority_denied',
      'Only a person may create or cancel a Goal.',
      403
    );
  const currentGoal = readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema);
  if (
    currentGoal &&
    (currentGoal.workspaceId !== args.workspaceId ||
      ('threadId' in args && currentGoal.threadId !== args.threadId))
  )
    throw new GoalCommandError('not_found', 'Goal not found.', 404);
  if (currentGoal) coordinatorTurn(input.context, db, currentGoal, input);
  const receipt = input.receipt;
  if (receipt && input.context.assistantHandoff)
    throw new GoalCommandError(
      'invalid_request',
      'The Assistant handoff cannot introduce another receipt.',
      400
    );
  if (receipt) {
    const expectedScope = {
      workspaceId: args.workspaceId,
      actorId: input.context.actor.userId,
      ...('threadId' in args ? { threadId: args.threadId } : {}),
    };
    if (
      receipt.command !== input.command.operation ||
      receipt.requestId !== args.requestId ||
      receipt.inputHash !== commandInputHash(args) ||
      !isDeepStrictEqual(receipt.scope, expectedScope) ||
      receipt.key !== commandRequestKey(receipt.command, receipt.requestId, receipt.scope) ||
      receipt.expiresAt <= receipt.createdAt
    )
      throw new GoalCommandError(
        'invalid_request',
        'Original Goal receipt facts are contradictory.',
        400
      );
    const row = db.sqlite
      .prepare(
        'SELECT schema_version AS schemaVersion,request_key AS key,command_name AS command,request_id AS requestId,scope_json AS scopeJson,input_hash AS inputHash,response_kind AS responseKind,response_id AS responseId,response_json AS responseJson,created_at AS createdAt,expires_at AS expiresAt FROM idempotency_requests WHERE request_key=?'
      )
      .get(receipt.key) as Parameters<typeof mapCommandRequestRow>[0] | undefined;
    if (row && (row.expiresAt === null || row.expiresAt > receipt.createdAt)) {
      const prior = mapCommandRequestRow(row);
      if (
        prior.inputHash !== receipt.inputHash ||
        prior.command !== receipt.command ||
        !isDeepStrictEqual(prior.scope, receipt.scope)
      )
        throw new IdempotencyKeyConflictError();
      if (prior.response.kind !== 'goal' || prior.response.id !== goalId)
        throw new GoalCommandError('recovery_required', 'Goal receipt response is contradictory.');
      return { view: readNativeGoalView(db, goalId), replayed: true, refusal: null };
    }
  } else if (input.command.operation !== 'goal.create' || !input.context.assistantHandoff) {
    throw new GoalCommandError(
      'invalid_request',
      'Only the admitted Assistant handoff is receipt-free.',
      400
    );
  }
  if (input.context.assistantHandoff) {
    const admitted = input.assistantOrigin;
    if (!admitted)
      throw new GoalCommandError(
        'invalid_request',
        'The Assistant source admission is missing.',
        400
      );
    // Recheck local authority locally. A foreign source was checked by its owning producer before this separate destination effect.
    const source =
      admitted.workspaceId === db.workspaceId
        ? nativeTurn(db, input.context.assistantHandoff.originTurnId)
        : admitted;
    if (
      input.command.operation !== 'goal.create' ||
      admitted.threadId !== input.context.assistantHandoff.originThreadId ||
      admitted.turnId !== input.context.assistantHandoff.originTurnId ||
      admitted.sourceHash !== input.context.assistantHandoff.sourceHash ||
      source.threadId !== input.context.assistantHandoff.originThreadId ||
      source.agentId !== 'quick-chat' ||
      source.triggerActor.id !== input.context.actor.userId ||
      !input.context.assistantHandoff.sourceHash
    )
      throw new GoalCommandError(
        'origin_authority_denied',
        'The Assistant handoff source is unavailable.',
        403
      );
  }
  if (
    prepared.decisions &&
    !isDeepStrictEqual(
      prepared.decisions.descriptors,
      readGoalDecisionDescriptors(db, prepared.decisions.request)
    )
  )
    throw new GoalCommandError(
      'revision_conflict',
      'The Goal approval decisions changed before the native decision.'
    );
  for (const { descriptor } of prepared.items) {
    if (!isDeepStrictEqual(readGoalItemDescriptor(db, descriptor.id), descriptor))
      throw new GoalCommandError(
        'revision_conflict',
        'The Goal source Item changed before the native decision.'
      );
  }
  const prevGoalState = currentGoal && readGoalState(db.sqlite, db.workspaceId, goalId);
  let view: GoalView;
  const previousCards = currentGoal
    ? new Map(readNativeGoalView(db, goalId).cards.map((card) => [card.cardId, card]))
    : new Map<string, GoalCard>();
  try {
    view = applyNativeGoalMutation(db, input, prepared, workOwner ?? prepared.workOwner);
  } catch (error) {
    if (!(error instanceof GoalCommandError) || error.code !== 'grant_conflict') throw error;
    return {
      view: readNativeGoalView(db, goalId),
      replayed: false,
      refusal: { code: error.code, message: error.message, status: error.status },
    };
  }
  // r19 & r20 (History / Goal & Task): verify frozen Goal (G1_-G7_) and Task (K1-K7) transitions inside the Workspace commit.
  if (currentGoal) {
    const nextGoalState = readGoalState(db.sqlite, db.workspaceId, goalId);
    if (!prevGoalState || !nextGoalState)
      throw new GoalCommandError('recovery_required', 'Goal state is unavailable.');
    const goalVersion = {
      kind: 'revision' as const,
      expected: currentGoal.changeRevision,
      actual: currentGoal.changeRevision,
    };
    if (prevGoalState === 'Blocked' && nextGoalState === 'Active') {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: 'G1_',
        originalKey: goalId,
        currentState: 'Blocked',
        nextState: 'Active',
        versionEvidence: goalVersion,
        liveAuthority: true,
      });
    } else if (prevGoalState === 'Active' && nextGoalState === 'Blocked') {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: 'G2_',
        originalKey: goalId,
        currentState: 'Active',
        nextState: 'Blocked',
        versionEvidence: goalVersion,
        liveAuthority: true,
      });
    } else if (
      (prevGoalState === 'Active' || prevGoalState === 'Blocked') &&
      nextGoalState === 'Stopping'
    ) {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: prevGoalState === 'Active' ? 'G3_' : 'G4_',
        originalKey: goalId,
        currentState: prevGoalState,
        nextState: 'Stopping',
        versionEvidence: goalVersion,
        liveAuthority: true,
      });
    } else if (
      prevGoalState === 'Stopping' &&
      (nextGoalState === 'Completed' || nextGoalState === 'Failed' || nextGoalState === 'Cancelled')
    ) {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: nextGoalState === 'Completed' ? 'G5_' : nextGoalState === 'Failed' ? 'G6_' : 'G7_',
        originalKey: goalId,
        currentState: 'Stopping',
        nextState: nextGoalState,
        versionEvidence: goalVersion,
        liveAuthority: true,
      });
    } else if (
      (prevGoalState === 'Active' || prevGoalState === 'Blocked') &&
      (nextGoalState === 'Completed' || nextGoalState === 'Failed' || nextGoalState === 'Cancelled')
    ) {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: prevGoalState === 'Active' ? 'G3_' : 'G4_',
        originalKey: goalId,
        currentState: prevGoalState,
        nextState: 'Stopping',
        versionEvidence: goalVersion,
        liveAuthority: true,
      });
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Goal',
        edgeId: nextGoalState === 'Completed' ? 'G5_' : nextGoalState === 'Failed' ? 'G6_' : 'G7_',
        originalKey: goalId,
        currentState: 'Stopping',
        nextState: nextGoalState,
        versionEvidence: goalVersion,
        liveAuthority: true,
      });
    }
    for (const card of view.cards) {
      const priorCard = previousCards.get(card.cardId);
      if (priorCard && !priorCard.cancelled && card.cancelled) {
        const cardVersion = {
          kind: 'revision' as const,
          expected: priorCard.revision,
          actual: priorCard.revision,
        };
        const cardHasActiveTurn = view.tasks
          .filter((task) => !task.missing && task.cardId === card.cardId)
          .some((task) =>
            nativeTurns(db, task.threadId).some((turn) => !isSealedTurnTerminal(turn.status))
          );
        verifyLifecycleGate({
          ownerModule: 'History',
          object: 'Task',
          edgeId: 'K3',
          originalKey: card.cardId,
          currentState: 'Active',
          nextState: 'Stopping',
          versionEvidence: cardVersion,
          liveAuthority: true,
        });
        if (!cardHasActiveTurn) {
          verifyLifecycleGate({
            ownerModule: 'History',
            object: 'Task',
            edgeId: 'K7',
            originalKey: card.cardId,
            currentState: 'Stopping',
            nextState: 'Cancelled',
            versionEvidence: cardVersion,
            liveAuthority: true,
          });
        }
      }
    }
  }
  if (receipt) {
    const { responseKind, ...facts } = receipt;
    recordControlCommandRequestRecordInDb(db, {
      ...facts,
      response: { kind: responseKind, id: goalId },
    });
  }
  return { view, replayed: false, refusal: null };
}

/** Executes the public Goal family, admitting external authority before one native Workspace tuple. */
export async function executeGoalOperation<K extends GoalOperationId>(
  id: K,
  value: OperationInput<K>,
  context: GoalOwnerContext,
  store: FsStore,
  db: WorkspaceDb,
  services: GoalOwnerServices = {}
): Promise<GoalView> {
  const parsed = GOAL_OPERATION_DEFINITIONS[id].inputSchema.safeParse(value);
  if (!parsed.success)
    throw new GoalCommandError(
      'invalid_request',
      id === 'goal.plan.propose'
        ? `Invalid ${parsed.error.issues[0]?.path.join('.') || 'input'}. Use registered product actions and exact native Goal, Workspace, Thread or Turn references.`
        : 'Invalid Goal operation input.',
      400
    );
  if (id === 'goal.create') assertAgentWorkNotPaused(services.agentWorkPaused?.());
  const input = parsed.data as GoalArguments;
  const goalId =
    typeof input.goalId === 'string'
      ? input.goalId
      : id === 'goal.read'
        ? (listGoalsForThread(db, input.threadId)[0]?.goalId ?? 'absent')
        : `g_${input.requestId}`;
  const goal = readRecord(db, 'goals', 'goal_id', goalId, StoredGoalV1Schema);
  if (
    goal &&
    (goal.workspaceId !== input.workspaceId ||
      ('threadId' in input && goal.threadId !== input.threadId))
  )
    throw new GoalCommandError('not_found', 'Goal not found.', 404);
  if (id === 'goal.read') return readNativeGoalView(db, goalId);
  if (
    services.coreDb &&
    !authorizeWorkspace(services.coreDb, context.actor, input.workspaceId, {
      policyOperation: 'workspace.write',
      mutating: true,
    })
  )
    throw new GoalCommandError(
      'workspace_access_denied',
      'Current write authority is unavailable.',
      403
    );
  if (
    context.coordinatorTurnId &&
    (id === 'goal.cancel' || id === 'goal.create' || id === 'goal.intent.revise')
  )
    throw new GoalCommandError(
      'coordinator_authority_denied',
      id === 'goal.intent.revise'
        ? 'Only a person may revise Goal intent.'
        : 'Only a person may create or cancel a Goal.',
      403
    );
  if (goal) coordinatorTurn(context, db, goal);
  const commandInput = input as GoalArguments & { requestId: string };
  const client = getControlStoreWorkerClient();
  const path = workspaceDbPath(db.dataRoot, input.workspaceId);
  const database = `workspace:${path}`;
  const contentMount = goalContentMount(db);
  const opening = {
    database,
    path,
    dataRoot: db.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: { kind: 'workspace', workspaceId: input.workspaceId },
    contentMount,
  } as const;
  await client.open(opening);
  let freshGoalTitle:
    | {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly initialName: string;
        readonly sourceText: string;
      }
    | undefined;
  const invokePrepared = async (
    receipt: IdempotentCommandReceipt | null,
    input: GoalArguments
  ): Promise<GoalView> => {
    const request = input.pendingRequestId
      ? readPendingRequest(db.sqlite, input.pendingRequestId)
      : null;
    const currentAdministrator = (): ControlGoalCommandInput['administrator'] => {
      const authorityActor =
        context.coordinatorTurnId && request?.decidingActorContext
          ? request.decidingActorContext
          : context.actor;
      return services.coreDb && isCurrentDeploymentAdministrator(services.coreDb, authorityActor)
        ? requireCurrentDeploymentAdmin(services.coreDb, authorityActor)
        : null;
    };
    let administrator = currentAdministrator();
    const externalEvidence: ControlGoalCommandInput['externalEvidence'] = [];
    if (request && context.coordinatorTurnId) {
      if (request.governedIntent?.operation === 'goal.completion.accept')
        for (const evidence of StoredGoalCompletionCandidateV1Schema.parse(
          request.governedIntent.candidate
        ).evidence) {
          if (evidence.kind !== 'artifact' && evidence.kind !== 'knowledge-source') continue;
          try {
            const record =
              evidence.kind === 'artifact'
                ? store.getArtifact(input.workspaceId, evidence.id)
                : store
                    .listKnowledgeSources(input.workspaceId)
                    .find((row) => row.id === evidence.id);
            if (record)
              externalEvidence.push({
                kind: evidence.kind,
                id: evidence.id,
                workspaceId: record.workspaceId,
                threadId: 'threadId' in record ? record.threadId : null,
                digest: commandInputHash(record),
              });
          } catch {
            /* Missing external evidence remains a native grant conflict. */
          }
        }
    } else if (request && input.decision) {
      if (
        services.coreDb &&
        !authorizeWorkspace(services.coreDb, context.actor, input.workspaceId, {
          policyOperation: 'approval.respond',
          mutating: true,
        })
      )
        throw new GoalCommandError('workspace_access_denied', 'Workspace access denied.', 403);
      if (
        input.decision === 'granted' &&
        projectApprovalEffect({
          record: request,
          store,
          coreDb: services.coreDb,
          actor: context.actor,
        }).status !== 'available'
      )
        throw new GoalCommandError(
          'approval_preview_unavailable',
          'Exact effect unavailable; approval disabled'
        );
    }
    const proposalTurnId =
      id === 'goal.plan.propose' && !context.coordinatorTurnId ? allocateEntityId('tu') : null;
    const pendingItem =
      goal &&
      receipt &&
      (id === 'goal.plan.propose' ||
        (id === 'goal.completion.accept' && input.candidate && !input.pendingRequestId))
        ? await publishGoalPendingItem(db, id, input, context, goal, receipt, proposalTurnId)
        : null;
    let assistantOrigin: ControlGoalCommandInput['assistantOrigin'];
    if (context.assistantHandoff) {
      const source = store.getTurnById(context.assistantHandoff.originTurnId);
      if (
        source.owner.kind !== 'workspace' ||
        source.threadId !== context.assistantHandoff.originThreadId ||
        source.agentId !== 'quick-chat' ||
        source.triggerActor.id !== context.actor.userId ||
        !context.assistantHandoff.sourceHash
      )
        throw new GoalCommandError(
          'origin_authority_denied',
          'The Assistant handoff source is unavailable.',
          403
        );
      // The original decider credential and P's execution authority remain separate after open ACK.
      const sourceWorkspaceId = source.owner.workspaceId;
      const reader = openControlStoreProductReadHandle(
        workspaceDbPath(db.dataRoot, sourceWorkspaceId),
        source.owner
      );
      try {
        reader.sqlite.transaction(() => {
          const records = listThreadPendingRequests(
            reader.sqlite,
            sourceWorkspaceId,
            source.threadId
          ).filter(
            (record) => record.deliveryTurnId === source.id && record.requesterKind === 'assistant'
          );
          const turns = store.listThreadTurns(sourceWorkspaceId, source.threadId);
          const receipts = readCommandRequestRecordsFromSqlite(reader.sqlite);
          const handoffs = records.filter((record) => record.assistantHandoff);
          const handoff = handoffs[0];
          const decider = handoff?.decidingActorContext;
          if (
            !services.coreDb ||
            records.some((record) => validateCanonicalLoad(record, turns, receipts)) ||
            assistantPendingOutcomeSourceHash(source, records, context.actor.userId) !==
              context.assistantHandoff!.sourceHash ||
            handoffs.length !== 1 ||
            handoff?.assistantHandoff?.kind !== 'goal' ||
            handoff.assistantHandoff.targetWorkspaceId !== input.workspaceId ||
            handoff.assistantHandoff.intent !== input.intent ||
            handoff.resolution !== 'answered' ||
            handoff.answerMap?.handoff?.[0] !== 'Confirm exact handoff' ||
            handoff.decidingActor?.kind !== 'user' ||
            !decider ||
            decider.userId !== handoff.decidingActor.id ||
            !(decider.kind === 'local'
              ? isCurrentDeploymentAdministrator(services.coreDb, decider)
              : currentWorkspaceAuthority(
                  services.coreDb,
                  input.workspaceId,
                  { kind: 'user', id: handoff.decidingActor.id },
                  'turn.run',
                  true,
                  decider
                )) ||
            !currentWorkspaceAuthority(
              services.coreDb,
              input.workspaceId,
              source.triggerActor,
              'turn.run',
              true,
              context.actor
            ) ||
            !currentWorkspaceAuthority(
              services.coreDb,
              sourceWorkspaceId,
              source.triggerActor,
              'turn.run',
              true,
              context.actor
            ) ||
            !authorizeWorkspace(services.coreDb, context.actor, input.workspaceId, {
              policyOperation: 'workspace.write',
              mutating: true,
            })
          )
            throw new GoalCommandError(
              'origin_authority_denied',
              'Current Assistant handoff authority is unavailable.',
              403
            );
        })();
      } finally {
        reader.close();
      }
      assistantOrigin = {
        workspaceId: source.owner.workspaceId,
        threadId: source.threadId,
        turnId: source.id,
        triggerActor: source.triggerActor,
        agentId: 'quick-chat',
        launchId: null,
        sourceHash: context.assistantHandoff.sourceHash,
      };
    }
    const pendingAdmission =
      proposalTurnId && goal
        ? await store.prepareNativeTurnPendingAdmission(
            {
              id: proposalTurnId,
              owner: { kind: 'workspace', workspaceId: goal.workspaceId },
              threadId: goal.threadId,
              triggerActor: { kind: 'user', id: context.actor.userId },
              triggerSource: { kind: 'user-input', summary: 'Propose a Goal Plan' },
              agentId: 'goal-coordinator',
              error: null,
              configVersion: null,
              startedAt: receipt?.createdAt ?? now(),
              completedAt: null,
              durationMs: null,
              status: 'running',
              items: [],
            },
            'coordinator'
          )
        : undefined;
    // Main-owned current authority is checked after all preparation, immediately before native submission.
    administrator = currentAdministrator();
    let grantAdmission: ControlGoalCommandInput['grantAdmission'] = null;
    if (request && context.coordinatorTurnId) {
      let failure: string | null = null;
      if (
        (services.grantAuthority && !services.grantAuthority(request)) ||
        (services.coreDb &&
          (!request.decidingActorContext ||
            !authorizeWorkspace(services.coreDb, request.decidingActorContext, input.workspaceId, {
              policyOperation: 'workspace.write',
              mutating: true,
            })))
      )
        failure = 'The deciding actor is no longer authorized.';
      grantAdmission = {
        requestId: request.requestId,
        sourceHash: commandInputHash(request),
        failure,
      };
    }
    if (id === 'goal.plan.propose' && goal) {
      const supportError = goalDomainSupportError({
        statement: input.goalDomain,
        store,
        actor: context.actor,
        workspaceId: goal.workspaceId,
        goalId: goal.goalId,
        administratorEligible: administrator?.userId === context.actor.userId,
      });
      if (supportError) throw new GoalCommandError('invalid_request', supportError, 400);
    }
    const nativeInput = ControlGoalCommandInputSchema.parse({
      command: { operation: id, arguments: input },
      context,
      ...(assistantOrigin ? { assistantOrigin } : {}),
      receipt,
      administrator,
      resourcePolicy: store.getWorkspaceResourceAccess(input.workspaceId),
      grantAdmission,
      externalEvidence,
      proposalTurnId,
      ...(pendingAdmission ? { pendingAdmission } : {}),
      captureCoverage: store.getLiveCaptureCoverage(input.workspaceId),
      pendingItem,
    });
    const outcome: ControlGoalCommandResult = await client.goal(database, nativeInput);
    if (outcome.refusal)
      throw new GoalCommandError(
        outcome.refusal.code,
        outcome.refusal.message,
        outcome.refusal.status
      );
    for (const pending of outcome.view.requests) {
      const record = readPendingRequest(db.sqlite, pending.requestId);
      const approval = record ? projectApprovalRequest(record) : null;
      if (approval) {
        try {
          store.getApproval(approval.id);
          store.updateApproval(approval.id, approval);
        } catch {
          store.createApproval(approval);
        }
      }
    }
    if (proposalTurnId && !outcome.replayed)
      await store.updateTurn(proposalTurnId, { status: 'completed', completedAt: now() });
    if (id === 'goal.create' && !outcome.replayed && 'intent' in input && outcome.view.goal) {
      freshGoalTitle = {
        workspaceId: input.workspaceId,
        threadId: outcome.view.goal.threadId,
        initialName: input.intent.slice(0, 100),
        sourceText: input.intent,
      };
    }
    return outcome.view;
  };
  // These commands alone append to an existing Coordinator Turn; authority is rechecked inside.
  const invoke = (receipt: IdempotentCommandReceipt | null): Promise<GoalView> =>
    context.coordinatorTurnId &&
    (id === 'goal.plan.propose' ||
      (id === 'goal.completion.accept' && input.candidate && !input.pendingRequestId))
      ? client.runTurnPublication(opening, [context.coordinatorTurnId], input, (owned) =>
          invokePrepared(receipt, owned)
        )
      : invokePrepared(receipt, input);
  const result = context.assistantHandoff
    ? await invoke(null)
    : await runIdempotentCommand<GoalView>({
        store,
        inflightCommands: services.inflightCommands ?? inflight,
        command: id as Exclude<GoalOperationId, 'goal.read'>,
        requestId: commandInput.requestId,
        scope: {
          workspaceId: input.workspaceId,
          actorId: context.actor.userId,
          ...(goal && id !== 'goal.create' ? { threadId: goal.threadId } : {}),
        },
        input,
        responseKind: 'goal',
        responseId: () => goalId,
        workspaceDb: db,
        execute: invoke,
        replay: () => readNativeGoalView(db, goalId),
      });
  if (freshGoalTitle)
    scheduleThreadTitle({
      store,
      workspaceId: freshGoalTitle.workspaceId,
      threadId: freshGoalTitle.threadId,
      initialName: freshGoalTitle.initialName,
      sourceText: freshGoalTitle.sourceText,
      actor: { kind: 'user', id: context.actor.userId },
    });
  if (id === 'goal.create' && input.originThreadId && result.goal) {
    // The committed Goal is authority; publish its replayable origin snapshot outside SQL admission.
    const origin = input.originThreadId;
    const itemId = deriveEntityId('it', ['goal_handoff', goalId]);
    if (!store.listThreadItems(input.workspaceId, origin).some((item) => item.id === itemId)) {
      const turn = context.originTurnId
        ? store.getTurnById(context.originTurnId)
        : await store.createTurn(
            input.workspaceId,
            origin,
            'Goal handoff',
            { kind: 'user', id: context.actor.userId },
            undefined,
            { turnId: deriveEntityId('tu', ['goal_handoff', commandInput.requestId]) }
          );
      if (
        workspaceIdForOwner(turn.owner) !== input.workspaceId ||
        turn.threadId !== origin ||
        turn.triggerActor.id !== context.actor.userId
      )
        throw new GoalCommandError(
          'origin_authority_denied',
          'The origin Turn does not belong to this handoff.',
          403
        );
      const at = now();
      await store.createItem({
        id: itemId,
        owner: { kind: 'workspace', workspaceId: input.workspaceId },
        threadId: origin,
        turnId: turn.id,
        type: 'assistant-message',
        text: `Goal created: ${goalId} (${result.goal.threadId})`,
        status: 'completed',
        completedAt: at,
        createdAt: at,
      });
      if (!context.originTurnId)
        await store.updateTurn(turn.id, { status: 'completed', completedAt: at });
    }
  }

  if (id === 'goal.cancel' || id === 'goal.card.cancel') {
    if (id === 'goal.cancel' && result.goal) {
      for (const turn of store.listThreadTurns(input.workspaceId, result.goal.threadId))
        if (!isSealedTurnTerminal(turn.status)) services.interrupt?.(turn);
    }
    for (const link of result.tasks.filter((task) => !task.missing))
      if (id === 'goal.cancel' || ('cardId' in input && link.cardId === input.cardId))
        for (const turn of store.listThreadTurns(input.workspaceId, link.threadId))
          if (!isSealedTurnTerminal(turn.status)) services.interrupt?.(turn);
  }
  if (services.goalDomain && result.goal) {
    try {
      if (!goalAllowsUse(result.goal)) {
        await services.goalDomain.forActor(context.actor, db).close({
          workspaceId: input.workspaceId,
          goalId,
        });
      } else if (
        id === 'goal.plan.approve' &&
        context.coordinatorTurnId &&
        input.pendingRequestId
      ) {
        const request = readPendingRequest(db.sqlite, input.pendingRequestId);
        if (request?.governedIntent?.planVersionId === result.goal.activePlanVersionId) {
          if (!request.decidingActorContext)
            throw new Error('Goal-domain deciding credential is unavailable.');
          const policy = services.goalDomain.forActor(request.decidingActorContext, db);
          await policy.activate({
            workspaceId: input.workspaceId,
            requestId: input.pendingRequestId,
            expectedPolicyRevision: services.goalDomain.currentRevision(),
          });
          if (!policy.read({ workspaceId: input.workspaceId, goalId }))
            throw new Error('Goal domain was not admitted; inspect Policy before retry.');
        }
      }
    } catch (error) {
      throw new GoalCommandError(
        'goal_domain_publication_failed',
        error instanceof Error ? error.message : 'Goal-domain publication failed.'
      );
    }
  }
  try {
    await services.wake?.(input.workspaceId, goalId);
  } catch (error) {
    const threadBusy =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { readonly code?: unknown }).code === 'thread_busy';
    if (!threadBusy) {
      if (error instanceof Error && error.name === 'ControlStoreWorkerShutdownError')
        console.warn(
          'Goal Coordinator work refused during shutdown; inspect retained Turn on restart.'
        );
      else
        console.error(
          'Goal Coordinator background execution failed; inspect retained Turn.',
          error
        );
    }
  }
  return result;
}
