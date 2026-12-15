import { isMainThread } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import {
  getNanoHostRuntimeTarget,
  requireStoredNanoHostPhysicalEpoch,
} from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  readNanoHostCreatorForSession,
} from '../runtime/worker-backend-session-records.js';
import type { NanoHostCoreReads, StorageResult } from './core-write-ports.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';

const bindingRef = z.string().min(1);
const pageLimit = z.number().int().min(1).max(128);
const resident = z.object({
  binding: bindingRef,
  origin: z.string().transform(requireStoredNanoHostPhysicalEpoch),
  target: z.string().min(1),
  drain: z.enum(['accepting', 'draining']),
  refusalDrained: z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1),
});

/** Worker-local projection over the current verified Native transaction. */
export function createNanoHostCoreReads(sqlite: Database.Database): NanoHostCoreReads {
  if (isMainThread) throw new Error('Native journal reads require a storage worker.');
  function read<Value>(select: () => Value): StorageResult<'nanohost', Value> {
    try {
      return { state: 'ready', value: select() };
    } catch {
      return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
    }
  }
  return {
    readTarget: (targetId) => read(() => getNanoHostRuntimeTarget({ sqlite }, targetId)),
    readBackendSession: (key) =>
      read(() =>
        'attemptId' in key
          ? getWorkerBackendSession({ sqlite }, key.attemptId)
          : getWorkerBackendSessionByPackage({ sqlite }, key.packageSnapshotId)
      ),
    readCreator: (session) => read(() => readNanoHostCreatorForSession({ sqlite }, session)),
    readOriginalStop: (requestId) =>
      read(() => readDurableOriginalCommitByKey(sqlite, `stop-complete:${requestId}`)),
    readResident: (binding) =>
      read(() => {
        const parsedBinding = bindingRef.parse(binding);
        const row = drizzle(sqlite).get(sql`
          SELECT sandbox_binding_ref AS binding, origin_physical_epoch AS origin,
             runtime_target_id AS target, drain_state AS drain,
             lifecycle_state='open' AND health_state='ready' AND cleanup_state='clean'
             AND drain_state='draining' AND NOT EXISTS (
               SELECT 1 FROM harness_instance_records h
               WHERE h.sandbox_runtime_id=s.sandbox_runtime_id AND
                 (h.drain_state <> 'draining' OR h.lifecycle_state <> 'failed')
             ) AS refusalDrained
           FROM sandbox_runtime_records s WHERE sandbox_binding_ref = ${parsedBinding}
        `);
        return row === undefined ? null : resident.parse(row);
      }),
    listDrainingResidents: (after, limit) =>
      read(() => {
        const size = pageLimit.parse(limit);
        const rows =
          after === null
            ? drizzle(sqlite).all<{ readonly sandbox_binding_ref: string }>(sql`
                SELECT sandbox_binding_ref
                FROM sandbox_runtime_records
                WHERE drain_state = 'draining' AND lifecycle_state <> 'stopped'
                ORDER BY sandbox_binding_ref
                LIMIT ${size + 1}
              `)
            : drizzle(sqlite).all<{ readonly sandbox_binding_ref: string }>(sql`
                SELECT sandbox_binding_ref
                FROM sandbox_runtime_records
                WHERE drain_state = 'draining'
                  AND lifecycle_state <> 'stopped'
                  AND sandbox_binding_ref > ${bindingRef.parse(after)}
                ORDER BY sandbox_binding_ref
                LIMIT ${size + 1}
              `);
        const bindings = rows.map((row) => bindingRef.parse(row.sandbox_binding_ref));
        return {
          bindings: bindings.slice(0, size),
          next: bindings.length > size ? bindings[size - 1]! : null,
        };
      }),
  };
}
