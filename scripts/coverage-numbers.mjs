#!/usr/bin/env node
/** Prints the coverage of one package beside its thresholds. It names a miss and does not fail on it. */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Compares every total with the threshold that the package configures. */
export function compareCoverage(name, total, thresholds = {}) {
  return ['lines', 'functions', 'branches', 'statements'].map((metric) => {
    const { pct, covered, total: all } = total[metric];
    if (!Number.isFinite(pct)) throw Error(`${name}: the run measured no ${metric}`);
    const threshold = thresholds[metric];
    const missed = threshold !== undefined && pct < threshold;
    return { name, metric, pct, covered, all, threshold: threshold ?? 'none', missed };
  });
}

/** Adds what each run says about the processes that it started. */
export function addProcesses(files) {
  const total = { counted: 0, killed: 0, lost: [] };
  for (const { counted, killed, lost } of files) {
    total.counted += counted;
    total.killed += killed;
    total.lost.push(...lost);
  }
  return total;
}

/** Reads the thresholds from the package itself, because the command line of CI sets them to zero. */
async function configuredThresholds(root) {
  const vitest = createRequire(join(root, 'package.json')).resolve('vitest/node');
  const { resolveConfig } = await import(pathToFileURL(vitest).href);
  return (await resolveConfig({ root })).test.coverage.thresholds;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root, name, summary, table, ...counts] = process.argv.slice(2);
  const { total } = JSON.parse(readFileSync(summary, 'utf8'));
  const rows = compareCoverage(name, total, await configuredThresholds(root));
  console.log(`Coverage of ${name}. A missed threshold is reported and does not fail the run:`);
  for (const { metric, pct, covered, all, threshold, missed } of rows)
    console.log(
      `  ${metric}: ${pct} % (${covered} of ${all}), threshold ${threshold}${missed ? ', MISSED' : ''}`
    );
  const notes = [];
  if (counts.length) {
    const { counted, killed, lost } = addProcesses(
      counts.map((file) => JSON.parse(readFileSync(file, 'utf8')))
    );
    notes.push(
      `Started processes: ${counted} counted, ${killed} left out because a case killed them, ${lost.length} with a lost report${lost.length ? ', so the coverage is too low' : ''}.`,
      ...lost.map((reason) => `- Lost: ${reason}`)
    );
  } else if (name === '@openkit/nanocore')
    notes.push(
      'Started processes: no counts were given, so it is unknown how many reports are lost.'
    );
  for (const note of notes) console.log(`  ${note}`);
  const missed = rows.filter((row) => row.missed);
  if (missed.length && process.env.GITHUB_ACTIONS)
    console.log(
      `::warning title=Coverage threshold missed::${name}: ${missed.map((row) => `${row.metric} ${row.pct} % of ${row.threshold} %`).join(', ')}`
    );
  if (table)
    writeFileSync(
      table,
      [
        '| Package | Measure | Coverage | Covered | Threshold | Result |',
        '|---|---|---|---|---|---|',
        ...rows.map(
          (row) =>
            `| ${row.name} | ${row.metric} | ${row.pct} % | ${row.covered} of ${row.all} | ${row.threshold} | ${row.missed ? '**missed**' : 'not missed'} |`
        ),
        '',
        ...notes,
        '',
      ].join('\n')
    );
}
