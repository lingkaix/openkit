#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inputPath = join(repoRoot, 'scripts/object-model-cut-files.json');
const baseCommit = '0b6c5a6e6';

function fail(message) {
  console.error(`object-model-cut measurement: ${message}`);
  process.exit(1);
}

function gitText(args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    fail(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function gitBuffer(args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    fail(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function stringArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) fail(`${label} must be a non-empty array`);
  const seen = new Set();
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.startsWith('/') ||
      item.includes('..')
    )
      fail(`${label} contains an invalid repository path`);
    if (seen.has(item)) fail(`${label} contains duplicate path ${item}`);
    seen.add(item);
  }
  return value;
}

function readInput() {
  let value;
  try {
    value = JSON.parse(readFileSync(inputPath, 'utf8'));
  } catch (error) {
    fail(`cannot read scripts/object-model-cut-files.json: ${error.message}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail('scripts/object-model-cut-files.json must contain one object');
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'perimeterFiles,replacementFiles')
    fail(
      'scripts/object-model-cut-files.json must contain only perimeterFiles and replacementFiles'
    );
  const perimeterFiles = stringArray(value.perimeterFiles, 'perimeterFiles');
  const replacementFiles = stringArray(value.replacementFiles, 'replacementFiles');
  const perimeter = new Set(perimeterFiles);
  for (const file of replacementFiles) {
    if (perimeter.has(file)) fail(`replacementFiles must not repeat perimeter path ${file}`);
  }
  return { perimeterFiles, replacementFiles };
}

function isAncestor(ancestor, descendant) {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  return result.status === 0;
}

function revisions(range, extraArgs = []) {
  const output = gitText(['rev-list', ...extraArgs, range]);
  return output.trim().length === 0 ? [] : output.trim().split('\n');
}

function treeHas(commit, path) {
  return gitText(['ls-tree', '-r', '--name-only', commit, '--', path]).trim() === path;
}

function lineCount(commit, path) {
  if (!treeHas(commit, path)) return 0;
  const content = gitBuffer(['show', '--diff-algorithm=histogram', `${commit}:${path}`]);
  let count = 0;
  for (const byte of content) if (byte === 10) count += 1;
  return count;
}

function lineTotal(commit, files) {
  return files.reduce((total, file) => total + lineCount(commit, file), 0);
}

function diffStats(before, after, measuredFiles, replacementFiles) {
  const result = {
    added: 0,
    removed: 0,
    files: new Set(),
    newReplacementFiles: new Set(),
  };
  const numstat = gitText([
    'diff',
    '--diff-algorithm=histogram',
    '--no-renames',
    '--numstat',
    '--format=',
    before,
    after,
  ]);
  for (const line of numstat.split('\n')) {
    if (line.length === 0) continue;
    const parts = line.split('\t');
    const file = parts.at(-1);
    if (parts.length < 3 || !measuredFiles.has(file)) continue;
    if (parts[0] === '-' || parts[1] === '-')
      fail(`uncountable binary diff for ${file} between ${before} and ${after}`);
    result.added += Number(parts[0]);
    result.removed += Number(parts[1]);
    result.files.add(file);
  }

  const nameStatus = gitText([
    'diff',
    '--diff-algorithm=histogram',
    '--no-renames',
    '--name-status',
    '--format=',
    before,
    after,
  ]);
  for (const line of nameStatus.split('\n')) {
    if (line.length === 0) continue;
    const parts = line.split('\t');
    if (parts[0] === 'A' && replacementFiles.has(parts[1]))
      result.newReplacementFiles.add(parts[1]);
  }
  return result;
}

function tableCell(value) {
  return String(value).replaceAll('|', '\\|');
}

function row(values) {
  return `| ${values.map(tableCell).join(' | ')} |`;
}

function main() {
  const { perimeterFiles, replacementFiles } = readInput();
  const measuredFiles = new Set([...perimeterFiles, ...replacementFiles]);
  const replacementFileSet = new Set(replacementFiles);
  const head = gitText(['rev-parse', 'HEAD']).trim();
  if (!isAncestor(baseCommit, head)) fail('the baseline is not an ancestor of the measured head');

  const chain = revisions(`${baseCommit}..${head}`, ['--first-parent', '--reverse']);
  const rows = [];
  const firstSeenReplacementFiles = new Set();
  let before = baseCommit;
  for (const commit of chain) {
    const stats = diffStats(before, commit, measuredFiles, replacementFileSet);
    const newlySeen = new Set();
    for (const file of stats.newReplacementFiles) {
      if (!firstSeenReplacementFiles.has(file)) {
        firstSeenReplacementFiles.add(file);
        newlySeen.add(file);
      }
    }
    stats.newReplacementFiles = newlySeen;
    if (stats.files.size !== 0) {
      const subject = gitText([
        'show',
        '--diff-algorithm=histogram',
        '-s',
        '--format=%h%x09%s',
        commit,
      ]).trim();
      rows.push({
        ...stats,
        commit: subject.split('\t')[0],
        subject: subject.split('\t').slice(1).join('\t'),
        netRemoved: stats.removed - stats.added,
        perimeterTotal: lineTotal(commit, perimeterFiles),
        replacementTotal: lineTotal(commit, replacementFiles),
      });
    }
    before = commit;
  }

  const totals = rows.reduce(
    (sum, entry) => ({
      added: sum.added + entry.added,
      removed: sum.removed + entry.removed,
      netRemoved: sum.netRemoved + entry.netRemoved,
      newReplacementFiles: sum.newReplacementFiles + entry.newReplacementFiles.size,
    }),
    { added: 0, removed: 0, netRemoved: 0, newReplacementFiles: 0 }
  );
  const direct = diffStats(baseCommit, head, measuredFiles, replacementFileSet);
  const basePerimeterTotal = lineTotal(baseCommit, perimeterFiles);
  const headPerimeterTotal = lineTotal(head, perimeterFiles);
  const headReplacementTotal = lineTotal(head, replacementFiles);
  const directNetRemoved = direct.removed - direct.added;
  const ratio = directNetRemoved / basePerimeterTotal;
  if (totals.netRemoved !== directNetRemoved)
    fail(
      `per-step net ${totals.netRemoved} does not reconcile with endpoint net ${directNetRemoved}`
    );

  console.log('# Object-model cut measurement');
  console.log('');
  console.log(
    `Base ${baseCommit} measures ${basePerimeterTotal} perimeter lines; head ${head.slice(0, 9)} measures ${headPerimeterTotal} perimeter lines and ${headReplacementTotal} replacement lines.`
  );
  console.log(
    'Gross and net columns count the original perimeter plus the listed replacement files using Git histogram diffs; net removed is gross removed minus gross added, so a positive number shrinks the measured code.'
  );
  console.log(
    'Rows are adjacent first-parent landing-tree steps from the baseline to the measured head; each merge landing is one tree-to-tree step, and side-branch commits are never summed separately.'
  );
  console.log('');
  console.log(
    row([
      'Commit',
      'Landing',
      'Gross added',
      'Gross removed',
      'Net removed',
      'Perimeter total',
      'Replacement total',
      'New replacement files',
    ])
  );
  console.log(row(['---', '---', '---:', '---:', '---:', '---:', '---:', '---:']));
  for (const entry of rows) {
    console.log(
      row([
        entry.commit,
        entry.subject,
        entry.added,
        entry.removed,
        entry.netRemoved,
        entry.perimeterTotal,
        entry.replacementTotal,
        entry.newReplacementFiles.size,
      ])
    );
  }
  console.log(
    row([
      '**Total**',
      '',
      `**${totals.added}**`,
      `**${totals.removed}**`,
      `**${totals.netRemoved}**`,
      '',
      '',
      `**${totals.newReplacementFiles}**`,
    ])
  );
  console.log('');
  console.log(
    `Direct endpoint diff: ${direct.added} added, ${direct.removed} removed, ${directNetRemoved} net removed. Per-step net reconciliation: ${totals.netRemoved} = ${directNetRemoved} exactly.`
  );
  console.log(
    `Half-mission ratio: ${directNetRemoved} / ${basePerimeterTotal} = ${ratio.toFixed(4)} (${(ratio * 100).toFixed(2)}%).`
  );
  console.log(`Replacement files: ${replacementFiles.join('; ')}.`);
}

main();
