#!/usr/bin/env node
/** Declared semantic promises and permanent operation identities; not implementation proof. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { parseReleaseNotesInput } from './release-notes.mjs';

const snapshotPath = 'scripts/operation-stability.json';
/** Draft breaking list until publishing commit C. Not a release-notes input. */
const breakingListDraftPath = 'release-notes/v0.2.0-breaking-list.txt';
const breakingListNotesPath = 'release-notes/v0.2.0.md';
const breakingListChangesHeading = '## Changes since the previous candidate';
const breakingListSectionHeading = '### Breaking operation changes';
const classes = ['settled', 'release-coupled', 'experimental'];
const states = ['active', 'deprecated', 'retired'];
const breakingLine =
  /^- `([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+)` `(sha256:[a-f0-9]{64})` → `(sha256:[a-f0-9]{64})` — (\S(?:.*\S)?)$/u;

/** Stable JSON preserves array order and sorts object keys without locale collation. */
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])])
    );
  return value;
}

/** Freeze declared meaning/authority, excluding transport status and the promotion marker. */
export function semanticDigest(definition) {
  const {
    stability: _stability,
    binding: _binding,
    successStatus: _status,
    successStatuses: _statuses,
    remoteMcp: _remoteMcp,
    inputSchema,
    outputSchema,
    ...meaning
  } = definition;
  const value = {
    ...meaning,
    inputSchema: z.toJSONSchema(inputSchema, { io: 'input' }),
    outputSchema: z.toJSONSchema(outputSchema, { io: 'output' }),
  };
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')}`;
}

/** Closed snapshot shape prevents a typo from weakening an existing promise. */
export function validateSnapshot(snapshot) {
  if (
    !snapshot ||
    snapshot.schemaVersion !== 1 ||
    !snapshot.operations ||
    Array.isArray(snapshot.operations) ||
    typeof snapshot.operations !== 'object' ||
    Object.keys(snapshot).sort().join() !== 'operations,schemaVersion'
  )
    throw Error('Invalid operation stability snapshot');
  for (const [id, entry] of Object.entries(snapshot.operations)) {
    if (
      !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id) ||
      !entry ||
      !classes.includes(entry.stability) ||
      !states.includes(entry.state) ||
      Object.keys(entry).some((key) => !['stability', 'state', 'digest'].includes(key)) ||
      (entry.stability === 'settled'
        ? !/^sha256:[a-f0-9]{64}$/.test(entry.digest)
        : entry.digest !== undefined)
    )
      throw Error(`Invalid operation stability entry: ${id}`);
  }
}

/** Parse one carrier without losing row text, reasons or order; comments have no authority. */
export function parseBreakingList(text) {
  const rows = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line.startsWith('#')) continue;
    const match = breakingLine.exec(line);
    if (!match) throw Error('Invalid breaking operation change row');
    const row = { id: match[1], before: match[2], after: match[3], reason: match[4], line };
    const key = rowKey(row);
    if (seen.has(key)) throw Error('Duplicate breaking operation change row');
    seen.add(key);
    rows.push(row);
  }
  return rows;
}

/** Select only the single exact release subsection; a misplaced or duplicate section is invalid. */
export function parseBreakingOperationChanges(text) {
  if (text === null) return [];
  const notes = parseReleaseNotesInput(text);
  let changes = false;
  let section = false;
  let seen = false;
  const body = [];
  for (const raw of notes.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('## ')) {
      changes = line === breakingListChangesHeading;
      section = false;
    } else if (line.startsWith('### ')) {
      section = line === breakingListSectionHeading;
      if (section) {
        if (!changes || seen)
          throw Error('Breaking operation changes must be one Changes subsection');
        seen = true;
      }
    } else if (section) body.push(line);
  }
  return parseBreakingList(body.join('\n'));
}

/** Logical identity excludes the reason so cross-carrier rewrites cannot masquerade as copies. */
function rowKey(row) {
  return `${row.id}\0${row.before}\0${row.after}`;
}

/** Combine the two authorized carriers, counting an exact publication copy only once. */
function carriers(draft, notes) {
  const draftRows = parseBreakingList(draft);
  const notesRows = parseBreakingOperationChanges(notes);
  const rows = [...draftRows];
  const known = new Map(rows.map((row) => [rowKey(row), row]));
  for (const row of notesRows) {
    const original = known.get(rowKey(row));
    if (original && original.line !== row.line)
      throw Error('Conflicting breaking operation carriers');
    if (!original) {
      rows.push(row);
      known.set(rowKey(row), row);
    }
  }
  return { draft, notes, draftRows, notesRows, rows };
}

/** Read both BLG carriers. Consumers must derive this transition's delta, not authorize history from HEAD. */
export function readBreakingAllowances(root) {
  const read = (path) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null;
  return carriers(read(breakingListDraftPath), read(breakingListNotesPath)).rows;
}

/** Preserve strict identities and allow only exact newly added callable settled replacements. */
export function validateEvolution(previous, current, addedRows = []) {
  validateSnapshot(previous);
  validateSnapshot(current);
  if (!Array.isArray(addedRows)) throw Error('Invalid breaking operation changes');
  const keys = new Set();
  for (const row of addedRows) {
    if (!row || typeof row.reason !== 'string' || /[\r\n]/.test(row.reason))
      throw Error('Invalid breaking operation change row');
    const line = `- \`${row.id}\` \`${row.before}\` → \`${row.after}\` — ${row.reason}`;
    if (!breakingLine.test(line)) throw Error('Invalid breaking operation change row');
    if (keys.has(rowKey(row))) throw Error('Duplicate breaking operation change row');
    keys.add(rowKey(row));
  }
  const used = new Set();
  for (const [id, before] of Object.entries(previous.operations)) {
    const after = current.operations[id];
    if (!after) throw Error(`Operation identity removed instead of retired: ${id}`);
    if (before.state === 'retired' && after.state !== 'retired')
      throw Error(`Retired operation id reused: ${id}`);
    if (before.stability === 'settled') {
      if (after.stability !== 'settled') throw Error(`Settled semantic contract changed: ${id}`);
      if (after.digest !== before.digest) {
        const row = addedRows.find(
          (value) =>
            value.id === id && value.before === before.digest && value.after === after.digest
        );
        if (!row || before.state === 'retired' || before.state !== after.state)
          throw Error(`Settled semantic contract changed: ${id}`);
        used.add(row);
      }
      if (before.state === 'deprecated' && after.state === 'active')
        throw Error(`Settled deprecation reversed: ${id}`);
    }
  }
  if (used.size !== addedRows.length) throw Error('Unused breaking operation change row');
}

/** Retirement removes discovery/dispatch definitions, not the permanent identity receipt. */
export function validateRegistry(snapshot, registry) {
  validateSnapshot(snapshot);
  for (const [id, entry] of Object.entries(snapshot.operations)) {
    const definition = registry[id];
    if (entry.state === 'retired') {
      if (definition) throw Error(`Retired operation remains registered: ${id}`);
      continue;
    }
    if (!definition || definition.stability !== entry.stability)
      throw Error(`Operation stability differs from snapshot: ${id}`);
    if (entry.stability === 'settled' && semanticDigest(definition) !== entry.digest)
      throw Error(`Settled semantic contract differs from snapshot: ${id}`);
  }
  for (const [id, definition] of Object.entries(registry)) {
    if (!classes.includes(definition.stability) || !snapshot.operations[id])
      throw Error(`Missing operation stability declaration or snapshot: ${id}`);
  }
}

/** Exit 1 means false only for a Git predicate; all other failures stay failures. */
function gitAccepts(git, args) {
  try {
    git(...args);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

/** Obtain one trusted release inventory; RC identities and the exact stable digest window remain distinct. */
export function readReleaseInventory(git) {
  let remote;
  try {
    if (!git('remote').split('\n').includes('origin')) throw Error('Missing origin');
    remote = git('ls-remote', '--tags', 'origin');
  } catch {
    throw Error('Release tag inventory was not obtained; the breaking window is unknown');
  }
  const release = /^refs\/tags\/v\d+\.\d+\.\d+(?:-rc\.\d+)?$/;
  const refs = new Map();
  for (const line of remote.split('\n').filter(Boolean)) {
    const [oid, ref] = line.split(/\s+/);
    const raw = ref?.replace(/\^\{\}$/, '');
    if (!release.test(raw ?? '')) continue;
    if (!/^[a-f0-9]{40,64}$/.test(oid)) throw Error('Invalid release tag inventory');
    if (!ref.endsWith('^{}')) refs.set(raw, oid);
  }
  let local;
  try {
    local = git('for-each-ref', '--format=%(refname)', 'refs/tags')
      .split('\n')
      .filter((ref) => release.test(ref));
  } catch {
    throw Error('Release tag inventory is unknown; local ref enumeration failed');
  }
  for (const [ref, oid] of refs) {
    if (!local.includes(ref) || git('rev-parse', '--verify', ref) !== oid)
      throw Error('Release tag inventory is incomplete; fetch the published release tags');
  }
  const tags = local.map((ref) => {
    let commit;
    try {
      commit = git('rev-parse', '--verify', `${ref}^{commit}`);
      // Force an actual readable tree, not merely a ref that looks like a commit.
      const snapshot = git('ls-tree', commit, '--', snapshotPath);
      if (snapshot) validateSnapshot(JSON.parse(git('show', `${commit}:${snapshotPath}`)));
    } catch {
      throw Error('Release tag tree is unreadable');
    }
    return { name: ref.slice('refs/tags/'.length), commit };
  });
  return { tags, stable: tags.find((tag) => tag.name === 'v0.2.0')?.commit ?? null };
}

/** Replay each actual parent transition and the working tree; never backfill old commits from today's list. */
export function validateHistory(root, current) {
  const rawGit = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Git can report a broken ref on stderr while returning success and omitting it.
    if (result.error || result.signal || result.status !== 0 || result.stderr.trim()) {
      const failure = Error('Git operation failed or reported inconsistent repository state');
      failure.status =
        !result.error && !result.signal && !result.stderr.trim() ? result.status : null;
      throw failure;
    }
    return result.stdout;
  };
  const git = (...args) => rawGit(...args).trim();
  if (git('rev-parse', '--is-shallow-repository') !== 'false')
    throw Error('Operation stability history requires a complete checkout (fetch-depth: 0)');
  const { stable } = readReleaseInventory(git);
  const allowed = (commit) =>
    !stable ||
    (commit !== null && gitAccepts(git, ['merge-base', '--is-ancestor', commit, stable]));
  const treeText = (commit, path) =>
    git('ls-tree', '--name-only', commit, '--', path) ? rawGit('show', `${commit}:${path}`) : null;
  const empty = () => ({ snapshot: { schemaVersion: 1, operations: {} }, ...carriers(null, null) });
  const cache = new Map();
  const state = (commit) => {
    if (!commit) return empty();
    if (!cache.has(commit)) {
      const snapshot = treeText(commit, snapshotPath);
      cache.set(commit, {
        snapshot: snapshot ? JSON.parse(snapshot) : empty().snapshot,
        ...carriers(
          treeText(commit, breakingListDraftPath),
          treeText(commit, breakingListNotesPath)
        ),
      });
    }
    return cache.get(commit);
  };
  const publication = (record) => {
    if (
      record.notesRows.length !== record.rows.length ||
      record.rows.some((row, index) => row.line !== record.notesRows[index]?.line)
    )
      throw Error('Publication must copy complete final logical breaking history unchanged');
  };
  if (stable) publication(state(stable));
  const transition = (before, after, mayAdd, parents = []) => {
    const inherited = new Set(parents.flatMap((parent) => parent.rows.map((row) => row.line)));
    if (before.notesRows.some((row, index) => row.line !== after.notesRows[index]?.line))
      throw Error('Published breaking operation history must be preserved unchanged');
    if (before.rows.some((row, index) => row.line !== after.rows[index]?.line))
      throw Error('Breaking operation history must be preserved unchanged');
    // C includes rows legally added in C itself, not only its parent's rows.
    if (after.notes !== null && after.notes !== before.notes) publication(after);
    const added = after.rows.slice(before.rows.length);
    if (!mayAdd && added.some((row) => !inherited.has(row.line)))
      throw Error('Breaking operation changes are closed by v0.2.0');
    // Imported rows are history, not a new direct exception from an old documentation parent.
    // Only an exact resulting entry already present in an actual, validated parent can be adopted.
    const projected = { ...after.snapshot, operations: { ...after.snapshot.operations } };
    for (const [id, original] of Object.entries(before.snapshot.operations)) {
      const result = after.snapshot.operations[id];
      if (
        original.stability !== 'settled' ||
        original.state === 'retired' ||
        !result ||
        original.digest === result.digest
      )
        continue;
      const adopted = parents.some((parent) => {
        const entry = parent.snapshot.operations[id];
        return (
          entry &&
          entry.stability === result.stability &&
          entry.state === result.state &&
          entry.digest === result.digest
        );
      });
      if (adopted) projected.operations[id] = { ...result, digest: original.digest };
    }
    validateEvolution(
      before.snapshot,
      projected,
      added.filter((row) => !inherited.has(row.line))
    );
  };
  const commits = git(
    'rev-list',
    '--full-history',
    '--reverse',
    '--topo-order',
    'HEAD',
    '--',
    snapshotPath,
    breakingListDraftPath,
    breakingListNotesPath
  )
    .split('\n')
    .filter(Boolean);
  for (const commit of commits) {
    const parents = git('show', '-s', '--format=%P', commit).split(' ').filter(Boolean);
    // Other actual parents can carry already acquired authority into a documentation merge.
    // Every parent's transition still checks identities, states and immutable row history.
    const parentStates = parents.map(state);
    for (const parent of parents.length ? parents : [null])
      transition(state(parent), state(commit), allowed(commit), parentStates);
  }
  const read = (path) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null;
  transition(
    state(git('rev-parse', 'HEAD')),
    { snapshot: current, ...carriers(read(breakingListDraftPath), read(breakingListNotesPath)) },
    allowed(null)
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { OPERATION_REGISTRY } = await import('@openkit/app-api-schemas');
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  validateHistory(process.cwd(), snapshot);
  validateRegistry(snapshot, OPERATION_REGISTRY);
  console.log(`Operation stability: ${Object.keys(snapshot.operations).length} identities checked`);
}
