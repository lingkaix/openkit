#!/usr/bin/env node
/** Declared semantic promises and permanent operation identities; not implementation proof. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { parseReleaseNotesInput } from './release-notes.mjs';

const snapshotPath = 'scripts/operation-stability.json';
const breakingNotesPath = 'release-notes/v0.2.0.md';
const classes = ['settled', 'release-coupled', 'experimental'];
const states = ['active', 'deprecated', 'retired'];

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

/** Reads the single BREAKING-020 list without changing the release notes grammar or bytes. */
export function parseBreakingOperationChanges(text) {
  if (text === null) return [];
  const notes = parseReleaseNotesInput(text);
  const rows = [];
  let changes = false;
  let breaking = false;
  let seen = false;
  for (const line of notes.split('\n')) {
    if (line.startsWith('## ')) {
      changes = line === '## Changes since the previous candidate';
      breaking = false;
    } else if (line.startsWith('### ')) {
      breaking = line === '### Breaking operation changes';
      if (breaking) {
        if (!changes || seen)
          throw Error('Breaking operation changes must be one Changes subsection');
        seen = true;
      }
    } else if (breaking && line.trim()) {
      const match =
        /^- `([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+)` `(sha256:[a-f0-9]{64})` → `(sha256:[a-f0-9]{64})` — (\S(?:.*\S)?)$/.exec(
          line
        );
      if (!match) throw Error('Invalid breaking operation change row');
      rows.push({ id: match[1], before: match[2], after: match[3], reason: match[4], line });
    }
  }
  return rows;
}

/** Preserves identities; only an exact, newly listed BREAKING-020 digest pair may change meaning. */
export function validateEvolution(previous, current, addedRows = []) {
  validateSnapshot(previous);
  validateSnapshot(current);
  if (!Array.isArray(addedRows)) throw Error('Invalid breaking operation changes');
  for (const row of addedRows) {
    if (
      !row ||
      !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(row.id) ||
      !/^sha256:[a-f0-9]{64}$/.test(row.before) ||
      !/^sha256:[a-f0-9]{64}$/.test(row.after) ||
      typeof row.reason !== 'string' ||
      !row.reason.trim()
    )
      throw Error('Invalid breaking operation change row');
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
          (candidate) =>
            candidate.id === id &&
            candidate.before === before.digest &&
            candidate.after === after.digest
        );
        if (!row || before.state === 'retired' || before.state !== after.state)
          throw Error(`Settled semantic contract changed: ${id}`);
        used.add(row);
      }
      if (before.state === 'deprecated' && after.state === 'active')
        throw Error(`Settled deprecation reversed: ${id}`);
    }
  }
  if (used.size !== addedRows.length)
    throw Error('Unused or duplicate breaking operation change row');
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

/** Replays snapshot and notes trees in first-parent order; requires complete history and release tags. */
export function validateHistory(root, current) {
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  if (git('rev-parse', '--is-shallow-repository') !== 'false')
    throw Error('Operation stability history requires a complete checkout (fetch-depth: 0)');
  const tag = git('tag', '--list', 'v0.2.0')
    ? git('rev-parse', '--verify', 'refs/tags/v0.2.0^{commit}')
    : null;
  if (!tag) {
    // An absent local ref is not evidence that the release has not happened.
    // Query the gate's origin without fetching or exposing its URL/diagnostics.
    let inventory;
    try {
      if (!git('remote').split('\n').includes('origin')) throw Error('Missing origin');
      inventory = git('ls-remote', '--tags', 'origin', 'refs/tags/v0.2.0', 'refs/tags/v0.2.0^{}');
    } catch {
      throw Error('Release tag inventory was not obtained; the breaking window is unknown');
    }
    if (inventory)
      throw Error('Release tag inventory is incomplete; fetch the published v0.2.0 tag');
  }
  const landed = (commit) => {
    try {
      git('merge-base', '--is-ancestor', commit, tag);
      return true;
    } catch (error) {
      if (error.status === 1) return false;
      throw error;
    }
  };
  const treeText = (commit, path) =>
    git('ls-tree', '--name-only', commit, '--', path) ? git('show', `${commit}:${path}`) : null;
  const commits = git(
    'log',
    '--first-parent',
    '--reverse',
    '--format=%H',
    'HEAD',
    '--',
    snapshotPath,
    breakingNotesPath
  )
    .split('\n')
    .filter(Boolean);
  let previous = { schemaVersion: 1, operations: {} };
  let previousRows = [];
  const transition = (next, rows, mayAdd) => {
    // Historical rows are immutable and ordered, including their published reasons.
    if (previousRows.some((row, index) => row.line !== rows[index]?.line))
      throw Error('Breaking operation history must be preserved unchanged');
    const addedRows = rows.slice(previousRows.length);
    if (addedRows.length && !mayAdd) throw Error('Breaking operation changes are closed by v0.2.0');
    validateEvolution(previous, next, addedRows);
    previous = next;
    previousRows = rows;
  };
  for (const commit of commits) {
    const text = treeText(commit, snapshotPath);
    const next = text === null ? { schemaVersion: 1, operations: {} } : JSON.parse(text);
    transition(
      next,
      parseBreakingOperationChanges(treeText(commit, breakingNotesPath)),
      !tag || landed(commit)
    );
  }
  const notes = join(root, breakingNotesPath);
  transition(
    current,
    parseBreakingOperationChanges(existsSync(notes) ? readFileSync(notes, 'utf8') : null),
    !tag
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { OPERATION_REGISTRY } = await import('@openkit/app-api-schemas');
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  validateHistory(process.cwd(), snapshot);
  validateRegistry(snapshot, OPERATION_REGISTRY);
  console.log(`Operation stability: ${Object.keys(snapshot.operations).length} identities checked`);
}
