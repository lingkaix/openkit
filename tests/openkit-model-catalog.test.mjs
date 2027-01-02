// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigApplyRequestSchema, ConfigValidateRequestSchema } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { extendProviderModelMetadata } from '../apps/nanocore/dist/config/model-catalog.js';
import { ModelCatalogConfigV1Schema } from '../packages/config-schema/dist/index.js';
import {
  MODELS_DEV_CATALOG_URL,
  runModelsCatalogCommand,
} from '../skills/openkit-model-catalog.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUILT_CLI = join(REPO_ROOT, 'skills', 'openkit-ops', 'scripts', 'openkit');
const BUILT_NANOCORE = join(REPO_ROOT, 'apps', 'nanocore', 'dist', 'index.js');

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const SHA_C = `sha256:${'c'.repeat(64)}`;

class CliFailure extends Error {
  constructor(code, message, exitCode, details) {
    super(message);
    this.name = 'CliFailure';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

function fail(code, message, exitCode, details) {
  throw new CliFailure(code, message, exitCode, details);
}

function makeReadSet(expectedRevision, targetGeneration = SHA_B, dependencies = []) {
  return { expectedRevision, targetGeneration, dependencies };
}

function makeClient(overrides = {}) {
  const calls = [];
  const baseReadSet = makeReadSet(SHA_A);
  const operations = {
    'config.read': async (input) => {
      calls.push({ op: 'config.read', input });
      return {
        key: input.key,
        targetGeneration: SHA_B,
        currentRevisionId: SHA_A,
        readSet: baseReadSet,
        selectedRevision: null,
        document: { schemaVersion: 1, providers: {} },
      };
    },
    'config.export': async (input) => {
      calls.push({ op: 'config.export', input });
      return {
        key: input.key,
        currentRevisionId: SHA_A,
        revisionId: input.revisionId ?? SHA_A,
        documentDigest: SHA_B,
        documentVersion: 1,
        text: '// existing JSONC catalog\n{"schemaVersion": 1, "providers": {}}\n',
      };
    },
    'config.validate': async (input) => {
      ConfigValidateRequestSchema.parse(input);
      calls.push({ op: 'config.validate', input });
      return {
        valid: true,
        currentReadSet: baseReadSet,
        readSet: baseReadSet,
        key: input.key,
        targetGeneration: SHA_B,
        documentDigest: SHA_C,
        warnings: [],
        horizons: [],
        unavailableDependents: [],
        widening: false,
        nonLockoutOk: true,
        errors: [],
      };
    },
    'config.list': async (input) => {
      calls.push({ op: 'config.list', input });
      return { targetGeneration: SHA_B, items: [] };
    },
    'config.apply': async (input) => {
      ConfigApplyRequestSchema.parse(input);
      calls.push({ op: 'config.apply', input });
      return {
        outcome: 'active',
        key: input.key,
        revisionId: SHA_C,
        predecessorId: SHA_A,
        documentDigest: SHA_C,
        removed: false,
        decisionId: 'dec_01',
        auditEventId: 'aud_01',
        publishedAt: '2027-01-02T00:00:00.000Z',
        horizons: [],
        warnings: [],
        replayed: false,
      };
    },
    ...overrides,
  };
  return { client: { operations }, calls };
}

test('projects nested tier.size, exports reviewed JSONC revision, preserves explicit empty arrays and zero rates, omits output zero, and distinguishes empty from absent overrides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-model-catalog-'));
  try {
    const sourcePath = join(dir, 'upstream-models-dev.json');
    writeFileSync(
      sourcePath,
      JSON.stringify({
        empty_vendor: { id: 'empty_vendor', models: {} },
        anthropic: {
          id: 'anthropic',
          models: {
            'claude-sonnet-4-6': {
              id: 'claude-sonnet-4-6',
              name: 'Unconsumed display name',
              release_date: '2026-12-01',
              family: 'claude-sonnet',
              attachment: true,
              reasoning: true,
              reasoning_options: [
                { type: 'budget_tokens', min: 1024, max: 32000 },
                { type: 'effort', values: ['low', 'high'] },
              ],
              tool_call: true,
              temperature: true,
              modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
              limit: { context: 1_000_000, output: 64_000 },
              cost: {
                input: 3,
                output: 15,
                cache_read: 0.3,
                cache_write: 0,
                tiers: [
                  {
                    tier: { type: 'context', size: 200_000 },
                    input: 6,
                    output: 22.5,
                    cache_read: 0.6,
                    cache_write: 0,
                  },
                ],
              },
            },
            'claude-cleared': {
              id: 'claude-cleared',
              limit: { context: 500, output: 0 },
              reasoning_options: [],
              modalities: { input: [], output: [] },
              cost: { input: 0, output: 0, tiers: [] },
            },
          },
        },
      }),
      'utf8'
    );

    const existingCatalogText = `// team catalog\n${JSON.stringify({
      schemaVersion: 1,
      providers: {
        team_custom: { models: { 'local-llama': { limit: { context: 32_768 } } } },
      },
    })}\n`;
    const { client, calls } = makeClient({
      'config.export': async (input) => {
        calls.push({ op: 'config.export', input });
        return {
          key: input.key,
          currentRevisionId: SHA_A,
          revisionId: input.revisionId,
          documentDigest: SHA_B,
          documentVersion: 1,
          text: existingCatalogText,
        };
      },
    });

    const preview = await runModelsCatalogCommand({
      rawInput: {
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { empty_vendor: '*', anthropic: '*' } },
        reason: 'Import Anthropic catalog entries.',
      },
      client,
      state: {},
      fail,
    });

    assert.deepEqual(
      calls.map((c) => c.op),
      ['config.read', 'config.export', 'config.validate', 'config.list']
    );
    assert.equal(calls[1].input.revisionId, SHA_A);
    assert.deepEqual(preview.skippedEmptyProviders, ['empty_vendor']);

    const parsedDoc = ModelCatalogConfigV1Schema.parse(JSON.parse(preview.expected.text));
    assert.deepEqual(parsedDoc.providers.team_custom.models['local-llama'], {
      limit: { context: 32_768 },
    });
    assert.deepEqual(parsedDoc.providers.anthropic.models['claude-sonnet-4-6'].reasoning_options, [
      { type: 'effort', values: ['low', 'high'] },
    ]);
    assert.deepEqual(parsedDoc.providers.anthropic.models['claude-sonnet-4-6'].cost, {
      input: 3,
      output: 15,
      cache_read: 0.3,
      cache_write: 0,
      tiers: [
        {
          inputTokensAbove: 200_000,
          input: 6,
          output: 22.5,
          cacheRead: 0.6,
          cacheWrite: 0,
        },
      ],
    });
    // Explicit empty arrays survive projection while limit.output: 0 stays omitted.
    const cleared = parsedDoc.providers.anthropic.models['claude-cleared'];
    assert.deepEqual(cleared, {
      limit: { context: 500 },
      reasoning_options: [],
      modalities: { input: [], output: [] },
      cost: { input: 0, output: 0, tiers: [] },
    });

    // Verify explicit empty arrays clear populated shared catalog leaves while absent leaves inherit them.
    const sharedCatalog = {
      schemaVersion: 1,
      providers: {
        anthropic: {
          models: {
            'claude-cleared': parsedDoc.providers.anthropic.models['claude-sonnet-4-6'],
            'claude-inherited': parsedDoc.providers.anthropic.models['claude-sonnet-4-6'],
          },
        },
      },
    };
    const extended = extendProviderModelMetadata(
      {
        id: 'anthropic_team',
        vendor: 'anthropic',
        models: ['claude-cleared', 'claude-inherited'],
        modelMetadata: {
          'claude-cleared': cleared,
          'claude-inherited': { limit: { context: 500 } },
        },
      },
      sharedCatalog
    );
    assert.deepEqual(extended.modelMetadata['claude-cleared'].reasoning_options, []);
    assert.deepEqual(extended.modelMetadata['claude-cleared'].modalities, {
      input: [],
      output: [],
    });
    assert.deepEqual(extended.modelMetadata['claude-cleared'].cost.tiers, []);
    assert.deepEqual(extended.modelMetadata['claude-inherited'].reasoning_options, [
      { type: 'effort', values: ['low', 'high'] },
    ]);
    assert.equal(extended.modelMetadata['claude-inherited'].cost.tiers.length, 1);

    // Absent catalog head makes no config.export call.
    const absentClient = makeClient({
      'config.read': async (input) => {
        absentClient.calls.push({ op: 'config.read', input });
        return {
          key: input.key,
          targetGeneration: SHA_B,
          currentRevisionId: null,
          readSet: makeReadSet(null),
          selectedRevision: null,
          document: null,
        };
      },
      'config.validate': async (input) => {
        ConfigValidateRequestSchema.parse(input);
        absentClient.calls.push({ op: 'config.validate', input });
        const rs = makeReadSet(null);
        return {
          valid: true,
          currentReadSet: rs,
          readSet: rs,
          key: input.key,
          targetGeneration: SHA_B,
          documentDigest: SHA_C,
          warnings: [],
          horizons: [],
          unavailableDependents: [],
          widening: false,
          nonLockoutOk: true,
          errors: [],
        };
      },
    });
    await runModelsCatalogCommand({
      rawInput: {
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { anthropic: ['claude-cleared'] } },
      },
      client: absentClient.client,
      state: {},
      fail,
    });
    assert.equal(
      absentClient.calls.some((c) => c.op === 'config.export'),
      false
    );

    // Mutate the source file before frozen apply; apply must submit the exact reviewed text, readSet, and requestId.
    writeFileSync(sourcePath, '{"anthropic":{"models":{}}}', 'utf8');
    const applyState = {};
    const applied = await runModelsCatalogCommand({
      rawInput: { mode: 'apply', expected: preview.expected },
      client,
      state: applyState,
      fail,
    });
    assert.equal(applied.mode, 'apply');
    assert.equal(applied.requestId, preview.expected.requestId);
    assert.equal(applyState.requestId, preview.expected.requestId);
    assert.equal(applyState.sentRequestId, preview.expected.requestId);
    const applyCall = calls.find((call) => call.op === 'config.apply');
    assert.ok(applyCall);
    assert.equal(applyCall.input.text, preview.expected.text);
    assert.deepEqual(applyCall.input.expectedReadSet, preview.expected.expectedReadSet);
    assert.equal(applyCall.input.requestId, preview.expected.requestId);
    assert.equal(applyCall.input.reason, preview.expected.reason);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses malformed selected facts (wrong or missing tier.type, bad consumed leaf, malformed provider, incomplete tier, missing context) by key and field before any Core call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-model-catalog-refuse-'));
  try {
    const sourcePath = join(dir, 'upstream-models-dev.json');
    writeFileSync(
      sourcePath,
      JSON.stringify({
        good: { models: { ok: { limit: { context: 64_000 } } } },
        bad_provider: { models: 42 },
        xai: {
          models: {
            'wrong-tier-type': {
              limit: { context: 128_000 },
              cost: {
                tiers: [
                  {
                    tier: { type: 'unrelated', size: 7 },
                    input: 1,
                    output: 2,
                    cache_read: 0.1,
                    cache_write: 0.2,
                  },
                ],
              },
            },
            'missing-tier-type': {
              limit: { context: 128_000 },
              cost: {
                tiers: [
                  {
                    tier: { size: 7 },
                    input: 1,
                    output: 2,
                    cache_read: 0.1,
                    cache_write: 0.2,
                  },
                ],
              },
            },
            'incomplete-tier': {
              limit: { context: 2_000_000 },
              cost: {
                input: 2,
                output: 6,
                cache_read: 0.5,
                tiers: [
                  {
                    tier: { type: 'context', size: 128_000 },
                    input: 4,
                    output: 12,
                    cache_read: 1,
                  },
                ],
              },
            },
            'bad-tool-call': {
              limit: { context: 64_000 },
              tool_call: 'yes',
            },
            'no-context': {
              limit: { output: 8192 },
            },
            'unsafe-context': {
              limit: { context: 2 ** 53 },
            },
            'unsafe-output': {
              limit: { context: 64_000, output: 2 ** 53 },
            },
          },
        },
      }),
      'utf8'
    );

    const { client, calls } = makeClient();
    const cases = [
      [
        { xai: ['unsafe-context'] },
        'catalog_missing_required_fact',
        'xai/unsafe-context',
        'limit.context',
      ],
      [{ xai: ['unsafe-output'] }, 'catalog_invalid_fact', 'xai/unsafe-output', 'limit.output'],
      [
        { xai: ['wrong-tier-type'] },
        'catalog_invalid_tier',
        'xai/wrong-tier-type',
        'cost.tiers[0].tier.type',
      ],
      [
        { xai: ['missing-tier-type'] },
        'catalog_invalid_tier',
        'xai/missing-tier-type',
        'cost.tiers[0].tier.type',
      ],
      [
        { xai: ['incomplete-tier'] },
        'catalog_incomplete_tier',
        'xai/incomplete-tier',
        'cost.tiers[0].cache_write',
      ],
      [{ xai: ['bad-tool-call'] }, 'catalog_invalid_fact', 'xai/bad-tool-call', 'tool_call'],
      [{ xai: ['no-context'] }, 'catalog_missing_required_fact', 'xai/no-context', 'limit.context'],
      [{ good: '*', bad_provider: '*' }, 'catalog_provider_invalid', 'bad_provider', 'models'],
    ];

    for (const [providers, code, key, field] of cases) {
      await assert.rejects(
        () =>
          runModelsCatalogCommand({
            rawInput: {
              mode: 'preview',
              source: { kind: 'file', path: sourcePath },
              select: { providers },
            },
            client,
            state: {},
            fail,
          }),
        (error) => {
          assert.equal(error.code, code);
          assert.deepEqual(error.details, { key, field });
          return true;
        }
      );
    }
    assert.equal(calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compares structured values ignoring object key order, reports no-op targets cleanly, and intersects maskedOverrides with actual changed leaves including removals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-model-catalog-diff-'));
  try {
    const sourcePath = join(dir, 'upstream-models-dev.json');
    const existingCatalog = ModelCatalogConfigV1Schema.parse({
      schemaVersion: 1,
      providers: {
        openai: {
          models: {
            'gpt-5': {
              cost: { input: 2, output: 8 },
              limit: { context: 500 },
            },
          },
        },
      },
    });

    // 1. No-op catalog selection (different key order from schema parse) reports unchanged and empty affectedProfiles.
    writeFileSync(
      sourcePath,
      JSON.stringify({
        openai: {
          models: {
            'gpt-5': {
              limit: { context: 500 },
              cost: { output: 8, input: 2 },
            },
          },
        },
      }),
      'utf8'
    );

    const noopCatalogClient = makeClient({
      'config.export': async (input) => ({
        key: input.key,
        currentRevisionId: SHA_A,
        revisionId: input.revisionId,
        documentDigest: SHA_B,
        documentVersion: 1,
        text: JSON.stringify(existingCatalog),
      }),
      'config.list': async () => ({
        targetGeneration: SHA_B,
        items: [
          {
            key: {
              scopeKind: 'server',
              ownerId: 'server',
              kind: 'provider',
              instanceId: 'openai_a',
            },
            revisionId: SHA_A,
            removed: false,
          },
        ],
      }),
    });
    const noopCatalogPreview = await runModelsCatalogCommand({
      rawInput: {
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { openai: ['gpt-5'] } },
      },
      client: noopCatalogClient.client,
      state: {},
      fail,
    });
    assert.equal(noopCatalogPreview.diff[0].status, 'unchanged');
    assert.deepEqual(noopCatalogPreview.affectedProfiles, []);
    assert.deepEqual(noopCatalogPreview.maskedOverrides, []);

    // 2. No-op provider target reports unchanged and empty affectedProfiles.
    const existingProvider = {
      schemaVersion: 2,
      id: 'openai_a',
      vendor: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      auth: { mode: 'vault-key', secretRef: 'vault://openai_key' },
      models: ['gpt-5'],
      modelMetadata: { 'gpt-5': { cost: { input: 2, output: 8 }, limit: { context: 500 } } },
    };
    const noopProviderClient = makeClient({
      'config.export': async (input) => ({
        key: input.key,
        currentRevisionId: SHA_A,
        revisionId: input.revisionId,
        documentDigest: SHA_B,
        documentVersion: 1,
        text: JSON.stringify(existingProvider),
      }),
    });
    const noopProviderPreview = await runModelsCatalogCommand({
      rawInput: {
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { openai: ['gpt-5'] } },
        target: { providerId: 'openai_a' },
      },
      client: noopProviderClient.client,
      state: {},
      fail,
    });
    assert.equal(noopProviderPreview.diff[0].status, 'unchanged');
    assert.deepEqual(noopProviderPreview.affectedProfiles, []);

    // 3. Partial change (limit.context 500->700 and cost.output removed): only intersecting overrides are reported.
    writeFileSync(
      sourcePath,
      JSON.stringify({
        openai: {
          models: {
            'gpt-5': {
              limit: { context: 700 },
              cost: { input: 2 },
            },
          },
        },
      }),
      'utf8'
    );
    const partialClient = makeClient({
      'config.read': async (input) => {
        if (input.key.kind === 'provider' && input.key.instanceId === 'openai_temp_only') {
          return {
            key: input.key,
            targetGeneration: SHA_B,
            currentRevisionId: SHA_A,
            readSet: makeReadSet(SHA_A),
            selectedRevision: null,
            document: {
              id: 'openai_temp_only',
              vendor: 'openai',
              models: ['gpt-5'],
              modelMetadata: { 'gpt-5': { temperature: false } },
            },
          };
        }
        if (input.key.kind === 'provider' && input.key.instanceId === 'openai_overlap') {
          return {
            key: input.key,
            targetGeneration: SHA_B,
            currentRevisionId: SHA_A,
            readSet: makeReadSet(SHA_A),
            selectedRevision: null,
            document: {
              id: 'openai_overlap',
              vendor: 'openai',
              models: ['gpt-5'],
              modelMetadata: {
                'gpt-5': { temperature: false, limit: { context: 600 }, cost: { output: 9 } },
              },
            },
          };
        }
        return {
          key: input.key,
          targetGeneration: SHA_B,
          currentRevisionId: SHA_A,
          readSet: makeReadSet(SHA_A),
          selectedRevision: null,
          document: existingCatalog,
        };
      },
      'config.export': async (input) => ({
        key: input.key,
        currentRevisionId: SHA_A,
        revisionId: input.revisionId,
        documentDigest: SHA_B,
        documentVersion: 1,
        text: JSON.stringify(existingCatalog),
      }),
      'config.list': async () => ({
        targetGeneration: SHA_B,
        items: [
          {
            key: {
              scopeKind: 'server',
              ownerId: 'server',
              kind: 'provider',
              instanceId: 'openai_temp_only',
            },
            revisionId: SHA_A,
            removed: false,
          },
          {
            key: {
              scopeKind: 'server',
              ownerId: 'server',
              kind: 'provider',
              instanceId: 'openai_overlap',
            },
            revisionId: SHA_A,
            removed: false,
          },
        ],
      }),
    });
    const partialPreview = await runModelsCatalogCommand({
      rawInput: {
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { openai: ['gpt-5'] } },
      },
      client: partialClient.client,
      state: {},
      fail,
    });
    assert.deepEqual(partialPreview.affectedProfiles, ['openai_overlap', 'openai_temp_only']);
    assert.deepEqual(partialPreview.maskedOverrides, [
      {
        providerId: 'openai_overlap',
        modelId: 'gpt-5',
        fields: ['cost.output', 'limit.context'],
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider target requires addModels to list new models and leaves endpoint and credential fields untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-model-catalog-provider-'));
  try {
    const sourcePath = join(dir, 'upstream-models-dev.json');
    writeFileSync(
      sourcePath,
      JSON.stringify({
        openai: {
          models: {
            'gpt-5': { limit: { context: 400_000, output: 128_000 } },
            'gpt-5-mini': { limit: { context: 400_000 } },
          },
        },
      }),
      'utf8'
    );

    const existingProvider = {
      schemaVersion: 2,
      id: 'openai_team',
      vendor: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      auth: { mode: 'vault-key', secretRef: 'vault://openai_key' },
      models: ['gpt-5'],
      modelMetadata: {},
    };

    const { client } = makeClient({
      'config.export': async (input) => ({
        key: input.key,
        currentRevisionId: SHA_A,
        revisionId: input.revisionId,
        documentDigest: SHA_B,
        documentVersion: 1,
        text: JSON.stringify(existingProvider),
      }),
    });

    await assert.rejects(
      () =>
        runModelsCatalogCommand({
          rawInput: {
            mode: 'preview',
            source: { kind: 'file', path: sourcePath },
            select: { providers: { openai: ['gpt-5-mini'] } },
            target: { providerId: 'openai_team' },
          },
          client,
          state: {},
          fail,
        }),
      (error) => error.code === 'provider_model_not_listed'
    );

    const preview = await runModelsCatalogCommand({
      rawInput: {
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { openai: ['gpt-5-mini'] } },
        target: { providerId: 'openai_team', addModels: true },
      },
      client,
      state: {},
      fail,
    });

    const nextDoc = JSON.parse(preview.expected.text);
    assert.equal(nextDoc.baseUrl, 'https://api.openai.com/v1');
    assert.deepEqual(nextDoc.auth, { mode: 'vault-key', secretRef: 'vault://openai_key' });
    assert.deepEqual(nextDoc.models, ['gpt-5', 'gpt-5-mini']);
    assert.deepEqual(nextDoc.modelMetadata['gpt-5-mini'], { limit: { context: 400_000 } });
    assert.deepEqual(preview.affectedProfiles, ['openai_team']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('models.dev fetch sends no Core credentials, enforces decoded byte ceiling and stalled-body timeout, and local file refuses non-regular FIFO immediately', async () => {
  const fetchCalls = [];
  const { client } = makeClient();

  const preview = await runModelsCatalogCommand({
    rawInput: {
      mode: 'preview',
      source: { kind: 'models.dev' },
      select: { providers: { openai: ['gpt-5'] } },
    },
    client,
    state: {},
    fail,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return new Response(
        JSON.stringify({ openai: { models: { 'gpt-5': { limit: { context: 400_000 } } } } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    },
  });

  assert.equal(preview.mode, 'preview');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, MODELS_DEV_CATALOG_URL);
  assert.deepEqual(fetchCalls[0].init.headers, { accept: 'application/json' });
  assert.ok(fetchCalls[0].init.signal instanceof AbortSignal);

  // Oversized stream is rejected with no retry.
  let attempts = 0;
  await assert.rejects(
    () =>
      runModelsCatalogCommand({
        rawInput: {
          mode: 'preview',
          source: { kind: 'models.dev' },
          select: { providers: { openai: ['gpt-5'] } },
        },
        client,
        state: {},
        fail,
        maxDecodedBytes: 32,
        fetchImpl: async () => {
          attempts += 1;
          return new Response('x'.repeat(64), { status: 200 });
        },
      }),
    (error) => error.code === 'catalog_source_too_large'
  );
  assert.equal(attempts, 1);

  // Stalled body times out cleanly with no retry.
  let stalledAttempts = 0;
  await assert.rejects(
    () =>
      runModelsCatalogCommand({
        rawInput: {
          mode: 'preview',
          source: { kind: 'models.dev' },
          select: { providers: { openai: ['gpt-5'] } },
        },
        client,
        state: {},
        fail,
        timeoutMs: 30,
        fetchImpl: async () => {
          stalledAttempts += 1;
          const stalledStream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"openai":'));
            },
          });
          return new Response(stalledStream, { status: 200 });
        },
      }),
    (error) => error.code === 'catalog_fetch_failed'
  );
  assert.equal(stalledAttempts, 1);

  // Non-regular FIFO input is refused immediately without waiting for a writer.
  const dir = mkdtempSync(join(tmpdir(), 'openkit-model-catalog-fifo-'));
  try {
    const fifoPath = join(dir, 'input.fifo');
    const mk = spawnSync('mkfifo', [fifoPath]);
    assert.equal(mk.status, 0);
    await assert.rejects(
      () =>
        runModelsCatalogCommand({
          rawInput: {
            mode: 'preview',
            source: { kind: 'file', path: fifoPath },
            select: { providers: { openai: ['gpt-5'] } },
          },
          client,
          state: {},
          fail,
          timeoutMs: 25,
        }),
      (error) => error.code === 'catalog_file_not_regular'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runCliBinary(cliPath, args, { env = {}, stdin = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
    child.stdin.end(stdin);
  });
}

function findOpenPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(baseUrl, child, getOutput) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`NanoCore exited early (${child.exitCode}):\n${getOutput()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for NanoCore health:\n${getOutput()}`);
}

test('built openkit CLI executes local help, refuses stale head without overwriting, and replays frozen apply against live NanoCore even after a later head moves forward (D17)', async () => {
  const helpResult = await runCliBinary(BUILT_CLI, ['help', 'models', 'catalog'], {
    env: {
      OPENKIT_NANOCORE_URL: 'invalid endpoint that help must not resolve',
      OPENKIT_NANOCORE_TOKEN: 'invalid token that help must not resolve',
    },
  });
  assert.equal(helpResult.code, 0);
  const helpEnvelope = JSON.parse(helpResult.stdout);
  assert.equal(helpEnvelope.ok, true);
  assert.equal(helpEnvelope.data.usage, 'openkit models catalog --input - [--credential <name>]');

  const badUsage = await runCliBinary(BUILT_CLI, ['models', 'catalog']);
  assert.equal(badUsage.code, 2);
  assert.equal(JSON.parse(badUsage.stdout).error.code, 'invalid_usage');

  const dir = mkdtempSync(join(tmpdir(), 'openkit-cli-live-model-catalog-'));
  const dataRoot = join(dir, 'data-root');
  const port = await findOpenPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [BUILT_NANOCORE], {
    cwd: join(REPO_ROOT, 'apps', 'nanocore'),
    env: {
      ...process.env,
      OPENKIT_CORE_MODE: 'local',
      OPENKIT_BIND_HOST: '127.0.0.1',
      OPENKIT_DATA_ROOT: dataRoot,
      PORT: String(port),
      OTEL_SDK_DISABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreOutput = '';
  child.stdout.on('data', (c) => {
    coreOutput = `${coreOutput}${c}`.slice(-4096);
  });
  child.stderr.on('data', (c) => {
    coreOutput = `${coreOutput}${c}`.slice(-4096);
  });

  try {
    await waitForHealth(baseUrl, child, () => coreOutput);
    const client = createCoreClient({ baseUrl });
    const catalogKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'model-catalog',
      instanceId: 'default',
    };
    const sourcePath = join(dir, 'upstream-models-dev.json');
    writeFileSync(
      sourcePath,
      JSON.stringify({
        anthropic: {
          models: {
            'claude-sonnet-4-6': {
              limit: { context: 1_000_000, output: 64_000 },
              cost: {
                input: 3,
                output: 15,
                cache_read: 0.3,
                cache_write: 3.75,
                tiers: [
                  {
                    tier: { type: 'context', size: 200_000 },
                    input: 6,
                    output: 22.5,
                    cache_read: 0.6,
                    cache_write: 7.5,
                  },
                ],
              },
            },
          },
        },
      }),
      'utf8'
    );

    const cliEnv = { OPENKIT_NANOCORE_URL: baseUrl, OPENKIT_NANOCORE_TOKEN: '' };

    // 1. Preview from built CLI, then another writer advances model-catalog; stale apply must fail without overwriting.
    const stalePreviewRun = await runCliBinary(BUILT_CLI, ['models', 'catalog', '--input', '-'], {
      env: cliEnv,
      stdin: JSON.stringify({
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { anthropic: ['claude-sonnet-4-6'] } },
      }),
    });
    assert.equal(stalePreviewRun.code, 0, stalePreviewRun.stderr || stalePreviewRun.stdout);
    const stalePreview = JSON.parse(stalePreviewRun.stdout).data;

    const currentBeforeCompetitor = await client.operations['config.read']({ key: catalogKey });
    const competitorApply = await client.operations['config.apply']({
      key: catalogKey,
      expectedReadSet: currentBeforeCompetitor.readSet,
      text: JSON.stringify({
        schemaVersion: 1,
        providers: {
          competitor: { models: { 'comp-1': { limit: { context: 42_000 } } } },
        },
      }),
      remove: false,
      requestId: randomUUID(),
      reason: 'Concurrent writer advances model-catalog.',
    });

    const staleApplyRun = await runCliBinary(BUILT_CLI, ['models', 'catalog', '--input', '-'], {
      env: cliEnv,
      stdin: JSON.stringify({ mode: 'apply', expected: stalePreview.expected }),
    });
    assert.notEqual(staleApplyRun.code, 0);
    assert.equal(JSON.parse(staleApplyRun.stdout).ok, false);
    const afterStaleRead = await client.operations['config.read']({ key: catalogKey });
    assert.equal(afterStaleRead.currentRevisionId, competitorApply.revisionId);

    // 2. Fresh preview preserves competitor entry; mutate source file; frozen apply succeeds once and replays identically.
    const freshPreviewRun = await runCliBinary(BUILT_CLI, ['models', 'catalog', '--input', '-'], {
      env: cliEnv,
      stdin: JSON.stringify({
        mode: 'preview',
        source: { kind: 'file', path: sourcePath },
        select: { providers: { anthropic: ['claude-sonnet-4-6'] } },
      }),
    });
    assert.equal(freshPreviewRun.code, 0, freshPreviewRun.stderr || freshPreviewRun.stdout);
    const freshPreview = JSON.parse(freshPreviewRun.stdout).data;

    writeFileSync(sourcePath, '{}', 'utf8');
    const applyOneRun = await runCliBinary(BUILT_CLI, ['models', 'catalog', '--input', '-'], {
      env: cliEnv,
      stdin: JSON.stringify({ mode: 'apply', expected: freshPreview.expected }),
    });
    assert.equal(applyOneRun.code, 0, applyOneRun.stderr || applyOneRun.stdout);
    const applyOne = JSON.parse(applyOneRun.stdout);
    assert.equal(applyOne.ok, true);
    assert.equal(applyOne.requestId, freshPreview.expected.requestId);
    assert.equal(applyOne.data.applied.replayed, false);

    // Replay same frozen request immediately.
    const applyReplaySameHead = await runCliBinary(
      BUILT_CLI,
      ['models', 'catalog', '--input', '-'],
      {
        env: cliEnv,
        stdin: JSON.stringify({ mode: 'apply', expected: freshPreview.expected }),
      }
    );
    assert.equal(
      applyReplaySameHead.code,
      0,
      applyReplaySameHead.stderr || applyReplaySameHead.stdout
    );
    const replayOne = JSON.parse(applyReplaySameHead.stdout);
    assert.equal(replayOne.data.applied.replayed, true);
    assert.equal(replayOne.data.applied.revisionId, applyOne.data.applied.revisionId);

    // 3. Verify the exact reviewed model and preserved competitor landed on Core before a later writer advances the head.
    const headBeforeLater = await client.operations['config.read']({ key: catalogKey });
    assert.equal(headBeforeLater.currentRevisionId, applyOne.data.applied.revisionId);
    assert.deepEqual(headBeforeLater.document.providers.competitor.models['comp-1'], {
      limit: { context: 42_000 },
    });
    assert.deepEqual(headBeforeLater.document.providers.anthropic.models['claude-sonnet-4-6'], {
      limit: { context: 1_000_000, output: 64_000 },
      cost: {
        input: 3,
        output: 15,
        cache_read: 0.3,
        cache_write: 3.75,
        tiers: [
          {
            inputTokensAbove: 200_000,
            input: 6,
            output: 22.5,
            cacheRead: 0.6,
            cacheWrite: 7.5,
          },
        ],
      },
    });
    const laterApply = await client.operations['config.apply']({
      key: catalogKey,
      expectedReadSet: headBeforeLater.readSet,
      text: JSON.stringify({
        schemaVersion: 1,
        providers: {
          later_writer: { models: { 'later-1': { limit: { context: 99_000 } } } },
        },
      }),
      remove: false,
      requestId: randomUUID(),
      reason: 'Later writer advances head after initial import.',
    });

    const applyReplayLaterHead = await runCliBinary(
      BUILT_CLI,
      ['models', 'catalog', '--input', '-'],
      {
        env: cliEnv,
        stdin: JSON.stringify({ mode: 'apply', expected: freshPreview.expected }),
      }
    );
    assert.equal(
      applyReplayLaterHead.code,
      0,
      applyReplayLaterHead.stderr || applyReplayLaterHead.stdout
    );
    const replayAfterLater = JSON.parse(applyReplayLaterHead.stdout);
    assert.equal(replayAfterLater.data.applied.replayed, true);
    assert.equal(replayAfterLater.data.applied.revisionId, applyOne.data.applied.revisionId);
    const finalHead = await client.operations['config.read']({ key: catalogKey });
    assert.equal(finalHead.currentRevisionId, laterApply.revisionId);
    assert.deepEqual(finalHead.document.providers.later_writer.models['later-1'], {
      limit: { context: 99_000 },
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('built openkit CLI confines synthetic Core credential to Core requests, omits it from upstream models.dev fetch and outputs, and sends exact reviewed apply bytes', async () => {
  const token = ['okt', 'models', 'catalog', 'isolation'].join('_');
  const baseReadSet = makeReadSet(SHA_A);
  const coreRequests = [];
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      coreRequests.push({
        path: req.url,
        authorization: req.headers.authorization,
        requestId: req.headers['x-openkit-request-id'],
        body,
      });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/meta') {
        res.end(
          JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: [],
            eventFamilies: [],
          })
        );
        return;
      }
      if (req.url === '/api/app/operations/config.read') {
        res.end(
          JSON.stringify({
            key: body.key,
            targetGeneration: SHA_B,
            currentRevisionId: SHA_A,
            readSet: baseReadSet,
            selectedRevision: null,
            document: { schemaVersion: 1, providers: {} },
          })
        );
        return;
      }
      if (req.url === '/api/app/operations/config.export') {
        res.end(
          JSON.stringify({
            key: body.key,
            currentRevisionId: SHA_A,
            revisionId: body.revisionId ?? SHA_A,
            documentDigest: SHA_B,
            documentVersion: 1,
            text: '{"schemaVersion":1,"providers":{}}\n',
          })
        );
        return;
      }
      if (req.url === '/api/app/operations/config.validate') {
        ConfigValidateRequestSchema.parse(body);
        res.end(
          JSON.stringify({
            valid: true,
            currentReadSet: baseReadSet,
            readSet: baseReadSet,
            key: body.key,
            targetGeneration: SHA_B,
            documentDigest: SHA_C,
            warnings: [],
            horizons: [],
            unavailableDependents: [],
            widening: false,
            nonLockoutOk: true,
            errors: [],
          })
        );
        return;
      }
      if (req.url === '/api/app/operations/config.list') {
        res.end(JSON.stringify({ targetGeneration: SHA_B, items: [] }));
        return;
      }
      if (req.url === '/api/app/operations/config.apply') {
        ConfigApplyRequestSchema.parse({
          ...body,
          requestId: req.headers['x-openkit-request-id'],
        });
        res.end(
          JSON.stringify({
            outcome: 'active',
            key: body.key,
            revisionId: SHA_C,
            predecessorId: SHA_A,
            documentDigest: SHA_C,
            removed: false,
            decisionId: 'dec_iso_01',
            auditEventId: 'aud_iso_01',
            publishedAt: '2027-01-02T00:00:00.000Z',
            horizons: [],
            warnings: [],
            replayed: false,
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'unexpected_operation' }));
    } catch (error) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'bad_request', message: String(error) }));
    }
  });

  const dir = mkdtempSync(join(tmpdir(), 'openkit-cli-cred-iso-'));
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const upstreamCapturePath = join(dir, 'upstream-capture.json');
    const preloadPath = join(dir, 'intercept-models-dev.mjs');
    writeFileSync(
      preloadPath,
      `import { writeFileSync } from 'node:fs';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) === ${JSON.stringify(MODELS_DEV_CATALOG_URL)}) {
    const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
    writeFileSync(${JSON.stringify(upstreamCapturePath)}, JSON.stringify({ url: String(url), headers }), 'utf8');
    return new Response(
      JSON.stringify({
        anthropic: {
          models: {
            'claude-sonnet-4-6': {
              limit: { context: 1_000_000, output: 64_000 },
              cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
            },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  return realFetch(url, init);
};
`,
      'utf8'
    );

    const previewRun = await runCliBinary(BUILT_CLI, ['models', 'catalog', '--input', '-'], {
      env: {
        OPENKIT_NANOCORE_URL: baseUrl,
        OPENKIT_NANOCORE_TOKEN: token,
        NODE_OPTIONS: `--import=${preloadPath}`,
      },
      stdin: JSON.stringify({
        mode: 'preview',
        source: { kind: 'models.dev' },
        select: { providers: { anthropic: ['claude-sonnet-4-6'] } },
      }),
    });
    assert.equal(previewRun.code, 0, previewRun.stderr || previewRun.stdout);
    assert.equal(previewRun.stdout.includes(token), false);
    assert.equal(previewRun.stderr.includes(token), false);
    const previewEnvelope = JSON.parse(previewRun.stdout);
    assert.equal(previewEnvelope.ok, true);

    // Upstream models.dev fetch received only accept header and zero Core credentials.
    const captured = JSON.parse(readFileSync(upstreamCapturePath, 'utf8'));
    assert.equal(captured.url, MODELS_DEV_CATALOG_URL);
    assert.deepEqual(captured.headers, { accept: 'application/json' });
    assert.equal(JSON.stringify(captured).includes(token), false);

    // Frozen apply sends exact reviewed text, expectedReadSet, requestId header, and Core bearer token.
    const applyRun = await runCliBinary(BUILT_CLI, ['models', 'catalog', '--input', '-'], {
      env: { OPENKIT_NANOCORE_URL: baseUrl, OPENKIT_NANOCORE_TOKEN: token },
      stdin: JSON.stringify({ mode: 'apply', expected: previewEnvelope.data.expected }),
    });
    assert.equal(applyRun.code, 0, applyRun.stderr || applyRun.stdout);
    assert.equal(applyRun.stdout.includes(token), false);
    assert.equal(applyRun.stderr.includes(token), false);
    const applyEnvelope = JSON.parse(applyRun.stdout);
    assert.equal(applyEnvelope.ok, true);
    assert.equal(applyEnvelope.requestId, previewEnvelope.data.expected.requestId);

    const applyReq = coreRequests.find(
      (entry) => entry.path === '/api/app/operations/config.apply'
    );
    assert.ok(applyReq);
    assert.equal(applyReq.authorization, `Bearer ${token}`);
    assert.equal(applyReq.requestId, previewEnvelope.data.expected.requestId);
    assert.equal(applyReq.body.text, previewEnvelope.data.expected.text);
    assert.deepEqual(applyReq.body.expectedReadSet, previewEnvelope.data.expected.expectedReadSet);
    assert.equal(applyReq.body.reason, previewEnvelope.data.expected.reason);
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
