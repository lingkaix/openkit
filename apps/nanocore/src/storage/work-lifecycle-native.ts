import { isDeepStrictEqual } from 'node:util';
import { verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readGoalState } from '../runtime/goal-native.js';
import {
  commitInSingleFileTransaction,
  readDurableOriginalCommitByKey,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';
import { retainedItemState } from './retained-work-items-v1.js';
import { turnRowJson } from './retained-work-metadata-v1.js';
import type { SandboxTurnAdmission } from './sandbox-turn-admission-codecs.js';
import { controlThreads, controlTurns } from './schema/work-product.js';
import { LaunchEvidenceSchema, readOriginalTurnRun } from './turn-launch-records.js';
import {
  assertFrozenThreadContinuityBasisInTransaction,
  assertSandboxTurnRunning,
  assertThreadBindingConsistency,
  type FrozenThreadContinuityBasis,
  readThreadResumeProof,
  readThreadResumeProofByRunId,
  wasSandboxTurnNeverAdmitted,
} from './work-turn-admission-read.js';
import {
  consumeTaskRetirement,
  isOpenWorkItemStatus,
  parseRecordObject,
  selectWorkTurnEdge,
  transitionTurnLifecycleInTransaction,
} from './work-turn-transition-native.js';
import { commitWorkspaceAgentBootstrap } from './workspace-agent-bootstrap.js';
import { retainedTurnAgent } from './workspace-agent-native.js';
import { drainWorkspaceAgents, startRetainedChatAgent } from './workspace-agent-transitions.js';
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
  readonly priorRunReport?: {
    readonly runId: string;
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
    readonly launch?: typeof LaunchEvidenceSchema._output;
    readonly recordOverride?: Record<string, unknown>;
    readonly skipThreadRevisionBump?: boolean;
    readonly liveAuthority: boolean;
    readonly timestamp: string;
    readonly sandboxAdmission?: SandboxTurnAdmission;
    readonly sandboxParticipantId?: string;
    readonly expectedContinuityBasis?: FrozenThreadContinuityBasis;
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
          !isDeepStrictEqual(intent.launch, input.launch) ||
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
      if (turn.status !== 'Queued') {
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
          input.participantClaimRef !==
            `participant-run:${reservation.attemptId}:${reservation.operationId}` ||
          !input.launch ||
          !LaunchEvidenceSchema.safeParse(input.launch).success ||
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
        if (readGoalState(db, reservation.workspaceId, parentGoalId) !== 'Active')
          throw new Error('Turn T1 requires its original Goal to be Active.');
      }
      if (binding) {
        assertThreadBindingConsistency(db, binding);
      }
      if (input.expectedContinuityBasis) {
        const continuityWorkspaceId =
          reservation?.workspaceId ??
          drizzle(db)
            .select({ workspaceId: controlThreads.workspaceId })
            .from(controlThreads)
            .where(eq(controlThreads.id, thread.id))
            .get()?.workspaceId;
        if (!continuityWorkspaceId) {
          throw new Error('G1: missing Thread workspace identity for continuity basis check.');
        }
        assertFrozenThreadContinuityBasisInTransaction(
          db,
          continuityWorkspaceId,
          thread.id,
          input.expectedContinuityBasis
        );
      }
      if (reservation) {
        if (
          input.sessionRef !== reservation.requestedSession ||
          input.harnessKind !== reservation.harnessKind
        ) {
          throw new Error('G1: requested session changed after participant reservation.');
        }
        const currentReportRunId = binding?.priorRunReport?.runId ?? null;
        if (currentReportRunId !== reservation.sourceReportRunId) {
          throw new Error(
            'G1: requested session source report changed after participant reservation.'
          );
        }
        if (reservation.requestedSession === null) {
          if (reservation.kind !== 'join') {
            throw new Error('G1: participant BIND requires a proved requested session.');
          }
          if (binding && binding.sessionRef !== null) {
            if (reservation.sourceReportRunId === null) {
              throw new Error('G1: requested session changed after participant reservation.');
            }
            const priorProof = readThreadResumeProof(db, reservation.workspaceId, thread.id);
            if (!priorProof || priorProof.runId !== reservation.sourceReportRunId) {
              throw new Error('G1: requested session changed after participant reservation.');
            }
            const priorTurnRow = drizzle(db)
              .select({ recordJson: controlTurns.recordJson })
              .from(controlTurns)
              .where(
                and(eq(controlTurns.id, priorProof.turnId), eq(controlTurns.threadId, thread.id))
              )
              .get();
            const priorAgentId = priorTurnRow
              ? parseRecordObject(priorTurnRow.recordJson).agentId
              : null;
            const currentAgentId = parseRecordObject(turn.recordJson).agentId;
            if (priorProof.harnessKind === input.harnessKind && priorAgentId === currentAgentId) {
              throw new Error('G1: requested session changed after participant reservation.');
            }
          }
        } else {
          if (
            !binding ||
            typeof binding.currentRun !== 'string' ||
            binding.currentRun.length === 0 ||
            binding.harnessKind !== input.harnessKind ||
            binding.sessionRef !== reservation.requestedSession ||
            reservation.sourceReportRunId === null
          ) {
            throw new Error('G1: requested session changed after participant reservation.');
          }
          const proof = readThreadResumeProofByRunId(
            db,
            reservation.workspaceId,
            thread.id,
            reservation.sourceReportRunId
          );
          if (
            proof.harnessKind !== binding.harnessKind ||
            proof.sessionRef !== binding.sessionRef
          ) {
            throw new Error('G1: requested session changed after participant reservation.');
          }
          if (
            reservation.kind === 'bind' &&
            (proof.participantId !== input.sandboxParticipantId ||
              proof.incarnationId !== reservation.incarnationId ||
              proof.harnessInstanceId !== reservation.harnessInstanceId ||
              proof.bindingId !== reservation.bindingId ||
              proof.launchId !== input.launch?.launchId)
          ) {
            throw new Error('G1: participant BIND does not match the proved Thread session.');
          }
        }
      } else if (binding) {
        // G1: revalidate selected harness_kind / session_ref against current thread_binding & delayed prior-run reports.
        if (binding.harnessKind !== input.harnessKind) {
          throw new Error('G1: current thread binding conflicts with selected harnessKind.');
        }
        if (binding.sessionRef !== input.sessionRef) {
          throw new Error('G1: current thread binding conflicts with selected sessionRef.');
        }
      }
      // G2: enforce unique resident harness claim per Thread/session across a reservation batch.
      const competing = drizzle(db).get(sql`SELECT id FROM control_turns
        WHERE thread_id = ${input.threadId} AND id <> ${input.turnId}
          AND status IN ('Queued','Running','Waiting','Cancelling') LIMIT 1`);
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
      // A resumed context inherits the exact reporting Turn, even if its process was retired.
      if (
        input.sandboxAdmission &&
        input.sessionRef !== null &&
        input.sandboxAdmission.sourceReportRunId !== null &&
        turnRecord.externallyInfluenced === false
      ) {
        const report = readThreadResumeProofByRunId(
          db,
          input.sandboxAdmission.workspaceId,
          thread.id,
          input.sandboxAdmission.sourceReportRunId
        );
        const source =
          report &&
          drizzle(db).get<{
            clear: number;
          }>(sql`SELECT json_type(record_json,'$.externallyInfluenced')='false' AS clear
         FROM control_turns WHERE id=${report.turnId} AND thread_id=${thread.id}`);
        if (source?.clear !== 1) turnRecord.externallyInfluenced = true;
      }
      turnRecord.startedAt = turnRecord.startedAt ?? input.timestamp;
      if (input.sandboxAdmission || runOccurrenceId !== turn.id)
        turnRecord.runOccurrenceId = runOccurrenceId;
      const turnUpdated = drizzle(db)
        .update(controlTurns)
        .set({
          status: 'Running',
          revision: nextTurnRevision,
          recordJson: turnRowJson(turnRecord),
        })
        .where(
          and(
            eq(controlTurns.id, turn.id),
            eq(controlTurns.threadId, thread.id),
            eq(controlTurns.status, 'Queued'),
            eq(controlTurns.revision, turn.revision)
          )
        )
        .run();
      if (turnUpdated.changes !== 1) {
        throw new Error('Turn T1 admission changed concurrently.');
      }
      const nextThreadRevision = input.skipThreadRevisionBump
        ? thread.revision
        : thread.revision + 1;
      if (!input.skipThreadRevisionBump) {
        const nextBinding: ThreadBindingFact =
          input.sessionRef === null && (input.sandboxAdmission || !binding?.sessionRef)
            ? {
                harnessKind: input.harnessKind,
                sessionRef: null,
                currentRun: runOccurrenceId,
              }
            : {
                harnessKind: input.harnessKind,
                sessionRef: input.sessionRef ?? binding?.sessionRef ?? null,
                currentRun: runOccurrenceId,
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
              launch: input.launch,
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
  const run = readOriginalTurnRun(
    sqlite,
    reservation.workspaceId,
    reservation.threadId,
    reservation.turnId,
    reservation.attemptId
  );
  if (!isDeepStrictEqual(run.reservation, reservation) || run.participantId !== input.participantId)
    throw new Error('Turn session report has no exact original T1.');
  const intent = {
    ...run.launch,
    dbGeneration: reservation.dbGeneration,
    incarnationId: reservation.incarnationId,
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
      ) {
        updateThreadBindingConditionallyInTransaction(db, {
          threadId: thread.id,
          expectedThreadRevision: thread.revision,
          expectedCurrentRun: reservation.attemptId,
          expectedHarnessKind: reservation.harnessKind,
          nextSessionRef: input.sessionRef,
          timestamp: input.timestamp,
        });
      }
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
      if (
        binding.sessionRef === input.nextSessionRef &&
        binding.priorRunReport?.runId === input.expectedCurrentRun
      ) {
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
    readonly outcome: 'completed' | 'declined' | 'failed';
    readonly failureDisposition?: 'not_sent' | 'unknown' | 'error';
    readonly contentDigest: string;
    readonly timestamp: string;
  },
  appendRevision: () => void
): 'settled' | 'late_evidence' | 'replayed' {
  const nextState = retainedItemState[input.outcome];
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
        turn !== undefined && ['Completed', 'Failed', 'Cancelled'].includes(turn.status);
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
      if (nextState === 'Complete') {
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
    (db, { mode }) => {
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
      appendRevision();
      return 'settled' as const;
    },
    (_ev, result) =>
      result === 'settled'
        ? {
            originalKey: `item-settle:${input.turnId}:${input.itemId}`,
            ownerModule: 'History' as const,
            objectName: 'Item',
            edgeId: nextState === 'Complete' ? 'I1' : 'I2',
            requestId: input.callId ?? input.itemId,
            committedState: nextState,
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
    selectWorkTurnEdge,
    isOpenWorkItemStatus,
    bootstrapAgents: commitWorkspaceAgentBootstrap,
    drainWorkspaceAgents,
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
