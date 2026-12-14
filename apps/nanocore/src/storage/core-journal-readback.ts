import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-ports.js';
import type { CoreDb } from './db.js';
import { readbackSandboxAllocationByOriginalKey } from './host-desired-obligations.js';

/**
 * W8 product readback for Core journal executions, steps, receipts, and Sandbox allocation keys.
 * Returns `committed`, `input-conflict`, `proved-not-committed` (only when `writerRealEndObserved`
 * is true on complete history), or `still-unknown`.
 */
export function readbackCoreJournalByOriginalKey(
  coreDb: Pick<CoreDb, 'sqlite'>,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly expectedDigest?: string | undefined;
    readonly frozenCommand?: unknown;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const reportDigest = options?.expectedDigest ?? options?.inputDigest ?? '';
  if (originalKey.kind === 'business-key' && originalKey.key.startsWith('sandbox-allocation:')) {
    return readbackSandboxAllocationByOriginalKey(coreDb as CoreDb, originalKey, {
      inputDigest: options?.inputDigest,
      expectedSpecDigest: options?.expectedDigest,
      frozenCommand: options?.frozenCommand,
      writerRealEndObserved: options?.writerRealEndObserved,
    });
  }

  const orm = drizzle(coreDb.sqlite);

  if (originalKey.kind === 'execution-step') {
    const colon = originalKey.key.indexOf(':');
    const hasScopedStep = colon > 0 && originalKey.scope.length > 0;
    const executionId = hasScopedStep ? originalKey.key.slice(0, colon) : originalKey.key;
    const stepId = hasScopedStep ? originalKey.key.slice(colon + 1) : null;
    const row =
      stepId !== null
        ? orm.get<{
            stepId: string | null;
            state: string | null;
            controlJson: string | null;
            revision: number;
          }>(sql`
            SELECT s.step_id AS stepId, s.state, s.control_json AS controlJson, e.revision
            FROM control_execution_steps s
            JOIN control_executions e ON e.id = s.execution_id
            WHERE s.execution_id = ${executionId} AND s.step_id = ${stepId}
          `)
        : orm.get<{
            stepId: string | null;
            state: string | null;
            controlJson: string | null;
            revision: number;
          }>(sql`
            SELECT s.step_id AS stepId, s.state, s.control_json AS controlJson, e.revision
            FROM control_executions e
            LEFT JOIN control_execution_steps s ON s.execution_id = e.id
            WHERE e.id = ${executionId}
            LIMIT 1
          `);
    if (row) {
      if (options?.expectedDigest !== undefined && row.controlJson) {
        const control = JSON.parse(row.controlJson) as { readonly fingerprint?: unknown };
        if (
          typeof control.fingerprint === 'string' &&
          control.fingerprint !== options.expectedDigest
        ) {
          return {
            kind: 'input-conflict',
            originalKey,
            expectedDigest: options.expectedDigest,
            observedDigest: control.fingerprint,
          };
        }
      }
      return {
        kind: 'committed',
        originalKey,
        inputDigest: reportDigest,
        historyComplete: true,
        revision: row.revision,
        receiptRef: row.stepId ? `${executionId}:${row.stepId}` : executionId,
        stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
      };
    }
    return options?.writerRealEndObserved === true
      ? {
          kind: 'proved-not-committed',
          originalKey,
          inputDigest: reportDigest,
          historyComplete: true,
        }
      : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
  }

  if (originalKey.kind === 'receipt' || originalKey.kind === 'business-key') {
    const row = orm.get<{
      id: string;
      revision: number;
      stepId: string | null;
      controlJson: string | null;
    }>(sql`
      SELECT e.id, e.revision, s.step_id AS stepId, s.control_json AS controlJson
      FROM control_executions e
      LEFT JOIN control_execution_steps s ON s.execution_id = e.id
      WHERE e.id = ${originalKey.key} OR e.work_id = ${originalKey.key}
      ORDER BY s.step_id ASC
      LIMIT 1
    `);
    if (row) {
      if (options?.expectedDigest !== undefined && row.controlJson) {
        const control = JSON.parse(row.controlJson) as {
          readonly fingerprint?: unknown;
          readonly outputRefs?: unknown;
        };
        const matchesFingerprint =
          typeof control.fingerprint === 'string' && control.fingerprint === options.expectedDigest;
        const matchesOutputRef =
          Array.isArray(control.outputRefs) && control.outputRefs.includes(options.expectedDigest);
        if (typeof control.fingerprint === 'string' && !matchesFingerprint && !matchesOutputRef) {
          return {
            kind: 'input-conflict',
            originalKey,
            expectedDigest: options.expectedDigest,
            observedDigest: control.fingerprint,
          };
        }
      }
      return {
        kind: 'committed',
        originalKey,
        inputDigest: reportDigest,
        historyComplete: true,
        revision: row.revision,
        receiptRef: row.stepId ? `${row.id}:${row.stepId}` : row.id,
        stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
      };
    }
    return options?.writerRealEndObserved === true
      ? {
          kind: 'proved-not-committed',
          originalKey,
          inputDigest: reportDigest,
          historyComplete: true,
        }
      : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
  }

  return {
    kind: 'still-unknown',
    originalKey,
    reason: 'incomplete-history',
  };
}
