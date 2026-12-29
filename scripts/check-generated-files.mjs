#!/usr/bin/env node
/** Checks generated files against their sources and prepares the CLI on request. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const cliBundle = 'skills/openkit-ops/scripts/openkit';
const schemaDirectory = 'packages/protocol/generated/json-schema';
const isSchema = (name) => name.endsWith('.json');

/** The private additions workflow reads these Git paths without installing build dependencies. */
export function isGeneratedFile(path) {
  return path === cliBundle || (posix.dirname(path) === schemaDirectory && isSchema(path));
}

/** Reuse the positional arguments of bundle:openkit after the calling gate builds the inputs. */
export function administratorCliCommand() {
  const { scripts } = JSON.parse(readFileSync(join(defaultRoot, 'package.json'), 'utf8'));
  const [, argv] = scripts['bundle:openkit'].split(' -- ');
  const [bin, ...args] = argv.split(' ');
  return [join(defaultRoot, 'node_modules/.bin', bin), ...args];
}

/** Builds the administrator CLI in memory and reports drift of the installed bytes. */
export async function administratorCliFailure(root) {
  const { build } = await import('esbuild');
  const inspected = readFileSync(join(root, cliBundle));
  const generated = await build({
    absWorkingDir: root,
    entryPoints: ['skills/openkit-cli.mjs'],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    outfile: cliBundle,
    write: false,
  });

  return inspected.equals(generated.outputFiles[0].contents)
    ? undefined
    : `${cliBundle} is stale. Run pnpm bundle:openkit.`;
}

/** Runs the protocol JSON Schema generator into a temporary directory and byte-compares its inventory. */
export function protocolJsonSchemaFailures(root) {
  const protocolRoot = join(root, 'packages/protocol');
  const temporary = mkdtempSync(join(tmpdir(), 'openkit-json-schema-'));
  try {
    const generatedRun = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/generate-json-schema.ts', '--out-dir', temporary],
      { cwd: protocolRoot, encoding: 'utf8' }
    );
    if (generatedRun.error)
      return [
        `packages/protocol JSON Schema generation did not start: ${generatedRun.error.message}`,
      ];
    if (generatedRun.status !== 0) {
      const output = `${generatedRun.stdout ?? ''}${generatedRun.stderr ?? ''}`.trim();
      return [
        output ||
          `packages/protocol JSON Schema generation failed with status ${generatedRun.status}.`,
      ];
    }

    const generatedNames = readdirSync(temporary).filter(isSchema).sort();
    const checkedInDirectory = join(root, schemaDirectory);
    const checkedInNames = existsSync(checkedInDirectory)
      ? readdirSync(checkedInDirectory).filter(isSchema).sort()
      : [];
    const generatedSet = new Set(generatedNames);
    const checkedInSet = new Set(checkedInNames);
    const failures = [];
    for (const name of generatedNames) {
      const path = `${schemaDirectory}/${name}`;
      if (!checkedInSet.has(name)) {
        failures.push(
          `${path} is missing. Run pnpm --filter @openkit/protocol generate:schema and commit the updated JSON Schema files.`
        );
        continue;
      }
      if (!readFileSync(join(checkedInDirectory, name)).equals(readFileSync(join(temporary, name))))
        failures.push(
          `${path} is stale. Run pnpm --filter @openkit/protocol generate:schema and commit the updated JSON Schema files.`
        );
    }
    for (const name of checkedInNames)
      if (!generatedSet.has(name))
        failures.push(
          `${schemaDirectory}/${name} is checked in but its generator no longer writes it. Remove it or restore its schema source.`
        );
    return failures;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Reports every generated-file drift found by the owning generators. */
export async function generatedFileFailures(root = defaultRoot) {
  const cliFailure = await administratorCliFailure(root);
  return [...(cliFailure ? [cliFailure] : []), ...protocolJsonSchemaFailures(root)];
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--bundle')) {
    const [bin, ...args] = administratorCliCommand();
    execFileSync(bin, args, { cwd: defaultRoot, stdio: 'inherit' });
  }
  const failures = await generatedFileFailures();
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
}
