import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigApplyResponseSchema,
  ConfigBundleApplyResponseSchema,
} from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { expect, type Page, type Response, test } from '@playwright/test';
import {
  type IsolatedWebStack,
  signInWithSupplyOperator,
  startIsolatedWebStack,
} from './_lib/servers.js';

/**
 * Desktop Web settings end-to-end verification against a fresh S2 Server.
 * Proves zero Web calls to retired file operations (`runtime.file-*`, `runtime.reload`,
 * `runtime.validate`), Vault API-key binding + verified removal with `expectedProviderKey`,
 * atomic provider + route bundle creation, immediate activation without reload, persistence
 * across reload, conflicting save preservation, and non-admin refusal on `config.apply`.
 */

const KEY_PROVIDER_ID = 'desk-openai';
const KEY_PROVIDER_NAME = 'Desktop OpenAI';
const KEY_NATIVE_MODEL = 'gpt-desk';
const LOCAL_PROVIDER_ID = 'desk-local';
const LOCAL_PROVIDER_NAME = 'Desktop Local';
const FRESH_MODEL_ID = 'desk-model';
const FRESH_MODEL_NAME = 'Desktop model';
const FRESH_NATIVE_MODEL = 'local-desk';
const SYNTHETIC_API_KEY = 'sk-FAKE_desk_e2e_1234';
const SYNTHETIC_ROTATED_KEY = 'sk-FAKE_desk_e2e_5678';

const RETIRED_OPERATIONS = new Set([
  'runtime.file-list',
  'runtime.file-read',
  'runtime.file-create',
  'runtime.file-update',
  'runtime.file-delete',
  'runtime.reload',
  'runtime.validate',
]);

let stack: IsolatedWebStack | null = null;
let keyDir: string | null = null;

test.afterEach(async () => {
  const current = stack;
  stack = null;
  if (current) await current.stop();
  const currentKeyDir = keyDir;
  keyDir = null;
  if (currentKeyDir) await rm(currentKeyDir, { recursive: true, force: true });
});

async function prepareFreshS2ServerRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openkit-fresh-s2-root-'));
  keyDir = await mkdtemp(join(tmpdir(), 'openkit-fresh-s2-key-'));
  const keyFilePath = join(keyDir, 'vault.key');
  await writeFile(keyFilePath, randomBytes(32), { mode: 0o600 });
  await chmod(keyFilePath, 0o600);
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(
    join(root, 'config', 'boot.jsonc'),
    JSON.stringify(
      {
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '127.0.0.1', port: 4000 } },
        vault: { encryptedFile: { keyFilePath } },
      },
      null,
      2
    )
  );
  return root;
}

const SERVER_RUNTIME_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'server.runtime' as const,
  instanceId: 'default',
};

async function configureBrowserOriginOnFreshServer(
  reader: Awaited<ReturnType<typeof signInWithSupplyOperator>>['reader'],
  running: IsolatedWebStack,
  options: { readonly allowSignup?: boolean } = {}
): Promise<void> {
  const current = await reader.operations['config.read']({ key: SERVER_RUNTIME_KEY });
  const existingDoc = (current.document ?? { schemaVersion: 1 }) as Record<string, unknown>;
  const existingServer =
    existingDoc.server && typeof existingDoc.server === 'object'
      ? (existingDoc.server as Record<string, unknown>)
      : {};
  const nextDoc: Record<string, unknown> = {
    ...existingDoc,
    server: {
      ...existingServer,
      cors: { origins: [running.webUrl] },
      publicBaseUrl: running.coreUrl,
    },
    ...(options.allowSignup ? { auth: { signup: { enabled: true } } } : {}),
  };
  await reader.operations['config.apply']({
    requestId: randomUUID(),
    key: SERVER_RUNTIME_KEY,
    expectedReadSet: current.readSet,
    text: `${JSON.stringify(nextDoc, null, 2)}\n`,
    remove: false,
    reason: 'Trust isolated Playwright web origin on fresh S2 server',
  });
}

test('saves configuration and sends a message without crypto.randomUUID', async ({ page }) => {
  stack = await startIsolatedWebStack({ mode: 'local', withAssistant: true });
  const client = createCoreClient({ baseUrl: stack.coreUrl });
  const { items } = await client.operations['workspace.list']({});
  const workspaceId = items.find(({ workspace }) => workspace.kind === 'personal')!.workspace.id;
  const thread = await client.operations['thread.create']({ workspaceId, name: 'Assistant' });
  await page.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined });
  });

  await page.goto(`${stack.webUrl}/settings/configuration`);
  const editor = page.getByRole('textbox', { name: 'Server runtime source', exact: true });
  const current = JSON.parse(await editor.inputValue());
  await editor.fill(JSON.stringify({ ...current, workDataCapture: { value: 'off' } }));
  const applied = page.waitForResponse(operation('config.apply'));
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  expect.soft((await applied).status()).toBe(200);

  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${thread.id}`);
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeVisible();
  await message.fill('Please reply to this message.');
  const submitted = page.waitForResponse(operation('conversation.submit'));
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  expect(await (await submitted).json()).toMatchObject({ outcome: 'answered' });
});

test('manages providers, keys, routes, persistence across reload, and conflicting saves on a fresh S2 Server', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const retiredCalls: string[] = [];
  const counts = { validate: 0, apply: 0, bundleApply: 0, vaultSet: 0 };
  trackOperations(page, retiredCalls, counts);

  const dataRoot = await prepareFreshS2ServerRoot();
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, dataRoot });
  const { reader } = await signInWithSupplyOperator(stack, page);
  await configureBrowserOriginOnFreshServer(reader, stack);

  // Confirm this fresh Server retired legacy file operations.
  const retiredProbe = await fetch(`${stack.coreUrl}/api/app/operations/runtime.file-list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(retiredProbe.status).toBeGreaterThanOrEqual(400);
  await retiredProbe.body?.cancel();

  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await navigation.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);

  const settings = page.getByRole('navigation', { name: 'Settings sections' });
  await settings.getByRole('button', { name: 'Models and providers', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/gateway$/);
  await expect(
    page.getByRole('heading', { name: 'Models and providers', exact: true })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /Reload configuration/i })).toHaveCount(0);

  // Create a brand-new key-backed Provider in ONE config.apply with initialProviderApiKey (9062).
  await page.getByText('Add a Provider profile manually', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Provider id', exact: true }).fill(KEY_PROVIDER_ID);
  await page
    .getByRole('textbox', { name: 'Provider display name', exact: true })
    .fill(KEY_PROVIDER_NAME);
  await page.getByRole('button', { name: /Provider kind/ }).click();
  await page.getByRole('listbox').getByRole('option', { name: 'custom', exact: true }).click();
  await page.getByRole('textbox', { name: 'Vendor', exact: true }).fill('openai');
  await page
    .getByRole('textbox', { name: 'Base URL', exact: true })
    .fill('https://api.example.test/v1');
  await page.getByRole('textbox', { name: 'Provider models', exact: true }).fill(KEY_NATIVE_MODEL);
  await page.getByRole('textbox', { name: 'Default model', exact: true }).fill(KEY_NATIVE_MODEL);
  const initialKeyInput = page.getByLabel('Initial API key');
  await initialKeyInput.fill(SYNTHETIC_API_KEY);

  const createdKeyProvider = page.waitForResponse(operation('config.apply'));
  await page.getByRole('button', { name: 'Create provider profile', exact: true }).click();
  const keyProviderResponse = await createdKeyProvider;
  expect(keyProviderResponse.status()).toBe(200);
  const keyCreateRequest = keyProviderResponse.request().postDataJSON() as {
    text?: string;
    initialProviderApiKey?: string;
  };
  expect(keyCreateRequest.initialProviderApiKey).toBe(SYNTHETIC_API_KEY);
  expect(keyCreateRequest.text ?? '').not.toContain(SYNTHETIC_API_KEY);
  await expect(initialKeyInput).toHaveValue('');
  await expect(page.locator('body')).not.toContainText(SYNTHETIC_API_KEY);

  const keyProviderCard = page.getByRole('region', { name: KEY_PROVIDER_NAME, exact: true });
  await expect(keyProviderCard).toBeVisible();
  await expect(
    keyProviderCard.getByText(`${KEY_PROVIDER_ID} · custom`, { exact: true })
  ).toBeVisible();

  const persistedKeyProviderV1 = await reader.operations['config.read']({
    key: {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: KEY_PROVIDER_ID,
    },
  });
  expect(JSON.stringify(persistedKeyProviderV1.document)).not.toContain(SYNTHETIC_API_KEY);
  expect(persistedKeyProviderV1.providerKeyBinding?.state).toBe('active');
  expect(persistedKeyProviderV1.providerKeyBinding?.materialVersion).toBe(1);

  // Rotate the active key in place via vault.provider-api-key-set (leaves old key working on failure).
  const rotateKeyInput = keyProviderCard.getByLabel('Provider API key');
  await rotateKeyInput.fill(SYNTHETIC_ROTATED_KEY);
  const keySaved = page.waitForResponse(operation('vault.provider-api-key-set'));
  await keyProviderCard
    .getByRole('button', { name: 'Save or Replace API key', exact: true })
    .click();
  expect((await keySaved).status()).toBe(200);
  await expect(keyProviderCard.getByText('API key saved.', { exact: true })).toBeVisible();
  await expect(rotateKeyInput).toHaveValue('');
  await expect(page.locator('body')).not.toContainText(SYNTHETIC_ROTATED_KEY);

  const persistedKeyProviderV2 = await reader.operations['config.read']({
    key: {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: KEY_PROVIDER_ID,
    },
  });
  expect(persistedKeyProviderV2.providerKeyBinding?.state).toBe('active');
  expect(persistedKeyProviderV2.providerKeyBinding?.materialVersion).toBe(2);

  // Create a new local provider + new model setup atomically through config.bundle-apply.
  await page.getByRole('textbox', { name: 'Provider id', exact: true }).fill(LOCAL_PROVIDER_ID);
  await page
    .getByRole('textbox', { name: 'Provider display name', exact: true })
    .fill(LOCAL_PROVIDER_NAME);
  await page.getByRole('button', { name: /Provider kind/ }).click();
  await page.getByRole('listbox').getByRole('option', { name: 'local', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Base URL', exact: true })
    .fill('http://127.0.0.1:11434/v1');
  await page
    .getByRole('textbox', { name: 'Provider models', exact: true })
    .fill(FRESH_NATIVE_MODEL);
  await page.getByRole('textbox', { name: 'Default model', exact: true }).fill(FRESH_NATIVE_MODEL);
  await page
    .getByRole('textbox', { name: 'Add to model setup id (optional)', exact: true })
    .fill(FRESH_MODEL_ID);
  await page
    .getByRole('textbox', { name: 'Model setup display name (optional)', exact: true })
    .fill(FRESH_MODEL_NAME);

  const previewed = page.waitForResponse(
    (response) => operationName(response.url()) === 'config.bundle-apply' && isPreview(response)
  );
  const bundled = page.waitForResponse(operation('config.bundle-apply'));
  await page.getByRole('button', { name: 'Create provider profile', exact: true }).click();
  const previewResponse = await previewed;
  const bundleResponse = await bundled;
  expect(bundleResponse.status()).toBe(200);
  const bundleBody = ConfigBundleApplyResponseSchema.parse(await bundleResponse.json());
  expect(bundleBody.results.map((item) => `${item.key.kind}/${item.key.instanceId}`)).toEqual([
    `provider/${LOCAL_PROVIDER_ID}`,
    'gateway/default',
  ]);
  // Neither the preview nor the save carries a key. A failure must not print the request.
  for (const response of [previewResponse, bundleResponse]) {
    const text = response.request().postData() ?? '';
    expect(text.length).toBeGreaterThan(0);
    expect(text.includes(SYNTHETIC_API_KEY)).toBe(false);
    expect(text.includes(SYNTHETIC_ROTATED_KEY)).toBe(false);
  }

  // Provider and model setup become live immediately without any reload step.
  const providerCard = page.getByRole('region', { name: LOCAL_PROVIDER_NAME, exact: true });
  await expect(providerCard).toBeVisible();
  await expect(
    providerCard.getByText(`${LOCAL_PROVIDER_ID} · local`, { exact: true })
  ).toBeVisible();
  const modelCard = page.getByRole('region', { name: FRESH_MODEL_NAME, exact: true });
  await expect(modelCard).toBeVisible();
  await expect(
    modelCard.getByText(`${LOCAL_PROVIDER_NAME} · ${FRESH_NATIVE_MODEL}`, { exact: true })
  ).toBeVisible();

  // Edit route strategy on the new model setup through config.validate + config.apply.
  await modelCard.getByRole('button', { name: 'Edit route', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit route' });
  const strategyPicker = dialog.getByRole('button', { name: /Routing strategy/ });
  await strategyPicker.click();
  await page.getByRole('listbox').getByRole('option', { name: 'Manual', exact: true }).click();
  await expect(strategyPicker).toContainText('Manual');

  const validated = page.waitForResponse(operation('config.validate'));
  const applied = page.waitForResponse(operation('config.apply'));
  await dialog.getByRole('button', { name: 'Save routes', exact: true }).click();
  expect((await validated).status()).toBe(200);
  const applyResponse = await applied;
  expect(applyResponse.status()).toBe(200);
  const appliedGateway = ConfigApplyResponseSchema.parse(await applyResponse.json());
  await expect(dialog.getByText(`Saved revision: ${appliedGateway.revisionId}`)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(modelCard.getByText('Strategy: manual', { exact: true })).toBeVisible();

  // Reload the page and confirm both providers, model setup, and manual strategy persist.
  await page.reload();
  await expect(page.getByRole('region', { name: KEY_PROVIDER_NAME, exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: LOCAL_PROVIDER_NAME, exact: true })).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: FRESH_MODEL_NAME, exact: true })
      .getByText('Strategy: manual', { exact: true })
  ).toBeVisible();

  // Open Settings -> Configuration and verify flat scope list, schema notice, and conflicting save.
  await settings.getByRole('button', { name: 'Configuration', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/configuration$/);
  await expect(page.getByRole('heading', { name: 'Configuration', exact: true })).toBeVisible();
  await expect(page.getByRole('treegrid')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Server runtime', exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Provider · ${KEY_PROVIDER_ID}`, exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Provider · ${LOCAL_PROVIDER_ID}`, exact: true })
  ).toBeVisible();

  const editor = page.getByRole('textbox', { name: 'Server runtime source', exact: true });
  await expect(editor).toBeVisible();
  const initialText = await editor.inputValue();
  const browserDraft = JSON.stringify(
    {
      ...(JSON.parse(initialText) as Record<string, unknown>),
      workDataCapture: { value: 'off' },
    },
    null,
    2
  );
  await editor.fill(browserDraft);

  // Concurrent administrator publishes a newer revision before the browser saves.
  const currentServer = await reader.operations['config.read']({ key: SERVER_RUNTIME_KEY });
  const concurrentDoc = {
    ...(currentServer.document ?? { schemaVersion: 1 }),
    auth: { signup: { enabled: true } },
  };
  const concurrentSaved = await reader.operations['config.apply']({
    requestId: randomUUID(),
    key: SERVER_RUNTIME_KEY,
    expectedReadSet: currentServer.readSet,
    text: `${JSON.stringify(concurrentDoc, null, 2)}\n`,
    remove: false,
    reason: 'Concurrent test update to trigger conflict',
  });

  const conflictResponse = page.waitForResponse(operation('config.apply'));
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  expect((await conflictResponse).status()).toBe(409);
  await expect(page.getByText('This setting changed. Your edits are still here.')).toBeVisible();
  await expect(editor).toHaveValue(browserDraft);
  await expect(page.getByRole('button', { name: 'Save settings', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: 'Reload setting', exact: true }).click();
  await expect(page.getByText(`Latest revision: ${concurrentSaved.revisionId}`)).toBeVisible();
  await expect(editor).toHaveValue(browserDraft);
  await page.getByRole('button', { name: 'Discard edits and use latest', exact: true }).click();
  await expect(editor).toContainText('"enabled": true');

  // Inspect Schema reference disclosure and Agent outside-systems confirmation panel.
  await page.getByRole('button', { name: 'Show schema', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Hide schema', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await expect(page.getByLabel('server.runtime JSON Schema')).toContainText('"schemaVersion"');

  const agentButton = page.getByRole('button', { name: /^Agent · / }).first();
  if ((await agentButton.count()) > 0) {
    await agentButton.click();
    await expect(page.getByText(/^Outside systems for /)).toBeVisible();
  }

  // Return to Models and providers and remove the created key-backed provider with expectedProviderKey.
  await settings.getByRole('button', { name: 'Models and providers', exact: true }).click();
  const providerToRemove = page.getByRole('region', {
    name: KEY_PROVIDER_NAME,
    exact: true,
  });
  await expect(providerToRemove).toBeVisible();
  page.once('dialog', (confirmDialog) => {
    expect(confirmDialog.message()).toContain(`Remove Provider ${KEY_PROVIDER_NAME}?`);
    void confirmDialog.accept();
  });
  const removed = page.waitForResponse(operation('config.apply'));
  await providerToRemove.getByRole('button', { name: 'Remove Provider', exact: true }).click();
  const removeResponse = await removed;
  expect(removeResponse.status()).toBe(200);
  const removeRequest = removeResponse.request().postDataJSON() as {
    remove?: boolean;
    expectedProviderKey?: { state?: string };
  };
  expect(removeRequest.remove).toBe(true);
  expect(removeRequest.expectedProviderKey?.state).toBe('active');
  const removeBody = ConfigApplyResponseSchema.parse(await removeResponse.json());
  expect(removeBody.removed).toBe(true);
  expect(removeBody.externalErasure?.status).toBe('confirmed');

  expect(retiredCalls).toEqual([]);
  expect(counts.bundleApply).toBe(1);
  expect(counts.vaultSet).toBe(1);
  expect(counts.validate).toBeGreaterThanOrEqual(1);
  expect(counts.apply).toBeGreaterThanOrEqual(2);
});

// A-POL-60: a signed-in person without administrator authority cannot remove a Provider via config.apply.
test('only a signed-in administrator can remove standing configuration from the browser', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const dataRoot = await prepareFreshS2ServerRoot();
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, dataRoot });
  const { client, reader } = await signInWithSupplyOperator(stack, page);

  // Trust the Web origin and enable signup so a non-admin member can sign up, then create one provider to protect.
  await configureBrowserOriginOnFreshServer(reader, stack, { allowSignup: true });

  const providerKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider' as const,
    instanceId: 'protected-local',
  };
  const existingProvider = await reader.operations['config.read']({ key: providerKey });
  const created = await client.operations['config.apply']({
    requestId: randomUUID(),
    key: providerKey,
    expectedReadSet: existingProvider.readSet,
    text: `${JSON.stringify(
      {
        schemaVersion: 2,
        id: 'protected-local',
        displayName: 'Protected Local',
        kind: 'local',
        models: ['local-a'],
        defaultModel: 'local-a',
        credentialSource: { kind: 'none' },
      },
      null,
      2
    )}\n`,
    remove: false,
    reason: 'Seed provider for A-POL-60 check',
  });

  await page.context().clearCookies();
  const signup = await page.request.post(`${stack.coreUrl}/api/auth/sign-up/email`, {
    headers: { origin: stack.webUrl },
    data: { name: 'Member', email: `${randomUUID()}@example.test`, password: randomUUID() },
  });
  expect(signup.status()).toBe(200);
  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  const status = await page.evaluate(
    async (input) => {
      const response = await fetch('/api/app/operations/config.apply', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': crypto.randomUUID(),
        },
        body: JSON.stringify(input),
      });
      return response.status;
    },
    {
      requestId: randomUUID(),
      key: providerKey,
      expectedReadSet: created.readSet,
      text: null,
      remove: true,
      reason: 'Unauthorized removal attempt',
    }
  );
  expect(status).toBe(403);

  const after = await reader.operations['config.read']({ key: providerKey });
  expect(after.currentRevisionId).toBe(created.revisionId);
  expect(after.selectedRevision?.removed).toBe(false);
});

test('confirms and saves an Agent outside-systems selection on a fresh S2 Server', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const dataRoot = await prepareFreshS2ServerRoot();
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, dataRoot });
  const { reader } = await signInWithSupplyOperator(stack, page);
  await configureBrowserOriginOnFreshServer(reader, stack);

  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await navigation.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('navigation', { name: 'Settings sections' });
  await settings.getByRole('button', { name: 'Configuration', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/configuration$/);

  const agentButton = page.getByRole('button', { name: /^Agent · / }).first();
  await expect(agentButton).toBeVisible();
  await agentButton.click();
  await expect(page.getByText(/^Outside systems for /)).toBeVisible();

  await page.getByRole('button', { name: 'Confirm no systems', exact: true }).click();
  const validated = page.waitForResponse(operation('config.validate'));
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  const validateBody = (await (await validated).json()) as { valid?: boolean; errors?: string[] };
  expect(
    validateBody.valid,
    `Agent connectors validation failed: ${validateBody.errors?.join('; ')}`
  ).toBe(true);
  await expect(page.getByText('Configuration saved', { exact: true })).toBeVisible();
});

function trackOperations(
  page: Page,
  retiredCalls: string[],
  counts: { validate: number; apply: number; bundleApply: number; vaultSet: number }
): void {
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const name = operationName(request.url());
    if (RETIRED_OPERATIONS.has(name)) retiredCalls.push(name);
  });
  page.on('response', (response) => {
    if (response.request().method() !== 'POST' || response.status() !== 200) return;
    if (isPreview(response)) return;
    const name = operationName(response.url());
    if (name === 'config.validate') counts.validate += 1;
    if (name === 'config.apply') counts.apply += 1;
    if (name === 'config.bundle-apply') counts.bundleApply += 1;
    if (name === 'vault.provider-api-key-set') counts.vaultSet += 1;
  });
}

/** Matches the answer to one operation that changes something, not to the preview before it. */
function operation(name: string): (response: Response) => boolean {
  return (response) =>
    response.request().method() === 'POST' &&
    operationName(response.url()) === name &&
    !isPreview(response);
}

/** Whether the browser only asked what a save would change. It does so before each reviewed save. */
function isPreview(response: Response): boolean {
  return response.request().postDataJSON()?.dryRun === true;
}

function operationName(url: string): string {
  return new URL(url).pathname.split('/').pop() ?? '';
}
