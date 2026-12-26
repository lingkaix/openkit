#!/usr/bin/env node
/**
 * Fails a landing whose migration journal ordering is wrong in the current tree, instead of
 * first at the release tag. Every journal folder under `apps/nanocore/drizzle` is found by
 * listing, not from a fixed list; each journal must have `idx` in sequence, the tag number
 * equal to `idx`, and `when` strictly increasing. A violation names the folder and, for an
 * ordering violation, the two entries involved. The rule itself lives in
 * `scripts/lib/drizzle-journal.mjs` and is shared with the release preflight.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { DRIZZLE_ROOT, listJournalScopes, validateJournalEntries } from './lib/drizzle-journal.mjs';

const defaultRoot = resolve(import.meta.dirname, '..');
const { values: options } = parseArgs({
  options: { root: { type: 'string', default: defaultRoot } },
});

export function checkMigrationJournals(repoRoot) {
  const violations = [];
  const scopes = listJournalScopes(repoRoot);
  if (scopes.length === 0)
    violations.push(`${join(repoRoot, DRIZZLE_ROOT)}: no journal folder found`);
  for (const scope of scopes) {
    const path = join(repoRoot, DRIZZLE_ROOT, scope, 'meta', '_journal.json');
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      violations.push(`${DRIZZLE_ROOT}/${scope}: journal is not readable JSON`);
      continue;
    }
    violations.push(...validateJournalEntries(parsed?.entries, scope));
  }
  return { scopes, violations };
}

if (import.meta.main) {
  const { scopes, violations } = checkMigrationJournals(options.root);
  for (const violation of violations) console.error(`migration journal: ${violation}`);
  if (violations.length > 0) {
    console.error(`migration journals: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(`migration journals: ${scopes.length} scope(s) valid`);
}
