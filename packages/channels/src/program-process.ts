import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHANNEL_FRAME_BYTES } from '@openkit/protocol/channel';

/** Worker only. The file is selected from this release's programs, never from connection settings. */
export function startProgram(file: URL, session: string, receive: (frame: Buffer) => void) {
  const script = fileURLToPath(file);
  const child = spawn(
    process.execPath,
    [
      '--permission',
      '--allow-net',
      `--allow-fs-read=${script}`,
      '--max-old-space-size=128',
      script,
      session,
    ],
    { env: {}, stdio: ['pipe', 'pipe', 'ignore'], shell: false }
  );
  let ended = false;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let pending = Buffer.alloc(0);

  function signal(kind: 'SIGTERM' | 'SIGKILL') {
    if (
      !ended &&
      child.pid &&
      child.pid > 0 &&
      child.exitCode === null &&
      child.signalCode === null
    )
      child.kill(kind);
  }
  function stopNow() {
    stopping = true;
    clearTimeout(timer);
    signal('SIGKILL');
  }
  const exit = new Promise<'exited' | 'not-started'>((resolve) => {
    child.once('exit', () => {
      ended = true;
      clearTimeout(timer);
      resolve('exited');
    });
    child.on('error', () => {
      // A failed signal is not proof that a process ended. A failed spawn has no child.
      if (child.pid === undefined) {
        ended = true;
        clearTimeout(timer);
        resolve('not-started');
      }
    });
  });
  child.stdin.on('error', stopNow);
  child.stdout.on('error', stopNow);
  child.stdout.on('data', (chunk: Buffer) => {
    if (ended || stopping) return;
    let start = 0;
    while (start < chunk.length && !ended && !stopping) {
      const newline = chunk.indexOf(10, start);
      const slice = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      if (pending.length + slice.length > CHANNEL_FRAME_BYTES || slice.includes(13))
        return stopNow();
      pending = Buffer.concat([pending, slice]);
      if (newline < 0) break;
      const line = pending;
      pending = Buffer.alloc(0);
      receive(line);
      start = newline + 1;
    }
  });

  return {
    exit,
    stopNow,
    // The caller drains the last outstanding result before beginning ordinary shutdown.
    close() {
      if (ended || stopping) return;
      stopping = true;
      child.stdin.end();
      timer = setTimeout(() => {
        if (ended) return;
        signal('SIGTERM');
        timer = setTimeout(stopNow, 5000);
      }, 5000);
    },
    write(reply: unknown) {
      if (stopping || ended || !child.stdin.writable || child.stdin.writableNeedDrain) return false;
      const line = JSON.stringify(reply);
      if (Buffer.byteLength(line) > CHANNEL_FRAME_BYTES) return false;
      child.stdin.write(`${line}\n`);
      return true;
    },
  };
}
