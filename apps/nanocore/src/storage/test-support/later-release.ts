import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureRoot } from '../../test-support/core-process.js';

/**
 * Copies the shipped migrations and adds one to each named scope, as a later release does.
 *
 * @returns The directory for `startCore({ drizzleDir })`.
 */
export async function laterRelease(scopes: readonly string[], sql: string): Promise<string> {
  const drizzle = join(await fixtureRoot(), 'drizzle');
  cpSync(fileURLToPath(new URL('../../../drizzle', import.meta.url)), drizzle, { recursive: true });
  for (const scope of scopes) {
    const journalPath = join(drizzle, scope, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    const last = journal.entries.at(-1);
    const tag = `${String(last.idx + 1).padStart(4, '0')}_later_release`;
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 60_000, tag });
    writeFileSync(join(drizzle, scope, `${tag}.sql`), sql);
    writeFileSync(journalPath, JSON.stringify(journal));
  }
  return drizzle;
}
