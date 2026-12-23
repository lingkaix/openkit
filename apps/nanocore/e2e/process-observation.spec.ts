// openkit-test-platform: posix

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  readPosixProcess,
  readPosixProcessTree,
  samePosixProcessPresent,
} from '../../../tests/support/posix-process-observation.mjs';
import {
  findRetrievalKernelChildren,
  type PosixProcessIdentity,
} from './_lib/process-observation.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    readdirSync: vi.fn(actual.readdirSync),
  };
});

test('reads arguments only inside the target process subtree', () => {
  const rootPid = 4400;
  const kernelPid = 4401;
  const siblingPid = 4402;
  const dataRoot = '/tmp/openkit-nanocore-e2e-fixture';
  vi.mocked(readdirSync).mockImplementation((path) => [String(path).split('/')[2]] as never);
  const readFile = vi.mocked(readFileSync);
  readFile.mockImplementation((path, encoding) => {
    expect(encoding).toBe('utf8');
    const file = String(path);
    if (file === `/proc/${rootPid}/task/${rootPid}/children`) return `${kernelPid} `;
    if (file === `/proc/${kernelPid}/task/${kernelPid}/children`) return '';
    if (file.endsWith('/stat')) {
      const pid = Number(file.split('/')[2]);
      const ppid = pid === kernelPid ? rootPid : 1;
      return fakeStat(pid, ppid);
    }
    if (file.endsWith('/status')) {
      const pid = Number(file.split('/')[2]);
      const ppid = pid === kernelPid ? rootPid : 1;
      return `Name:\tfixture\nPPid:\t${ppid}\n`;
    }
    if (file === `/proc/${kernelPid}/cmdline`) {
      return [
        '/repo/target/debug/retrieval-kernel',
        'service',
        '--sources',
        dataRoot,
        '--store',
        join(dataRoot, 'workspaces', 'ws_fixture', 'indexes', 'retrieval'),
        '',
      ].join('\0');
    }
    if (file === `/proc/${rootPid}/cmdline`) return `node\0nanocore\0`;
    throw new Error(`unexpected process read: ${file}`);
  });

  const children = findRetrievalKernelChildren(rootPid, dataRoot);

  expect(children).toHaveLength(1);
  expect(children[0]?.pid).toBe(kernelPid);
  expect(
    readFile.mock.calls.filter(([path]) => String(path) === `/proc/${siblingPid}/cmdline`)
  ).toHaveLength(0);
});

test('waits for children spawned by every fixture thread without reading sibling arguments', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(readFileSync).mockImplementation(actual.readFileSync);
  vi.mocked(readdirSync).mockImplementation(actual.readdirSync);
  vi.mocked(readFileSync).mockClear();
  const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const fixture = spawn(process.execPath, [
    '-e',
    `
    const { spawn } = require('node:child_process');
    const { Worker } = require('node:worker_threads');
    const main = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    const worker = new Worker(\`
      const { spawn } = require('node:child_process');
      const { parentPort } = require('node:worker_threads');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      parentPort.postMessage(child.pid);
      parentPort.on('message', () => child.kill('SIGTERM'));
    \`, { eval: true });
    worker.once('message', pid => console.log(JSON.stringify({ main: main.pid, worker: pid })));
    process.stdin.on('data', command => {
      if (command.toString().trim() === 'main') main.kill('SIGTERM');
      else worker.postMessage('stop');
    });
  `,
  ]);
  let children: PosixProcessIdentity[] = [];
  try {
    const [chunk] = await once(fixture.stdout, 'data');
    const pids = JSON.parse(String(chunk)) as { main: number; worker: number };
    children = [pids.main, pids.worker].map((pid) => {
      const identity = readPosixProcess(pid) as PosixProcessIdentity | undefined;
      if (!identity) throw new Error('Fixture child identity is absent.');
      return identity;
    });
    if (!fixture.pid) throw new Error('Fixture root PID is absent.');
    const tree = readPosixProcessTree(fixture.pid) as PosixProcessIdentity[];
    expect(tree.map(({ pid }) => pid).sort()).toEqual([fixture.pid, pids.main, pids.worker].sort());
    const descendants = tree.filter(({ pid }) => pid !== fixture.pid);
    fixture.stdin.write('main\n');
    await waitUntil(() => !samePosixProcessPresent(children[0]));
    // This is the Web cancellation proof's all-recorded-incarnations exit predicate.
    expect(descendants.every((identity) => !samePosixProcessPresent(identity))).toBe(false);
    fixture.stdin.write('worker\n');
    await waitUntil(() => descendants.every((identity) => !samePosixProcessPresent(identity)));
    expect(
      vi
        .mocked(readFileSync)
        .mock.calls.filter(([path]) => String(path) === `/proc/${sibling.pid}/cmdline`)
    ).toHaveLength(0);
  } finally {
    for (const identity of children) {
      if (!samePosixProcessPresent(identity)) continue;
      try {
        process.kill(identity.pid, 'SIGKILL');
      } catch {
        /* Already reaped by the fixture. */
      }
    }
    const exits = [fixture, sibling].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    });
    await Promise.all(exits);
  }
}, 15_000);

/** Waits for an observed child exit without changing the process under observation. */
async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Fixture child did not exit.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fakeStat(pid: number, ppid: number): string {
  const fields = Array.from({ length: 20 }, () => '0');
  fields[0] = 'S';
  fields[1] = String(ppid);
  fields[19] = '123456';
  return `${pid} (fixture) ${fields.join(' ')}\n`;
}
