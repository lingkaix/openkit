#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const OMNI_REPOSITORY = 'https://github.com/lingkaix/omni-knowledge.git';
export const OMNI_COMMIT = '684fb7fa0774a577c478ddb8c6ac3cb444a74dc4';
export const OMNI_VERSION = 'omni 0.1.0';

const plan = {
  repository: OMNI_REPOSITORY,
  commit: OMNI_COMMIT,
  expectedVersion: OMNI_VERSION,
  evidenceCommand: 'omni validate --help',
};

if (process.argv.includes('--print-plan')) {
  console.log(JSON.stringify(plan, null, 2));
} else {
  const root = mkdtempSync(join(tmpdir(), 'omni-pin-'));
  const source = join(root, 'source');
  execFileSync('git', ['clone', '--no-checkout', OMNI_REPOSITORY, source], { stdio: 'inherit' });
  execFileSync('git', ['-C', source, 'checkout', '--detach', OMNI_COMMIT], { stdio: 'inherit' });
  execFileSync('cargo', ['build', '--locked', '--release', '--bin', 'omni'], {
    cwd: source,
    stdio: 'inherit',
  });
  const binary = join(source, 'target', 'release', 'omni');
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
  if (version !== OMNI_VERSION) throw new Error(`pinned Omni version mismatch: ${version}`);
  const help = execFileSync(binary, ['validate', '--help'], { encoding: 'utf8' });
  if (!/validate/u.test(help)) throw new Error('pinned Omni does not expose validate help');
  console.log(`pinned Omni ${OMNI_COMMIT}: ${version}; validate help exposed`);
}
