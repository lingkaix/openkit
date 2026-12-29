/** Select the revision and line numbers together. A synthetic PR merge has different line numbers. */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitCommit, gitNames, readGit } from './check-secrets.mjs';

const zero = '0'.repeat(40);

/** Event bounds are also used by the private additions check, which examines each commit. */
export function comparison(root, env = process.env) {
  const event = env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    : undefined;
  if (event?.deleted && event.after === zero) return null;
  if (readGit(root, ['rev-parse', '--is-shallow-repository']).trim() !== 'false')
    throw Error('A complete Git history is required');
  const mergeBase = (ref, head) => readGit(root, ['merge-base', gitCommit(root, ref), head]).trim();
  if (event?.pull_request) {
    const head = gitCommit(root, event.pull_request.head.sha);
    return { base: mergeBase(event.pull_request.base.sha, head), head };
  }
  if (event || env.SECURITY_HEAD) {
    const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
    const head = gitCommit(root, manual ? env.GITHUB_SHA : event ? event.after : env.SECURITY_HEAD);
    const before = manual ? `${head}^` : event ? event.before : env.SECURITY_BASE;
    if (before === zero)
      return { base: mergeBase(`origin/${event.repository.default_branch}`, head), head };
    return { base: gitCommit(root, before), head };
  }
  return { base: mergeBase(env.OPENKIT_CHANGE_BASE ?? 'origin/dev', 'HEAD') };
}

/** Read only relevant files. A rename changes the name, not every line in the old file. */
export function* changedFiles(root, accepts, env = process.env) {
  let range;
  try {
    range = comparison(root, env);
  } catch (cause) {
    throw Error('Cannot determine the change comparison. Check the base and fetch full history.', {
      cause,
    });
  }
  if (!range) return;
  const { base, head } = range;
  yield* changedSnapshot(root, accepts, base, head);
  if (head) return;
  // The index is a second input only when a working edit hides or alters a staged change.
  const edited = new Set(gitNames(readGit(root, ['diff', '--no-renames', '--name-only', '-z'])));
  if (edited.size) {
    const staged = gitNames(
      readGit(root, ['diff', '--cached', '--no-renames', '--name-only', '-z'])
    );
    const both = new Set(staged.filter((path) => edited.has(path) && accepts(path)));
    if (both.size) yield* changedSnapshot(root, (path) => both.has(path), base, undefined, true);
  }
  for (const path of gitNames(
    readGit(root, ['ls-files', '--others', '--exclude-standard', '-z'])
  )) {
    if (!accepts(path)) continue;
    const text = localText(root, path);
    if (text !== null)
      yield { path, text, lines: new Set(text.split('\n').map((_, i) => i + 1)), newName: true };
  }
}

// Hunk offsets and text must always come from the same version of the file.
function* changedSnapshot(root, accepts, base, head, index = false) {
  const diff = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '-M', base];
  if (head) diff.push(head);
  if (index) diff.push('--cached');
  const entries = readGit(root, [...diff, '--name-status', '--diff-filter=AMRT', '-z']).split('\0');
  for (let i = 0; entries[i]; ) {
    const status = entries[i++];
    const old = status.startsWith('R') ? entries[i++] : null;
    const path = entries[i++];
    if (!accepts(path)) continue;
    const text =
      head || index
        ? readGit(root, ['cat-file', 'blob', `${head ?? ''}:${path}`])
        : localText(root, path);
    if (text === null) continue;
    const lines = new Set();
    const patch = readGit(root, [...diff, '-U0', '--text', '--', ...(old ? [old] : []), path]);
    for (const [, start, count = '1'] of patch.matchAll(
      /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm
    ))
      for (let line = +start; line < +start + +count; line++) lines.add(line);
    yield { path, text, lines, newName: status === 'A' || !!old };
  }
}

/** Never follow an untracked link outside the checkout. */
function localText(root, path) {
  const file = join(root, path);
  return lstatSync(file).isFile() ? readFileSync(file, 'utf8') : null;
}
