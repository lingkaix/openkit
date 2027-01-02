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

test('keeps Config and Policy head and history reads with their SQL owners', () => {
  const config = 'apps/nanocore/src/config/config-spine-sql.ts';
  const policy = 'apps/nanocore/src/policy/policy-head-read.ts';
  const revisions = 'apps/nanocore/src/policy/policy-revision-sql.ts';
  for (const [table, owner, other] of [
    ['config_heads', config, policy],
    ['config_revisions', config, revisions],
    ['policy_heads', policy, config],
    ['policy_revisions', revisions, config],
  ]) {
    for (const verb of ['FROM', 'JOIN']) {
      const sql = `${verb} ${table}`;
      assert.deepEqual(checkWorkspaceConfigFileText(owner, sql), []);
      assert.equal(checkWorkspaceConfigFileText(other, sql).length, 1, sql);
    }
  }
  assert.deepEqual(
    checkWorkspaceConfigFileText(
      'apps/nanocore/src/config/config-copy.ts',
      "['config_heads', 'config_revisions']"
    ),
    []
  );
});

test('rejects name-only activation, duplicate Server Policy and a second Boot sequence', () => {
  const opener = 'apps/nanocore/src/test-support/runtime-config.ts';
  for (const [path, source] of [
    [
      'apps/nanocore/src/config/config-operation-implementations.ts',
      'existing.config.workspace.name === name',
    ],
    ['apps/nanocore/src/config/runtime-config.ts', 'compiledServerPolicy'],
    [opener, 'const startup = loadStartupBootAndConfig({});\ncreateRuntimeConfigManager({});'],
  ])
    assert.equal(checkWorkspaceConfigFileText(path, source).length, 1, path);
  assert.deepEqual(checkWorkspaceConfigFileText(opener, 'createRuntimeConfigManager({});'), []);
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
    'apps/nanocore/src/workspace/live-reader.ts',
    `const x = 'workspace.jsonc';`,
    { 'apps/nanocore/src/workspace/live-reader.ts': '   ' }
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

test('blocks retired file configuration operations, services and loaders in production', () => {
  const account = 'apps/nanocore/src/llm/provider-subscription-account-record.ts';
  const config = 'apps/nanocore/src/config';
  for (const [path, text] of [
    [account, 'readProviderSubscriptionAccountRecordFromDisk(root, pair)'],
    [account, 'requireProviderSubscriptionAccountRecordFromDisk(root, pair)'],
    [account, 'parseProviderSubscriptionAccountRecord(document)'],
    [`${config}/runtime-config-files.ts`, ''],
    [`${config}/configuration-candidate.ts`, 'AuthoredAgentConfigSchema.safeParse(document)'],
    [`${config}/configuration-apply.ts`, 'prepared.current.read.file.id'],
    [`${config}/config-view-cache.ts`, ''],
    [`${config}/model-presets.ts`, 'function modelPresetsConfigPath() {}'],
    [`${config}/runtime-config.ts`, 'function providerCredentialHandoverRequired() {}'],
    ['apps/nanocore/src/composition/hosts.ts', 'runtimeConfig.bindNanoHostTransportFence(fence)'],
    [`${config}/openkit-config.ts`, 'function parseConfigText(text) {}'],
    ['apps/nanocore/src/storage/file-worker-entry.ts', "case 'config-read-tree':"],
    ['packages/protocol/src/operations.ts', "'runtime.file-read'"],
    ['apps/nanocore/src/policy/configuration.ts', 'new RuntimeConfigFileService()'],
  ]) {
    assert.equal(checkWorkspaceConfigFileText(path, text).length, 1, path);
  }
  assert.deepEqual(
    checkWorkspaceConfigFileText(
      `${config}/runtime-config.ts`,
      "['runtime.schemas', 'runtime.tls-renew']"
    ),
    []
  );
  assert.deepEqual(
    checkWorkspaceConfigFileText(`${config}/runtime-config.test.ts`, "'runtime.reload'"),
    []
  );
});

test('configuration publication refuses retired publishers, copied review schemas and count substitutions', () => {
  const core = 'apps/nanocore/src';
  for (const [path, source] of [
    [`${core}/config/config-kind-descriptors.ts`, 'applyTextConfigChangeInTx'],
    [`${core}/catalog/supply-storage.ts`, 'hasConfigurationAuthority: true,'],
    [`${core}/generative-kernel/light-app-operations.ts`, 'function authorizeSupply('],
    [`${core}/config/agent-native-environment.ts`, "actorRef: { kind: 'user', id: actor.userId },"],
    [`${core}/config/config-bundle.ts`, 'args.expectedRevisions'],
    [`${core}/config/config-storage-operations.ts`, 'ConfigReadSetPayloadSchema'],
    [
      `${core}/worker-environments/worker-environment-storage-ops.ts`,
      'retainedWorkerEnvConfigSchema',
    ],
    [
      `${core}/workspace/repository-supply.ts`,
      'expectedTargetGeneration: current.targetGeneration',
    ],
    [`${core}/catalog/supply-catalog-sql.ts`, 'current.revisionCount !== input.expectedRevision'],
    [`${core}/llm/provider-subscription-sql.ts`, 'expectedRevisionId: currentHeadId'],
    ['apps/web/src/screens/settings/outside-systems-model.ts', 'state.observedCatalogRevision + 1'],
    ['packages/config-schema/src/catalog.ts', 'GatewayConfigSchema.parse(raw)'],
    ['packages/config-schema/src/gateway.ts', 'function addLogicalRouteGraphIssues() {}'],
    ['packages/config-schema/src/catalog.ts', 'ModelPresetsConfigSchema.parse(raw)'],
    [`${core}/config/configuration-candidate.ts`, 'GatewayLogicalModelSchema.parse(raw)'],
    [`${core}/config/configuration-candidate.ts`, 'modelMetadata: ProviderModelMetadataSchema'],
  ])
    assert.equal(checkWorkspaceConfigFileText(path, source).length, 1, path);
  assert.deepEqual(
    checkWorkspaceConfigFileText(`${core}/config/config-bundle.ts`, 'args.expectedReadSets'),
    []
  );
});

test('Server marker and template modules cannot read a User file', () => {
  for (const path of Object.keys(ALLOWED_SERVER_USER_CONFIG_MODULES)) {
    assert.equal(checkServerUserConfigFileText(path, "join(dir,'user.jsonc')").length, 1, path);
  }
});
