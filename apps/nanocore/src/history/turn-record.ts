import { isDeepStrictEqual } from 'node:util';
import { readRetainedV1, type Turn } from '@openkit/protocol';
import type { ContentOwner } from '../storage/content-body.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import {
  projectTurnStatus,
  StoredTurnRowV1Schema,
  type TurnState,
  TurnStateSchema,
} from './retained-work-metadata-v1.js';

/** Turn without its Items. */
export type TurnMetadata = Omit<Turn, 'items'>;

/** One Turn row. `state` is the lifecycle state; `turn.status` is its public projection. */
export interface TurnRow {
  readonly revision: number;
  readonly state: TurnState;
  readonly admissionOrder: number;
  readonly turn: TurnMetadata;
  readonly stored: ReturnType<typeof StoredTurnRowV1Schema.parse>;
  readonly record: Readonly<Record<string, unknown>>;
}

/** Columns of one stored `control_turns` row. */
export interface StoredTurnColumns {
  readonly id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly schema_version: number;
  readonly revision: number;
  readonly record_json: string;
  readonly admission_order: number;
}

/** Reports a stored record that contradicts its row, its owner or its format. */
export function historyIntegrityError(check: string): StorageOperationRefusalError {
  return new StorageOperationRefusalError('recovery_required', {
    owner: 'History',
    check,
    stage: 'read',
  });
}

function checked<T>(check: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'History', check, stage: 'read' },
      { cause: error }
    );
  }
}

/** Reads one Turn and takes its owner from the record. A damaged record is `recovery_required`. */
export function decodeStoredTurnRow(row: StoredTurnColumns): TurnRow {
  const owner = checked('turn-record', () => {
    const record = JSON.parse(row.record_json) as Record<string, unknown>;
    return readRetainedV1(record, (value) => StoredTurnRowV1Schema.parse(value)).owner;
  });
  return decodeTurnRow(owner, row);
}

/** What names a Turn whose record is damaged. */
export interface DamagedTurn {
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * Reads each Turn of a list on its own, so that a damaged record holds its own Thread and no other
 * work. The caller names the damaged ones to the operator.
 */
export function readEachTurn<Row extends StoredTurnColumns, T>(
  rows: readonly Row[],
  read: (row: Row) => T
): { readonly turns: T[]; readonly damaged: DamagedTurn[] } {
  const turns: T[] = [];
  const damaged: DamagedTurn[] = [];
  for (const row of rows) {
    try {
      turns.push(read(row));
    } catch (error) {
      if (!(error instanceof StorageOperationRefusalError) || error.code !== 'recovery_required')
        throw error;
      damaged.push({ threadId: row.thread_id, turnId: row.id });
    }
  }
  return { turns, damaged };
}

/** Decides whether one stored Turn record is damaged. Every Turn read uses this decision. */
export function decodeTurnRow(owner: ContentOwner, row: StoredTurnColumns): TurnRow {
  return checked('turn-record', () => {
    const record = JSON.parse(row.record_json) as Record<string, unknown>;
    const stored = readRetainedV1(record, (value) => StoredTurnRowV1Schema.parse(value));
    const state = TurnStateSchema.parse(row.status);
    if (
      row.schema_version !== 1 ||
      stored.id !== row.id ||
      stored.threadId !== row.thread_id ||
      !isDeepStrictEqual(stored.owner, owner)
    ) {
      throw historyIntegrityError('turn-identity');
    }
    const frontier = stored.knowledgeMaintenance?.learnedThroughAdmissionOrder;
    if (frontier !== undefined && frontier >= row.admission_order) {
      throw historyIntegrityError('turn-knowledge-maintenance-frontier');
    }
    const {
      schemaVersion: _version,
      items: _items,
      status: _status,
      lifecycleState: _state,
      launchId: _launch,
      agentScope: _scope,
      fileInputsTurn: _files,
      knowledgeTraces: _traces,
      knowledgeMaintenance: _knowledgeMaintenance,
      runOccurrenceId: _run,
      cancel_reason: _cancel,
      abort_deadline_at: _deadline,
      effectItemRef: _effect,
      captureCoverage: _coverage,
      requiredFeatures: _features,
      terminalReason,
      ...metadata
    } = stored;
    const turn = { ...metadata, status: projectTurnStatus(state, terminalReason) } as TurnMetadata;
    return {
      revision: row.revision,
      state,
      admissionOrder: row.admission_order,
      turn,
      stored,
      record,
    };
  });
}
