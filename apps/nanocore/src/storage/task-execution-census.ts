import type Database from 'better-sqlite3';
import { inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { controlExecutions } from './schema/execution-journal.js';

/** Reads exact Workspace execution owners named by already-admitted Task Turns. */
export function readTaskWorkspaceExecutions(sqlite: Database.Database, turnIds: readonly string[]) {
  if (!turnIds.length) return [];
  return drizzle(sqlite)
    .select({
      id: controlExecutions.id,
      phase: controlExecutions.phase,
      exclusionRefsJson: controlExecutions.exclusionRefsJson,
    })
    .from(controlExecutions)
    .where(inArray(controlExecutions.workId, [...turnIds]))
    .all();
}
