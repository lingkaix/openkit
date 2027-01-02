// openkit-test-platform: posix
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { retrievalExecutable } from './retrieval-service.js';

const roots: string[] = [];
const previousEnv = process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;

afterEach(() => {
  if (previousEnv === undefined) delete process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
  else process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = previousEnv;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('retrievalExecutable selection (retrieval-kernel-test-selection-rc9)', () => {
  it('uses OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE when explicitly configured to a valid executable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-rk-select-'));
    roots.push(root);
    const selected = join(root, 'custom-retrieval-kernel');
    writeFileSync(selected, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(selected, 0o755);

    process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = selected;
    await expect(retrievalExecutable()).resolves.toBe(selected);
  });

  it('refuses a missing OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE with an explicit diagnostic instead of falling back', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-rk-missing-'));
    roots.push(root);
    const missing = join(root, 'absent-retrieval-kernel');

    process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = missing;
    await expect(retrievalExecutable()).rejects.toThrow(/OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE/);
  });

  it('refuses a non-executable OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE instead of falling back', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-rk-nonexec-'));
    roots.push(root);
    const nonExec = join(root, 'nonexec-retrieval-kernel');
    writeFileSync(nonExec, 'not executable\n', 'utf8');
    chmodSync(nonExec, 0o644);

    process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = nonExec;
    await expect(retrievalExecutable()).rejects.toThrow(/OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE/);
  });

  it('preserves packaged or repository default resolution when OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE is unset', async () => {
    delete process.env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE;
    const resolved = await retrievalExecutable();
    const expectedRepoDebug = fileURLToPath(
      new URL('../../../../target/debug/retrieval-kernel', import.meta.url)
    );
    const expected = existsSync('/usr/local/bin/retrieval-kernel')
      ? '/usr/local/bin/retrieval-kernel'
      : expectedRepoDebug;
    expect(resolved).toBe(expected);
  });
});
