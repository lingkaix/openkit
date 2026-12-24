// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectReports,
  reportEnvironment,
  reportOfProcess,
  startReports,
  testBuildDirectory,
} from './coverage-reports.js';
import { CoreCoverageProvider } from './coverage-v8-core-provider.mjs';
import { rewriteTestBuildSourceMaps } from './test-build-source-maps.mjs';

/*
 * The coverage number says which product code the cases run. So a process that ends by itself counts
 * with its workers, a process that a signal ends is named, and what a process starts notices nothing.
 */

const key = Symbol.for('openkit.coverage-reports');
const registry = globalThis as unknown as Record<symbol, unknown>;
let root: string;
let ofThisRun: unknown;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'coverage-v8-core-'));
  vi.stubEnv('TMPDIR', root);
  // The run of this file can count coverage itself.
  ofThisRun = registry[key];
  delete registry[key];
});

afterEach(() => {
  registry[key] = ofThisRun;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const SOURCES = {
  'main.ts': `import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
const next = (name: string) => new Promise<void>((resolve) => {
  const worker = new Worker(new URL('./' + name + '.js', import.meta.url));
  worker.once('message', () => void (name === 'terminated' ? worker.terminate().then(() => resolve()) : resolve()));
});
await next('terminated');
await next('running');
process.env.KEPT = 'kept';
const show = 'console.log(JSON.stringify([process.env.NODE_V8_COVERAGE, process.env.NODE_OPTIONS, process.env.KEPT]))';
for (const env of [{ KEPT: 'exact' }, undefined])
  console.log(String(spawnSync(process.execPath, ['-e', show], { env }).stdout).trim());
console.log('ready');
if (process.argv[2] === 'stays') setInterval(() => {}, 1000);
else process.exit(0);
`,
  'terminated.ts': worker(),
  'running.ts': worker(),
};
function worker() {
  return `import { parentPort } from 'node:worker_threads';
function used(input: number): number { return input > 0 ? 1 : 2; }
export function unused(): number { return 3; }
parentPort!.postMessage(used(1));
setInterval(() => {}, 1000);
`;
}

/** Compiles the program like the Vitest setup compiles Core. */
async function compile(): Promise<string> {
  const src = join(root, 'src');
  mkdirSync(src);
  for (const [name, text] of Object.entries(SOURCES)) writeFileSync(join(src, name), text);
  const outdir = testBuildDirectory();
  mkdirSync(outdir, { recursive: true });
  writeFileSync(join(outdir, 'package.json'), '{"type":"module"}');
  await build({
    entryPoints: Object.keys(SOURCES).map((name) => join(src, name)),
    outdir,
    format: 'esm',
    target: 'node24',
    sourcemap: true,
  });
  rewriteTestBuildSourceMaps(outdir);
  return join(outdir, 'main.js');
}

/** Runs the program, and with a signal ends it when it is ready. */
async function run(entry: string, signal?: 'SIGKILL') {
  const report = reportOfProcess(entry);
  const env = { PATH: process.env.PATH, ...reportEnvironment(report, undefined) };
  const child = spawn(process.execPath, [entry, ...(signal ? ['stays'] : [])], { env });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
    if (signal && output.includes('ready')) child.kill(signal);
  });
  const ended = await new Promise<string | null>((resolve) =>
    child.once('close', (_code, by) => resolve(by))
  );
  return { report, output, ended };
}

describe('the coverage of the processes that a case starts', () => {
  it('counts a process that ends by itself with its workers, and shows its children nothing', async () => {
    const entry = await compile();
    const plain = await run(entry);
    expect(plain.report).toBeUndefined();
    startReports();
    const { report, output } = await run(entry);
    // Without coverage the children see the same, except the import that a child inherits.
    const lines = (text: string) => text.trim().split('\n');
    expect(lines(output)[0]).toBe(lines(plain.output)[0]);
    expect(JSON.parse(lines(output)[1]!)).toEqual([null, expect.any(String), 'kept']);
    report!.state = 'ended';
    const { scripts, ...processes } = await collectReports();
    expect(processes).toEqual({ counted: 1, killed: 0, lost: [] });

    const provider = new CoreCoverageProvider();
    provider.roots = [root];
    provider.options = {
      allowExternal: false,
      include: ['src/**/*.ts'],
      exclude: [],
      processingConcurrency: 1,
      ignoreClassMethods: [],
    } as never;
    const map = await provider.convertCoverage({ result: scripts as never }, {} as never);
    expect(map.files().sort()).toEqual(
      ['main.ts', 'running.ts', 'terminated.ts'].map((name) => join(root, 'src', name))
    );
    for (const name of ['running.ts', 'terminated.ts']) {
      const { fnMap, f } = map.fileCoverageFor(join(root, 'src', name));
      const names = fnMap as Record<string, { readonly name: string }>;
      const calls = Object.entries(names).map(([id, { name: called }]) => [called, f[id]]);
      expect(calls).toEqual(
        expect.arrayContaining([
          ['used', 1],
          ['unused', 0],
        ])
      );
    }
  });

  it('names what it leaves out and what is lost', async () => {
    const entry = await compile();
    startReports();
    const killed = await run(entry, 'SIGKILL');
    expect(killed.ended).toBe('SIGKILL');
    killed.report!.state = 'killed';
    const cut = await run(entry, 'SIGKILL');
    cut.report!.state = 'cut';
    const half = await run(entry);
    half.report!.state = 'ended';
    writeFileSync(join(half.report!.directory, 'coverage-1-1-9.json'), '{"result":[{"url":"fi');
    const none = reportOfProcess(entry)!;
    none.state = 'ended';
    const { scripts: _scripts, ...processes } = await collectReports();
    expect(processes).toEqual({
      counted: 0,
      killed: 1,
      lost: [
        'main.js did not end by itself',
        'main.js ended by itself without a complete report',
        'main.js ended by itself without a complete report',
      ],
    });
  });
});
