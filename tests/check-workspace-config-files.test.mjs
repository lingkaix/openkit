import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_MODULES,
  checkWorkspaceConfigFiles,
  checkWorkspaceConfigFileText,
} from '../scripts/check-workspace-config-files.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('refuses workspace.jsonc in an unlisted production module', () => {
  const failures = checkWorkspaceConfigFileText(
    'apps/nanocore/src/workspace/live-reader.ts',
    `const path = join(root, 'config', 'workspace.jsonc');\n`
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /workspace\.jsonc/u);
  assert.match(failures[0], /ALLOWED_MODULES/u);
});

test('refuses data-sources.jsonc in an unlisted production module', () => {
  const failures = checkWorkspaceConfigFileText(
    'apps/nanocore/src/workspace/repository-supply.ts',
    `const id = \`workspaces/\${workspaceId}/data-sources.jsonc\`;\n`
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /data-sources\.jsonc/u);
  assert.match(failures[0], /ALLOWED_MODULES/u);
});

test('permits the explicit retired-file refusal module and ignores unit test paths', () => {
  assert.deepEqual(
    checkWorkspaceConfigFileText(
      'apps/nanocore/src/config/runtime-config-file-ops.ts',
      `if (parts[2] === 'workspace.jsonc' || parts[2] === 'data-sources.jsonc') throw new Error('retired');\n`
    ),
    []
  );
  assert.deepEqual(
    checkWorkspaceConfigFileText(
      'apps/nanocore/src/workspace/example.test.ts',
      `const path = 'workspaces/ws_1/config/workspace.jsonc';\n`
    ),
    []
  );
});

test('fails when an allowlist entry is stale or has no reason', () => {
  const stale = checkWorkspaceConfigFiles(REPO_ROOT, {
    ...ALLOWED_MODULES,
    'apps/nanocore/src/workspace/repository-supply.ts': 'stale allowance',
  });
  assert.ok(stale.failures.some((line) => line.includes('no longer references retired filenames')));

  const missingReason = checkWorkspaceConfigFileText(
    'apps/nanocore/src/config/runtime-config-file-ops.ts',
    `const x = 'workspace.jsonc';`,
    { 'apps/nanocore/src/config/runtime-config-file-ops.ts': '   ' }
  );
  assert.equal(missingReason.length, 1);
});

test('repository production sources satisfy the workspace config single-owner guard', () => {
  const result = checkWorkspaceConfigFiles(REPO_ROOT);
  assert.deepEqual(result.failures, []);
  assert.equal(result.allowedCount, Object.keys(ALLOWED_MODULES).length);
});
