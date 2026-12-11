import {
  LIFECYCLE_EDGE_CONTRACTS,
  verifyLifecycleGate,
  verifyObjectFactGate,
} from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  commitInSingleFileTransaction,
  readDurableOriginalCommitByKey,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';
import { commitWorkspaceAgentBootstrap } from './workspace-agent-bootstrap.js';
import { retainedTurnAgent, writeAgentScopes } from './workspace-agent-native.js';
import { startRetainedChatAgent } from './workspace-agent-transitions.js';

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

export type WorkTurnLifecycleEdgeId =
  | 'T2'
  | 'T3'
  | 'T4'
  | 'T5'
  | 'T6'
  | 'T7'
  | 'T9'
  | 'T10'
  | 'T11'
  | 'T12'
  | 'T13';

function frozenTurnEdge(edgeId: string) {
  return LIFECYCLE_EDGE_CONTRACTS.find((edge) => edge.object === 'Turn' && edge.id === edgeId);
}

function readTurnFrozenState(status: string, record: Record<string, unknown>): string {
  if (typeof record.lifecycleState === 'string') return record.lifecycleState;
  switch (status) {
    case 'running':
      return 'Running';
    case 'pending':
      return 'Queued';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
    case 'interrupted':
      return 'Cancelled';
    default:
      return status;
  }
}

function selectWorkTurnEdge(from: string, to: string) {
  return LIFECYCLE_EDGE_CONTRACTS.find(
    (edge) => edge.object === 'Turn' && edge.from === from && edge.to === to
  );
}

function toTurnDbStatus(
  frozenState: string,
  publicStatus?: 'cancelled' | 'interrupted'
): 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' {
  switch (frozenState) {
    case 'Queued':
      return 'pending';
    case 'Running':
    case 'Waiting':
    case 'Cancelling':
      return 'running';
    case 'Completed':
      return 'completed';
    case 'Failed':
      return 'failed';
    case 'Cancelled':
      return publicStatus ?? 'cancelled';
    default:
      throw new Error(`Unsupported frozen Turn state ${frozenState}.`);
  }
}

function isTerminalTurnState(frozenState: string): boolean {
  return frozenState === 'Completed' || frozenState === 'Failed' || frozenState === 'Cancelled';
}

function parseRecordObject(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Retained work record JSON must be an object.');
  }
  return parsed as Record<string, unknown>;
}

function isOpenWorkItemStatus(status: unknown): boolean {
  return status === 'in_progress' || status === 'open' || status === 'streaming';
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
      if (agent && (agent.fact.state !== 'Active' || agent.fact.active_turn_id !== turn.id))
        throw new Error('Turn T1 requires the Agent slot already owned by this Queued Turn.');
      // G1: revalidate selected harness_kind / session_ref against current thread_binding & delayed prior-run reports.
      if (binding) {
        if (binding.harnessKind !== input.harnessKind) {
          throw new Error('G1: current thread binding conflicts with selected harnessKind.');
        }
        if (
          binding.sessionRef !== null &&
          input.sessionRef !== null &&
          binding.sessionRef !== input.sessionRef
        ) {
          throw new Error('G1: current thread binding conflicts with selected sessionRef.');
        }
      }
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
      return { kind: 'proceed', evidence: { thread, turn, threadRecord, binding } };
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
    (db, { thread, turn, threadRecord, binding }) => {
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
          currentRun: turn.id,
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
    ({ thread, turn }, result) => ({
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
        sessionRef: input.sessionRef,
        participantClaimRef: input.participantClaimRef ?? null,
        expectedThreadRevision: input.expectedThreadRevision,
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
 * Single-owner History Turn lifecycle transition executor (r11, r13, T2-T7, T9-T13; T8 forbidden).
 * Uses ONLY the frozen LIFECYCLE_EDGE_CONTRACTS table from @openkit/protocol (no local edge map).
 * - G1: preserves Thread.threadBinding.currentRun on terminal transitions so late prior-run reports match.
 * - G3: T13 reads control_product_entries inside the transaction to verify no Open Item remains unsettled.
 */
export function transitionTurnLifecycleInTransaction(
  sqlite: Database.Database,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly edgeId: WorkTurnLifecycleEdgeId;
    readonly expectedTurnRevision: number;
    readonly liveAuthority: boolean;
    readonly publicStatus?: 'cancelled' | 'interrupted';
    readonly agentSessionId?: string | null;
    readonly recordOverride?: Record<string, unknown>;
    readonly terminalReason?: string;
    readonly timestamp: string;
  }
): { readonly turnRevision: number; readonly status: string } {
  const edge = frozenTurnEdge(input.edgeId);
  if (!edge || edge.id === 'T1') {
    throw new Error(
      `Illegal Turn transition edge ${String(input.edgeId)} (T8 is removed in v3.1).`
    );
  }
  const originalKey = `turn-edge:${input.turnId}:${edge.id}:${input.expectedTurnRevision}`;
  const toDb = toTurnDbStatus(edge.to, input.publicStatus);
  const terminal = isTerminalTurnState(edge.to);
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const original = readDurableOriginalCommitByKey(db, originalKey);
      if (original) {
        const intent = parseRecordObject(original.intentJson);
        if (
          original.edgeId !== edge.id ||
          intent.threadId !== input.threadId ||
          intent.status !== toDb ||
          intent.terminalReason !== (input.terminalReason || undefined) ||
          typeof intent.turnRevision !== 'number'
        )
          throw new Error(`Turn ${edge.id} transition disagrees with the retained original.`);
        return { kind: 'idempotent', value: { turnRevision: intent.turnRevision, status: toDb } };
      }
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
      const turnRecord = parseRecordObject(turn.recordJson);
      const currentFrozen = readTurnFrozenState(turn.status, turnRecord);
      if (turn.revision !== input.expectedTurnRevision || currentFrozen !== edge.from) {
        throw new Error(
          `Turn ${input.edgeId} precondition mismatch: expected ${edge.from}@${input.expectedTurnRevision}, got ${currentFrozen}@${turn.revision}.`
        );
      }
      // G3: read Item state after any I1/I2 settlements in the deciding transaction.
      if (edge.id === 'T13') {
        const items = db
          .prepare(
            `SELECT read_metadata_json AS readMetadataJson
             FROM control_product_entries
             WHERE kind = 'item' AND turn_id = ? AND is_current = 1`
          )
          .all(turn.id) as Array<{ readonly readMetadataJson: string | null }>;
        const hasOpenItem = items.some((row) => {
          if (!row.readMetadataJson) return false;
          const meta = parseRecordObject(row.readMetadataJson);
          return isOpenWorkItemStatus(meta.status);
        });
        if (hasOpenItem) {
          throw new Error(
            'G3: Turn T13 requires every Open Item to settle (I1/I2) before Cancelled.'
          );
        }
      }
      return { kind: 'proceed', evidence: { turn, turnRecord } };
    },
    ({ turn }) => {
      verifyLifecycleGate({
        ownerModule: 'History',
        object: 'Turn',
        edgeId: edge.id,
        originalKey,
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
    (db, { turn, turnRecord }) => {
      const nextRevision = turn.revision + 1;
      const nextRecord = input.recordOverride ? { ...input.recordOverride } : { ...turnRecord };
      if (turnRecord.agentScope === undefined) delete nextRecord.agentScope;
      else nextRecord.agentScope = turnRecord.agentScope;
      nextRecord.status = toDb;
      nextRecord.lifecycleState = edge.to;
      if (terminal) {
        nextRecord.completedAt = nextRecord.completedAt ?? input.timestamp;
        if (input.terminalReason) {
          nextRecord.terminalReason = input.terminalReason;
        }
      }
      const changed = db
        .prepare(
          `UPDATE control_turns
           SET status = ?,
               agent_session_id = CASE WHEN ? = 1 THEN ? ELSE agent_session_id END,
               revision = ?, record_json = ?
           WHERE id = ? AND thread_id = ? AND status = ? AND revision = ?`
        )
        .run(
          toDb,
          input.agentSessionId !== undefined ? 1 : 0,
          input.agentSessionId ?? null,
          nextRevision,
          JSON.stringify(nextRecord),
          turn.id,
          turn.threadId,
          turn.status,
          turn.revision
        );
      if (changed.changes !== 1) {
        throw new Error('Turn row changed concurrently during transition.');
      }
      if (terminal) {
        const agent = retainedTurnAgent(db, turnRecord);
        if (agent?.fact.active_turn_id === turn.id)
          writeAgentScopes(db, agent.scopeThreadId, agent.workspaceId, {
            ...agent.scopes,
            [agent.scopeKey]: {
              ...agent.fact,
              active_turn_id: null,
              revision: agent.fact.revision + 1,
            },
          });
      }
      // G1: preserve threadBinding.currentRun on terminal transitions so delayed prior-run reports match.
      return { turnRevision: nextRevision, status: toDb };
    },
    ({ turn }, result) => ({
      originalKey,
      ownerModule: 'History' as const,
      objectName: 'Turn',
      edgeId: edge.id,
      requestId: turn.id,
      committedState: edge.to,
      intent: {
        threadId: turn.threadId,
        turnId: turn.id,
        edgeId: edge.id,
        status: result.status,
        turnRevision: result.turnRevision,
        ...(input.terminalReason ? { terminalReason: input.terminalReason } : {}),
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
    startAgent: startRetainedChatAgent,
    admitTurn: (...args: Parameters<typeof admitTurnWithThreadBindingInTransaction>) =>
      admitTurnWithThreadBindingInTransaction(...args),
    transitionTurn: (...args: Parameters<typeof transitionTurnLifecycleInTransaction>) =>
      transitionTurnLifecycleInTransaction(...args),
    settleItem: (...args: Parameters<typeof settleWorkItemInTransaction>) =>
      settleWorkItemInTransaction(...args),
  };
}

export type WorkLifecycleOwner = ReturnType<typeof createWorkLifecycleOwner>;
