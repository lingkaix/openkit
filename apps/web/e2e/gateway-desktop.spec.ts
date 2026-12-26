import { randomUUID } from 'node:crypto';
import { RuntimeConfigFileWriteResponseSchema } from '@openkit/app-api-schemas';
import { expect, type Page, type Response, test } from '@playwright/test';
import {
  type IsolatedWebStack,
  signInWithSupplyOperator,
  startIsolatedWebStack,
} from './_lib/servers.js';
import { STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

/**
 * Desktop initial navigation for Gateway.
 * The viewport is set before the first document load. Width stays at or above the
 * 800px persistent sidebar. The 360px initial opening belongs to the phone acceptance.
 * Request checks use operation names, statuses, and a few public field flags.
 * They do not print headers, revisions, or file bodies.
 */

const LOCAL_PROFILE_ID = 'desk-local';
const LOCAL_PROFILE_NAME = 'Desktop local profile';
const LOCAL_MODEL = 'desktop-local-model';
const SEEDED_ROUTE = `[
  {
    "id": "simulator",
    "providerProfileId": "agent-openrouter",
    "providerModel": "openai/gpt-5.2"
  }
]
`;

let stack: IsolatedWebStack | null = null;

test.afterEach(async () => {
  const current = stack;
  stack = null;
  if (current) await current.stop();
});

test('opens Gateway from desktop Settings and edits the seeded route', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const counts = { validate: 0, update: 0, reload: 0, vault: 0, login: 0, usage: 0 };
  trackOperations(page, counts);

  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withGateway: true });
  const { reader } = await signInWithSupplyOperator(stack, page);
  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await expect(navigation).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sections', exact: true })).toHaveCount(0);
  await navigation.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/account$/);

  const settings = page.getByRole('navigation', { name: 'Settings sections' });
  await settings.getByRole('button', { name: 'Models and providers', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/gateway$/);
  await expect(
    page.getByRole('heading', { name: 'Models and providers', exact: true })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh status', exact: true })).toBeVisible();
  await expect(page.getByText('Access denied', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Server admin token')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: /Tool/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Usage & audit', exact: true })).toHaveCount(0);

  await expect(page.getByRole('heading', { name: 'In use', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not set up', exact: true })).toBeVisible();
  await expect(page.getByText('Default: reasoning', { exact: true })).toBeVisible();

  const reasoning = page.getByRole('region', { name: 'Reasoning' });
  await expect(reasoning.getByText('1 Primary', { exact: true })).toBeVisible();
  await expect(
    reasoning.getByText('Agent OpenRouter test local · openai/gpt-5.2', { exact: true })
  ).toBeVisible();
  await expect(reasoning.getByText('available', { exact: true }).first()).toBeVisible();
  await expect(reasoning.getByText('Strategy: order', { exact: true })).toBeVisible();
  await expect(
    reasoning.getByText(
      'Members are tried in order. If one fails, the next available member is used.',
      { exact: true }
    )
  ).toBeVisible();
  await expect(reasoning.getByText('Primary: simulator', { exact: true })).toBeHidden();
  await expect(reasoning.getByRole('button', { name: 'Edit route', exact: true })).toBeVisible();

  const seeded = page.getByRole('region', { name: 'Agent OpenRouter test local' });
  await expect(
    seeded.getByText(
      `Used by: Reasoning (primary), ${STAND_IN_LOGICAL_MODEL.displayName} (primary)`,
      { exact: true }
    )
  ).toBeVisible();
  await expect(seeded.getByText('agent-openrouter · local', { exact: true })).toBeVisible();
  await expect(seeded.getByRole('textbox', { name: 'Provider API key' })).toHaveCount(0);
  await expect(seeded.getByRole('button', { name: 'Remove Provider', exact: true })).toBeVisible();

  const direct = page.getByRole('region', { name: 'OpenAI', exact: true });
  await expect(direct.getByRole('textbox', { name: 'Provider API key' })).toBeVisible();
  await expect(direct.getByRole('button', { name: 'Save or Replace API key' })).toBeDisabled();
  // F28 (WEB-UX A4): two locked providers share one Vault alert with one next step.
  await expect(page.getByText('Vault is locked.', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Open Vault', exact: true })).toHaveCount(1);
  await expect(page.getByText('Nothing waiting to be set up', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Add subscription Provider', exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Add subscription Provider', exact: true })
  ).toBeDisabled();

  await page.setViewportSize({ width: 900, height: 800 });
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sections', exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Models and providers', exact: true })
  ).toBeVisible();
  await expect(reasoning.getByText('Strategy: order', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });

  await reasoning.getByRole('button', { name: 'Edit route', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit route' });
  const strategyPicker = dialog.getByRole('button', { name: /Routing strategy/ });
  await expect(strategyPicker).toContainText('Order');
  await dialog.getByText('Route source', { exact: true }).click();
  const draft = dialog.getByRole('textbox', { name: 'Ordered routes JSON', exact: true });
  await draft.fill('{');
  await expect(
    dialog.getByText(
      'Route list is not an ordered array. Correct the route source, then the member chain can move.',
      {
        exact: true,
      }
    )
  ).toBeVisible();
  const validateBefore = counts.validate;
  const updateBefore = counts.update;
  await dialog.getByRole('button', { name: 'Save routes', exact: true }).click();
  await expect(
    dialog.getByText(
      'Configuration save failed. Inspect the owning configuration or account and retry explicitly.',
      { exact: true }
    )
  ).toBeVisible();
  expect(counts.validate).toBe(validateBefore);
  expect(counts.update).toBe(updateBefore);
  expect(counts.reload).toBe(0);

  await draft.fill(SEEDED_ROUTE);
  await strategyPicker.click();
  await page.getByRole('listbox').getByRole('option', { name: 'Manual', exact: true }).click();
  await expect(strategyPicker).toContainText('Manual');
  const prior = await reader.operations['runtime.file-read']({ id: 'gateway.jsonc' });
  const validated = page.waitForResponse(operation('runtime.validate'));
  const updated = page.waitForResponse(operation('runtime.file-update'));
  await dialog.getByRole('button', { name: 'Save routes', exact: true }).click();
  const validateResponse = await validated;
  const updateResponse = await updated;
  expect(validateResponse.status()).toBe(200);
  expect(updateResponse.status()).toBe(200);
  expect(fileIds(validateResponse)).toEqual(['gateway.jsonc']);
  expect(wroteStrategyManual(updateResponse)).toBe(true);
  const update = updateResponse.request().postDataJSON();
  expect(prior.file.revision).toBe(update.expectedRevision);
  const saved = RuntimeConfigFileWriteResponseSchema.parse(await updateResponse.json());
  expect(saved.file.revision).toBeTruthy();
  expect(saved.file.revision).not.toBe(prior.file.revision);
  const persisted = await reader.operations['runtime.file-read']({ id: update.id });
  expect(persisted.file.revision).toBe(saved.file.revision);
  await expect(dialog.getByRole('status').filter({ hasText: 'Persisted revision:' })).toHaveText(
    `Persisted revision: ${saved.file.revision}`
  );
  await expect(
    dialog.getByText(
      'Persisting routes does not apply them. Use Reload configuration to apply them.',
      { exact: true }
    )
  ).toBeVisible();
  await expect(reasoning.getByText('Strategy: order', { exact: true })).toBeVisible();
  expect(counts.reload).toBe(0);

  const reloaded = page.waitForResponse(operation('runtime.reload'));
  await dialog.getByRole('button', { name: 'Reload configuration', exact: true }).click();
  expect((await reloaded).status()).toBe(200);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(reasoning.getByText('Strategy: manual', { exact: true })).toBeVisible();
  await expect(
    reasoning.getByText(
      'Only the selected member is used. Other members at this layer stay dormant.',
      { exact: true }
    )
  ).toBeVisible();
  await expect(reasoning.getByText('Strategy: order', { exact: true })).toHaveCount(0);

  await page.getByText('Add a Provider profile manually', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Provider id', exact: true }).fill(LOCAL_PROFILE_ID);
  await page
    .getByRole('textbox', { name: 'Provider display name', exact: true })
    .fill(LOCAL_PROFILE_NAME);
  await page.getByRole('button', { name: /Provider kind/ }).click();
  await page.getByRole('listbox').getByRole('option', { name: 'local', exact: true }).click();
  await page.getByRole('textbox', { name: 'Provider models', exact: true }).fill(LOCAL_MODEL);
  await page.getByRole('textbox', { name: 'Default model', exact: true }).fill(LOCAL_MODEL);
  const created = page.waitForResponse(operation('runtime.file-create'));
  await page.getByRole('button', { name: 'Create provider profile', exact: true }).click();
  const createResponse = await created;
  expect(createResponse.status()).toBe(200);
  expect(createdLocalProfile(createResponse)).toBe(true);
  const create = createResponse.request().postDataJSON();
  const createdProfile = RuntimeConfigFileWriteResponseSchema.parse(await createResponse.json());
  expect(createdProfile.file.id).toBe(create.id);
  expect(createdProfile.file.revision).toBeTruthy();
  await expect(page.getByText(/Provider persisted revision:/)).toContainText(
    `Provider persisted revision: ${createdProfile.file.revision}`
  );
  const checkActiveProviders = async () => {
    const diagnostics = await reader.operations['diagnostics.app']({});
    const profiles = diagnostics.providers.registry.map((profile) => profile.id);
    expect(profiles).toContain('agent-openrouter');
    expect(profiles).not.toContain(LOCAL_PROFILE_ID);
  };
  await checkActiveProviders();
  await expect(page.getByRole('region', { name: LOCAL_PROFILE_NAME })).toHaveCount(0);

  const existing = await reader.operations['runtime.file-read']({
    id: 'providers/agent-openrouter.provider.jsonc',
  });
  let removalConfirmed = false;
  page.once('dialog', (dialogEvent) => {
    removalConfirmed = dialogEvent
      .message()
      .startsWith('Remove Provider Agent OpenRouter test local?');
    void dialogEvent.accept();
  });
  const removed = page.waitForResponse(operation('runtime.file-delete'));
  await seeded.getByRole('button', { name: 'Remove Provider', exact: true }).click();
  const removeResponse = await removed;
  expect(removeResponse.status()).toBe(204);
  expect(removalConfirmed).toBe(true);
  expect(removedSeededProfile(removeResponse)).toBe(true);
  const remove = removeResponse.request().postDataJSON();
  expect(existing.file.revision).toBe(remove.expectedRevision);
  await expect(seeded.getByText(/Profile removed from persisted configuration/)).toBeVisible();
  const inventory = await reader.operations['runtime.file-list']({});
  expect(inventory.files.some((file) => file.id === remove.id && file.exists)).toBe(false);
  expect(inventory.files.find((file) => file.id === create.id)).toMatchObject({
    exists: true,
    revision: createdProfile.file.revision,
  });
  await checkActiveProviders();
  await expect(reasoning.getByText('Strategy: manual', { exact: true })).toBeVisible();
  await expect(
    seeded.getByText(
      `Used by: Reasoning (primary), ${STAND_IN_LOGICAL_MODEL.displayName} (primary)`,
      { exact: true }
    )
  ).toBeVisible();

  expect(counts.validate).toBe(1);
  expect(counts.update).toBe(1);
  expect(counts.reload).toBe(1);
  expect(counts.vault).toBe(0);
  expect(counts.login).toBe(0);
  expect(counts.usage).toBe(0);

  await page.getByRole('button', { name: 'Back to app', exact: true }).click();
  await expect(
    page.getByRole('navigation', { name: 'Primary workspace navigation' })
  ).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sections', exact: true })).toHaveCount(0);
  await page
    .getByRole('navigation', { name: 'Primary workspace navigation' })
    .getByRole('button', { name: 'Settings', exact: true })
    .click();
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: 'Models and providers', exact: true })
    .click();
  await expect(page).toHaveURL(/\/settings\/gateway$/);
  await expect(
    page.getByRole('region', { name: 'Reasoning' }).getByText('Strategy: manual', { exact: true })
  ).toBeVisible();
  await expect(page.getByText('Access denied', { exact: true })).toHaveCount(0);
  expect(counts.vault).toBe(0);
  expect(counts.login).toBe(0);
  expect(counts.usage).toBe(0);
});

// A-POL-60: a signed-in person without administrator authority cannot remove a Provider.
test('only a signed-in administrator can manage supply from the browser', async ({ page }) => {
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withGateway: true });
  const { reader } = await signInWithSupplyOperator(stack, page);
  const id = 'providers/agent-openrouter.provider.jsonc';
  const { file } = await reader.operations['runtime.file-read']({ id });
  expect(file.revision).toBeTruthy();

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
      const response = await fetch('/api/app/operations/runtime.file-delete', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': crypto.randomUUID(),
        },
        body: JSON.stringify(input),
      });
      return response.status;
    },
    { id, kind: 'provider', expectedRevision: file.revision }
  );
  expect(status).toBe(403);
  const after = await reader.operations['runtime.file-read']({ id });
  expect(after.file.revision).toBe(file.revision);
  const active = await reader.operations['diagnostics.app']({});
  expect(active.providers.registry.some((profile) => profile.id === 'agent-openrouter')).toBe(true);
});

function trackOperations(
  page: Page,
  counts: {
    validate: number;
    update: number;
    reload: number;
    vault: number;
    login: number;
    usage: number;
  }
): void {
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const name = operationName(request.url());
    if (name === 'vault.provider-api-key-set') counts.vault += 1;
    if (name === 'provider-subscription.login-start') counts.login += 1;
    if (name === 'usage.read') counts.usage += 1;
  });
  page.on('response', (response) => {
    if (response.request().method() !== 'POST' || response.status() !== 200) return;
    const name = operationName(response.url());
    if (name === 'runtime.validate') counts.validate += 1;
    if (name === 'runtime.file-update') counts.update += 1;
    if (name === 'runtime.reload') counts.reload += 1;
  });
}

function operation(name: string): (response: Response) => boolean {
  return (response) =>
    response.request().method() === 'POST' && operationName(response.url()) === name;
}

function operationName(url: string): string {
  return new URL(url).pathname.split('/').pop() ?? '';
}

function fileIds(response: Response): string[] {
  const body = response.request().postDataJSON() as { files?: Array<{ id?: string }> };
  return (body.files ?? []).map((file) => file.id ?? '');
}

function wroteStrategyManual(response: Response): boolean {
  const body = response.request().postDataJSON() as {
    id?: string;
    kind?: string;
    content?: string;
  };
  return (
    body.id === 'gateway.jsonc' &&
    body.kind === 'gateway' &&
    typeof body.content === 'string' &&
    /"strategy"\s*:\s*"manual"/.test(body.content) &&
    !body.content.includes('autoFailover') &&
    !body.content.includes('secretRef') &&
    !body.content.includes('vault://')
  );
}

function createdLocalProfile(response: Response): boolean {
  const body = response.request().postDataJSON() as {
    id?: string;
    kind?: string;
    content?: string;
  };
  return (
    body.id === `providers/${LOCAL_PROFILE_ID}.provider.jsonc` &&
    body.kind === 'provider' &&
    typeof body.content === 'string' &&
    body.content.includes('"schemaVersion": 1') &&
    body.content.includes('"kind": "local"') &&
    !body.content.includes('secretRef') &&
    !body.content.includes('vault://')
  );
}

function removedSeededProfile(response: Response): boolean {
  const body = response.request().postDataJSON() as {
    id?: string;
    kind?: string;
    expectedRevision?: string;
  };
  return (
    body.id === 'providers/agent-openrouter.provider.jsonc' &&
    body.kind === 'provider' &&
    typeof body.expectedRevision === 'string' &&
    body.expectedRevision.length > 0
  );
}
