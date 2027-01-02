// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  administratorCliFailure,
  protocolJsonSchemaFailures,
} from '../scripts/check-generated-files.mjs';
import { REPO_CHECKS } from '../scripts/check-repo.mjs';

function fixtureRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function administratorCliFixture(t) {
  const root = fixtureRoot(t, 'openkit-cli-freshness-');
  mkdirSync(join(root, 'skills/openkit-ops/scripts'), { recursive: true });
  copyFileSync('package.json', join(root, 'package.json'));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  symlinkSync(resolve('apps'), join(root, 'apps'), 'dir');
  for (const file of [
    'openkit-cli.mjs',
    'openkit-model-catalog.mjs',
    'openkit-operations.mjs',
    'openkit-secrets.mjs',
  ])
    symlinkSync(resolve('skills', file), join(root, 'skills', file));
  return root;
}

function protocolFixture(t) {
  const root = fixtureRoot(t, 'openkit-schema-freshness-');
  const protocol = join(root, 'packages/protocol');
  mkdirSync(join(protocol, 'scripts'), { recursive: true });
  mkdirSync(join(protocol, 'generated'), { recursive: true });
  for (const file of ['package.json', 'tsconfig.json'])
    copyFileSync(join('packages/protocol', file), join(protocol, file));
  symlinkSync(resolve('packages/protocol/node_modules'), join(protocol, 'node_modules'), 'dir');
  symlinkSync(resolve('packages/protocol/src'), join(protocol, 'src'), 'dir');
  symlinkSync(
    resolve('packages/protocol/scripts/generate-json-schema.ts'),
    join(protocol, 'scripts/generate-json-schema.ts')
  );
  cpSync(
    resolve('packages/protocol/generated/json-schema'),
    join(protocol, 'generated/json-schema'),
    { recursive: true }
  );
  return root;
}

test('check:repo compares generated files after building their inputs', () => {
  const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts['check:repo'];
  assert.match(script, /node scripts\/check-repo\.mjs\b/u);
  const commands = REPO_CHECKS.map((entry) => entry.command.join(' '));
  const build = commands.findIndex((cmd) =>
    cmd.includes('turbo run build --filter=@openkit/nanocore^...')
  );
  const nanoCoreBuild = commands.indexOf('pnpm --filter @openkit/nanocore build');
  const freshness = commands.indexOf('node scripts/check-generated-files.mjs');
  const testTypes = commands.indexOf('node scripts/check-test-types.mjs');

  assert.ok(build !== -1, 'check:repo builds generated-file package inputs');
  assert.ok(nanoCoreBuild !== -1, 'check:repo builds the NanoCore CLI input');
  assert.ok(freshness !== -1, 'check:repo runs the generated-file freshness check');
  assert.ok(build < nanoCoreBuild, 'the NanoCore input build runs after its package inputs');
  assert.ok(nanoCoreBuild < freshness, 'the freshness check runs after every input build');
  assert.ok(freshness < testTypes, 'stale generated files fail before later repository checks');
  assert.ok(
    REPO_CHECKS[nanoCoreBuild].deps.includes(REPO_CHECKS[build].name),
    'the NanoCore input build waits for its package inputs'
  );
  assert.ok(
    REPO_CHECKS[freshness].deps.includes(REPO_CHECKS[build].name) &&
      REPO_CHECKS[freshness].deps.includes(REPO_CHECKS[nanoCoreBuild].name),
    'the freshness check depends on every input build'
  );
});

test('the repository build creates a fresh executable before checking its bytes and reachability', async (t) => {
  const root = administratorCliFixture(t);
  const path = join(root, 'skills/openkit-ops/scripts/openkit');
  assert.equal(existsSync(path), false);
  const writer = REPO_CHECKS.find((entry) => entry.name === 'bundle-openkit');
  const [bin, ...args] = writer.command;
  for (const name of ['check-generated-files', 'validate-agent-interface-reachability']) {
    assert.ok(REPO_CHECKS.find((entry) => entry.name === name).deps.includes(writer.name));
  }
  execFileSync(bin, args, { cwd: root });
  assert.notEqual(statSync(path).mode & 0o111, 0);
  assert.equal(await administratorCliFailure(root), undefined);
});

test('administrator CLI freshness accepts current bytes and rejects a stale copy', async (t) => {
  const root = administratorCliFixture(t);
  const bundle = join(root, 'skills/openkit-ops/scripts/openkit');

  copyFileSync('skills/openkit-ops/scripts/openkit', bundle);
  assert.equal(await administratorCliFailure(root), undefined);

  writeFileSync(bundle, 'stale\n');
  assert.match(
    await administratorCliFailure(root),
    /skills\/openkit-ops\/scripts\/openkit is stale/u
  );
});

test('protocol JSON Schema freshness accepts current bytes and rejects a stale copy', (t) => {
  const root = protocolFixture(t);

  assert.deepEqual(protocolJsonSchemaFailures(root), []);

  writeFileSync(join(root, 'packages/protocol/generated/json-schema/turn.schema.json'), 'stale\n');
  const failures = protocolJsonSchemaFailures(root);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /turn\.schema\.json is stale/u);
  assert.match(failures[0], /generate:schema/u);
});
