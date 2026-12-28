// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { startProgram } from './program-process.js';

const fixture = new URL('../test-support/connection.mjs', import.meta.url);

async function launch() {
  const session = randomUUID();
  const first = Promise.withResolvers<Buffer>();
  const messages: string[] = [];
  const done = Promise.withResolvers<void>();
  let started = false;
  const program = startProgram(fixture, session, (frame) => {
    if (!started) first.resolve(frame);
    else {
      messages.push(frame.toString());
      if (messages.length === 2) done.resolve();
    }
    started = true;
  });
  const timer = setTimeout(program.stopNow, 10_000);
  void program.exit.then(() => {
    clearTimeout(timer);
    if (!started) first.reject(new Error('Program exited before initialization'));
  });
  const hello = JSON.parse((await first.promise).toString());
  return { program, session, hello, messages, done };
}

it('gives one bundled program only the complete permission list and an empty environment', async () => {
  const { program, session, hello } = await launch();
  try {
    expect(hello.params.session).toBe(session);
    expect(hello.params.program.args).toEqual([
      '--permission',
      '--allow-net',
      `--allow-fs-read=${fileURLToPath(fixture)}`,
      '--max-old-space-size=128',
    ]);
    expect(hello.params.program.environment).toEqual([]);
    expect(hello.params.program.spawn).toBe('ChildProcess');
    expect(hello.params.program.ffi).toBe('FFI');
  } finally {
    program.close();
    expect(await program.exit).toBe('exited');
  }
}, 15_000);

it('reads split UTF-8 and adjacent frames and ends on closed input', async () => {
  const { program, messages, done } = await launch();
  try {
    expect(program.write('split')).toBe(true);
    await Promise.race([program.exit, done.promise]);
    expect(messages).toEqual(['{"text":"🌍"}', '{}']);
  } finally {
    program.close();
    expect(await program.exit).toBe('exited');
  }
}, 15_000);

it('stops a program without waiting for the newline of an oversized frame', async () => {
  const { program, messages } = await launch();
  program.write('oversize');
  expect(await program.exit).toBe('exited');
  expect(messages).toEqual([]);
}, 5000);

it('after an immediate stop hands over nothing, even before it has evidence of exit', async () => {
  const { program } = await launch();
  program.write('wait');
  const payload = 'x'.repeat(63_000);
  let written = 0;
  while (written < 100 && program.write(payload)) written++;
  program.stopNow();
  expect(written).toBeLessThan(100);
  expect(program.write('split')).toBe(false);
  expect(await program.exit).toBe('exited');
  program.stopNow();
  expect(program.write('split')).toBe(false);
}, 5000);
