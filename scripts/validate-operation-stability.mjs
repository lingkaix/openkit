#!/usr/bin/env node
/** Declared semantic promises and permanent operation identities; not implementation proof. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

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

/** Lines that start with `- ` and match the breaking-list form. Other lines are ignored. */
export function parseBreakingList(text) {
  const allowed = new Set();
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('- ')) continue;
    const match = breakingLine.exec(line);
    if (!match) continue;
    allowed.add(`${match[1]}\0${match[2]}\0${match[3]}`);
  }
  return allowed;
}

/** Body of the breaking section under the changes heading. Missing headings contribute nothing. */
function breakingSection(text) {
  let changes = false;
  let section = false;
  const body = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('## ')) {
      changes = line === breakingListChangesHeading;
      section = false;
      continue;
    }
    if (!changes) continue;
    if (line.startsWith('### ')) {
      section = line === breakingListSectionHeading;
      continue;
    }
    if (section) body.push(line);
  }
  return body.join('\n');
}

/**
 * Union of the draft list and, when the v0.2.0 notes exist, that file's breaking section.
 * Read from the checkout root. Publishing commit C can copy the lines without a code change.
 */
export function readBreakingAllowances(root) {
  const allowed = new Set();
  const draft = join(root, breakingListDraftPath);
  if (existsSync(draft)) {
    for (const key of parseBreakingList(readFileSync(draft, 'utf8'))) allowed.add(key);
  }
  const notes = join(root, breakingListNotesPath);
  if (existsSync(notes)) {
    for (const key of parseBreakingList(breakingSection(readFileSync(notes, 'utf8'))))
      allowed.add(key);
  }
  return allowed;
}

/** Historical identities remain present. A settled digest may change only by a supplied list entry. */
export function validateEvolution(previous, current, allowance = new Set()) {
  validateSnapshot(previous);
  validateSnapshot(current);
  for (const [id, before] of Object.entries(previous.operations)) {
    const after = current.operations[id];
    if (!after) throw Error(`Operation identity removed instead of retired: ${id}`);
    if (before.state === 'retired' && after.state !== 'retired')
      throw Error(`Retired operation id reused: ${id}`);
    if (before.stability === 'settled') {
      const listed =
        after.digest === before.digest || allowance.has(`${id}\0${before.digest}\0${after.digest}`);
      if (after.stability !== 'settled' || !listed)
        throw Error(`Settled semantic contract changed: ${id}`);
      if (before.state === 'deprecated' && after.state === 'active')
        throw Error(`Settled deprecation reversed: ${id}`);
    }
  }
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

/**
 * Runs one Git command. A zero exit is success even when stderr has text.
 * A non-zero exit fails closed. Exit 1 remains a false answer for the caller.
 *
 * @param {string} root Checkout used as `git -C`.
 * @param {string[]} args Git arguments after `-C`.
 * @returns {string} Trimmed stdout.
 */
function runGit(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(`git ${args.join(' ')} exited ${result.status ?? 'without a status'}`);
    error.status = result.status;
    throw error;
  }
  return String(result.stdout ?? '').trim();
}

/** A git exit of 1 is a false answer. Any other failure stays a failure. */
function gitAccepts(git, args) {
  try {
    git(...args);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

/**
 * Compare every committed snapshot transition, including a rewritten digest/tombstone.
 * The breaking list is the checkout copy. It applies only while `v0.2.0` is absent, or
 * when the transition commit is an ancestor of that tag, including the tagged commit.
 */
export function validateHistory(root, current) {
  const git = (...args) => runGit(root, args);
  if (git('rev-parse', '--is-shallow-repository') !== 'false')
    throw Error('Operation stability history requires a complete checkout (fetch-depth: 0)');
  const allowance = readBreakingAllowances(root);
  const tagged = gitAccepts(git, ['rev-parse', '--verify', '--quiet', 'refs/tags/v0.2.0']);
  const windowFor = (commit) => {
    if (!tagged) return allowance;
    if (commit && gitAccepts(git, ['merge-base', '--is-ancestor', commit, 'v0.2.0']))
      return allowance;
    return new Set();
  };
  const commits = git(
    'log',
    '--first-parent',
    '--reverse',
    '--format=%H',
    'HEAD',
    '--',
    snapshotPath
  )
    .split('\n')
    .filter(Boolean);
  let previous;
  for (const commit of commits) {
    const next = JSON.parse(git('show', `${commit}:${snapshotPath}`));
    validateSnapshot(next);
    if (previous) validateEvolution(previous, next, windowFor(commit));
    previous = next;
  }
  if (previous) validateEvolution(previous, current, windowFor(null));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { OPERATION_REGISTRY } = await import('@openkit/app-api-schemas');
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  validateHistory(process.cwd(), snapshot);
  validateRegistry(snapshot, OPERATION_REGISTRY);
  console.log(`Operation stability: ${Object.keys(snapshot.operations).length} identities checked`);
}
