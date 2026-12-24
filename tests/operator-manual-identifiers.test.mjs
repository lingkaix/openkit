import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const manuals = join('skills', 'openkit-ops', 'references');
const words = '[a-z][a-z0-9]*';

/**
 * Backticked identifiers of a manual that an operator can look for in a response, a log or the
 * operation catalog: error and event codes (`goal_domain_invalid`) and operation IDs (`task.start`).
 */
function identifiers(text) {
  const code = new RegExp(`^${words}(?:_[a-z0-9]+)+$`);
  const operation = new RegExp(`^${words}(?:-[a-z0-9]+)*\\.${words}(?:-[a-z0-9]+)*$`);
  return [...text.matchAll(/`([^`\s]+)`/g)]
    .map(([, token]) => token)
    .filter((token) => code.test(token) || operation.test(token));
}

/** The text of all tracked product source, without tests. */
function productSource() {
  return execFileSync('git', ['ls-files', 'apps', 'packages', 'scripts', 'containers', 'skills'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\n')
    .filter((file) => /\.(?:[cm]?js|tsx?|jsonc?|py|rs|sh|service|yml)$/.test(file))
    .filter((file) => !/\.test\.|\/tests?\//.test(file) && existsSync(join(repoRoot, file)))
    .map((file) => readFileSync(join(repoRoot, file), 'utf8'))
    .join('\n');
}

// Names that no source file spells out: the three presets, which the code builds from their parts,
// and names of other products.
const unspelled = new Set([
  'context-preset.agent-initiated',
  'context-preset.owner-direct',
  'context-preset.workspace-members',
  'dist.tarball',
  'dokploy.application',
  'dokploy.environment',
  'dokploy.project',
]);

test('the operator manuals name only error codes and operations that the product has', () => {
  const source = productSource();
  const missing = readdirSync(join(repoRoot, manuals))
    .filter((file) => file.endsWith('.md'))
    .flatMap((file) =>
      identifiers(readFileSync(join(repoRoot, manuals, file), 'utf8'))
        .filter((token) => !unspelled.has(token) && !source.includes(token))
        .map((token) => `${file}: ${token}`)
    );
  assert.deepEqual(missing, []);
});
