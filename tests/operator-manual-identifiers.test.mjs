import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { INTENTIONALLY_UNWIRED_OPERATIONS } from '../apps/nanocore/dist/operation-invocation.js';
import * as appSchemas from '../packages/app-api-schemas/dist/index.js';
import { ChannelErrorSchema } from '../packages/protocol/dist/channel.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const manuals = join('skills', 'openkit-ops', 'references');
const words = '[a-z][a-z0-9]*';
const identifierCharacter = /^[A-Za-z0-9_.-]$/;

// Nested configuration field paths are dotted but are not operation identifiers.
const nestedConfigurationFields = new Set([
  'changes.proposed',
  'runtime.image',
  'runtime.binaries',
  'replacement.statements',
  'server.jsonc.policy.mediation',
  'server.jsonc.providers',
  'workspace.policy.mediation',
]);

// File extensions and hostnames are not operation identifiers.
const nonOperationSuffix =
  /\.(?:json|jsonc|md|ts|tsx|js|mjs|cjs|rs|toml|yaml|yml|txt|sh|py|png|jpg|jpeg|pdf|tar|gz|tgz|zst|sqlite|db|lock|service|socket|timer|conf|env|key|pem|crt|log|html|css|svg|wasm|node|zip|bak|old|tmp|example|local|internal|com|org|io|dev|net|app|localhost|invalid)$/i;

/**
 * Backticked identifiers of a manual that an operator can look for in a response, a log or the
 * operation catalog: error and event codes (`goal_domain_invalid`) and two- or multi-segment
 * operation IDs (`task.start`, `knowledge.notebook.update`).
 */
function identifiers(text, channelGuide) {
  const code = new RegExp(`^${words}(?:_[a-z0-9]+)+$`);
  const operation = new RegExp(`^${words}(?:-[a-z0-9]+)*(?:\\.${words}(?:-[a-z0-9]+)*)+$`);
  return [...text.matchAll(/`([^`\s]+)`/g)]
    .map(([, token]) => token)
    .filter((token) => !nestedConfigurationFields.has(token))
    .filter(
      (token) =>
        (channelGuide && token.startsWith('data.')) ||
        code.test(token) ||
        (operation.test(token) && !nonOperationSuffix.test(token))
    );
}

/** True when source contains the complete identifier, not only a prefix inside a longer one. */
function sourceHasIdentifier(source, token) {
  let index = source.indexOf(token);
  while (index !== -1) {
    const before = index === 0 ? '' : source[index - 1];
    const after = source[index + token.length] ?? '';
    if (!identifierCharacter.test(before) && !identifierCharacter.test(after)) return true;
    index = source.indexOf(token, index + 1);
  }
  return false;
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
  'dokploy.application.id',
  'dokploy.environment',
  'dokploy.environment.id',
  'dokploy.organization.id',
  'dokploy.project',
  'dokploy.project.id',
]);

const channelErrorFields = new Set(
  ChannelErrorSchema.options.flatMap(({ shape }) =>
    shape.data ? Object.keys(shape.data.shape).map((name) => `data.${name}`) : []
  )
);

function missingIdentifiers(file, text, source) {
  const channelGuide = file === 'channel-program.en.md';
  return identifiers(text, channelGuide).filter((token) => {
    if (channelGuide && token.startsWith('data.')) return !channelErrorFields.has(token);
    return !unspelled.has(token) && !sourceHasIdentifier(source, token);
  });
}

/** Routes mentioned in manuals that are served or explicitly documented as rejected by NanoCore. */
function validateManualApiRoutes(text, unwiredOperations = INTENTIONALLY_UNWIRED_OPERATIONS) {
  const errors = [];
  const definitions = appSchemas.OPERATION_DEFINITIONS;
  const knownNonOperationRoutes = new Set([
    '/api',
    '/api/health',
    '/api/channels/program',
    '/api/meta',
    '/api/openapi.json',
    '/api/worker-capabilities/*',
  ]);
  for (const [, route] of text.matchAll(/(?<![A-Za-z0-9_.-])(\/api(?:\/[A-Za-z0-9_.:{}*-]+)*)/g)) {
    const clean = route.replace(/\.$/, '');
    if (clean.startsWith('/api/app/operations/')) {
      const id = clean.slice('/api/app/operations/'.length);
      if (!Object.hasOwn(definitions, id)) {
        errors.push(`unknown operation route ${clean}`);
      } else if (Object.hasOwn(unwiredOperations, id)) {
        errors.push(`unwired operation route ${clean}`);
      }
    } else if (!knownNonOperationRoutes.has(clean)) {
      errors.push(`unknown API route ${clean}`);
    }
  }
  return errors;
}

test('the operator manuals name only error codes, multi-segment operations, and API routes that the product has (catches DR1)', () => {
  const source = productSource();
  const files = readdirSync(join(repoRoot, manuals)).filter((file) => file.endsWith('.md'));
  const missing = files.flatMap((file) =>
    missingIdentifiers(file, readFileSync(join(repoRoot, manuals, file), 'utf8'), source).map(
      (token) => `${file}: ${token}`
    )
  );
  assert.deepEqual(missing, []);

  const badRoutes = files.flatMap((file) =>
    validateManualApiRoutes(readFileSync(join(repoRoot, manuals, file), 'utf8')).map(
      (error) => `${file}: ${error}`
    )
  );
  assert.deepEqual(badRoutes, []);
});

test('only the Channel program guide uses the error schema for data fields', () => {
  const fields = '`data.session` `data.retryAfterSeconds` `data.sesion` `data.retryAfterSecond`';
  assert.deepEqual(missingIdentifiers('channel-program.en.md', fields, 'data.sesion'), [
    'data.sesion',
    'data.retryAfterSecond',
  ]);
  assert.deepEqual(missingIdentifiers('other.en.md', '`data.session`', ''), ['data.session']);
  assert.deepEqual(validateManualApiRoutes('POST /api/channels/program'), []);
  assert.deepEqual(validateManualApiRoutes('POST /api/channels/programs'), [
    'unknown API route /api/channels/programs',
  ]);
});

test('whole identifier matching rejects a truncated operation spelling and unknown API routes', () => {
  assert.equal(sourceHasIdentifier('call("artifact.import-inline")', 'artifact.import'), false);
  assert.equal(
    sourceHasIdentifier('call("artifact.import-inline")', 'artifact.import-inline'),
    true
  );
  assert.equal(sourceHasIdentifier('call("artifact.import")', 'artifact.import'), true);
  // Negative control: an unwired declared operation route is still rejected even when
  // INTENTIONALLY_UNWIRED_OPERATIONS is empty.
  const sampleUnwired = Object.keys(INTENTIONALLY_UNWIRED_OPERATIONS)[0] ?? 'action.read';
  assert.deepEqual(
    validateManualApiRoutes(`POST /api/app/operations/${sampleUnwired}`, {
      [sampleUnwired]: 'unwired control',
    }),
    [`unwired operation route /api/app/operations/${sampleUnwired}`]
  );
  assert.deepEqual(validateManualApiRoutes('POST /api/app/operations/action.read'), []);
  assert.deepEqual(validateManualApiRoutes('GET /api/nonexistent'), [
    'unknown API route /api/nonexistent',
  ]);
});
