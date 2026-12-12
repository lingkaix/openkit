import { isDeepStrictEqual } from 'node:util';
import {
  LIFECYCLE_EDGE_CONTRACTS,
  verifyLifecycleGate,
  verifyObjectFactGate,
} from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  commitInSingleFileTransaction,
  readDurableOriginalCommitByKey,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';
import type { SandboxTurnAdmission } from './sandbox-turn-admission-codecs.js';
import { goals } from './schema/goals.js';
import { controlThreads } from './schema/work-product.js';
import {
  assertSandboxTurnRunning,
  wasSandboxTurnNeverAdmitted,
} from './work-turn-admission-read.js';
import {
  consumeTaskRetirement,
  isOpenWorkItemStatus,
  parseRecordObject,
  readTurnFrozenState,
  selectWorkTurnEdge,
  toTurnDbStatus,
  transitionTurnLifecycleInTransaction,
} from './work-turn-transition-native.js';
import { commitWorkspaceAgentBootstrap } from './workspace-agent-bootstrap.js';
import { retainedTurnAgent } from './workspace-agent-native.js';
import { startRetainedChatAgent } from './workspace-agent-transitions.js';
import {
  listWorkspaceTaskStops,
  readAdmittedTaskForTurn,
  readWorkspaceTasks,
  requireWorkspaceTaskStop,
} from './workspace-task-native.js';

export type { WorkTurnLifecycleEdgeId } from './work-turn-transition-native.js';
export { transitionTurnLifecycleInTransaction };

export interface ThreadBindingFact {
  readonly harnessKind: string;
  readonly sessionRef: string | null;
  readonly currentRun: string | null;
  readonly participantClaimRef?: string | null;
  readonly priorRunReport?: {
    readonly runId: string;
    readonly harnessKind: string;
    readonly sessionRef: string | null;
    readonly reportedAt: string;
  } | null;
}

/**
 * Admits a Queued Turn -> Running (T1) together with Thread.thread_binding in one Workspace transaction (r11).
 * - G1: revalidates selected harnessKind/sessionRef against current thread_binding & delayed prior-run reports inside txn.
 * - G2: enforces unique resident harness claim per Thread/session across a reservation batch (same-claim replay idempotent).
 */
export function admitTurnWithThreadBindingInTransaction(
  sqlite: Database.Database,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly expectedThreadRevision: number;
    readonly expectedTurnRevision: number;
    readonly harnessKind: string;
    readonly sessionRef: string | null;
    readonly participantClaimRef?: string | null;
    readonly agentSessionId?: string | null;
    readonly recordOverride?: Record<string, unknown>;
    readonly skipThreadRevisionBump?: boolean;
    readonly liveAuthority: boolean;
    readonly timestamp: string;
    readonly sandboxAdmission?: SandboxTurnAdmission;
    readonly sandboxParticipantId?: string;
  }
): { readonly threadRevision: number; readonly turnRevision: number } {
  const originalKey = `turn-admit:${input.turnId}:${input.expectedTurnRevision}`;
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const original = readDurableOriginalCommitByKey(db, originalKey);
      if (original) {
        const intent = parseRecordObject(original.intentJson);
        if (
          original.edgeId !== 'T1' ||
          intent.threadId !== input.threadId ||
          intent.expectedThreadRevision !== input.expectedThreadRevision ||
          intent.harnessKind !== input.harnessKind ||
          intent.sessionRef !== input.sessionRef ||
          intent.participantClaimRef !== (input.participantClaimRef ?? null) ||
          !isDeepStrictEqual(intent.sandboxAdmission, input.sandboxAdmission) ||
          intent.sandboxParticipantId !== input.sandboxParticipantId ||
          typeof intent.threadRevision !== 'number' ||
          typeof intent.turnRevision !== 'number'
        )
          throw new Error('Turn T1 admission disagrees with the retained original.');
        return {
          kind: 'idempotent',
          value: { threadRevision: intent.threadRevision, turnRevision: intent.turnRevision },
        };
      }
      const thread = db
        .prepare(`SELECT id, revision, record_json AS recordJson FROM control_threads WHERE id = ?`)
        .get(input.threadId) as
        | { readonly id: string; readonly revision: number; readonly recordJson: string }
        | undefined;
      const turn = db
        .prepare(
          `SELECT id, thread_id AS threadId, status, revision, record_json AS recordJson
           FROM control_turns WHERE id = ? AND thread_id = ?`
        )
        .get(input.turnId, input.threadId) as
        | {
            readonly id: string;
            readonly threadId: string;
            readonly status: string;
            readonly revision: number;
            readonly recordJson: string;
          }
        | undefined;
      if (!thread || !turn) {
        throw new Error('Turn T1 admission requires existing Thread and Turn rows.');
      }
      if (
        thread.revision !== input.expectedThreadRevision ||
        turn.revision !== input.expectedTurnRevision
      ) {
        throw new Error('Turn T1 admission revision conflict.');
      }
      const threadRecord = parseRecordObject(thread.recordJson);
      const binding = (threadRecord.threadBinding ?? null) as ThreadBindingFact | null;
      if (turn.status !== 'pending') {
        throw new Error(`Turn T1 requires Queued (pending) state; observed ${turn.status}.`);
      }
      const agent = retainedTurnAgent(db, parseRecordObject(turn.recordJson));
      const reservation = input.sandboxAdmission;
      if (
        reservation &&
        (!agent ||
          agent.workspaceId !== reservation.workspaceId ||
          agent.fact.dbGeneration !== reservation.dbGeneration ||
          reservation.threadId !== thread.id ||
          reservation.turnId !== turn.id ||
          !input.participantClaimRef ||
          !input.sandboxParticipantId ||
          Date.parse(reservation.deadlineAt) <= Date.parse(input.timestamp) ||
          input.skipThreadRevisionBump)
      )
        throw new Error(
          'Turn T1 requires its admitted Workspace generation and the original participant run.'
        );
      if (agent && (agent.fact.state !== 'Active' || agent.fact.active_turn_id !== turn.id))
        throw new Error('Turn T1 requires the Agent slot already owned by this Queued Turn.');
      const task =
        agent?.fact.scope_kind === 'task'
          ? readWorkspaceTasks(db, agent.workspaceId, agent.scopeThreadId).find(
              (entry) => entry.taskId === agent.fact.scope_ref
            )
          : undefined;
      if (agent?.fact.scope_kind === 'task' && task?.state !== 'Active')
        throw new Error('Turn T1 requires its original Task to be Active.');
      const parentGoalId =
        task?.parent.kind === 'goal'
          ? task.parent.goalId
          : agent?.fact.scope_kind === 'goal'
            ? agent.fact.scope_ref
            : null;
      if (reservation && parentGoalId) {
        const row = drizzle(db).select().from(goals).where(eq(goals.goalId, parentGoalId)).get();
        const goal = row && parseRecordObject(row.payloadJson);
        if (
          !goal ||
          goal.workspaceId !== reservation.workspaceId ||
          !goal.activePlanVersionId ||
          goal.stopping ||
          goal.disposition
        )
          throw new Error('Turn T1 requires its original Goal to be Active.');
      }
      if (
        reservation &&
        ((binding?.sessionRef ?? null) !== reservation.requestedSession ||
          input.sessionRef !== reservation.requestedSession ||
          input.harnessKind !== reservation.harnessKind)
      )
        throw new Error('G1: requested session changed after participant reservation.');
      // G1: revalidate selected harness_kind / session_ref against current thread_binding & delayed prior-run reports.
      if (binding) {
        if (binding.harnessKind !== input.harnessKind) {
          throw new Error('G1: current thread binding conflicts with selected harnessKind.');
        }
        if (binding.sessionRef !== input.sessionRef) {
          throw new Error('G1: current thread binding conflicts with selected sessionRef.');
        }
      }
      if (!reservation && binding?.priorRunReport) {
        if (binding.priorRunReport.harnessKind !== input.harnessKind) {
          throw new Error('G1: delayed prior-run report conflicts with selected harnessKind.');
        }
        if (
          binding.priorRunReport.sessionRef !== null &&
          input.sessionRef !== null &&
          binding.priorRunReport.sessionRef !== input.sessionRef
        ) {
          throw new Error('G1: delayed prior-run report conflicts with selected sessionRef.');
        }
      }
      // G2: enforce unique resident harness claim per Thread/session across a reservation batch.
      const competing = db
        .prepare(
          `SELECT id FROM control_turns
           WHERE thread_id = ? AND id <> ? AND status = 'running'
           LIMIT 1`
        )
        .get(input.threadId, input.turnId) as { readonly id: string } | undefined;
      if (competing) {
        throw new Error('G2: competing active Turn exists on Thread.');
      }
      const keyPrefix = `turn-admit:${turn.id}:`;
      const precedingAdmission =
        !reservation && readDurableOriginalCommitByKey(db, keyPrefix, `${keyPrefix}~`);
      const runOccurrenceId =
        reservation?.attemptId ?? (precedingAdmission ? originalKey : turn.id);
      return {
        kind: 'proceed',
        evidence: { thread, turn, threadRecord, binding, runOccurrenceId },
      };
    },
    ({ thread, turn }) => {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Turn',
        edgeId: 'T1',
        originalKey,
        currentState: 'Queued',
        nextState: 'Running',
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedTurnRevision,
          actual: turn.revision,
        },
        liveAuthority: input.liveAuthority,
      });
      verifyObjectFactGate({
        ownerModule: 'History',
        object: 'Thread',
        originalKey: thread.id,
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedThreadRevision,
          actual: thread.revision,
        },
        liveAuthority: input.liveAuthority,
      });
    },
    (db, { thread, turn, threadRecord, binding, runOccurrenceId }) => {
      const nextTurnRevision = turn.revision + 1;
      const turnRecord = input.recordOverride
        ? { ...input.recordOverride }
        : parseRecordObject(turn.recordJson);
      const retained = parseRecordObject(turn.recordJson);
      if (retained.agentScope === undefined) delete turnRecord.agentScope;
      else turnRecord.agentScope = retained.agentScope;
      turnRecord.status = 'running';
      turnRecord.lifecycleState = 'Running';
      turnRecord.startedAt = turnRecord.startedAt ?? input.timestamp;
      if (input.sandboxAdmission || runOccurrenceId !== turn.id)
        turnRecord.runOccurrenceId = runOccurrenceId;
      const turnUpdated = db
        .prepare(
          `UPDATE control_turns
           SET status = 'running',
               agent_session_id = CASE WHEN ? = 1 THEN ? ELSE agent_session_id END,
               revision = ?, record_json = ?
           WHERE id = ? AND thread_id = ? AND status = 'pending' AND revision = ?`
        )
        .run(
          input.agentSessionId !== undefined ? 1 : 0,
          input.agentSessionId ?? null,
          nextTurnRevision,
          JSON.stringify(turnRecord),
          turn.id,
          thread.id,
          turn.revision
        );
      if (turnUpdated.changes !== 1) {
        throw new Error('Turn T1 admission changed concurrently.');
      }
      const nextThreadRevision = input.skipThreadRevisionBump
        ? thread.revision
        : thread.revision + 1;
      if (!input.skipThreadRevisionBump) {
        const nextBinding: ThreadBindingFact = {
          harnessKind: input.harnessKind,
          sessionRef: input.sessionRef ?? binding?.sessionRef ?? null,
          currentRun: runOccurrenceId,
          ...(input.participantClaimRef !== undefined
            ? { participantClaimRef: input.participantClaimRef }
            : binding?.participantClaimRef !== undefined
              ? { participantClaimRef: binding.participantClaimRef }
              : {}),
          ...(binding?.priorRunReport ? { priorRunReport: binding.priorRunReport } : {}),
        };
        threadRecord.threadBinding = nextBinding;
        const threadUpdated = db
          .prepare(
            `UPDATE control_threads
           SET revision = ?, record_json = ?
           WHERE id = ? AND revision = ?`
          )
          .run(nextThreadRevision, JSON.stringify(threadRecord), thread.id, thread.revision);
        if (threadUpdated.changes !== 1) {
          throw new Error('Thread binding changed concurrently during Turn T1 admission.');
        }
      }
      return { threadRevision: nextThreadRevision, turnRevision: nextTurnRevision };
    },
    ({ thread, turn, runOccurrenceId }, result) => ({
      originalKey,
      ownerModule: 'History' as const,
      objectName: 'Turn',
      edgeId: 'T1',
      requestId: turn.id,
      committedState: 'Running',
      intent: {
        threadId: thread.id,
        turnId: turn.id,
        harnessKind: input.harnessKind,
        runOccurrenceId,
        sessionRef: input.sessionRef,
        participantClaimRef: input.participantClaimRef ?? null,
        ...(input.sandboxAdmission
          ? {
              sandboxAdmission: input.sandboxAdmission,
              sandboxParticipantId: input.sandboxParticipantId,
            }
          : {}),
        expectedThreadRevision: input.expectedThreadRevision,
        threadRevision: result.threadRevision,
        turnRevision: result.turnRevision,
      },
      committedAt: input.timestamp,
    })
  );
}

/** Records a proved adapter session on the original run and updates only its current Thread binding. */
export function recordSandboxTurnSessionReport(
  sqlite: Database.Database,
  input: {
    readonly reservation: SandboxTurnAdmission;
    readonly participantId: string;
    readonly sessionRef: string;
    readonly nativeReceipt: string;
    readonly timestamp: string;
  }
): void {
  const { reservation } = input;
  const originalKey = `turn-session-report:${reservation.attemptId}`;
  const intent = {
    turnId: reservation.turnId,
    runId: reservation.attemptId,
    harnessKind: reservation.harnessKind,
    sessionRef: input.sessionRef,
    participantId: input.participantId,
    nativeReceipt: input.nativeReceipt,
  };
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const admission = readDurableOriginalCommitByKey(
        db,
        `turn-admit:${reservation.turnId}:${reservation.expectedTurnRevision}`
      );
      const fact = admission && parseRecordObject(admission.intentJson);
      if (
        admission?.edgeId !== 'T1' ||
        !isDeepStrictEqual(fact?.sandboxAdmission, reservation) ||
        fact?.sandboxParticipantId !== input.participantId
      )
        throw new Error('Turn session report has no exact original T1.');
      const prior = readDurableOriginalCommitByKey(db, originalKey);
      if (prior) {
        if (!isDeepStrictEqual(parseRecordObject(prior.intentJson), intent))
          throw new Error('Turn session report conflicts with the original.');
        return { kind: 'idempotent', value: undefined };
      }
      const thread = drizzle(db)
        .select()
        .from(controlThreads)
        .where(eq(controlThreads.id, reservation.threadId))
        .get();
      if (thread?.workspaceId !== reservation.workspaceId)
        throw new Error('Turn session report belongs to another Thread.');
      return { kind: 'proceed', evidence: thread };
    },
    () => {},
    (db, thread) => {
      const binding = parseRecordObject(thread.recordJson).threadBinding as
        | ThreadBindingFact
        | undefined;
      if (
        binding?.currentRun === reservation.attemptId &&
        binding.harnessKind === reservation.harnessKind
      )
        updateThreadBindingConditionallyInTransaction(db, {
          threadId: thread.id,
          expectedThreadRevision: thread.revision,
          expectedCurrentRun: reservation.attemptId,
          expectedHarnessKind: reservation.harnessKind,
          nextSessionRef: input.sessionRef,
          timestamp: input.timestamp,
        });
    },
    () => ({
      originalKey,
      ownerModule: 'History',
      objectName: 'Turn',
      requestId: reservation.turnId,
      committedState: 'SessionReported',
      committedAt: input.timestamp,
      intent,
    })
  );
}

/** Conditionally updates Thread.thread_binding only when current_run and harness_kind match (r11). */
export function updateThreadBindingConditionallyInTransaction(
  sqlite: Database.Database,
  input: {
    readonly threadId: string;
    readonly expectedThreadRevision: number;
    readonly expectedCurrentRun: string;
    readonly expectedHarnessKind: string;
    readonly nextSessionRef: string | null;
    readonly timestamp: string;
  }
): number {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const thread = db
        .prepare(`SELECT id, revision, record_json AS recordJson FROM control_threads WHERE id = ?`)
        .get(input.threadId) as
        | { readonly id: string; readonly revision: number; readonly recordJson: string }
        | undefined;
      if (!thread || thread.revision !== input.expectedThreadRevision) {
        throw new Error('Thread binding update revision conflict.');
      }
      const record = parseRecordObject(thread.recordJson);
      const binding = (record.threadBinding ?? null) as ThreadBindingFact | null;
      if (
        !binding ||
        binding.currentRun !== input.expectedCurrentRun ||
        binding.harnessKind !== input.expectedHarnessKind
      ) {
        throw new Error(
          'Thread binding conditional update rejected: current_run or harness_kind mismatch.'
        );
      }
      if (binding.sessionRef === input.nextSessionRef) {
        return { kind: 'idempotent', value: thread.revision };
      }
      return { kind: 'proceed', evidence: { thread, record, binding } };
    },
    ({ thread }) => {
      verifyObjectFactGate({
        ownerModule: 'History',
        object: 'Thread',
        originalKey: thread.id,
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedThreadRevision,
          actual: thread.revision,
        },
        liveAuthority: true,
      });
    },
    (db, { thread, record, binding }) => {
      const nextRevision = thread.revision + 1;
      record.threadBinding = {
        ...binding,
        sessionRef: input.nextSessionRef,
        priorRunReport: {
          runId: input.expectedCurrentRun,
          harnessKind: input.expectedHarnessKind,
          sessionRef: input.nextSessionRef,
          reportedAt: input.timestamp,
        },
      };
      const updated = db
        .prepare(
          `UPDATE control_threads SET revision = ?, record_json = ? WHERE id = ? AND revision = ?`
        )
        .run(nextRevision, JSON.stringify(record), thread.id, thread.revision);
      if (updated.changes !== 1) throw new Error('Thread binding update changed concurrently.');
      return nextRevision;
    },
    ({ thread }, nextRevision) => ({
      originalKey: `thread-binding:${thread.id}:${nextRevision}`,
      ownerModule: 'History' as const,
      objectName: 'Thread',
      committedState: 'Bound',
      intent: {
        threadId: thread.id,
        currentRun: input.expectedCurrentRun,
        harnessKind: input.expectedHarnessKind,
        sessionRef: input.nextSessionRef,
      },
      committedAt: input.timestamp,
    })
  );
}

/**
 * Single-owner History Item settlement (r12, I1/I2: Open -> Complete | Incomplete) + post-seal
 * late_evidence indexing by call_id. Never reopens a sealed Item or sealed Turn.
 */
export function settleWorkItemInTransaction(
  sqlite: Database.Database,
  input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly callId?: string;
    readonly outcome: 'completed' | 'failed';
    readonly failureDisposition?: 'not_sent' | 'unknown' | 'error';
    readonly contentDigest: string;
    readonly timestamp: string;
  },
  appendRevision?: () => void
): 'settled' | 'late_evidence' | 'replayed' {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      // biome-ignore format: Preserve this registered storage-access fingerprint.
      const turn = db
        .prepare(`SELECT status FROM control_turns WHERE id = ?`)
        .get(input.turnId) as { readonly status: string } | undefined;
      const entry = db
        .prepare(
          `SELECT sequence, revision, read_metadata_json AS readMetadataJson
           FROM control_product_entries
           WHERE kind = 'item' AND turn_id = ? AND id = ? AND is_current = 1`
        )
        .get(input.turnId, input.itemId) as
        | {
            readonly sequence: number;
            readonly revision: number;
            readonly readMetadataJson: string | null;
          }
        | undefined;
      const currentStatus = entry?.readMetadataJson
        ? ((parseRecordObject(entry.readMetadataJson).status as string | undefined) ?? 'open')
        : 'open';
      const turnSealed =
        turn !== undefined &&
        ['completed', 'failed', 'interrupted', 'cancelled'].includes(turn.status);
      const itemSealed = !isOpenWorkItemStatus(currentStatus);
      if (turnSealed || itemSealed) {
        if (input.callId) {
          return {
            kind: 'proceed',
            evidence: { mode: 'late_evidence' as 'late_evidence' | 'settle', entry, currentStatus },
          };
        }
        return { kind: 'idempotent', value: 'replayed' as const };
      }
      if (!entry) {
        throw new Error('Item I1/I2 settlement requires an existing Open Item entry.');
      }
      return {
        kind: 'proceed',
        evidence: { mode: 'settle' as 'late_evidence' | 'settle', entry, currentStatus },
      };
    },
    ({ mode, entry }) => {
      if (mode === 'late_evidence') {
        verifyObjectFactGate({
          ownerModule: 'History',
          object: 'Item',
          originalKey: `${input.turnId}:${input.callId ?? input.itemId}`,
          versionEvidence: {
            kind: 'revision',
            expected: entry?.revision ?? 1,
            actual: entry?.revision ?? 1,
          },
          liveAuthority: true,
        });
        return;
      }
      if (input.outcome === 'completed') {
        verifyLifecycleGate({
          ownerModule: 'History',
          object: 'Item',
          edgeId: 'I1',
          originalKey: `${input.turnId}:${input.itemId}`,
          currentState: 'Open',
          nextState: 'Complete',
          versionEvidence: {
            kind: 'revision',
            expected: entry!.revision,
            actual: entry!.revision,
          },
          liveAuthority: true,
        });
      } else {
        verifyLifecycleGate({
          ownerModule: 'History',
          object: 'Item',
          edgeId: 'I2',
          originalKey: `${input.turnId}:${input.itemId}`,
          currentState: 'Open',
          nextState: 'Incomplete',
          versionEvidence: {
            kind: 'revision',
            expected: entry!.revision,
            actual: entry!.revision,
          },
          liveAuthority: true,
        });
      }
    },
    (db, { mode, entry }) => {
      if (mode === 'late_evidence') {
        recordDurableOriginalCommitInTransaction(db, {
          originalKey: `late-evidence:${input.turnId}:${input.callId ?? input.itemId}`,
          ownerModule: 'History',
          objectName: 'Item',
          requestId: input.callId ?? input.itemId,
          committedState: 'LateEvidence',
          intent: {
            turnId: input.turnId,
            itemId: input.itemId,
            callId: input.callId ?? null,
            outcome: input.outcome,
            failureDisposition: input.failureDisposition ?? null,
          },
          receiptDigest: input.contentDigest,
          committedAt: input.timestamp,
        });
        return 'late_evidence' as const;
      }
      if (appendRevision) {
        appendRevision();
        return 'settled' as const;
      }
      const meta = entry!.readMetadataJson ? parseRecordObject(entry!.readMetadataJson) : {};
      meta.status = input.outcome === 'completed' ? 'complete' : 'incomplete';
      if (input.outcome === 'failed' && input.failureDisposition) {
        meta.failureDisposition = input.failureDisposition;
      }
      meta.settledAt = input.timestamp;
      const changed = db
        .prepare(
          `UPDATE control_product_entries
           SET read_metadata_json = ?
           WHERE kind = 'item' AND turn_id = ? AND id = ? AND sequence = ? AND is_current = 1`
        )
        .run(JSON.stringify(meta), input.turnId, input.itemId, entry!.sequence);
      if (changed.changes !== 1) {
        throw new Error('Item entry changed concurrently during settlement.');
      }
      return 'settled' as const;
    },
    (_ev, result) =>
      result === 'settled'
        ? {
            originalKey: `item-settle:${input.turnId}:${input.itemId}`,
            ownerModule: 'History' as const,
            objectName: 'Item',
            edgeId: input.outcome === 'completed' ? 'I1' : 'I2',
            requestId: input.callId ?? input.itemId,
            committedState: input.outcome === 'completed' ? 'Complete' : 'Incomplete',
            intent: {
              turnId: input.turnId,
              itemId: input.itemId,
              outcome: input.outcome,
              failureDisposition: input.failureDisposition ?? null,
            },
            receiptDigest: input.contentDigest,
            committedAt: input.timestamp,
          }
        : null
  );
}

/** Injected by Workspace and Server workers, never imported as a value by Main product readers. */
export function createWorkLifecycleOwner() {
  return {
    readTurnFrozenState,
    selectWorkTurnEdge,
    toTurnDbStatus,
    isOpenWorkItemStatus,
    bootstrapAgents: commitWorkspaceAgentBootstrap,
    startAgent: (...args: Parameters<typeof startRetainedChatAgent>) =>
      startRetainedChatAgent(...args),
    listTaskStops: listWorkspaceTaskStops,
    requireTaskStop: requireWorkspaceTaskStop,
    originalTaskTurnNeverStarted: (
      sqlite: Database.Database,
      address: Parameters<typeof requireWorkspaceTaskStop>[1],
      turnId: string,
      reservedRevision?: number
    ) => {
      const task = readAdmittedTaskForTurn(sqlite, address.workspaceId, turnId);
      if (task?.taskId !== address.taskId || task.dbGeneration !== address.dbGeneration)
        return false;
      return Boolean(
        drizzle(sqlite).get(sql`SELECT 1 FROM lifecycle_original_commits
        WHERE request_id = ${turnId} AND owner_module = 'History' AND object_name = 'Turn'
          AND edge_id IN ('T2', 'T3') AND NOT EXISTS (
            SELECT 1 FROM lifecycle_original_commits WHERE request_id = ${turnId} AND owner_module = 'History'
              AND object_name = 'Turn' AND edge_id = 'T1'
              AND (${reservedRevision ?? null} IS NULL OR original_key = ${`turn-admit:${turnId}:${reservedRevision}`}))`)
      );
    },
    consumeTaskRetirement,
    assertSandboxTurnRunning,
    wasSandboxTurnNeverAdmitted,
    recordSandboxTurnSessionReport,
    admitTurn: (...args: Parameters<typeof admitTurnWithThreadBindingInTransaction>) =>
      admitTurnWithThreadBindingInTransaction(...args),
    transitionTurn: (...args: Parameters<typeof transitionTurnLifecycleInTransaction>) =>
      transitionTurnLifecycleInTransaction(...args),
    settleItem: (...args: Parameters<typeof settleWorkItemInTransaction>) =>
      settleWorkItemInTransaction(...args),
  };
}

export type WorkLifecycleOwner = ReturnType<typeof createWorkLifecycleOwner>;
