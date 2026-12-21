/** Balance only NanoCore's CI partitions; execution and collection share this sequencer. */
import { readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

const timings = JSON.parse(readFileSync(new URL('./ci-nanocore-timings.json', import.meta.url)));
export const nanoCorePartitionCount = 12;
export const nanoCoreSoloFiles = Object.freeze([]);

// Only these single-case files move from CI coverage partitions to the serial latency job.
export const nanoCoreLatencyFiles = Object.freeze([
  'src/storage/join-r1-latency.test.ts',
  'src/storage/join-session-plan-latency.test.ts',
  'src/storage/s5-v4-main-loop-p99-latency.test.ts',
  'src/runtime/host-exchange-latency.test.ts',
]);

/** Start expensive files first, with path ties independent of discovery order. */
function longestFirst(files, duration) {
  return files.slice().sort((a, b) => {
    const cost = duration(b) - duration(a);
    return cost || (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0);
  });
}

/** Assign every collected specification once to the lightest measured bin, including untimed files. */
export function balanceFiles(files, count, duration) {
  const bins = Array.from({ length: count }, () => []);
  const totals = bins.map(() => 0);
  for (const file of longestFirst(files, duration)) {
    let target = 0;
    for (let index = 1; index < count; index++) if (totals[index] < totals[target]) target = index;
    bins[target].push(file);
    totals[target] += duration(file);
  }
  return bins;
}

function modulePath(root, file) {
  return relative(root, file.moduleId).split(sep).join('/');
}

function requiredFile(files, root, path) {
  const matches = files.filter((file) => modulePath(root, file) === path);
  if (matches.length !== 1) throw Error(`NanoCore CI requires exactly one ${path}`);
  return matches[0];
}

/** Keep any configured solo floor files alone, then balance every other discovered file once. */
export function nanoCorePartitions(files, root, count, duration, soloPaths = nanoCoreSoloFiles) {
  const solo = soloPaths.map((path) => requiredFile(files, root, path));
  const fixed = new Set(soloPaths);
  const ordinary = files.filter((file) => !fixed.has(modulePath(root, file)));
  return [...solo.map((file) => [file]), ...balanceFiles(ordinary, count - solo.length, duration)];
}

/** Implements Vitest's sequencer interface for the single NanoCore project, not ordinary local runs. */
export default class CiVitestSequencer {
  /** Retains the runner's root and shard selector, without a separate test inventory. */
  constructor(ctx) {
    this.ctx = ctx;
  }

  /** Stale or absent measurements affect estimates only; runtime discovery remains authoritative. */
  duration(file) {
    return timings.files[modulePath(this.ctx.config.root, file)] ?? timings.fallbackMs;
  }

  /** Keep the floor file alone while collection and execution share the complete discovery union. */
  async shard(files) {
    const { index, count } = this.ctx.config.shard;
    if (count === nanoCorePartitionCount)
      return nanoCorePartitions(files, this.ctx.config.root, count, (file) => this.duration(file))[
        index - 1
      ];
    return balanceFiles(files, count, (file) => this.duration(file))[index - 1];
  }

  /** Apply the measured longest-first order within each partition. */
  async sort(files) {
    return longestFirst(files, (file) => this.duration(file));
  }
}
