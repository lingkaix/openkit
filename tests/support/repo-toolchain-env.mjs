import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Put the repository-pinned Node and pnpm binary directories ahead of any version-manager
 * shim in one environment. A shim dispatched by working directory falls back to the
 * developer's global tool set inside a fixture workspace outside the repository, and that
 * set need not provide the pinned pnpm. Without a mise-managed pin the ambient resolution
 * stands: the test execution image already provides both tools on PATH.
 *
 * @param {NodeJS.ProcessEnv} [base] Environment to extend, normally process.env.
 * @returns {NodeJS.ProcessEnv} A copy whose PATH leads with the pinned toolchain.
 */
export function repoToolchainEnv(base = process.env) {
  const env = { ...base };
  const pinned = [];
  const probe = spawnSync('mise', ['bin-paths'], { cwd: root, encoding: 'utf8' });
  if (!probe.error && probe.status === 0)
    for (const line of probe.stdout.split('\n')) {
      const directory = line.trim();
      if (directory && existsSync(directory)) pinned.push(directory);
    }
  env.PATH = [...pinned, dirname(process.execPath), env.PATH].filter(Boolean).join(':');
  return env;
}
