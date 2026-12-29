import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_MODULES,
  ALLOWED_SERVER_USER_CONFIG_MODULES,
  checkDeletedSubmitGenerationText,
  checkServerUserConfigFileText,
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

test('refuses live server.jsonc and user.jsonc reintroduction in unlisted production modules', () => {
  const userFailures = checkServerUserConfigFileText(
    'apps/nanocore/src/knowledge/user-memory-service.ts',
    `const path = join(dataRoot, 'users', userId, 'config', 'user.jsonc');\n`
  );
  assert.equal(userFailures.length, 1);
  assert.match(userFailures[0], /user\.jsonc/u);
  assert.match(userFailures[0], /ALLOWED_SERVER_USER_CONFIG_MODULES/u);

  const serverFailures = checkServerUserConfigFileText(
    'apps/nanocore/src/knowledge/server-knowledge-service.ts',
    `const path = join(dataRoot, 'config', 'server.jsonc');\n`
  );
  assert.equal(serverFailures.length, 1);
  assert.match(serverFailures[0], /server\.jsonc/u);
  assert.match(serverFailures[0], /ALLOWED_SERVER_USER_CONFIG_MODULES/u);
});

test('permits the explicit retired-file refusal and marker/template modules and ignores unit tests', () => {
  assert.deepEqual(
    checkWorkspaceConfigFileText(
      'apps/nanocore/src/config/runtime-config-file-ops.ts',
      `if (parts[2] === 'workspace.jsonc' || parts[2] === 'data-sources.jsonc') throw new Error('retired');\n`
    ),
    []
  );
  assert.deepEqual(
    checkServerUserConfigFileText(
      'apps/nanocore/src/config/boot-config.ts',
      `return join(dataRoot, 'config', 'server.jsonc');\n`
    ),
    []
  );
  assert.deepEqual(
    checkServerUserConfigFileText(
      'apps/nanocore/src/config/fresh-core-defaults.ts',
      `const serverTemplatePath = findConfigTemplateFile('server.jsonc');\n`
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
  assert.deepEqual(
    checkServerUserConfigFileText(
      'apps/nanocore/src/knowledge/example.test.ts',
      `const path = 'users/u1/config/user.jsonc';\n`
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

  const staleServerUser = checkWorkspaceConfigFiles(REPO_ROOT, ALLOWED_MODULES, {
    ...ALLOWED_SERVER_USER_CONFIG_MODULES,
    'apps/nanocore/src/knowledge/user-memory-service.ts': 'stale allowance',
  });
  assert.ok(
    staleServerUser.failures.some((line) => line.includes('no longer references retired filenames'))
  );

  const missingReason = checkWorkspaceConfigFileText(
    'apps/nanocore/src/config/runtime-config-file-ops.ts',
    `const x = 'workspace.jsonc';`,
    { 'apps/nanocore/src/config/runtime-config-file-ops.ts': '   ' }
  );
  assert.equal(missingReason.length, 1);
});

test('refuses deleted submit-time generation substitution symbols in production modules', () => {
  const a = checkDeletedSubmitGenerationText(
    'apps/nanocore/src/config/configuration-candidate.ts',
    'export interface S2CandidateTarget { readonly targetGeneration: string; }\n'
  );
  assert.equal(a.length, 1);
  assert.match(a[0], /S2CandidateTarget/u);

  const b = checkDeletedSubmitGenerationText(
    'apps/nanocore/src/config/configuration-apply.ts',
    'targetGeneration: currentPrepared.s2Target.targetGeneration,\n'
  );
  assert.equal(b.length, 1);
  assert.match(b[0], /currentPrepared\.s2Target\.targetGeneration/u);

  const c = checkDeletedSubmitGenerationText(
    'apps/nanocore/src/config/agent-native-environment.ts',
    'targetGeneration: s2.targetGeneration,\n'
  );
  assert.equal(c.length, 1);
  assert.match(c[0], /targetGeneration: s2\.targetGeneration/u);

  assert.deepEqual(
    checkDeletedSubmitGenerationText(
      'apps/nanocore/src/config/configuration-apply.test.ts',
      'targetGeneration: currentPrepared.s2Target.targetGeneration,\n'
    ),
    []
  );
});

test('repository production sources satisfy the config file single-owner guard', () => {
  const result = checkWorkspaceConfigFiles(REPO_ROOT);
  assert.deepEqual(result.failures, []);
  assert.equal(result.allowedCount, Object.keys(ALLOWED_MODULES).length);
  assert.equal(
    result.allowedServerUserCount,
    Object.keys(ALLOWED_SERVER_USER_CONFIG_MODULES).length
  );
});
