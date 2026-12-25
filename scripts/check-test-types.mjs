#!/usr/bin/env node
/**
 * Type-checks the test files, which the production type check leaves out.
 *
 * Every package with a `tsconfig.test.json` is compiled with it. `test-types-baseline.json` holds the
 * known errors of a package, counted by TypeScript error code, so that a repaired error of one kind
 * makes no room for a new one of another kind. A count that grows fails. `--update` records lower
 * counts and never higher ones. A case may move between the files of its package.
 *
 * The workspace packages must be built first: `pnpm check:test-types` does it.
 */
import { spawn } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    root: { type: 'string', default: join(import.meta.dirname, '..') },
    baseline: { type: 'string', default: join(import.meta.dirname, 'test-types-baseline.json') },
    compiler: { type: 'string', default: join(import.meta.dirname, '../node_modules/.bin/tsc') },
    update: { type: 'boolean', default: false },
    create: { type: 'boolean', default: false },
  },
});
const root = resolve(options.root);

/**
 * Compiles one package. A compile that did not come to an end proves nothing, so it throws: a signal,
 * an exit status that does not fit the errors found, or an error of the configuration itself.
 */
async function typeErrors(directory) {
  const cwd = join(root, directory);
  const child = spawn(
    options.compiler,
    ['-p', 'tsconfig.test.json', '--noEmit', '--pretty', 'false'],
    { cwd }
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (text) => {
      output += text;
    });
  }
  const { status, signal } = await new Promise((settle, fail) => {
    child.on('error', fail);
    child.on('close', (status, signal) => settle({ status, signal }));
  });
  const errors = [...output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/gm)].map(
    ([, file, line, code, message]) => ({ file: resolve(cwd, file), line, code, message })
  );
  const broken =
    signal ??
    output.match(/^error TS\d+: .*$/m)?.[0] ??
    errors.find(({ file }) => file.endsWith('.json'))?.message ??
    // A finished TypeScript 7.1+ --noEmit compile exits with 2 when it found errors, and 0 when it found none.
    (status === (errors.length > 0 ? 2 : 0) ? null : `exit ${status} with ${errors.length} errors`);
  if (broken) throw new Error(`${directory}: the compile did not complete: ${broken}`);
  // Errors in the files of another package belong to that package.
  return errors.filter(({ file }) => file.startsWith(cwd + sep));
}

const directories = globSync('{apps,packages}/*/tsconfig.test.json', { cwd: root })
  .map(dirname)
  .sort();
if (directories.length === 0) throw new Error(`No tsconfig.test.json under ${root}`);
// NanoCore takes as long as all others together, and more memory. So two compiles run at a time.
const waiting = [...directories];
const found = {};
const errorsOf = {};
await Promise.all(
  [1, 2].map(async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      errorsOf[next] = await typeErrors(next);
    }
  })
);
for (const directory of directories) {
  const counts = {};
  for (const { code } of errorsOf[directory]) counts[code] = (counts[code] ?? 0) + 1;
  if (errorsOf[directory].length > 0)
    found[directory] = Object.fromEntries(
      Object.entries(counts).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    );
}

const write = () => writeFileSync(options.baseline, `${JSON.stringify(found, null, 2)}\n`);
if (options.create) write();
const baseline = JSON.parse(readFileSync(options.baseline, 'utf8'));
let grown = 0;
for (const [directory, counts] of Object.entries(found)) {
  for (const [code, count] of Object.entries(counts)) {
    const allowed = baseline[directory]?.[code] ?? 0;
    if (count <= allowed) continue;
    grown += 1;
    console.error(`${directory}: ${count} errors ${code} in test files (at most ${allowed})`);
    for (const error of errorsOf[directory]) {
      if (error.code === code)
        console.error(`  ${relative(root, error.file)}:${error.line} ${error.message}`);
    }
  }
}
if (options.update && grown === 0) write();

const total = (packages) =>
  Object.values(packages)
    .flatMap((counts) => Object.values(counts))
    .reduce((sum, count) => sum + count, 0);
console.log(
  `test types: ${grown} grown, ${total(found)} left in ${directories.length} packages (baseline ${total(baseline)})`
);
process.exitCode = grown === 0 ? 0 : 1;
