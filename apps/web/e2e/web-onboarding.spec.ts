import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { completeServerBootstrap, startIsolatedWebStack } from './_lib/servers.js';

const password = 'OpenKit-onboarding-password-2026!';

// Navigation and request bodies contain one-time credentials.
test.use({ trace: 'off', screenshot: 'off' });

test('opens an invitation link, renames the account, and shows that name to another person', async ({
  browser,
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  const ownerContext = await browser.newContext();
  try {
    const owner = {
      email: 'onboard-owner@example.test',
      name: 'Onboard Owner',
      password,
    };
    const guestEmail = 'river-guest@example.test';
    await completeServerBootstrap(stack, owner);
    const signedIn = await request.post(`${stack.coreUrl}/api/auth/sign-in/email`, {
      headers: { origin: stack.webUrl },
      data: { email: owner.email, password: owner.password },
    });
    expect(signedIn.ok()).toBe(true);
    const invited = await request.post(
      `${stack.coreUrl}/api/app/operations/user.registration-invite`,
      {
        headers: { origin: stack.webUrl, 'x-openkit-request-id': randomUUID() },
        data: {
          email: guestEmail,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }
    );
    expect(invited.status()).toBe(201);
    const { code } = (await invited.json()) as { code: string };

    await page.goto(`${stack.webUrl}/?register=1#${code}`);
    await expect(page.getByRole('heading', { name: 'Set up your account' })).toBeVisible();
    await expect(
      page.getByText(
        'This creates your account on this OpenKit server. You join Workspaces afterwards.'
      )
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Email' })).toHaveValue(guestEmail);
    await expect.poll(() => new URL(page.url()).hash).toBe('');
    expect(new URL(page.url()).href).not.toContain(code);
    await page.getByRole('textbox', { name: 'Display name' }).fill('First Name');
    await page.getByLabel('New password').fill(password);
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByText('Account created. Sign in to continue.')).toBeVisible();
    expect(await page.locator('body').textContent()).not.toContain(code);

    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Account access' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Email' }).fill(guestEmail);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible({ timeout: 20_000 });
    await page.goto(`${stack.webUrl}/settings/account`);
    await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole('textbox', { name: 'Display name' })).toHaveValue('First Name');

    const created = await request.post(`${stack.coreUrl}/api/app/operations/workspace.create`, {
      headers: { origin: stack.webUrl, 'x-openkit-request-id': randomUUID() },
      data: { name: 'River Team' },
    });
    expect(created.ok()).toBe(true);
    const { id: workspaceId } = (await created.json()) as { id: string };
    const invitation = await request.post(
      `${stack.coreUrl}/api/app/operations/workspace.invitation-create`,
      {
        headers: { origin: stack.webUrl, 'x-openkit-request-id': randomUUID() },
        data: { workspaceId, inviteeEmail: guestEmail },
      }
    );
    expect(invitation.status()).toBe(201);

    await page.goto(`${stack.webUrl}/settings/account`);
    const mine = page.getByRole('region', { name: 'My invitations' });
    const pending = mine.getByRole('row', { name: /pending/i }).first();
    await expect(pending).toBeVisible({ timeout: 20_000 });
    await pending.getByRole('button', { name: 'Accept' }).click();
    await page
      .getByRole('dialog', { name: 'Confirm acceptance' })
      .getByRole('button', { name: 'Confirm', exact: true })
      .click();
    await expect(mine.getByRole('row', { name: /accepted/i })).toBeVisible({ timeout: 20_000 });

    await page.getByRole('textbox', { name: 'Display name' }).fill('River Guest');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Display name saved.' })).toBeVisible();
    await expect(page.getByText('River Guest', { exact: true }).first()).toBeVisible();

    const ownerPage = await ownerContext.newPage();
    await ownerPage.goto(stack.webUrl);
    await ownerPage.getByRole('textbox', { name: 'Email' }).fill(owner.email);
    await ownerPage.getByLabel('Password').fill(owner.password);
    await ownerPage.getByRole('button', { name: 'Sign in' }).last().click();
    await expect(ownerPage.getByRole('main', { name: 'Workspace' })).toBeVisible({
      timeout: 20_000,
    });
    const primary = ownerPage.getByRole('navigation', { name: 'Primary workspace navigation' });
    await primary.getByRole('button', { name: 'River Team options', exact: true }).click();
    await ownerPage.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
    await ownerPage
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Account', exact: true })
      .click();
    const members = ownerPage.getByRole('region', { name: 'Workspace members' });
    await expect(members.getByText('River Guest', { exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await expect(members.getByText('First Name', { exact: true })).toHaveCount(0);
  } finally {
    await ownerContext.close();
    await stack.stop();
  }
});

test('an invitation lasts one visit, including when a signed-in person signs out', async ({
  page,
}) => {
  const stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  try {
    const owner = { name: 'Avery', email: 'avery@example.test', password };
    await completeServerBootstrap(stack, owner);
    const signIn = await page.request.post(`${stack.coreUrl}/api/auth/sign-in/email`, {
      headers: { origin: stack.webUrl },
      data: { email: owner.email, password },
    });
    expect(signIn.ok()).toBe(true);
    const fragment = 'a'.repeat(43);
    const setup = `${stack.webUrl}/?register=1`;
    let cleanAtAdmission = false;
    await page.route(
      '**/operations/workspace.list',
      (route) => {
        cleanAtAdmission = new URL(page.url()).hash === '';
        return route.continue();
      },
      { times: 1 }
    );
    await page.goto(`${setup}#${fragment}`);
    await expect(page.getByText(/You are signed in as Avery/)).toBeVisible();
    expect(cleanAtAdmission).toBe(true);
    expect(new URL(page.url()).hash).toBe('');
    await page.getByRole('button', { name: 'Sign out' }).click();
    const field = page.getByLabel('Invitation code');
    await expect(field).toHaveValue('');
    await page.goto(`${setup}#${fragment}`);
    await expect(field).toHaveValue(fragment);
    await expect(page.getByRole('alert')).toContainText(/new invitation/i);
    expect(new URL(page.url()).hash).toBe('');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Set up your account' }).click();
    await expect(field).toHaveValue('');
    await page.goto(`${stack.webUrl}/needs-you#${fragment}`);
    await expect(page.getByRole('heading', { name: 'Account access' })).toBeVisible();
    expect(new URL(page.url()).hash).toBe(`#${fragment}`);
  } finally {
    await stack.stop();
  }
});

test('closing registration removes an open sign-up form', async ({ page }) => {
  const stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  try {
    let open = true;
    await page.route('**/api/auth/registration/open', (route) => route.fulfill({ json: { open } }));
    await page.goto(stack.webUrl);
    await page.getByRole('button', { name: 'Sign up' }).click();
    await page.getByLabel('Display name').fill('Avery');
    open = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('Registration is by invitation.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign up' })).toHaveCount(0);
    await expect(page.locator('form')).toHaveCount(0);
  } finally {
    await stack.stop();
  }
});

test('a late lookup cannot change the account and a lost Finish reply needs a decision', async ({
  page,
}) => {
  const stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  const delayed = Promise.withResolvers<void>();
  try {
    const earlier = 'a'.repeat(43);
    const later = 'b'.repeat(43);
    const pending = Promise.withResolvers<void>();
    let writes = 0;
    await page.route('**/api/auth/registration/lookup', async (route) => {
      const first = route.request().postDataJSON().code === earlier;
      if (first) {
        pending.resolve();
        await delayed.promise;
      }
      await route.fulfill({
        json: {
          email: first ? 'first@example.test' : 'second@example.test',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      });
    });
    await page.route('**/api/auth/registration/complete', (route) => {
      writes++;
      return route.abort();
    });
    await page.goto(`${stack.webUrl}/?register=1#${earlier}`);
    await pending.promise;
    const field = page.getByLabel('Invitation code');
    await field.fill(later);
    const email = page.getByRole('textbox', { name: 'Email' });
    await expect(email).toHaveValue('second@example.test');
    const response = page.waitForResponse('**/api/auth/registration/lookup');
    delayed.resolve();
    await (await response).finished();
    await expect(email).toHaveValue('second@example.test');
    await page.getByLabel('Display name').fill('Rowan');
    await page.getByLabel('New password').fill(password);
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('button', { name: 'Go to sign in' })).toBeVisible();
    await expect(page.locator('form')).toHaveCount(0);
    await page.route('**/api/auth/registration/lookup', (route) =>
      route.fulfill({ status: 400, json: { code: 'registration_invalid', message: 'Invalid' } })
    );
    await page.goto(`${stack.webUrl}/?register=1#${later}`);
    await expect(page.getByRole('alert')).toContainText(/already set up your account, sign in/i);
    expect(writes).toBe(1);
  } finally {
    delayed.resolve();
    await stack.stop();
  }
});
