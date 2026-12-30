import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { administratorCliCommand } from '../../scripts/check-generated-files.mjs';

/** A local history with an initial main commit and a fixture-only author. */
export function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-change-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    });
    assert.equal(r.status, 0);
    return r.stdout.trim();
  };
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  writeFileSync(join(dir, 'README.md'), 'fixture\n');
  return { dir, git, commit, base: commit('base') };
}

/** Give a synthetic release its own buildable CLI source, using the real bundle arguments. */
export function prepareOperationsSource(dir) {
  const [bin, ...args] = administratorCliCommand();
  const options = { cwd: dir, stdio: 'pipe' };
  const { packageManager } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      packageManager,
      scripts: { 'bundle:openkit': `'${bin.replaceAll("'", "'\\''")}' ${args.join(' ')}` },
    })
  );
  execFileSync('pnpm', ['install', '--lockfile-only', '--offline', '--ignore-scripts'], options);
  mkdirSync(join(dir, 'skills/openkit-ops'), { recursive: true });
  writeFileSync(
    join(dir, 'skills/openkit-cli.mjs'),
    `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'ops search workspace') process.exit(1);
console.log(JSON.stringify({ok:true,command:"ops.search",data:[{id:"workspace.list"}],source:"fixture"}));
`
  );
}
