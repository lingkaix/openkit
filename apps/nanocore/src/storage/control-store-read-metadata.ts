import { type Item, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { type CoreDb, openAdmittedWorkspaceReadDb, type WorkspaceDb } from './db.js';
import { StoredServerEventV1Schema } from './retained-server-work-v1.js';
import { StoredEventV1Schema } from './retained-work-events-v1.js';
import { StoredItemV1Schema } from './retained-work-items-v1.js';

/** Runs a deferred read transaction over a single SQLite connection. */
export function runDeferredSqliteRead<Value>(sqlite: Database.Database, read: () => Value): Value {
  return sqlite.transaction(read).deferred();
}

/** Opens an admitted Workspace read handle for terminal release evidence verification. */
export function openWorkspaceReleaseReadDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  return openAdmittedWorkspaceReadDb(dataRoot, workspaceId);
}

/** Lists up to 2 execution IDs matching `workId` inside a Workspace DB. */
export function listWorkspaceExecutionIdsByWorkId(
  db: WorkspaceDb,
  workId: string
): readonly { readonly id: string }[] {
  return drizzle(db.sqlite).all<{ readonly id: string }>(
    sql`SELECT id FROM control_executions WHERE work_id=${workId} LIMIT 2`
  );
}

/** Reads the single Sandbox runtime resident matching integration + sandbox binding refs. */
export function readSandboxResidentByBindingRefs(
  sqlite: Database.Database,
  integrationBindingRef: string,
  sandboxBindingRef: string
): { readonly targetId: string; readonly epoch: string; readonly bindingRef: string } | undefined {
  return drizzle(sqlite).get<{
    readonly targetId: string;
    readonly epoch: string;
    readonly bindingRef: string;
  }>(sql`
    SELECT runtime_target_id AS targetId, origin_physical_epoch AS epoch,
           sandbox_binding_ref AS bindingRef
    FROM sandbox_runtime_records
    WHERE sandbox_integration_binding_ref=${integrationBindingRef}
      AND sandbox_binding_ref=${sandboxBindingRef}
  `);
}

/** Returns whether an execution step exists in Core `control_execution_steps`. */
export function hasCoreExecutionStep(db: CoreDb, executionId: string, stepId: string): boolean {
  return (
    drizzle(db.sqlite).get(
      sql`SELECT 1 FROM control_execution_steps WHERE execution_id = ${executionId} AND step_id = ${stepId}`
    ) !== undefined
  );
}

function readEvent(value: unknown) {
  return readRetainedV1(value, () =>
    value && typeof value === 'object' && 'workspaceId' in value
      ? StoredEventV1Schema.parse(value)
      : StoredServerEventV1Schema.parse(value)
  );
}

/** A recorded failure is an explicit status, nonzero exit, or tool error; absence is never a failure. */
export function isRecordedItemFailure(item: Item): boolean {
  return (
    item.status === 'failed' ||
    (item.type === 'command-execution' && item.exitCode !== null && item.exitCode !== 0) ||
    (item.type === 'tool-call' && Boolean(item.error))
  );
}

/** Derived seek facts only; every selected body still uses its original verified descriptor. */
export function prepareControlReadMetadata(kind: 'item' | 'event', value: unknown): string {
  if (
    value &&
    typeof value === 'object' &&
    'requiredFeatures' in value &&
    (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0)
  )
    throw new TypeError('Unsupported retained product read features.');
  if (kind === 'event') {
    const event = readEvent(value);
    return JSON.stringify({ timestamp: event.timestamp });
  }
  const item = readRetainedV1(value, StoredItemV1Schema.parse);
  return JSON.stringify({
    status: item.status,
    failed: isRecordedItemFailure(item),
    createdAt: item.createdAt,
    completedAt: item.completedAt,
    ...(item.type === 'user-message' && item.steerDisposition
      ? { steerDisposition: item.steerDisposition }
      : {}),
    requestId:
      'approvalRequestId' in item
        ? item.approvalRequestId
        : 'userInputRequestId' in item
          ? item.userInputRequestId
          : null,
  });
}
