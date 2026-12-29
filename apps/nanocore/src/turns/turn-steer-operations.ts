import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  deriveEntityId,
  type Item,
  ItemIdSchema,
  responsibleUserIdForActor,
  type UserMessageItemSchema,
} from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { readGoalTaskScopeInTx } from '../goals/goal-task-operations.js';
import {
  addItemEvidenceInTx as addItemEvidence,
  authorizeHistoryCallerInTx as authorizeHistoryCaller,
  decodeStoredItemInTx as decodeStoredItem,
  historyDbKeyInTx as historyDbKey,
  parseThreadCommandInTx as parseCommand,
  putTurnItemInTx as putItem,
  readSteerMembersInTx as readSteerMembers,
  readStoredItemInTx as readStoredItem,
  refuseHistoryInTx as refuse,
  actorStartsWorkInTx as startsWork,
  type ThreadCommandRequest,
  requireHistoryTextInTx as text,
  readVisibleTurnInTx as visibleTurn,
  openHistoryWriterInTx as writerOf,
} from '../history/history-tx.js';
import {
  StoredTaskSteerDeliveryV1Schema,
  StoredTaskSteerDispositionV1ReaderSchema,
  StoredTaskSteerDispositionV1Schema,
  StoredTaskSteerReportV1Schema,
  type TaskSteerDelivery,
  type TaskSteerDisposition,
  type TaskSteerReport,
} from '../history/retained-work-items-v1.js';
import { withSubmissionMark } from '../runtime/submission-mark.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { agentMayRun } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';

/*
 * An instruction that a person sends into a running Worker Turn.
 *
 * One Item of the Turn holds it. The Item is open while the instruction is on its way, and it is
 * stored before anything reaches the Worker. Then it takes the exact command that carries it, also
 * before the Worker is contacted. It is sealed together with what became of the instruction.
 *
 * Two facts about the end stay apart. The result is the answer to the person: it is stored once and
 * never changes. The report is what the Worker said. A report that comes after Core stopped waiting is
 * added beside the result, and only a stored report may be confirmed to the Worker.
 */

/** What identifies one instruction, and what it says. */
export interface SteerInput extends ThreadCommandRequest {
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
}

/** What became of an instruction, as its Item keeps it. */
export type SteerResult = Omit<TaskSteerDisposition, 'inputHash'>;

export interface SteerRecord {
  readonly itemId: string;
  /** Null while the instruction is on its way, and after its delivery was cut off. */
  readonly result: SteerResult | null;
  /** The command that carried it, or null when Core never chose one. It says nothing about arrival. */
  readonly delivery: TaskSteerDelivery | null;
  /** What the Worker reported about that command, or null when no report was stored. */
  readonly report: TaskSteerReport | null;
}

/** The command that is about to carry an instruction. */
export type SteerCommand = Omit<TaskSteerDelivery, 'inputDigest'>;

/** A report of the Worker, and the command that it is about. */
export interface SteerReport extends TaskSteerReport {
  readonly command: SteerCommand;
}

/** The exact bytes of an instruction for its Worker, with the mark of its submission, and their SHA-256. */
export interface SteerText {
  readonly text: string;
  readonly inputDigest: string;
}

type DispatchSteerInput = SteerInput & { readonly command: SteerCommand };
type ReportSteerInput = SteerInput & { readonly report: SteerReport };
type SettleSteerInput = SteerInput & {
  readonly result: SteerResult;
  /** Null when Core stops waiting, or knows by itself that nothing was sent. */
  readonly report: SteerReport | null;
};

/** The Item of an instruction. It follows from the request only, so changed text finds the same Item. */
export function steerItemId({
  actor,
  owner,
  threadId,
  requestId,
}: Pick<SteerInput, 'actor' | 'owner' | 'threadId' | 'requestId'>): string {
  return deriveEntityId('it', {
    command: 'task.steer',
    actorId: actor.id,
    workspaceId: owner.workspaceId,
    threadId,
    requestId,
  });
}

/** Tells a repeat of an instruction from another one with the same request id. */
const steerInputHash = ({ owner, threadId, turnId, text: input }: SteerInput): string =>
  commandInputHash({ workspaceId: owner.workspaceId, threadId, turnId, input });

interface StoredSteer {
  readonly item: Item;
  readonly record: SteerRecord;
  /** What the request asked for, or null while there is no result. */
  readonly inputHash: string | null;
}

/** The Item of this request id, or null when there is none. It may hold another instruction. */
function readKeyedSteer(tx: StorageReadTx, input: SteerInput): StoredSteer | null {
  const itemId = steerItemId(input);
  const row = readStoredItem(tx, itemId);
  if (!row) return null;
  const reader = { tx, owner: input.owner, contentRoot: input.contentRoot };
  const { steerDisposition, steerDelivery, steerReport } = readSteerMembers(reader, itemId);
  const { inputHash, ...result } =
    steerDisposition === undefined
      ? { inputHash: null }
      : StoredTaskSteerDispositionV1ReaderSchema.parse(steerDisposition);
  return {
    item: decodeStoredItem(reader, row),
    record: {
      itemId,
      result: 'disposition' in result ? result : null,
      delivery:
        steerDelivery === undefined
          ? null
          : StoredTaskSteerDeliveryV1Schema.strip().parse(steerDelivery),
      report:
        steerReport === undefined ? null : StoredTaskSteerReportV1Schema.strip().parse(steerReport),
    },
    inputHash,
  };
}

/** The Item of this request, or null when there is none. Another instruction under its id is refused. */
function readSteer(tx: StorageReadTx, input: SteerInput): StoredSteer | null {
  const stored = readKeyedSteer(tx, input);
  if (!stored) return null;
  const { item } = stored;
  if (item.type !== 'user-message' || item.turnId !== input.turnId || item.text !== input.text)
    return refuse('idempotency_key_conflict', 'steer-input');
  return stored;
}

const requireSteer = (tx: StorageReadTx, input: SteerInput) =>
  readSteer(tx, input) ?? refuse('not_found', 'steer-item');

function parseSteer(payload: unknown): SteerInput {
  const request = parseCommand(payload);
  if (!startsWork(request.actor)) refuse('invalid_request', 'actor');
  return {
    ...request,
    threadId: text(payload, 'threadId'),
    turnId: text(payload, 'turnId'),
    text: text(payload, 'text'),
  };
}

/** Requires that this Turn still runs, and that its Agent, its Task and its Goal still want it to. */
function requireRunningTurn(ctx: StorageReadContext, input: SteerInput): void {
  const { state, record, turn } = visibleTurn(ctx.tx, input, input.turnId);
  if (state !== 'Running') refuse('steer_target_stale', 'steer-turn-state');
  if (agentMayRun(ctx.tx, input.turnId, input.threadId, record, ctx.generation))
    refuse('steer_target_stale', 'steer-turn-parents');
  const goalTask = readGoalTaskScopeInTx(ctx.tx, {
    workspaceId: input.owner.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    now: Date.now(),
    coreTx: ctx.coreTx,
    dataRoot: ctx.dataRoot,
    coreMode: ctx.coreMode,
  });
  if (goalTask) {
    if (responsibleUserIdForActor(input.actor) !== goalTask.responsibleUserId) {
      refuse('goal_task_not_allowed', 'steer-goal-responsible');
    }
    const agentId = turn.agentId;
    const allowed =
      goalTask.ended === null &&
      goalTask.domain !== null &&
      agentId !== undefined &&
      goalTask.domain.scope.subjects.some(
        (subject) => subject.kind === 'agent' && subject.id === agentId
      ) &&
      goalTask.resources.every((resource) =>
        goalTask.domain!.scope.resources.some(
          (candidate) => policyDigest(candidate) === policyDigest(resource)
        )
      );
    if (!allowed) refuse('steer_target_stale', 'steer-goal-envelope');
  }
}

const SteerCommandSchema = StoredTaskSteerDeliveryV1Schema.omit({ inputDigest: true });

/** What the Worker gets. The person wrote only the text. */
const submittedText = (input: SteerInput): string =>
  withSubmissionMark(input.text, steerItemId(input));

const deliveryOf = (input: DispatchSteerInput): TaskSteerDelivery => ({
  ...input.command,
  inputDigest: sha256Hex(submittedText(input)),
});

/** Whether this report is about the one command that carried the instruction. */
const isAboutDelivery = (input: ReportSteerInput, { delivery }: SteerRecord): boolean =>
  isDeepStrictEqual(delivery, deliveryOf({ ...input, command: input.report.command }));

/** A report is added only where the answer to the person had to be given without one. */
const isMissingReport = (input: ReportSteerInput, record: SteerRecord): boolean =>
  record.result?.disposition === 'unknown' &&
  record.report === null &&
  isAboutDelivery(input, record);

const storedReport = ({ command: _command, ...report }: SteerReport): TaskSteerReport => report;

function parseReport(payload: unknown): SteerReport {
  const { command, ...report } = ((payload as { report?: unknown }).report ?? {}) as SteerReport;
  const parsed = StoredTaskSteerReportV1Schema.safeParse(report);
  const carrier = SteerCommandSchema.safeParse(command);
  if (!parsed.success || !carrier.success) return refuse('invalid_request', 'steer-report');
  return { ...parsed.data, command: carrier.data };
}

/** The one Audit event of an instruction. Its time tells how long the receipt has to exist. */
const steerAuditId = (itemId: string) => deriveEntityId('aud', ['task.steer', itemId]);

/**
 * What the Item proves when no valid receipt tells about this request. Before its receipt could end
 * by age, a missing one is lost evidence, and then nobody can vouch for the answer.
 */
function earlierSteer(
  tx: StorageReadTx,
  input: SteerInput,
  hasExpiredReceipt: boolean
): EarlierRequest {
  const known = readKeyedSteer(tx, input);
  if (!known?.record.result) return 'never-happened';
  if (!hasExpiredReceipt) {
    const audit = tx.get<{ readonly at: string }>(
      "SELECT created_at AS at FROM audit_events WHERE audit_event_id = ? AND action = 'task.steer'",
      steerAuditId(known.record.itemId)
    );
    if (!audit || !(Date.parse(audit.at) + DEFAULT_IDEMPOTENCY_TTL_MS <= Date.now()))
      return 'unknown';
  }
  return known.inputHash === steerInputHash(input) ? { repeats: known.record.itemId } : 'key-used';
}

const CORE_ONLY = (_ctx: StorageReadContext, { caller }: SteerInput) =>
  caller.kind === 'core'
    ? { allowed: true as const, grant: caller }
    : { allowed: false as const, refusal: 'forbidden' as const };

const sealedAs = ({ disposition }: SteerResult) =>
  disposition === 'accepted' ? 'completed' : 'failed';

const common = {
  families: ['workspace'],
  bindSubject: (input: SteerInput) => historyDbKey(input.owner),
  authorize: authorizeHistoryCaller,
} as const;

export const turnSteerOperations = defineOwnerStorageOperations('History', {
  /**
   * What is known about the instruction of this request id. Null when there is none. It does not
   * compare the request: only a result can tell a repeat from another instruction.
   */
  find: {
    ...common,
    kind: 'read',
    op: 'history.turn-steer.find',
    validateInput: parseSteer,
    validateOutput: (value: unknown) => value as SteerRecord | null,
    handler: ({ tx }: StorageReadContext, input: SteerInput): SteerRecord | null => {
      const known = readKeyedSteer(tx, input);
      visibleTurn(tx, input, known?.item.turnId ?? input.turnId);
      return known?.record ?? null;
    },
  },
  /**
   * Stores a new instruction before anything is sent. The answer tells whether this call stored it:
   * only then may the caller send it.
   */
  open: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.open',
    readsCore: true,
    lifecycleObjects: ['Item', 'Turn'],
    receipt: { mode: 'none' },
    validateInput: parseSteer,
    validateOutput: (value: unknown) => value as { itemId: string; isNew: boolean },
    answer: {
      requested: (_ctx: StorageReadContext, input: SteerInput) => steerItemId(input),
      key: ({ itemId }: { itemId: string; isNew: boolean }) => itemId,
      project: (
        tx: StorageReadTx,
        input: SteerInput,
        { written }: { readonly written: boolean }
      ) => ({ itemId: requireSteer(tx, input).record.itemId, isNew: written }),
    },
    effects: ({ tx }: StorageReadContext, input: SteerInput): LifecycleEffect[] =>
      readSteer(tx, input)
        ? []
        : [{ object: 'Item', subjectKey: { id: steerItemId(input) }, endsIn: ['Open'] }],
    handler: (ctx: StorageWriteContext, input: SteerInput): boolean => {
      if (readSteer(ctx.tx, input)) return false;
      requireRunningTurn(ctx, input);
      const { owner, threadId, turnId, actor, requestId } = input;
      const message: z.infer<typeof UserMessageItemSchema> = {
        id: ItemIdSchema.parse(steerItemId(input)),
        owner,
        threadId,
        turnId,
        type: 'user-message',
        ingress: input.ingress ?? 'api',
        status: 'in_progress',
        actor,
        text: input.text,
        createdAt: ctx.now,
        completedAt: null,
        causationId: `task.steer:${requestId}`,
      };
      putItem(writerOf(ctx, input), message as Item);
      return true;
    },
  },
  /**
   * Gives the text to the command that is about to carry it, and stores that command first. It
   * decides again whether this person may still do so and whether this Turn still wants work, because
   * the instruction may have waited for a Worker that was out of reach. The same command can ask again.
   */
  dispatch: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.dispatch',
    readsCore: true,
    lifecycleObjects: ['Item', 'Turn'],
    receipt: { mode: 'none' },
    validateInput: (payload: unknown): DispatchSteerInput => {
      const command = SteerCommandSchema.safeParse(
        (payload as Partial<DispatchSteerInput>).command
      );
      if (!command.success) return refuse('invalid_request', 'steer-command');
      return { ...parseSteer(payload), command: command.data };
    },
    validateOutput: (value: unknown) => value as SteerText & { readonly itemId: string },
    answer: {
      requested: (_ctx: StorageReadContext, input: DispatchSteerInput) => steerItemId(input),
      key: ({ itemId }: { readonly itemId: string }) => itemId,
      project: (tx: StorageReadTx, input: DispatchSteerInput) => {
        const { itemId, delivery } = requireSteer(tx, input).record;
        if (!delivery) return refuse('recovery_required', 'steer-delivery');
        return { itemId, text: submittedText(input), inputDigest: delivery.inputDigest };
      },
    },
    effects: ({ tx }: StorageReadContext, input: DispatchSteerInput): LifecycleEffect[] =>
      requireSteer(tx, input).record.delivery
        ? []
        : [{ object: 'Item', subjectKey: { id: steerItemId(input) }, endsIn: ['Open'] }],
    handler: (ctx: StorageWriteContext, input: DispatchSteerInput): boolean => {
      requireRunningTurn(ctx, input);
      const { item, record } = requireSteer(ctx.tx, input);
      const steerDelivery = deliveryOf(input);
      if (record.result || (record.delivery && !isDeepStrictEqual(record.delivery, steerDelivery)))
        refuse('steer_target_stale', 'steer-delivery');
      if (record.delivery) return false;
      const carried = { ...item, steerDelivery };
      putItem(writerOf(ctx, input), carried as Item);
      return true;
    },
  },
  /**
   * Records what became of an instruction, once, with the report of the Worker when there is one.
   * Execution knows it, so Core writes it: a person who lost access in the meantime changes nothing
   * about what the Worker took. The first result that is stored stays. It can also come after the end
   * of the Turn sealed the Item.
   */
  settle: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.settle',
    lifecycleObjects: ['Item', 'Turn'],
    authorize: CORE_ONLY,
    validateInput: (payload: unknown): SettleSteerInput => {
      const result = StoredTaskSteerDispositionV1Schema.omit({ inputHash: true }).safeParse(
        (payload as Partial<SettleSteerInput>).result
      );
      if (!result.success) return refuse('invalid_request', 'steer-result');
      const report = (payload as Partial<SettleSteerInput>).report ? parseReport(payload) : null;
      return { ...parseSteer(payload), result: result.data, report };
    },
    validateOutput: (value: unknown) => value as SteerRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: SettleSteerInput) => steerItemId(input),
      key: ({ itemId }: SteerRecord) => itemId,
      project: (tx: StorageReadTx, input: SettleSteerInput) => requireSteer(tx, input).record,
    },
    receipt: {
      mode: 'required',
      commandName: 'task.steer',
      keyFromInput: ({ requestId, owner, actor, threadId, turnId, text }: SettleSteerInput) => ({
        requestId,
        scope: { workspaceId: owner.workspaceId, threadId, actorId: actor.id },
        semanticInput: { turnId, input: text },
        responseKind: 'item',
        responseId: steerItemId({ actor, owner, threadId, requestId }),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: SettleSteerInput, expired) =>
        earlierSteer(tx, input, expired !== null),
    },
    effects: ({ tx }: StorageReadContext, input: SettleSteerInput): LifecycleEffect[] => {
      const isOpen = requireSteer(tx, input).item.status === 'in_progress';
      return [
        {
          object: 'Item',
          subjectKey: { id: steerItemId(input) },
          endsIn: [isOpen && sealedAs(input.result) === 'completed' ? 'Complete' : 'Incomplete'],
        },
      ];
    },
    handler: (ctx: StorageWriteContext, input: SettleSteerInput): void => {
      const { result, report, owner, threadId, turnId, requestId, actor, authentication } = input;
      const { item, record } = requireSteer(ctx.tx, input);
      if (report && !isAboutDelivery({ ...input, report }, record))
        refuse('recovery_required', 'steer-report');
      const known: Item = Object.assign({}, item, {
        ...(record.delivery ? { steerDelivery: record.delivery } : {}),
        ...(report ? { steerReport: storedReport(report) } : {}),
        steerDisposition: { inputHash: steerInputHash(input), ...result },
      });
      const writer = writerOf(ctx, input);
      if (item.status !== 'in_progress') addItemEvidence(writer, known);
      else putItem(writer, { ...known, status: sealedAs(result), completedAt: ctx.now } as Item);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          auditEventId: steerAuditId(item.id),
          workspaceId: owner.workspaceId,
          threadId,
          turnId,
          itemId: item.id,
          requestId,
          actor: ActorRefSchema.parse(actor),
          ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
          ...(authentication ? { authentication } : {}),
          category: 'command',
          action: 'task.steer',
          resource: `turn:${turnId}`,
          outcome: result.disposition === 'accepted' ? 'succeeded' : 'failed',
          summary: `Instruction to a running Worker: ${result.disposition}.`,
          now: new Date(ctx.now),
        })
      );
    },
  },
  /**
   * Adds a report that came after the person was told that the outcome is unknown. It changes neither
   * that answer nor its receipt and Audit event. A second or another report changes nothing: the
   * answer gives the report that is stored.
   */
  addReport: {
    ...common,
    kind: 'write',
    op: 'history.turn-steer.report',
    lifecycleObjects: ['Item'],
    receipt: { mode: 'none' },
    authorize: CORE_ONLY,
    validateInput: (payload: unknown): ReportSteerInput => ({
      ...parseSteer(payload),
      report: parseReport(payload),
    }),
    validateOutput: (value: unknown) => value as SteerRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: ReportSteerInput) => steerItemId(input),
      key: ({ itemId }: SteerRecord) => itemId,
      project: (tx: StorageReadTx, input: ReportSteerInput) => requireSteer(tx, input).record,
    },
    effects: ({ tx }: StorageReadContext, input: ReportSteerInput): LifecycleEffect[] =>
      isMissingReport(input, requireSteer(tx, input).record)
        ? [{ object: 'Item', subjectKey: { id: steerItemId(input) }, endsIn: ['Incomplete'] }]
        : [],
    handler: (ctx: StorageWriteContext, input: ReportSteerInput): void => {
      const { item, record } = requireSteer(ctx.tx, input);
      if (!isMissingReport(input, record)) return;
      const writer = writerOf(ctx, input);
      const steerReport: TaskSteerReport = { ...storedReport(input.report), isLate: true };
      addItemEvidence(
        writer,
        Object.assign({}, item, readSteerMembers(writer, item.id), { steerReport })
      );
    },
  },
});
