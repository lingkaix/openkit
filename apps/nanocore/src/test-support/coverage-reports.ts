import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface ScriptCoverage {
  url: string;
  functions: unknown[];
}

const { mergeScriptCovs } = createRequire(
  createRequire(import.meta.url).resolve('@vitest/coverage-v8/package.json')
)('@bcoe/v8-coverage') as { mergeScriptCovs(scripts: ScriptCoverage[]): ScriptCoverage };

/** Where the Vitest setup compiles Core once for each run. */
export const testBuildDirectory = () => join(tmpdir(), 'nanocore-worker', 'dist');

/**
 * The coverage report of one process that a test file started.
 *
 * Node writes a report for the main thread and for each worker of a process before that process
 * ends by itself. So the end of the process proves that its reports are complete. A process that a
 * signal ends writes nothing, or only a part.
 */
export interface ProcessReport {
  /** Where only this process writes. */
  directory: string;
  /** The script that the process was started with. */
  entry: string;
  /** `killed` is the kill that a case asked for; `cut` is every other end by a signal. */
  state: 'runs' | 'ended' | 'killed' | 'cut';
}

// Vitest evaluates this file more than once in one test process. The list must stay the same one.
const key = Symbol.for('openkit.coverage-reports');
const registry = globalThis as { [key]?: { root: string; processes: ProcessReport[] } };

/** Starts counting in this test process. Vitest calls it before the test file is loaded. */
export function startReports(): string {
  const root = join(tmpdir(), `coverage-reports-${randomUUID()}`);
  registry[key] = { root, processes: [] };
  return root;
}

/** Prepares the report of one process that runs `entry`. Without a run that counts coverage there is none. */
export function reportOfProcess(entry: string): ProcessReport | undefined {
  const reports = registry[key];
  if (!reports) return undefined;
  const report: ProcessReport = {
    directory: join(reports.root, randomUUID()),
    entry,
    state: 'runs',
  };
  reports.processes.push(report);
  return report;
}

/**
 * What a process gets so that Node counts its main thread and its workers, and nothing that it starts.
 * `options` are the `NODE_OPTIONS` that the process has already. They stay in front.
 */
export function reportEnvironment(
  report: ProcessReport | undefined,
  options: string | undefined
): Record<string, string> {
  if (!report) return {};
  const hide = `--import=${fileURLToPath(new URL('./coverage-hides-its-variable.mjs', import.meta.url))}`;
  return {
    NODE_V8_COVERAGE: report.directory,
    NODE_OPTIONS: options ? `${options} ${hide}` : hide,
  };
}

/** The place of one script in the test build, also when a layout of that build links to it. */
function placeInTestBuild(url: string): string | null {
  if (!url.startsWith('file:') || url.includes('/node_modules/')) return null;
  const build = testBuildDirectory();
  const path = fileURLToPath(url);
  const inBuild = path.startsWith(`${build}/`)
    ? path
    : path.includes('/openkit-core-layout-')
      ? join(build, path.slice(path.indexOf('/dist/') + '/dist/'.length))
      : null;
  return inBuild && existsSync(`${inBuild}.map`) ? pathToFileURL(inBuild).href : null;
}

/** Reads the report files of one directory one after the other, because each can have many megabytes. */
async function readReports(
  directory: string,
  scripts: Map<string, ScriptCoverage>,
  patienceMs = 0
) {
  const names = await readdir(directory).catch((): string[] => []);
  const entries = new Set<string>();
  let broken = 0;
  for (const name of names.filter((name) => name.endsWith('.json'))) {
    const deadline = Date.now() + patienceMs;
    let report: { result: ScriptCoverage[] } | undefined;
    while (!report) {
      try {
        report = JSON.parse(await readFile(join(directory, name), 'utf8'));
      } catch {
        // A thread of this test process can still write its report. Half of one is never valid JSON.
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (!report) {
      broken += 1;
      continue;
    }
    for (const script of report.result) {
      entries.add(script.url);
      const url = placeInTestBuild(script.url);
      if (!url) continue;
      const known = scripts.get(url);
      const next = { ...script, url };
      scripts.set(url, known ? mergeScriptCovs([known, next]) : next);
    }
  }
  return { broken, entries };
}

/**
 * Reads what this test process, its workers and the processes that it started reported.
 * `lost` has a reason for each report that should be there and is not.
 */
export async function collectReports() {
  const reports = registry[key];
  const result = {
    scripts: [] as ScriptCoverage[],
    counted: 0,
    killed: 0,
    lost: [] as string[],
  };
  if (!reports) return result;
  const scripts = new Map<string, ScriptCoverage>();
  const { broken } = await readReports(reports.root, scripts, 2_000);
  for (let count = 0; count < broken; count += 1)
    result.lost.push('a worker of the test process wrote only a part of its report');
  for (const { directory, entry, state } of reports.processes) {
    if (state === 'killed') {
      result.killed += 1;
      continue;
    }
    const name = entry.slice(entry.lastIndexOf('/') + 1);
    if (state !== 'ended') {
      result.lost.push(
        state === 'runs' ? `${name} was still running` : `${name} did not end by itself`
      );
      continue;
    }
    const read = await readReports(directory, scripts);
    if (read.broken === 0 && read.entries.has(pathToFileURL(entry).href)) result.counted += 1;
    else result.lost.push(`${name} ended by itself without a complete report`);
  }
  result.scripts = [...scripts.values()];
  reports.processes.length = 0;
  await rm(reports.root, { recursive: true, force: true });
  return result;
}
