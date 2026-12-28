// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  neverInReplies,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const id = 'model-presets.jsonc';
const source = 'DATA_ROOT/config/model-presets.jsonc';
const first = { provider: 'openrouter', model: 'x-ai/grok-4.7' };
const second = { provider: 'openrouter', model: 'openai/gpt-6.1-terra' };
const unlisted = { provider: 'openrouter', model: 'example/not-listed' };

function preset(...core: (typeof first)[]) {
  return `// Keep this comment on restart.\n${JSON.stringify({
    schemaVersion: 1,
    tiers: { pro: [], core, flash: [], lite: [] },
    extensions: { preferred: unlisted },
  })}\n`;
}

let team: Awaited<ReturnType<typeof seedTeam>>;
beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
}, 120_000);
afterAll(disposeCores);

// Keep the official profile intact and send its traffic only to the loopback test provider.
function redirectOpenRouter(baseUrl: string) {
  const script = `const fetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== 'https://openrouter.ai') return fetch(input, init);
      const target = ${JSON.stringify(new URL(baseUrl).origin)} + url.pathname;
      return fetch(input instanceof Request ? new Request(target, input) : target, init);
    };`;
  return `--import=data:text/javascript,${encodeURIComponent(script)}`;
}

async function connect(core: Core) {
  const { content } = ok(
    await core.call(
      'runtime.file-read',
      { id: 'providers/openrouter-default.provider.jsonc' },
      team.administrator.session
    )
  );
  const { secretRef } = parse(content) as { secretRef: string };
  const apiKey = randomUUID();
  neverInReplies(apiKey, 'OpenRouter test key');
  ok(
    await core.call(
      'vault.provider-api-key-set',
      { providerId: 'openrouter', expectedSecretRef: secretRef, apiKey },
      team.administrator.session
    )
  );
}

async function coreTier(core: Core) {
  const { gateway } = ok(await core.call('diagnostics.app', {}, team.administrator.session));
  return gateway.models.find((model: { id: string }) => model.id === 'core');
}

it('A-MED-41 sends the next Assistant request in preset order only after reload and keeps the edit on restart', async () => {
  const upstream = await startModelProvider();
  const dataRoot = await copyRoot(team.dataRoot);
  const path = join(dataRoot, 'config', id);
  await writeFile(path, preset(unlisted, first, second));
  const start = () =>
    startCore({
      dataRoot,
      mode: 'server',
      env: { NODE_OPTIONS: redirectOpenRouter(upstream.baseUrl) },
    });
  const core = await start();
  await connect(core);
  const { workspaceId, owner, administrator } = team;
  const ask = async (server: Core, expected: string) => {
    const { id: threadId } = ok(
      await server.call(
        'thread.create',
        { workspaceId, name: 'Calibration', visibility: 'private' },
        owner.session
      )
    );
    const offset = upstream.requests.length;
    const result = ok(
      await server.call(
        'conversation.submit',
        {
          workspaceId,
          threadId,
          targetRef: 'internal-role:assistant',
          input: 'Say hello.',
        },
        owner.session,
        randomUUID()
      )
    );
    expect(result.turn.status).toBe('completed');
    expect(upstream.requests[offset]?.body.model).toBe(expected);
  };
  await ask(core, first.model);
  expect((await coreTier(core)).presetEntries).toEqual([
    { ...unlisted, status: 'unused', reason: 'model_not_listed' },
    { ...first, status: 'active' },
    { ...second, status: 'active' },
  ]);
  const { file } = ok(await core.call('runtime.file-read', { id }, administrator.session));
  expect(file.kind).toBe('model-preset');
  const content = preset(second, first);
  ok(
    await core.call(
      'runtime.file-update',
      { id, kind: file.kind, expectedRevision: file.revision, content },
      administrator.session
    )
  );
  await ask(core, first.model);
  expect(
    ok(await core.call('runtime.reload', { mode: 'safe' }, administrator.session)).status
  ).toBe('applied');
  await ask(core, second.model);
  await core.stop();
  const restarted = await start();
  expect(await readFile(path, 'utf8')).toBe(content);
  await ask(restarted, second.model);
}, 120_000);

it('A-EVO-87/88 refuses ambiguous selection and paid-before-subscription entries without changing the file', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const path = join(dataRoot, 'config', id);
  const original = preset(first);
  await writeFile(path, original);
  const core = await startCore({ dataRoot, mode: 'server' });
  const { session } = team.administrator;
  const { file } = ok(await core.call('runtime.file-read', { id }, session));
  const paid = { provider: 'openai', model: 'openai/example' };
  const included = { provider: 'openai-codex', model: 'openai-codex/example' };
  const valid = preset(included, paid);
  const validate = async (content: string) =>
    ok(await core.call('runtime.validate', { files: [{ id, content }] }, session));
  expect((await validate(valid)).valid).toBe(true);
  for (const [content, location] of [
    [original.replace('"core":', '"c\\u006fre":[],"core":'), '$.tiers.core'],
    [original.replace('"model":', '"endpoint":"unused","model":'), '$.tiers.core[0].endpoint'],
    [preset(paid, included), '$.tiers.core['],
  ] as const) {
    const checked = await validate(content);
    expect(checked.valid).toBe(false);
    const refused = await core.call(
      'runtime.file-update',
      { id, kind: file.kind, expectedRevision: file.revision, content },
      session
    );
    expect(refused.status).toBe(400);
    for (const diagnostic of [JSON.stringify(checked.diagnostics), refused.raw]) {
      expect(diagnostic).toContain(source);
      expect(diagnostic).toContain(location);
    }
    expect(await readFile(path, 'utf8')).toBe(original);
  }
}, 120_000);

it('A-MED-41 retains live routes on rejected reload but never restores a deleted preset on boot', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const path = join(dataRoot, 'config', id);
  await writeFile(path, preset(first));
  const start = () => startCore({ dataRoot, mode: 'server' });
  const core = await start();
  await connect(core);
  const before = (await coreTier(core)).routes;
  expect(before).toContainEqual(
    expect.objectContaining({ providerModel: first.model, available: true })
  );
  await unlink(path);
  const { session } = team.administrator;
  const result = ok(await core.call('runtime.reload', { mode: 'safe' }, session));
  expect(result.status).toBe('rejected');
  expect((await coreTier(core)).routes).toEqual(before);
  await core.stop();
  const restarted = await start();
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await coreTier(restarted)).routes).toEqual([]);
  const validation = ok(await restarted.call('runtime.validate', {}, session));
  expect(validation.valid).toBe(false);
  expect(validation.diagnostics).toContainEqual(
    expect.objectContaining({ code: 'gateway.model_preset_missing', source })
  );
  ok(
    await restarted.call(
      'runtime.file-create',
      { id, kind: 'model-preset', content: preset(second) },
      session
    )
  );
  expect(ok(await restarted.call('runtime.reload', { mode: 'safe' }, session)).status).toBe(
    'applied'
  );
  expect((await coreTier(restarted)).routes).toEqual([
    expect.objectContaining({ providerModel: second.model, available: true }),
  ]);
}, 120_000);

it('A-EVO-17 supplies all four tiers once and names the obsolete gateway value and its replacement', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const { session } = team.administrator;
  const gateway = 'gateway.jsonc';
  const { content } = ok(await core.call('runtime.file-read', { id: gateway }, session));
  const config = parse(content);
  expect(config.logicalModels.map((model: { id: string }) => model.id).sort()).toEqual([
    'core',
    'flash',
    'lite',
    'pro',
  ]);
  for (const model of config.logicalModels) expect(model.routes).toBe('preset');
  const { tiers } = parse(await readFile(join(dataRoot, 'config', id), 'utf8'));
  for (const model of config.logicalModels) expect(tiers[model.id].length).toBeGreaterThan(0);
  config.logicalModels[0].routes = 'shipped';
  const refused = ok(
    await core.call(
      'runtime.validate',
      { files: [{ id: gateway, content: JSON.stringify(config) }] },
      session
    )
  );
  expect(refused.valid).toBe(false);
  for (const part of [
    'DATA_ROOT/config/gateway.jsonc',
    '$.logicalModels[0].routes',
    'shipped',
    'preset',
  ])
    expect(JSON.stringify(refused.diagnostics)).toContain(part);
}, 120_000);
