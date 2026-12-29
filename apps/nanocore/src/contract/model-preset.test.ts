// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  neverInReplies,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const PRESETS_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'model-presets',
  instanceId: 'default',
};
const GATEWAY_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'gateway',
  instanceId: 'default',
};
const PROVIDER_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'provider',
  instanceId: 'openrouter',
};
const first = { provider: 'openrouter', model: 'x-ai/grok-4.7' };
const second = { provider: 'openrouter', model: 'openai/gpt-6.1-terra' };
const unlisted = { provider: 'openrouter', model: 'example/not-listed' };

function preset(...core: (typeof first)[]) {
  return {
    schemaVersion: 1,
    tiers: { pro: [], core, flash: [], lite: [] },
  };
}

function presetWithPreferred(...core: (typeof first)[]) {
  return {
    ...preset(...core),
    extensions: { schemaVersion: 1, preferred: unlisted },
  };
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
  const head = await readStandingConfig(core, team.administrator.session, PROVIDER_KEY);
  const secretRef = (head.document.credentialSource as { secretRef: string }).secretRef;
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

async function applyPresets(core: Core, document: Record<string, unknown>, reason: string) {
  const prior = await readStandingConfig(core, team.administrator.session, PRESETS_KEY);
  return applyStandingConfig(
    core,
    team.administrator.session,
    PRESETS_KEY,
    document,
    prior,
    reason
  );
}

// A-MED-41
it('sends the next Assistant request in preset order on immediate apply and keeps the edit on restart', async () => {
  const upstream = await startModelProvider();
  const dataRoot = await copyRoot(team.dataRoot);
  const start = () =>
    startCore({
      dataRoot,
      mode: 'server',
      env: { NODE_OPTIONS: redirectOpenRouter(upstream.baseUrl) },
    });
  const core = await start();
  await connect(core);
  await applyPresets(
    core,
    presetWithPreferred(unlisted, first, second),
    'Plant the core preset order.'
  );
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
  const head = await readStandingConfig(core, administrator.session, PRESETS_KEY);
  expect(head.document.schemaVersion).toBe(1);
  expect(head.document.extensions).toEqual({ schemaVersion: 1, preferred: unlisted });
  const content = presetWithPreferred(second, first);
  await applyStandingConfig(
    core,
    administrator.session,
    PRESETS_KEY,
    content,
    head,
    'Reorder the core preset entries.'
  );
  await ask(core, second.model);
  await core.stop();
  const restarted = await start();
  expect(
    (await readStandingConfig(restarted, administrator.session, PRESETS_KEY)).document
  ).toEqual(content);
  await ask(restarted, second.model);
}, 120_000);

// A-VLT-24, A-EVO-87, A-EVO-88
it('names invalid preset fields and locates warnings without echoing private values to the administrator', async () => {
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  const { session } = team.administrator;
  const head = await readStandingConfig(core, session, PRESETS_KEY);
  const privateValue = `sk-FAKE_${randomUUID()}`;
  neverInReplies(privateValue, 'the private preset value');
  const validate = async (document: object) =>
    ok(
      await core.call(
        'config.validate',
        {
          key: PRESETS_KEY,
          expectedRevisionId: head.currentRevisionId,
          text: JSON.stringify(document),
          remove: false,
        },
        session
      )
    );

  const accepted = await validate({
    ...preset(first),
    extensions: { schemaVersion: 1, futureDisplayHint: privateValue },
  });
  expect(accepted).toMatchObject({
    valid: true,
    warnings: [{ key: 'futureDisplayHint', path: 'extensions.futureDisplayHint' }],
  });
  const invalid = { ...first, endpoint: privateValue };
  const rejected = await validate(preset(invalid));
  expect(rejected.valid).toBe(false);
  expect(rejected.errors).toContainEqual(expect.stringContaining('endpoint'));
});

it('A-EVO-87/88 refuses ambiguous selection and paid-before-subscription entries without changing the file', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const { session } = team.administrator;
  await applyPresets(core, preset(first), 'Plant the original core preset.');
  const original = await readStandingConfig(core, session, PRESETS_KEY);
  const paid = { provider: 'openai', model: 'openai/example' };
  const included = { provider: 'openai-codex', model: 'openai-codex/example' };
  const valid = JSON.stringify(preset(included, paid));
  const validate = async (content: string) => {
    const current = await readStandingConfig(core, session, PRESETS_KEY);
    return ok(
      await core.call(
        'config.validate',
        {
          key: PRESETS_KEY,
          expectedRevisionId: current.currentRevisionId,
          text: content,
          remove: false,
        },
        session
      )
    );
  };
  expect((await validate(valid)).valid).toBe(true);
  const originalText = JSON.stringify({
    schemaVersion: 1,
    tiers: { pro: [], core: [first], flash: [], lite: [] },
  });
  for (const [content, named] of [
    [originalText.replace('"core":', '"c\\u006fre":[],"core":'), 'Duplicate JSONC key'],
    [originalText.replace('"model":', '"endpoint":"unused","model":'), 'endpoint'],
    [JSON.stringify(preset(paid, included)), 'must appear before paid'],
  ] as const) {
    const checked = await validate(content);
    expect(checked.valid).toBe(false);
    const current = await readStandingConfig(core, session, PRESETS_KEY);
    const requestId = randomUUID();
    const refused = await core.call(
      'config.apply',
      {
        requestId,
        key: PRESETS_KEY,
        targetGeneration: current.targetGeneration,
        expectedRevisionId: current.currentRevisionId,
        text: content,
        remove: false,
        reason: 'Refuse an invalid preset document.',
      },
      session,
      requestId
    );
    expect(refused).toMatchObject({
      status: 400,
      body: { code: 'invalid_request', message: 'Invalid request.' },
    });
    expect(JSON.stringify(checked.errors)).toContain(named);
    const after = await readStandingConfig(core, session, PRESETS_KEY);
    expect(after.document).toEqual(original.document);
    expect(after.currentRevisionId).toBe(original.currentRevisionId);
  }
}, 120_000);

// A-MED-41
it('retains live routes when singleton preset removal is refused', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const start = () => startCore({ dataRoot, mode: 'server' });
  const core = await start();
  await connect(core);
  await applyPresets(core, preset(first), 'Plant the live core preset.');
  const before = (await coreTier(core)).routes;
  expect(before).toContainEqual(
    expect.objectContaining({ providerModel: first.model, available: true })
  );
  const { session } = team.administrator;
  const current = await readStandingConfig(core, session, PRESETS_KEY);
  const requestId = randomUUID();
  const removed = await core.call(
    'config.apply',
    {
      requestId,
      key: PRESETS_KEY,
      targetGeneration: current.targetGeneration,
      expectedRevisionId: current.currentRevisionId,
      text: null,
      remove: true,
      reason: 'Remove the standing model presets.',
    },
    session,
    requestId
  );
  expect(removed.status).toBe(400);
  expect((await coreTier(core)).routes).toEqual(before);
  await core.stop();
  const restarted = await start();
  expect((await readStandingConfig(restarted, session, PRESETS_KEY)).document).toEqual(
    current.document
  );
  expect((await coreTier(restarted)).routes).toEqual(before);
  await applyPresets(restarted, preset(second), 'Replace the core preset.');
  expect((await coreTier(restarted)).routes).toEqual([
    expect.objectContaining({ providerModel: second.model, available: true }),
  ]);
}, 120_000);

it('A-EVO-17 supplies all four tiers once and names the obsolete gateway value and its replacement', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const { session } = team.administrator;
  const gateway = await readStandingConfig(core, session, GATEWAY_KEY);
  const config = structuredClone(gateway.document);
  expect(config.logicalModels.map((model: { id: string }) => model.id).sort()).toEqual([
    'core',
    'flash',
    'lite',
    'pro',
  ]);
  for (const model of config.logicalModels) expect(model.routes).toBe('preset');
  const { tiers } = (await readStandingConfig(core, session, PRESETS_KEY)).document;
  for (const model of config.logicalModels) expect(tiers[model.id].length).toBeGreaterThan(0);
  config.logicalModels[0].routes = 'shipped';
  const refused = ok(
    await core.call(
      'config.validate',
      {
        key: GATEWAY_KEY,
        expectedRevisionId: gateway.currentRevisionId,
        text: JSON.stringify(config),
        remove: false,
      },
      session
    )
  );
  expect(refused.valid).toBe(false);
  for (const part of ['gateway', '$.logicalModels[0].routes', 'shipped', 'preset'])
    expect(JSON.stringify(refused.errors)).toContain(part);
}, 120_000);
