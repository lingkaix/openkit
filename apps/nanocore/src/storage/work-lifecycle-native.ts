import { verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  commitInSingleFileTransaction,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';

export interface ThreadBindingFact {
  readonly harnessKind: string;
  readonly sessionRef: string | null;
  readonly currentRun: string | null;
  readonly priorRunReport?: {
    readonly runId: string;
    readonly harnessKind: string;
    readonly sessionRef: string | null;
    readonly reportedAt: string;
  } | null;
}

const TURN_EDGE_MAP = {
  T2: { from: 'Queued', fromDb: 'pending', to: 'Failed', toDb: 'failed', terminal: true },
  T3: { from: 'Queued', fromDb: 'pending', to: 'Cancelled', toDb: 'cancelled', terminal: true },
  T4: { from: 'Running', fromDb: 'running', to: 'WaitingGate', toDb: 'waiting-gate', terminal: false },
  T5: { from: 'WaitingGate', fromDb: 'waiting-gate', to: 'Running', toDb: 'running', terminal: false },
  T6: { from: 'WaitingGate', fromDb: 'waiting-gate', to: 'Cancelling', toDb: 'cancelling', terminal: false },
  T7: { from: 'WaitingGate', fromDb: 'waiting-gate', to: 'Failed', toDb: 'failed', terminal: true },
  T9: { from: 'Running', fromDb: 'running', to: 'Completed', toDb: 'completed', terminal: true },
  T10: { from: 'Running', fromDb: 'running', to: 'Failed', toDb: 'failed', terminal: true },
  T11: { from: 'Running', fromDb: 'running', to: 'Interrupted', toDb: 'interrupted', terminal: true },
  T12: { from: 'Running', fromDb: 'running', to: 'Cancelling', toDb: 'cancelling', terminal: false },
  T13: { from: 'Cancelling', fromDb: 'cancelling', to: 'Cancelled', toDb: 'cancelled', terminal: true },
} as const;

export type WorkTurnLifecycleEdgeId = keyof typeof TURN_EDGE_MAP;

function parseRecordObject(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Retained work record JSON must be an object.');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Admits a Queued Turn -> Running (T1) together with Thread.thread_binding in one Workspace transaction (r11).
 * - G1: revalidates selected harnessKind/sessionRef against delayed prior-run reports before commit.
 * - G2: enforces unique resident harness claim per Thread/session across a reservation batch.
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
    readonly liveAuthority: boolean;
    readonly timestamp: string;
  }
): { readonly threadRevision: number; readonly turnRevision: number } {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const thread = db
        .prepare(
          `SELECT id, revision, record_json AS recordJson FROM control_threads WHERE id = ?`
        )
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
      if (thread.revision !== input.expectedThreadRevision || turn.revision !== input.expectedTurnRevision) {
        throw new Error('Turn T1 admission revision conflict.');
      }
      const threadRecord = parseRecordObject(thread.recordJson);
      const binding = (threadRecord.threadBinding ?? null) as ThreadBindingFact | null;
      if (turn.status === 'running' && binding?.currentRun === input.turnId) {
        return {
          kind: 'idempotent',
          value: { threadRevision: thread.revision, turnRevision: turn.revision },
        };
      }
      if (turn.status !== 'pending') {
        throw new Error(`Turn T1 requires Queued (pending) state; observed ${turn.status}.`);
      }
      // G1: revalidate selected harness_kind / session_ref against delayed prior-run reports.
      if (binding?.priorRunReport) {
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
      if (binding?.currentRun && binding.currentRun !== input.turnId) {
        throw new Error('G2: Thread already holds an active resident harness claim.');
      }
      const competing = db
        .prepare(
          `SELECT id FROM control_turns
           WHERE thread_id = ? AND id <> ? AND status IN ('running', 'waiting-gate', 'cancelling')
           LIMIT 1`
        )
        .get(input.threadId, input.turnId) as { readonly id: string } | undefined;
      if (competing) {
        throw new Error('G2: competing active Turn exists on Thread.');
      }
      return { kind: 'proceed', evidence: { thread, turn, threadRecord, binding } };
    },
    ({ thread, turn }) => {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Turn',
        edgeId: 'T1',
        originalKey: turn.id,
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
    (db, { thread, turn, threadRecord, binding }) => {
      const nextTurnRevision = turn.revision + 1;
      const turnRecord = parseRecordObject(turn.recordJson);
      turnRecord.status = 'running';
      turnRecord.startedAt = turnRecord.startedAt ?? input.timestamp;
      const turnUpdated = db
        .prepare(
          `UPDATE control_turns
           SET status = 'running', revision = ?, record_json = ?
           WHERE id = ? AND thread_id = ? AND status = 'pending' AND revision = ?`
        )
        .run(nextTurnRevision, JSON.stringify(turnRecord), turn.id, thread.id, turn.revision);
      if (turnUpdated.changes !== 1) {
        throw new Error('Turn T1 admission changed concurrently.');
      }
      const nextThreadRevision = thread.revision + 1;
      const nextBinding: ThreadBindingFact = {
        harnessKind: input.harnessKind,
        sessionRef: input.sessionRef ?? binding?.sessionRef ?? null,
        currentRun: turn.id,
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
      return { threadRevision: nextThreadRevision, turnRevision: nextTurnRevision };
    },
    ({ thread, turn }, result) => ({
      originalKey: `turn-admit:${turn.id}`,
      ownerModule: 'History' as const,
      objectName: 'Turn',
      edgeId: 'T1',
      requestId: turn.id,
      committedState: 'Running',
      intent: {
        threadId: thread.id,
        turnId: turn.id,
        harnessKind: input.harnessKind,
        sessionRef: input.sessionRef,
        threadRevision: result.threadRevision,
        turnRevision: result.turnRevision,
      },
      committedAt: input.timestamp,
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
        throw new Error('Thread binding conditional update rejected: current_run or harness_kind mismatch.');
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
        .prepare(`UPDATE control_threads SET revision = ?, record_json = ? WHERE id = ? AND revision = ?`)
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
 * Single-owner History Turn lifecycle transition executor (r11, r13, T2-T7, T9-T13; T8 forbidden).
 * - G3: T13 (Cancelling -> Cancelled) commits directly on settled P4 I1 without requiring a Host.
 */
export function transitionTurnLifecycleInTransaction(
  sqlite: Database.Database,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly edgeId: WorkTurnLifecycleEdgeId;
    readonly expectedTurnRevision: number;
    readonly liveAuthority: boolean;
    /** Required true for T13 (G3: settled P4 I1 permits direct cancel without Host). */
    readonly p4Settled?: boolean;
    readonly terminalReason?: string;
    readonly timestamp: string;
  }
): { readonly turnRevision: number; readonly status: string } {
  const edge = TURN_EDGE_MAP[input.edgeId];
  if (!edge) {
    throw new Error(`Illegal Turn transition edge ${String(input.edgeId)} (T8 is removed in v3.1).`);
  }
  if (input.edgeId === 'T13' && input.p4Settled !== true) {
    throw new Error('G3: Turn T13 (Cancelling -> Cancelled) requires settled P4 I1.');
  }
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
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
      if (!turn) throw new Error('Turn lifecycle transition requires an existing Turn row.');
      if (turn.status === edge.toDb) {
        return { kind: 'idempotent', value: { turnRevision: turn.revision, status: turn.status } };
      }
      if (turn.revision !== input.expectedTurnRevision || turn.status !== edge.fromDb) {
        throw new Error(
          `Turn ${input.edgeId} precondition mismatch: expected ${edge.fromDb}@${input.expectedTurnRevision}, got ${turn.status}@${turn.revision}.`
        );
      }
      return { kind: 'proceed', evidence: turn };
    },
    (turn) => {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Turn',
        edgeId: input.edgeId,
        originalKey: turn.id,
        currentState: edge.from,
        nextState: edge.to,
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedTurnRevision,
          actual: turn.revision,
        },
        liveAuthority: input.liveAuthority,
      });
    },
    (db, turn) => {
      const nextRevision = turn.revision + 1;
      const turnRecord = parseRecordObject(turn.recordJson);
      turnRecord.status = edge.toDb;
      if (edge.terminal) {
        turnRecord.completedAt = turnRecord.completedAt ?? input.timestamp;
        if (input.terminalReason) {
          turnRecord.terminalReason = input.terminalReason;
        }
      }
      const changed = db
        .prepare(
          `UPDATE control_turns
           SET status = ?, revision = ?, record_json = ?
           WHERE id = ? AND thread_id = ? AND status = ? AND revision = ?`
        )
        .run(
          edge.toDb,
          nextRevision,
          JSON.stringify(turnRecord),
          turn.id,
          turn.threadId,
          edge.fromDb,
          turn.revision
        );
      if (changed.changes !== 1) {
        throw new Error('Turn row changed concurrently during transition.');
      }
      if (edge.terminal) {
        const thread = db
          .prepare(`SELECT revision, record_json AS recordJson FROM control_threads WHERE id = ?`)
          .get(turn.threadId) as
          | { readonly revision: number; readonly recordJson: string }
          | undefined;
        if (thread) {
          const threadRecord = parseRecordObject(thread.recordJson);
          const binding = (threadRecord.threadBinding ?? null) as ThreadBindingFact | null;
          if (binding && binding.currentRun === turn.id) {
            threadRecord.threadBinding = { ...binding, currentRun: null };
            db.prepare(
              `UPDATE control_threads SET revision = revision + 1, record_json = ? WHERE id = ? AND revision = ?`
            ).run(JSON.stringify(threadRecord), turn.threadId, thread.revision);
          }
        }
      }
      return { turnRevision: nextRevision, status: edge.toDb };
    },
    (turn, result) => ({
      originalKey: `turn-edge:${turn.id}:${input.edgeId}`,
      ownerModule: 'History' as const,
      objectName: 'Turn',
      edgeId: input.edgeId,
      requestId: turn.id,
      committedState: edge.to,
      intent: {
        threadId: turn.threadId,
        turnId: turn.id,
        edgeId: input.edgeId,
        status: result.status,
        turnRevision: result.turnRevision,
        ...(input.terminalReason ? { terminalReason: input.terminalReason } : {}),
      },
      committedAt: input.timestamp,
    })
  );
}

/**
 * Single-owner History Item settlement (r12, I1/I2) + post-seal late_evidence indexing by call_id.
 * Never reopens a sealed Item or sealed Turn; post-seal replies record late_evidence only.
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
  }
): 'settled' | 'late_evidence' | 'replayed' {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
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
        ? ((parseRecordObject(entry.readMetadataJson).status as string | undefined) ?? 'streaming')
        : 'streaming';
      const turnSealed =
        turn !== undefined &&
        ['completed', 'failed', 'interrupted', 'cancelled'].includes(turn.status);
      const itemSealed = currentStatus === 'completed' || currentStatus === 'failed';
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
        throw new Error('Item I1/I2 settlement requires an existing Streaming Item entry.');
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
          versionEvidence: { kind: 'revision', expected: entry?.revision ?? 1, actual: entry?.revision ?? 1 },
          liveAuthority: true,
        });
        return;
      }
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Item',
        edgeId: input.outcome === 'completed' ? 'I1' : 'I2',
        originalKey: `${input.turnId}:${input.itemId}`,
        currentState: 'Streaming',
        nextState: input.outcome === 'completed' ? 'Completed' : 'Failed',
        versionEvidence: {
          kind: 'revision',
          expected: entry!.revision,
          actual: entry!.revision,
        },
        liveAuthority: true,
      });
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
      const meta = entry!.readMetadataJson ? parseRecordObject(entry!.readMetadataJson) : {};
      meta.status = input.outcome;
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
            committedState: input.outcome === 'completed' ? 'Completed' : 'Failed',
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
