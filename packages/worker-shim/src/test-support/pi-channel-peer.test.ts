// openkit-test-platform: posix

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const peer = fileURLToPath(new URL('./pi-channel-peer.mjs', import.meta.url));

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

it('ends within two seconds after its parent ends', async () => {
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { spawn } from 'node:child_process';
        const peer = spawn(process.execPath, [${JSON.stringify(peer)}], {
          stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
        });
        const channel = peer.stdio[3];
        if (!channel) throw new Error('Pi channel peer started without fd 3.');
        channel.write('{"id":0}\\n');
        channel.once('data', () => {
          process.stdout.write(String(peer.pid) + '\\n');
        });
        setInterval(() => {}, 1000);
      `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  let peerPid = 0;
  try {
    peerPid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Pi channel peer parent did not report a pid.')),
        2000
      );
      let buffer = '';
      parent.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const line = buffer.split('\n')[0];
        if (line && /^[1-9]\d*$/u.test(line)) {
          clearTimeout(timer);
          resolve(Number(line));
        }
      });
      parent.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Pi channel peer parent ended before reporting a pid.'));
      });
    });
    parent.kill('SIGKILL');
    const deadline = Date.now() + 2000;
    while (!gone(peerPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(gone(peerPid)).toBe(true);
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    if (peerPid > 0 && !gone(peerPid)) process.kill(peerPid, 'SIGKILL');
  }
});
