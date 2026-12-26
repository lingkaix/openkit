import { connect } from 'node:net';

export interface MainLoopProbeReport {
  readonly intervalMs: number;
  readonly samples: number;
  readonly p99Ms: number;
  readonly p999Ms: number;
  readonly maxMs: number;
  readonly latenessP99Ms: number;
  readonly latenessP999Ms: number;
  readonly latenessMaxMs: number;
  readonly longestHoldMs: number;
  readonly over1Ms: number;
  readonly causes: readonly { readonly durationMs: number; readonly kind: string }[];
}

/** Asks the probe inside the Core process for the numbers of that process main thread. */
export function askMainLoopProbe(
  socketPath: string,
  command: string
): Promise<MainLoopProbeReport> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let text = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${command}\n`));
    socket.on('data', (chunk) => {
      text += chunk;
    });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        resolve(JSON.parse(text) as MainLoopProbeReport);
      } catch (error) {
        reject(error);
      }
    });
  });
}

const line = (name: string, seen: MainLoopProbeReport) =>
  `${name} samples=${seen.samples} raw_p99=${seen.p99Ms.toFixed(3)}ms raw_p99.9=${seen.p999Ms.toFixed(3)}ms raw_max=${seen.maxMs.toFixed(3)}ms lateness_p99=${seen.latenessP99Ms.toFixed(3)}ms lateness_p99.9=${seen.latenessP999Ms.toFixed(3)}ms lateness_max=${seen.latenessMaxMs.toFixed(3)}ms longest_hold_ms=${seen.longestHoldMs.toFixed(3)} over1ms=${seen.over1Ms} causes=${seen.causes.map((cause) => `${cause.kind}:${cause.durationMs}`).join(',') || 'none'}`;

/** The empty process shows the machine load. The budget applies to Core alone. */
export function formatMainLoopReport(
  seen: MainLoopProbeReport,
  floor: MainLoopProbeReport
): string {
  const misses = [
    seen.latenessP99Ms > 5 ? 'lateness p99 over 5 ms budget' : '',
    seen.latenessP999Ms > 10 ? 'lateness p99.9 over 10 ms budget' : '',
  ].filter(Boolean);
  return `budget_lateness=5/10ms ${line('core', seen)} ${line('empty', floor)} miss=${misses.join('; ') || 'none'}`;
}
