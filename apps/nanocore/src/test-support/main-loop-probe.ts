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
