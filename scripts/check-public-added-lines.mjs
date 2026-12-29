#!/usr/bin/env node
/** Read submitted Git objects as data. Neither paths, terms nor Git errors belong in the log. */
import { comparison } from './changed-lines.mjs';
import { isGeneratedFile } from './check-generated-files.mjs';
import { readGit } from './check-secrets.mjs';

/** An addition removed later in a push is still present in its history. */
function containsAddition(root, terms) {
  const range = comparison(root);
  if (!range) return false;
  const matches = (text) => {
    const lower = text.toLowerCase();
    return terms.some((term) => lower.includes(term));
  };
  const history = readGit(root, ['rev-list', `${range.base}..${range.head}`]);
  for (const revision of history.split('\n').filter(Boolean)) {
    const diff = [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '-M',
      `${revision}^`,
      revision,
    ];
    const entries = readGit(root, [...diff, '--name-status', '--diff-filter=AMRT', '-z']).split(
      '\0'
    );
    const exclusions = [];
    for (let i = 0; entries[i]; ) {
      const status = entries[i++];
      const renamed = status.startsWith('R');
      if (renamed) i++; // Skip the old name.
      const path = entries[i++];
      if ((renamed || status === 'A') && matches(path)) return true;
      if (isGeneratedFile(path)) exclusions.push(`:(exclude,literal)${path}`);
    }
    const patch = readGit(root, [...diff, '-U0', '--', ...exclusions]);
    let inHunk = false;
    for (const line of patch.split('\n')) {
      if (line.startsWith('diff --git ')) inHunk = false;
      else if (line.startsWith('@@ ')) inHunk = true;
      else if (inHunk && line.startsWith('+') && matches(line.slice(1))) return true;
    }
  }
  return false;
}

try {
  const terms = (process.env.PUBLIC_ADDED_LINES_TERMS ?? '')
    .split('\n')
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);
  delete process.env.PUBLIC_ADDED_LINES_TERMS;
  if (!terms.length) {
    console.error('Private additions check requires PUBLIC_ADDED_LINES_TERMS');
    process.exitCode = 1;
  } else if (containsAddition(process.cwd(), terms)) {
    console.error('Private addition detected');
    process.exitCode = 1;
  }
} catch {
  console.error('Private additions check could not read the change');
  process.exitCode = 1;
}
