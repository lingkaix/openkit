/**
 * The one ordering and shape rule of drizzle migration journals, shared by
 * `scripts/check-migration-journals.mjs` (check:repo, on the current tree) and
 * `scripts/release-preflight.mjs` (on tagged Git refs). No second copy of this rule exists.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const DRIZZLE_ROOT = 'apps/nanocore/drizzle';

const JOURNAL_SUFFIX = '/meta/_journal.json';
const JOURNAL_SCOPE_SEGMENT = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/u;

/**
 * Validates the canonical syntax of one repository-relative Drizzle journal scope path,
 * such as `core`, `extensions/nanohost`, or `services/server-knowledge`. This checks
 * syntax only and never reads any filesystem: membership is proved from the actual Git
 * trees being compared.
 *
 * @param {unknown} scope Candidate relative scope path under {@link DRIZZLE_ROOT}.
 * @returns {boolean} True when the scope is a normalized relative POSIX scope path.
 */
export function isValidJournalScope(scope) {
  if (typeof scope !== 'string' || scope.length === 0) return false;
  if (scope === DRIZZLE_ROOT || scope.startsWith(`${DRIZZLE_ROOT}/`)) return false;
  return scope
    .split('/')
    .every((segment) => segment !== 'meta' && JOURNAL_SCOPE_SEGMENT.test(segment));
}

/**
 * Extracts the journal scopes from repository-relative posix paths: a scope is the
 * relative path of a directory that holds `meta/_journal.json` under the drizzle root,
 * such as `core` or `services/server-knowledge`. This is the one extraction rule; the
 * working-tree and the Git-ref listings below differ only in how they collect paths.
 *
 * @param {Iterable<string>} paths Repository-relative posix paths.
 * @returns {string[]} Scope relative paths, sorted and unique.
 */
export function journalScopesFromPaths(paths) {
  const prefix = `${DRIZZLE_ROOT}/`;
  const scopes = new Set();
  for (const path of paths) {
    if (typeof path !== 'string' || !path.startsWith(prefix) || !path.endsWith(JOURNAL_SUFFIX))
      continue;
    const scope = path.slice(prefix.length, -JOURNAL_SUFFIX.length);
    if (scope.length > 0 && !scope.startsWith('.') && !scope.includes('//')) scopes.add(scope);
  }
  return [...scopes].sort();
}

/**
 * Merges the scope listings of two tagged trees. The union is every scope either tag
 * holds; `onlyOne` names the scopes exactly one tag holds, which the release preflight
 * refuses: a journal deleted in the candidate must not drop its ledger, and a journal
 * only the candidate has is a new ledger, which the release flow does not support yet.
 *
 * @param {string[]} previousScopes Scopes of the predecessor tag's tree.
 * @param {string[]} candidateScopes Scopes of the candidate tag's tree.
 * @returns {{ union: string[], onlyOne: string[] }}
 */
export function unionJournalScopes(previousScopes, candidateScopes) {
  const union = [...new Set([...previousScopes, ...candidateScopes])].sort();
  const onlyOne = union.filter(
    (scope) => !previousScopes.includes(scope) || !candidateScopes.includes(scope)
  );
  return { union, onlyOne };
}

/**
 * Every journal folder under the drizzle root of a checked-out tree, found by listing at
 * any depth. A new scope is covered the day its first journal lands, without an edit to
 * any list.
 *
 * @param {string} repoRoot Repository root of the tree to list.
 * @returns {string[]} Scope relative paths, sorted.
 */
export function listJournalScopes(repoRoot) {
  const root = join(repoRoot, DRIZZLE_ROOT);
  if (!existsSync(root)) return [];
  const paths = [];
  const walk = (relative) => {
    const directory = join(repoRoot, relative);
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else paths.push(child);
    }
  };
  walk(DRIZZLE_ROOT);
  return journalScopesFromPaths(paths);
}

/**
 * Validates one journal's entries: non-empty sequence, `idx` equal to position, tag of
 * the shape `0000_name` with its number equal to `idx`, `when` a safe integer, and `when`
 * strictly increasing. Each violation names the journal folder; an ordering violation
 * names the two entries involved.
 *
 * @param {unknown} entries Parsed `entries` field of a `_journal.json`.
 * @param {string} scope Scope directory name under the drizzle root.
 * @returns {string[]} Violation messages; empty when the journal is valid.
 */
export function validateJournalEntries(entries, scope) {
  const folder = `${DRIZZLE_ROOT}/${scope}`;
  if (!Array.isArray(entries) || entries.length === 0)
    return [`${folder}: journal entries are missing or empty`];
  const violations = [];
  entries.forEach((entry, idx) => {
    const name = typeof entry?.tag === 'string' ? entry.tag : `at position ${idx}`;
    if (entry?.idx !== idx)
      violations.push(`${folder}: entry ${name} has idx ${entry?.idx} at position ${idx}`);
    if (!/^[0-9]{4}_[a-z0-9_]+$/u.test(entry?.tag ?? ''))
      violations.push(`${folder}: entry ${name} has no valid NNNN_name tag`);
    else if (Number(entry.tag.slice(0, 4)) !== idx)
      violations.push(`${folder}: entry ${entry.tag} number differs from position ${idx}`);
    if (!Number.isSafeInteger(entry?.when))
      violations.push(`${folder}: entry ${name} has no valid when timestamp`);
    else if (
      idx > 0 &&
      Number.isSafeInteger(entries[idx - 1]?.when) &&
      entry.when <= entries[idx - 1].when
    )
      violations.push(
        `${folder}: entry ${entry.tag} (when ${entry.when}) follows entry ${entries[idx - 1].tag} (when ${entries[idx - 1].when}); when must strictly increase`
      );
  });
  return violations;
}
