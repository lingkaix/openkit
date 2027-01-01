import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-doc-paths.mjs', import.meta.url));

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * @param {Record<string, string>} tracked
 * @param {Record<string, string>} [untracked]
 */
function check(tracked, untracked = {}) {
  const root = mkdtempSync(join(tmpdir(), 'check-doc-paths-'));
  try {
    write(root, 'package.json', '{}\n');
    write(root, 'apps/nanocore/package.json', '{}\n');
    write(root, 'apps/nanocore/src/config/present.ts', 'export {};\n');
    write(root, 'apps/nanocore/scripts/local.mjs', 'export {};\n');
    write(root, 'scripts/repo-tool.mjs', 'export {};\n');
    for (const [path, text] of Object.entries(tracked)) write(root, path, text);
    const git = { cwd: root, encoding: 'utf8', env: { ...process.env } };
    delete git.env.GIT_DIR;
    delete git.env.GIT_WORK_TREE;
    spawnSync('git', ['init', '-q'], git);
    spawnSync('git', ['add', '-A'], git);
    for (const [path, text] of Object.entries(untracked)) write(root, path, text);
    return spawnSync(process.execPath, [script, '--root', root], git);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a cited file that exists passes', () => {
  const result = check({
    'apps/nanocore/src/providers/README.md':
      'See `apps/nanocore/src/config/present.ts` and `src/config/present.ts`.\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /every cited repository path exists/);
});

test('a missing file fails and names the guide line', () => {
  const result = check({
    'apps/nanocore/src/providers/README.md':
      'Run `src/config/providers-loader.test.ts` from the package.\n',
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /apps\/nanocore\/src\/providers\/README\.md:1: missing path src\/config\/providers-loader\.test\.ts/
  );
});

test('a path inside a command span fails when the file is absent', () => {
  const result = check({
    'apps/nanocore/README.md':
      'Run `pnpm --filter @openkit/nanocore exec vitest run src/config/missing.test.ts`.\n',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing path src\/config\/missing\.test\.ts/);
});

test('scripts resolve to the nearest scripts directory, then the repository scripts', () => {
  const local = check({
    'apps/nanocore/README.md': 'Use `scripts/local.mjs` and `scripts/repo-tool.mjs`.\n',
  });
  assert.equal(local.status, 0, local.stderr);
  const missing = check({
    'apps/nanocore/README.md': 'Use `scripts/gone.mjs`.\n',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing path scripts\/gone\.mjs/);
});

test('history, examples, comments, and untracked files are not current citations', () => {
  const result = check(
    {
      'docs/decisions/old.md': 'Removed `apps/nanocore/src/config/gone.ts`.\n',
      'docs/audits/old.md': 'Saw `apps/missing.ts`.\n',
      'docs/roles/writer.md': 'Records use `docs/decisions/YYYYMMDD-short_name.md`.\n',
      'apps/nanocore/README.md':
        'The path `apps/missing.ts` is not a repository path.\n<!-- `apps/also-missing.ts` -->\n',
      'skills/guide.md': 'Run `./install.sh` from the archive.\n',
    },
    { 'apps/nanocore/UNTRACKED.md': 'See `apps/untracked-missing.ts`.\n' }
  );
  assert.equal(result.status, 0, result.stderr);
});

test('a module guide under src catches a missing relative file', () => {
  const result = check({
    'apps/nanocore/src/providers/README.md': 'See `../config/gone.ts`.\n',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing path \.\.\/config\/gone\.ts/);
});
