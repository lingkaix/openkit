import type Database from 'better-sqlite3';
import { expect } from 'vitest';

// Model a different retained fact without editing a live step through its one-shot UPDATE.
// Each database is private to one test. Keep SQLite constraints and triggers enabled.
export function substituteFact(
  db: Database.Database,
  table: 'control_executions' | 'control_execution_steps',
  field: string,
  substitute: (value: string) => string
) {
  const rows = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  const original = row[field];
  expect(typeof original).toBe('string');
  const replacement = substitute(original as string);
  expect(replacement).not.toBe(original);
  const columns = Object.keys(row);
  const write = (value: string) => {
    const changed = { ...row, [field]: value };
    const result = db
      .prepare(
        `INSERT OR REPLACE INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
      )
      .run(...columns.map((c) => changed[c]));
    expect(result.changes).toBe(1);
    expect(db.prepare(`SELECT * FROM ${table}`).get()).toEqual(changed);
  };
  write(replacement);
  return () => write(original as string);
}

// B-5: perturb only the committed projection, between apply-sync and Native delivery.
// The live Core step, the delivery input and the pending object remain unchanged.
export function changeExecutionBinding(
  db: Database.Database,
  id: string,
  change: (original: { executionId: string; stepId: string } | undefined) => object | undefined
) {
  const raw = db
    .prepare(
      "SELECT projection_json FROM host_native_handoff_outbox WHERE object_id=? AND state='pending'"
    )
    .pluck()
    .get(id);
  expect(typeof raw).toBe('string');
  const projection = JSON.parse(raw as string);
  const ref = change(projection.originalExecutionRef);
  expect(ref).not.toEqual(projection.originalExecutionRef);
  const replacement = JSON.stringify({ ...projection, originalExecutionRef: ref });
  expect(
    db
      .prepare(
        "UPDATE host_native_handoff_outbox SET projection_json=? WHERE object_id=? AND state='pending'"
      )
      .run(replacement, id).changes
  ).toBe(1);
}
