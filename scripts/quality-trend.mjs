#!/usr/bin/env node
/**
 * Non-blocking quality trend reporter (ENG-QUALITY-METRICS-CI-1224).
 *
 * Prints one stable trend line covering structure signals (D4..D8 from check-structure.mjs),
 * production and test file sizes, overall coverage per kind (from coverage-numbers.mjs tables),
 * and Core main-loop latency (from main-loop-stays-free output).
 *
 * Signals never gate CI (workflow steps use continue-on-error: true). Missing optional inputs
 * (absent coverage tables or latency log) render as n/a; unreadable or malformed existing inputs
 * and unparseable production files fail with a message naming the file.
 *
 * Top-level imports use Node built-ins only so `--from <artifacts-dir>` runs in CI join jobs
 * without node_modules installed.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const OVER_LINE_LIMIT = 3000;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const IGNORED_DIRS = new Set(['.git', '.turbo', 'coverage', 'dist', 'node_modules', 'temp']);
const COVERAGE_METRICS = ['lines', 'functions', 'branches', 'statements'];
const PARTITION_COVERAGE_FILE = /-\d+-execution\.report\.coverage\.md$/u;
const COVERAGE_FILE = /-execution\.report\.coverage\.md$/u;

/** Physical line count as `wc -l` reports it for a newline-terminated file. */
function physicalLines(text) {
  if (text.length === 0) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** Collects test files under a repository root without descending into ignored directories. */
function collectTestFiles(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) pending.push(join(dir, entry.name));
      } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
        files.push(join(dir, entry.name));
      }
    }
  }
  return files.sort();
}

/**
 * Collects static structural signals (D4..D8) and production/test file size metrics from a tree.
 * Throws if `analyzeStructure` fails or reports unparseable production files.
 */
export async function collectStaticQuality(repoRoot) {
  const resolvedRoot = resolve(repoRoot);
  const { analyzeStructure } = await import('./check-structure.mjs');
  const result = analyzeStructure(resolvedRoot);
  if (result.parseErrors.length > 0) {
    throw new Error(`unparseable production file(s): ${result.parseErrors.join(', ')}`);
  }

  let prodLines = 0;
  let prodOver3000 = 0;
  let prodExcessLines = 0;
  for (const rel of result.parsedFiles) {
    const lines = physicalLines(readFileSync(join(resolvedRoot, rel), 'utf8'));
    prodLines += lines;
    if (lines > OVER_LINE_LIMIT) {
      prodOver3000 += 1;
      prodExcessLines += lines - OVER_LINE_LIMIT;
    }
  }

  const tests = collectTestFiles(resolvedRoot);
  let testLines = 0;
  let testOver3000 = 0;
  let testExcessLines = 0;
  let nanoCoreTestOver3000 = 0;
  let nanoCoreTestExcessLines = 0;
  for (const abs of tests) {
    const lines = physicalLines(readFileSync(abs, 'utf8'));
    testLines += lines;
    if (lines > OVER_LINE_LIMIT) {
      const excess = lines - OVER_LINE_LIMIT;
      testOver3000 += 1;
      testExcessLines += excess;
      const rel = relative(resolvedRoot, abs).split(sep).join('/');
      if (rel.startsWith('apps/nanocore/')) {
        nanoCoreTestOver3000 += 1;
        nanoCoreTestExcessLines += excess;
      }
    }
  }

  const d5Values = Object.values(result.findings.D5).map((item) => item.value);
  const d8Keys = Object.keys(result.findings.D8);
  return {
    version: 1,
    d4: Object.keys(result.findings.D4).length,
    d5: d5Values.length,
    d5Split: d5Values.filter((value) => value > 1).length,
    d6: Object.keys(result.findings.D6).length,
    d7: Object.keys(result.findings.D7).length,
    deadExports: d8Keys.filter((key) => key.endsWith(' :: dead-export')).length,
    deadFns: d8Keys.filter((key) => key.endsWith(' :: dead-fn')).length,
    prodFiles: result.files,
    prodLines,
    prodOver3000,
    prodExcessLines,
    testFiles: tests.length,
    testLines,
    testOver3000,
    testExcessLines,
    nanoCoreTestOver3000,
    nanoCoreTestExcessLines,
  };
}

const REQUIRED_STATIC_FIELDS = [
  'd4',
  'd5',
  'd6',
  'd7',
  'deadExports',
  'deadFns',
  'prodFiles',
  'prodLines',
  'prodOver3000',
  'testFiles',
  'testLines',
  'testOver3000',
  'testExcessLines',
];

/** Reads and validates a precomputed static quality JSON file. Fails closed naming the file. */
export function readStaticQuality(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read static quality file ${filePath}: ${error.message}`, {
      cause: error,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`malformed static quality JSON ${filePath}: ${error.message}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`malformed static quality file ${filePath}: expected JSON object`);
  }
  for (const field of REQUIRED_STATIC_FIELDS) {
    const value = parsed[field];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(
        `malformed static quality file ${filePath}: ${field} must be a non-negative integer`
      );
    }
  }
  return parsed;
}

/**
 * Parses one Markdown table written by scripts/coverage-numbers.mjs.
 * Fails closed naming the file if any measure is missing, duplicate, or invalid.
 */
export function parseCoverageMarkdown(text, filePath) {
  const packages = new Map();
  const rowPattern =
    /^\|\s*([^|\s][^|]*?)\s*\|\s*(lines|functions|branches|statements)\s*\|\s*([\d.]+)\s*%\s*\|\s*(\d+)\s+of\s+(\d+)\s*\|/u;
  for (const rawLine of text.split(/\r?\n/u)) {
    const match = rowPattern.exec(rawLine.trim());
    if (!match) continue;
    const [, pkgName, metric, , coveredText, totalText] = match;
    const covered = Number(coveredText);
    const total = Number(totalText);
    if (!Number.isSafeInteger(covered) || !Number.isSafeInteger(total) || covered > total) {
      throw new Error(
        `malformed coverage table ${filePath}: invalid counts for ${pkgName} ${metric}`
      );
    }
    let entry = packages.get(pkgName);
    if (!entry) {
      entry = { name: pkgName, metrics: {}, processes: null };
      packages.set(pkgName, entry);
    }
    if (Object.hasOwn(entry.metrics, metric)) {
      throw new Error(
        `malformed coverage table ${filePath}: duplicate ${metric} row for ${pkgName}`
      );
    }
    entry.metrics[metric] = { covered, total };
  }
  if (packages.size === 0) {
    throw new Error(`malformed coverage table ${filePath}: no coverage rows found`);
  }
  const processMatch =
    /Started processes:\s*(\d+)\s+counted,\s*(\d+)\s+left out[^,]*,\s*(\d+)\s+with a lost report/u.exec(
      text
    );
  const processes = processMatch
    ? {
        counted: Number(processMatch[1]),
        killed: Number(processMatch[2]),
        lost: Number(processMatch[3]),
      }
    : null;
  for (const entry of packages.values()) {
    for (const metric of COVERAGE_METRICS) {
      if (!Object.hasOwn(entry.metrics, metric)) {
        throw new Error(
          `malformed coverage table ${filePath}: missing ${metric} row for ${entry.name}`
        );
      }
    }
    if (processes && packages.size === 1) entry.processes = processes;
  }
  return [...packages.values()];
}

function collectCoverageFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        COVERAGE_FILE.test(entry.name) &&
        !PARTITION_COVERAGE_FILE.test(entry.name)
      ) {
        files.push(full);
      }
    }
  };
  if (existsSync(root)) walk(root);
  return files.sort();
}

/**
 * Reads all whole-owner and merged coverage tables under `artifactsDir`.
 * Returns `null` when no coverage tables are present (absent input -> n/a).
 * Throws naming the file on unreadable, malformed, or duplicate package tables.
 */
export function readCoverageTables(artifactsDir) {
  const files = collectCoverageFiles(artifactsDir);
  if (files.length === 0) return null;
  const byPackage = new Map();
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error(`cannot read coverage table ${file}: ${error.message}`, { cause: error });
    }
    for (const pkg of parseCoverageMarkdown(text, file)) {
      if (byPackage.has(pkg.name)) {
        throw new Error(`duplicate coverage table for ${pkg.name} in ${file}`);
      }
      byPackage.set(pkg.name, { ...pkg, file });
    }
  }
  const overall = {};
  for (const metric of COVERAGE_METRICS) {
    let covered = 0;
    let total = 0;
    for (const pkg of byPackage.values()) {
      covered += pkg.metrics[metric].covered;
      total += pkg.metrics[metric].total;
    }
    if (total <= 0) {
      throw new Error(`invalid coverage total 0 for ${metric} across ${files.join(', ')}`);
    }
    overall[metric] = { covered, total, pct: (covered / total) * 100 };
  }
  return {
    overall,
    packages: [...byPackage.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * Reads the Core main-loop latency measurement from `filePath`.
 * Returns `null` when the file is absent (`ENOENT` -> n/a).
 * Explicitly selects the `core` section of `main-loop-stays-free`, never `empty`.
 * Throws naming `filePath` if the file exists but is unreadable or lacks a valid Core line.
 */
export function readLatencyLog(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`cannot read latency log ${filePath}: ${error.message}`, { cause: error });
  }
  const clean = stripVTControlCharacters(raw);
  const pattern =
    /\bmain-loop-stays-free\b[^\n]*?\bcore\s+samples=(\d+)\s+raw_p99=([\d.]+)ms\s+raw_p99\.9=([\d.]+)ms\s+raw_max=([\d.]+)ms\s+lateness_p99=([\d.]+)ms\s+lateness_p99\.9=([\d.]+)ms\s+lateness_max=([\d.]+)ms\b/u;
  const match = pattern.exec(clean);
  if (!match) {
    throw new Error(`malformed latency log ${filePath}: missing main-loop-stays-free core line`);
  }
  const samples = Number(match[1]);
  const rawP99Ms = Number(match[2]);
  const rawP999Ms = Number(match[3]);
  const rawMaxMs = Number(match[4]);
  const latenessP99Ms = Number(match[5]);
  const latenessP999Ms = Number(match[6]);
  const latenessMaxMs = Number(match[7]);
  const values = [rawP99Ms, rawP999Ms, rawMaxMs, latenessP99Ms, latenessP999Ms, latenessMaxMs];
  if (!Number.isSafeInteger(samples) || samples <= 0 || values.some((v) => !Number.isFinite(v))) {
    throw new Error(`malformed latency log ${filePath}: invalid Core latency numbers`);
  }
  return {
    samples,
    rawP99Ms,
    rawP999Ms,
    rawMaxMs,
    latenessP99Ms,
    latenessP999Ms,
    latenessMaxMs,
  };
}

function fmtPct(entry) {
  return entry ? `${entry.pct.toFixed(2)}%` : 'n/a';
}

function fmtMs(value) {
  return value === null || value === undefined ? 'n/a' : `${value.toFixed(2)}ms`;
}

/** Formats the single stable non-blocking CI quality trend line. */
export function formatTrendLine({ staticMetrics, coverage = null, latency = null }) {
  const parts = [
    'quality-trend:',
    `d4=${staticMetrics.d4}`,
    `d5=${staticMetrics.d5}`,
    `d6=${staticMetrics.d6}`,
    `d7=${staticMetrics.d7}`,
    `dead_exports=${staticMetrics.deadExports}`,
    `dead_fns=${staticMetrics.deadFns}`,
    `prod_lines=${staticMetrics.prodLines}`,
    `prod_over3000=${staticMetrics.prodOver3000}`,
    `test_files=${staticMetrics.testFiles}`,
    `test_lines=${staticMetrics.testLines}`,
    `test_over3000=${staticMetrics.testOver3000}(+${staticMetrics.testExcessLines})`,
    `cov_lines=${fmtPct(coverage?.overall?.lines)}`,
    `cov_fns=${fmtPct(coverage?.overall?.functions)}`,
    `cov_branches=${fmtPct(coverage?.overall?.branches)}`,
    `cov_stmts=${fmtPct(coverage?.overall?.statements)}`,
    `loop_p99=${fmtMs(latency?.rawP99Ms)}`,
    `loop_p999=${fmtMs(latency?.rawP999Ms)}`,
    `loop_late_p99=${fmtMs(latency?.latenessP99Ms)}`,
    `loop_late_p999=${fmtMs(latency?.latenessP999Ms)}`,
  ];
  return parts.join(' ');
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string', default: REPO_ROOT },
      'static-out': { type: 'string' },
      from: { type: 'string' },
      'latency-log': { type: 'string' },
      summary: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  if (values['static-out']) {
    const staticMetrics = await collectStaticQuality(values.root);
    const outPath = resolve(values['static-out']);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(staticMetrics, null, 2)}\n`);
    return 0;
  }

  let staticMetrics;
  let coverage = null;
  let latency = null;
  if (values.from) {
    const artifactsDir = resolve(values.from);
    staticMetrics = readStaticQuality(join(artifactsDir, 'quality', 'static.json'));
    coverage = readCoverageTables(artifactsDir);
    const latencyPath = values['latency-log']
      ? resolve(values['latency-log'])
      : join(artifactsDir, 'quality', 'latency.log');
    latency = readLatencyLog(latencyPath);
  } else {
    staticMetrics = await collectStaticQuality(values.root);
    if (values['latency-log']) {
      latency = readLatencyLog(resolve(values['latency-log']));
    }
  }

  const line = formatTrendLine({ staticMetrics, coverage, latency });
  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({ line, staticMetrics, coverage, latency }, null, 2)}\n`
    );
  } else {
    process.stdout.write(`${line}\n`);
  }
  if (values.summary) {
    appendFileSync(values.summary, `\n### Quality trend (non-blocking)\n\n\`${line}\`\n`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`quality-trend: ${error.message}`);
      process.exitCode = 1;
    });
}
