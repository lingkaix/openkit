import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { expect, type Page, test } from '@playwright/test';

const password = 'OpenKit-staging-password-2026!';
const owner = { email: 'staging-owner@example.test', name: 'Staging Owner' };

/** Reads the exact packaged-staging inputs after the test starts so listing remains available offline. */
function readStagingInput() {
  const required = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required for packaged staging e2e.`);
    return value;
  };

  return {
    baseUrl: required('OPENKIT_APP_E2E_BASE_URL').replace(/\/+$/, ''),
    dataRoot: required('OPENKIT_APP_E2E_DATA_ROOT'),
    providerId: required('OPENKIT_APP_E2E_PROVIDER_ID'),
    providerSecret: required('OPENKIT_APP_E2E_SECRET'),
  };
}

/** Builds an owner client from the signed-in browser session. */
async function ownerClient(page: Page, baseUrl: string) {
  const cookies = await page.context().cookies();
  const cookie = cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  return createCoreClient({
    baseUrl,
    headers: { cookie, origin: baseUrl },
  });
}

/**
 * Publishes the selected Provider through owner config.apply.
 * Supported apply binds the targetGeneration returned by config.read. That field is an S2-join
 * dependency (P1) and is absent on origin/dev. Fresh create uses the 9062 request-only
 * initialProviderApiKey with a canonical Vault entity ref; origin/dev ConfigApplyRequestSchema
 * omits that field. The real initial origin needs 9032 (P3).
 * Do not invent a generation, origin, or log output, and do not write publicBaseUrl into Boot
 * or seed files. The synthetic canary belongs only in the request-only field.
 */
async function applySelectedProvider(
  page: Page,
  baseUrl: string,
  providerId: string,
  providerSecret: string
) {
  const client = await ownerClient(page, baseUrl);
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider' as const,
    instanceId: providerId,
  };
  const prior = await client.operations['config.read']({ key });
  const generation = (prior as { targetGeneration?: string }).targetGeneration;
  if (typeof generation !== 'string' || generation.length === 0) {
    throw new Error(
      'config.read returned no targetGeneration; packaged Provider apply waits for the S2 owner read and does not invent a generation.'
    );
  }
  const secretRef = `vault://${allocateEntityId('vault')}`;
  const applyRequest = {
    requestId: randomUUID(),
    key,

    text: JSON.stringify({
      schemaVersion: 2,
      id: providerId,
      displayName: 'App Redaction Provider',
      kind: 'custom',
      baseUrl: 'https://provider.example.com/v1',
      models: ['app-redaction-model'],
      defaultModel: 'app-redaction-model',
      modelMetadata: {
        'app-redaction-model': { limit: { context: 64000, output: 8000 }, tool_call: true },
      },
      credentialSource: {
        kind: 'vault-key',
        secretRef,
      },
    }),
    remove: false,
    reason: 'Publish packaged UI selected Provider.',
    initialProviderApiKey: providerSecret,
  };
  const checked = await client.operations['config.validate']({
    key,
    text: applyRequest.text,
    expectedRevisionId: prior.currentRevisionId,
    remove: false,
  });
  await client.operations['config.apply']({
    ...applyRequest,
    expectedReadSet: selectReviewedWriteReadSet(prior.readSet, checked),
  });
}

test('loads packaged routes through first-owner sign-up without exposing the provider secret', async ({
  page,
  request,
}) => {
  const { baseUrl, dataRoot, providerId, providerSecret } = readStagingInput();
  const runtimeErrors: string[] = [];
  let consoleExposesProviderSecret = false;
  page.on('console', (message) => {
    if (message.text().includes(providerSecret)) consoleExposesProviderSecret = true;
    // Bootstrap intentionally crosses unauthenticated and refusal responses; their resource noise is not a runtime fault.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) {
      runtimeErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => runtimeErrors.push(error.message));

  const exposesProviderSecret = (value: string): boolean => value.includes(providerSecret);

  const health = await request.get(`${baseUrl}/api/health`);
  expect(health.status()).toBe(200);

  const emission = await readFile(
    join(dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const bootstrap = /^Token: (\S+)$/m.exec(emission)?.[1];
  expect(bootstrap).toBeTruthy();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(baseUrl);
  await page.getByRole('button', { name: 'Sign up' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill(owner.name);
  await page.getByRole('textbox', { name: 'Email' }).fill(owner.email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign up' }).last().click();
  await expect(page.getByLabel('Bootstrap token')).toBeVisible();

  await page.getByLabel('Bootstrap token').fill(bootstrap ?? '');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign up' }).last().click();
  const sheet = page.getByRole('region', { name: 'One-time administrator token' });
  await expect(sheet.getByLabel('Administrator token')).toBeVisible();
  await sheet.getByLabel('Password').fill(password);
  await sheet.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  await applySelectedProvider(page, baseUrl, providerId, providerSecret);
  await page.reload();

  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await navigation.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('navigation', { name: 'Settings sections' });
  await settings.getByRole('button', { name: 'Models and providers', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Models and providers', exact: true })
  ).toBeVisible();
  const provider = page.getByRole('region', { name: 'App Redaction Provider' });
  await expect(provider).toBeVisible();
  await expect(provider).toContainText(providerId);
  await expect(provider.getByLabel('Provider API key')).toHaveValue('');

  const providerPageExposure = await page.evaluate(() => ({
    markup: document.documentElement.outerHTML,
    local: Object.values(localStorage).join('\n'),
    session: Object.values(sessionStorage).join('\n'),
  }));
  expect(exposesProviderSecret(providerPageExposure.markup)).toBe(false);
  expect(exposesProviderSecret(providerPageExposure.local)).toBe(false);
  expect(exposesProviderSecret(providerPageExposure.session)).toBe(false);

  await settings.getByRole('button', { name: 'Diagnostics', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Diagnostics', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Evidence bundles', exact: true })).toBeVisible();
  const diagnosticsExposure = await page.evaluate(() => ({
    markup: document.documentElement.outerHTML,
    local: Object.values(localStorage).join('\n'),
    session: Object.values(sessionStorage).join('\n'),
  }));
  expect(exposesProviderSecret(diagnosticsExposure.markup)).toBe(false);
  expect(exposesProviderSecret(diagnosticsExposure.local)).toBe(false);
  expect(exposesProviderSecret(diagnosticsExposure.session)).toBe(false);
  expect(consoleExposesProviderSecret).toBe(false);
  expect(runtimeErrors).toEqual([]);
});
