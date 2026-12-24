// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { coreProcessEnv, flushChildCoverage } from './core-process.js';
import { CoreCoverageProvider } from './coverage-v8-core.mjs';
import { rewriteTestBuildSourceMaps } from './test-build-source-maps.mjs';

const roots: string[] = [];
const savedCoverage = process.env.NODE_V8_COVERAGE;

afterEach(() => {
  if (savedCoverage === undefined) delete process.env.NODE_V8_COVERAGE;
  else process.env.NODE_V8_COVERAGE = savedCoverage;
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), 'coverage-v8-core-'));
  roots.push(root);
  return root;
}

function providerFor(root: string): CoreCoverageProvider {
  const provider = new CoreCoverageProvider();
  provider.roots = [root];
  provider.options = {
    allowExternal: false,
    exclude: ['dist/**', 'src/index.ts'],
    include: undefined,
    processingConcurrency: 1,
    ignoreClassMethods: [],
  };
  provider.ctx = { logger: { error() {}, log() {}, warn() {} } };
  return provider;
}

function coverageUrls(directory: string): string[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      const json = JSON.parse(readFileSync(join(directory, name), 'utf8')) as {
        result?: { url: string }[];
      };
      return (json.result ?? []).map((entry) => entry.url);
    });
}

describe('Core coverage', () => {
  it('passes the coverage directory through and keeps an earlier import in front', () => {
    const directory = temporary();
    process.env.NODE_V8_COVERAGE = directory;
    const env = coreProcessEnv({ dataRoot: directory, daysLater: 1 }, 9);
    const flush = fileURLToPath(new URL('./coverage-flush.mjs', import.meta.url));
    expect(env.NODE_V8_COVERAGE).toBe(directory);
    expect(env.NODE_OPTIONS).toContain(`--import=${flush}`);
    expect(env.NODE_OPTIONS?.indexOf('--import=data:')).toBeLessThan(
      env.NODE_OPTIONS?.indexOf(flush) ?? -1
    );
    expect(env.HOME).toBe(directory);
  });

  it('leaves the child environment unchanged when this run is not counting coverage', () => {
    delete process.env.NODE_V8_COVERAGE;
    const env = coreProcessEnv({ dataRoot: temporary() }, 9);
    expect(env.NODE_V8_COVERAGE).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
  });

  it('keeps the main isolate of a hard kill and loses the worker', async () => {
    const root = temporary();
    const directory = join(root, 'cov');
    mkdirSync(directory);
    const worker = join(root, 'worker.mjs');
    const parent = join(root, 'parent.mjs');
    writeFileSync(
      worker,
      'function work(n) { if (n > 0) return n + 1; return 0; }\nsetInterval(() => work(2), 40);\n'
    );
    writeFileSync(
      parent,
      "import { Worker } from 'node:worker_threads';\nnew Worker(new URL('./worker.mjs', import.meta.url));\nsetInterval(() => {}, 1000);\n"
    );
    process.env.NODE_V8_COVERAGE = directory;
    const env = coreProcessEnv({ dataRoot: root }, 1);
    const child = spawn(process.execPath, [parent], { env, stdio: 'ignore' });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (_code, closed) => resolve(closed));
      setTimeout(() => {
        void flushChildCoverage(child, env.NODE_V8_COVERAGE).then(() => child.kill('SIGKILL'));
      }, 200);
    });
    const urls = coverageUrls(directory);
    expect(signal).toBe('SIGKILL');
    expect(urls.some((url) => url.endsWith('/parent.mjs'))).toBe(true);
    expect(urls.some((url) => url.endsWith('/worker.mjs'))).toBe(false);
  });

  it('keeps waiting for the main isolate when a worker of that process exits', async () => {
    const root = temporary();
    const directory = join(root, 'cov');
    mkdirSync(directory);
    const worker = join(root, 'worker.mjs');
    const parent = join(root, 'parent.mjs');
    writeFileSync(
      worker,
      [
        "import { writeSync } from 'node:fs';",
        'function work(n) { if (n > 0) return n + 1; return 0; }',
        "setTimeout(() => { work(2); writeSync(1, 'worker-out\\n'); }, 200);",
        '',
      ].join('\n')
    );
    writeFileSync(
      parent,
      [
        "import { Worker } from 'node:worker_threads';",
        "import { writeSync } from 'node:fs';",
        "writeSync(1, 'ready\\n');",
        "new Worker(new URL('./worker.mjs', import.meta.url));",
        'const end = Date.now() + 700;',
        'while (Date.now() < end) {}',
        "writeSync(1, 'loop-done\\n');",
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n')
    );
    process.env.NODE_V8_COVERAGE = directory;
    const env = coreProcessEnv({ dataRoot: root }, 1);
    const child = spawn(process.execPath, [parent], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer) => {
        buf += String(chunk);
        if (buf.includes('ready')) resolve();
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error('exited before ready')));
    });
    try {
      await ready;
      await new Promise((resolve) => setTimeout(resolve, 40));
      await flushChildCoverage(child, env.NODE_V8_COVERAGE);
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('close', () => resolve());
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    const urls = coverageUrls(directory);
    expect(buf.includes('loop-done')).toBe(true);
    expect(child.signalCode).toBe('SIGKILL');
    expect(urls.some((url) => url.endsWith('/parent.mjs'))).toBe(true);
    expect(urls.some((url) => url.endsWith('/worker.mjs'))).toBe(true);
  });

  it('waits for each process when two Cores share the coverage directory', async () => {
    const root = temporary();
    const directory = join(root, 'cov');
    mkdirSync(directory);
    const first = join(root, 'first.mjs');
    const second = join(root, 'second.mjs');
    writeFileSync(
      first,
      "import { writeSync } from 'node:fs';\nwriteSync(1, 'ready\\n');\nsetInterval(() => {}, 1000);\n"
    );
    writeFileSync(
      second,
      [
        "import { writeSync } from 'node:fs';",
        "writeSync(1, 'busy\\n');",
        'const end = Date.now() + 800;',
        'while (Date.now() < end) {}',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n')
    );
    process.env.NODE_V8_COVERAGE = directory;
    const env = coreProcessEnv({ dataRoot: root }, 1);
    const start = (script: string) =>
      spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const a = start(first);
    const b = start(second);
    const ready = (child: ReturnType<typeof spawn>, text: string) =>
      new Promise<void>((resolve, reject) => {
        let buf = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          buf += String(chunk);
          if (buf.includes(text)) resolve();
        });
        child.once('error', reject);
        child.once('exit', () => reject(new Error(`${text} exited before the flush`)));
      });
    const ended = (child: ReturnType<typeof spawn>) =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('close', () => resolve());
      });
    try {
      await ready(a, 'ready');
      await ready(b, 'busy');
      await Promise.all([
        flushChildCoverage(a, env.NODE_V8_COVERAGE).then(() => a.kill('SIGKILL')),
        flushChildCoverage(b, env.NODE_V8_COVERAGE).then(() => b.kill('SIGKILL')),
      ]);
      await Promise.all([ended(a), ended(b)]);
    } finally {
      if (a.exitCode === null && a.signalCode === null) a.kill('SIGKILL');
      if (b.exitCode === null && b.signalCode === null) b.kill('SIGKILL');
    }
    const names = readdirSync(directory);
    expect(names.some((name) => name.startsWith(`coverage-${a.pid}-`))).toBe(true);
    expect(names.some((name) => name.startsWith(`coverage-${b.pid}-`))).toBe(true);
    const urls = coverageUrls(directory);
    expect(urls.some((url) => url.endsWith('/first.mjs'))).toBe(true);
    expect(urls.some((url) => url.endsWith('/second.mjs'))).toBe(true);
  });

  it('maps a compiled hit onto the TypeScript source and drops the excluded entry', async () => {
    const root = temporary();
    const source = join(root, 'src', 'demo.ts');
    mkdirSync(join(root, 'src'));
    writeFileSync(
      source,
      [
        'export function covered(n: number): number {',
        '  if (n > 0) return n + 1;',
        '  return 0;',
        '}',
        'console.log(covered(2));',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n')
    );
    const built = join(root, 'built');
    await build({
      absWorkingDir: root,
      entryPoints: ['src/demo.ts'],
      outbase: 'src',
      outdir: built,
      bundle: false,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      sourcemap: true,
      sourcesContent: true,
    });
    rewriteTestBuildSourceMaps(built);
    const moved = join(root, 'layout');
    mkdirSync(moved);
    linkSync(join(built, 'demo.js'), join(moved, 'demo.js'));
    linkSync(join(built, 'demo.js.map'), join(moved, 'demo.js.map'));
    const directory = join(root, 'cov');
    mkdirSync(directory);
    process.env.NODE_V8_COVERAGE = directory;
    const env = coreProcessEnv({ dataRoot: root }, 1);
    const child = spawn(process.execPath, [join(moved, 'demo.js')], { env, stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => resolve());
      setTimeout(() => {
        void flushChildCoverage(child, env.NODE_V8_COVERAGE).then(() => child.kill('SIGKILL'));
      }, 200);
    });
    const jsonName = readdirSync(directory).find((name) => name.endsWith('.json'));
    expect(jsonName).toBeTruthy();
    const json = JSON.parse(readFileSync(join(directory, jsonName ?? ''), 'utf8')) as {
      result: {
        url: string;
        functions: unknown[];
        startOffset?: number;
        isExtendedContext?: boolean;
      }[];
    };
    const script = json.result.find((entry) => entry.url.endsWith('/demo.js'));
    expect(script).toBeTruthy();
    script!.isExtendedContext = true;
    const provider = providerFor(root);
    const mapped = await provider.convertCoverage({ result: [script!] }, {}, undefined);
    expect(mapped.files()).toContain(source);
    expect(mapped.files().some((file) => file.endsWith('.js'))).toBe(false);
    const branches = Object.values(mapped.fileCoverageFor(source).b) as number[][];
    expect(
      branches.some((sides) => sides.some((hit) => hit > 0) && sides.some((hit) => hit === 0))
    ).toBe(true);
    const appRoot = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
    const gate = providerFor(appRoot);
    const outside = join(root, 'outside.ts');
    writeFileSync(outside, 'export const value = 1;\n');
    expect(gate.keepMappedSource(join(appRoot, 'src/index.ts'))).toBe(false);
    expect(gate.keepMappedSource(join(appRoot, 'src/test-support/core-process.ts'))).toBe(true);
    expect(gate.keepMappedSource(outside)).toBe(false);
  });
});
