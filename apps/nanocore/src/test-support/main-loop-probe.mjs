/** Loaded only by a test, with --import, into the Core process. It measures that process main thread. */
import { createHook } from 'node:async_hooks';
import { unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { isMainThread } from 'node:worker_threads';

const INTERVAL_MS = 1;
const socketPath = process.env.OPENKIT_MAIN_LOOP_PROBE;
if (isMainThread && socketPath) {
  const histogram = monitorEventLoopDelay({ resolution: INTERVAL_MS });
  histogram.enable();
  const causes = [];
  let longestHoldMs = 0;
  let over1Ms = 0;
  const starts = new Map();
  const hook = createHook({
    init(id, type) {
      starts.set(id, { start: 0, type });
    },
    before(id) {
      const record = starts.get(id);
      if (record) record.start = performance.now();
    },
    after(id) {
      const record = starts.get(id);
      if (!record?.start) return;
      const durationMs = performance.now() - record.start;
      if (durationMs > longestHoldMs) longestHoldMs = durationMs;
      if (durationMs <= INTERVAL_MS) return;
      over1Ms += 1;
      causes.push({ durationMs, kind: record.type });
      causes.sort((a, b) => b.durationMs - a.durationMs);
      if (causes.length > 8) causes.length = 8;
    },
    destroy(id) {
      starts.delete(id);
    },
  });
  hook.enable();

  const ms = (nanoseconds) => nanoseconds / 1e6;
  const report = () => {
    const p99Ms = ms(histogram.percentile(99));
    const p999Ms = ms(histogram.percentile(99.9));
    const maxMs = ms(histogram.max);
    return {
      intervalMs: INTERVAL_MS,
      samples: histogram.count,
      p99Ms,
      p999Ms,
      maxMs,
      latenessP99Ms: p99Ms - INTERVAL_MS,
      latenessP999Ms: p999Ms - INTERVAL_MS,
      latenessMaxMs: maxMs - INTERVAL_MS,
      longestHoldMs,
      over1Ms,
      causes: causes.map((cause) => ({
        durationMs: Number(cause.durationMs.toFixed(3)),
        kind: cause.kind,
      })),
    };
  };

  try {
    unlinkSync(socketPath);
  } catch {
    // The path is free.
  }
  createServer((socket) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
      if (!text.includes('\n')) return;
      const command = text.trim();
      if (command === 'reset') {
        histogram.reset();
        causes.length = 0;
        longestHoldMs = 0;
        over1Ms = 0;
        socket.end(`${JSON.stringify(report())}\n`);
        return;
      }
      if (command.startsWith('hold ')) {
        const holdMs = Number(command.slice(5));
        const until = performance.now() + holdMs;
        while (performance.now() < until) {
          // Hold the main thread of Core on purpose.
        }
        socket.end(`${JSON.stringify(report())}\n`);
        return;
      }
      socket.end(`${JSON.stringify(report())}\n`);
    });
  }).listen(socketPath);
}
