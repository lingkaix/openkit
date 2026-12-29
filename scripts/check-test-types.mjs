#!/usr/bin/env node
/**
 * Type-checks the test files, which the production build configs leave out.
 *
 * Every package with a `tsconfig.test.json` is compiled with it. Any type error or incomplete
 * compile fails immediately; there is no error budget.
 *
 * The workspace packages must be built first: `pnpm check:test-types` does it.
 */
import { spawn } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript6';

const { values: options } = parseArgs({
  options: {
    root: { type: 'string', default: join(import.meta.dirname, '..') },
    compiler: { type: 'string', default: join(import.meta.dirname, '../node_modules/.bin/tsc') },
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
  const errors = [...output.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/gm)].map(
    ([, file, line, column, code, message]) => ({
      file: resolve(cwd, file),
      line,
      column,
      code,
      message,
    })
  );
  const broken =
    signal ??
    output.match(/^error TS\d+: .*$/m)?.[0] ??
    errors.find(({ file }) => file.endsWith('.json'))?.message ??
    // A finished TypeScript 7.1+ --noEmit compile exits with 2 when it found errors, and 0 when it found none.
    (status === (errors.length > 0 ? 2 : 0) ? null : `exit ${status} with ${errors.length} errors`);
  if (broken) throw new Error(`${directory}: the compile did not complete: ${broken}`);
  // Every diagnostic counts: an error another package's compile does not see
  // is still an error, and two errors on one line stay two.
  return errors;
}

// A successful compile says nothing about a file absent from every project.
// Read the same package configs as typecheck and the test compiler, including Web's solution.
function missingTests() {
  const seen = new Set();
  const included = new Set();
  function project(path, build = false) {
    if (seen.has(path)) return;
    seen.add(path);
    const config = ts.getParsedCommandLineOfConfigFile(
      path,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic(error) {
          throw Error(`${path}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
        },
      }
    );
    for (const file of config.fileNames) included.add(resolve(file));
    if (build) {
      for (const reference of config.projectReferences ?? [])
        project(ts.resolveProjectReferencePath(reference), true);
    }
  }
  const tests = globSync('{apps,packages}/*/**/*.{test,spec}.{ts,tsx,cts,mts}', {
    cwd: root,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/temp/**',
      'apps/nanocore/e2e/**',
      'apps/web/e2e/**',
      'apps/web/focused-growth/**',
    ],
  });
  for (const owner of new Set(tests.map((file) => file.split('/').slice(0, 2).join('/')))) {
    // tsc -p never builds referenced projects. Only the workspace solution command does.
    const manifest = join(root, owner, 'package.json');
    if (!existsSync(manifest)) continue;
    const command = JSON.parse(readFileSync(manifest, 'utf8')).scripts?.typecheck;
    if (/^tsc (?:-b|--build)$/u.test(command)) project(join(root, owner, 'tsconfig.json'), true);
    else if (/^tsc (?:-p tsconfig\.json )?--noEmit$/u.test(command))
      project(join(root, owner, 'tsconfig.json'));
  }
  for (const directory of directories) project(join(root, directory, 'tsconfig.test.json'));
  return tests.filter((file) => !included.has(join(root, file))).sort();
}

const directories = globSync('{apps,packages}/*/tsconfig.test.json', { cwd: root })
  .map(dirname)
  .sort();
if (directories.length === 0) throw new Error(`No tsconfig.test.json under ${root}`);
// NanoCore takes as long as all others together, and more memory. So two compiles run at a time.
const waiting = [...directories];
const errorsOf = {};
await Promise.all(
  [1, 2].map(async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      errorsOf[next] = await typeErrors(next);
    }
  })
);

let totalErrors = 0;
for (const directory of directories) {
  const errors = errorsOf[directory];
  if (errors.length === 0) continue;
  totalErrors += errors.length;
  console.error(`${directory}: ${errors.length} type error(s) in test files`);
  for (const error of errors) {
    console.error(
      `  ${relative(root, error.file)}:${error.line}:${error.column} ${error.code} ${error.message}`
    );
  }
}

console.log(`test types: ${totalErrors} error(s) in ${directories.length} packages`);
const omitted = missingTests();
for (const file of omitted)
  console.error(`${file}: not included in a package typecheck or test project`);
process.exitCode = totalErrors === 0 && omitted.length === 0 ? 0 : 1;
