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
