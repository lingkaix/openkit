// openkit-test-platform: posix

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const peer = fileURLToPath(new URL('./pi-channel-peer.mjs', import.meta.url));

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state === 'Z';
  } catch {
    return false;
  }
}

function startParent() {
  return spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { spawn } from 'node:child_process';
        process.on('disconnect', () => process.exit(0));
        const peer = spawn(process.execPath, [${JSON.stringify(peer)}], {
          stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
          env: { ...process.env, PI_PEER_PARENT_PID: String(process.pid) },
        });
        process.stdout.write(String(peer.pid) + '\\n');
        const channel = peer.stdio[3];
        if (!channel) throw new Error('Pi channel peer started without fd 3.');
        channel.write('{"id":0}\\n');
        channel.once('data', () => {
          process.stdout.write('ready\\n');
        });
        setInterval(() => {}, 1000);
      `,
    ],
    { stdio: ['ipc', 'pipe', 'inherit'] }
  );
}

function lineReader(parent: ReturnType<typeof startParent>) {
  let buffer = '';
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  parent.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else lines.push(line);
    }
  });
  return async function readLine(match: (line: string) => boolean): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Pi channel peer parent did not report in time.')),
        2000
      );
      const take = (line: string) => {
        if (match(line)) {
          clearTimeout(timer);
          resolve(line);
          return;
        }
        waiters.push(take);
      };
      const queued = lines.findIndex(match);
      if (queued >= 0) {
        const [line] = lines.splice(queued, 1);
        clearTimeout(timer);
        resolve(line ?? '');
        return;
      }
      waiters.push(take);
      parent.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Pi channel peer parent ended before reporting.'));
      });
    });
  };
}

async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!gone(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(gone(pid)).toBe(true);
}

it('ends within two seconds after its parent ends', async () => {
  const parent = startParent();
  const readLine = lineReader(parent);
  let peerPid = 0;
  try {
    const pidLine = await readLine((line) => /^[1-9]\d*$/u.test(line));
    peerPid = Number(pidLine);
    await readLine((line) => line === 'ready');
    parent.kill('SIGKILL');
    await expectGone(peerPid);
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    if (peerPid > 0 && !gone(peerPid)) process.kill(peerPid, 'SIGKILL');
  }
});

it('ends when its parent is killed before the first channel answer', async () => {
  const parent = startParent();
  const readLine = lineReader(parent);
  let peerPid = 0;
  try {
    const pidLine = await readLine((line) => /^[1-9]\d*$/u.test(line));
    peerPid = Number(pidLine);
    parent.kill('SIGKILL');
    await expectGone(peerPid);
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    if (peerPid > 0 && !gone(peerPid)) process.kill(peerPid, 'SIGKILL');
  }
});
