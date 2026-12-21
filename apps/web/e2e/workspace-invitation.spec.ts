import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { completeServerBootstrap, startIsolatedWebStack } from './_lib/servers.js';

// The original navigation and the request bodies carry the single-use code.
test.use({ trace: 'off', screenshot: 'off', viewport: { width: 360, height: 640 } });

for (const retry of [false, true]) {
  test(`opens the joined Workspace on a phone ${retry ? 'after retrying a failed refresh' : 'after signing in'}`, async ({
    page,
    request,
  }) => {
    const stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
    try {
      const account = (name: string) => ({
        name,
        password: randomUUID(),
        email: [randomUUID(), `${randomUUID()}.invalid`].join('@'),
      });
      const owner = account('Team lead');
      const guest = account('Guest member');
      await completeServerBootstrap(stack, owner);
      const signUp = await page.request.post(`${stack.coreUrl}/api/auth/sign-up/email`, {
        headers: { origin: stack.webUrl },
        data: guest,
      });
      expect(signUp.status()).toBe(200);
      await page.context().clearCookies();
      const signIn = await request.post(`${stack.coreUrl}/api/auth/sign-in/email`, {
        headers: { origin: stack.webUrl },
        data: { email: owner.email, password: owner.password },
      });
      expect(signIn.status()).toBe(200);
      const create = (operation: string, data: object) =>
        request.post(`${stack.coreUrl}/api/app/operations/${operation}`, {
          headers: { 'x-openkit-request-id': randomUUID(), origin: stack.webUrl },
          data,
        });
      const name = 'Browser sharing workspace';
      const workspace = await create('workspace.create', { name });
      expect(workspace.ok()).toBe(true);
      const { id: workspaceId } = await workspace.json();
      const response = await create('workspace.invitation-create', {
        workspaceId,
        delivery: 'link',
        inviteeEmail: guest.email,
      });
      expect(response.status()).toBe(201);
      const { inviteLink } = await response.json();
      let previews = 0;
      let redemptions = 0;
      let leaked = false;
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (path.endsWith('/workspace.invitation-preview')) previews++;
        if (path.endsWith('/workspace.invitation-redeem')) redemptions++;
        if (request.headers().referer?.includes('code=')) leaked = true;
      });
      await page.goto(stack.webUrl + inviteLink);
      await expect(page.getByRole('heading', { name: 'Account access' })).toBeVisible();
      expect(new URL(page.url()).search.length).toBe(0);
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      expect(await fits()).toBe(true);
      await page.getByRole('textbox', { name: 'Email' }).fill(guest.email);
      await page.getByLabel('Password').fill(guest.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByRole('heading', { name })).toBeVisible();
      await expect(page.getByText(`Invited by ${owner.name}`)).toBeVisible();
      await expect(page.getByText(`Signed in as ${guest.name}`)).toBeVisible();
      expect(await fits()).toBe(true);
      const other = 'Another Workspace';
      const existing = await page.request.post(
        `${stack.coreUrl}/api/app/operations/workspace.create`,
        {
          headers: { 'x-openkit-request-id': randomUUID(), origin: stack.webUrl },
          data: { name: other },
        }
      );
      expect(existing.ok()).toBe(true);
      if (retry) {
        await page.route(
          '**/operations/workspace.list',
          (route) => route.fulfill({ status: 503 }),
          { times: 1 }
        );
      }
      await page.getByRole('button', { name: 'Accept', exact: true }).click();
      if (retry) {
        const again = page.getByRole('button', { name: 'Try again' });
        await expect(again).toBeVisible();
        await expect(page.getByRole('alert')).toHaveText(/Invitation accepted.*refresh/);
        await expect(page.getByText(name, { exact: false })).toHaveCount(0);
        await again.click();
      }
      await expect(page.getByText(`You joined ${name}.`)).toBeVisible();
      const stored = await page.evaluate(() =>
        JSON.stringify([localStorage, sessionStorage, history.state])
      );
      expect(stored.includes(inviteLink.split('=')[1])).toBe(false);
      expect(leaked).toBe(false);
      await page.getByRole('button', { name: 'Open Workspace' }).click();
      await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
      await page
        .getByRole('navigation', { name: 'Sections' })
        .getByRole('button', { name: 'More' })
        .click();
      const drawer = page.getByRole('dialog', { name: 'More' });
      const groups = drawer.getByRole('region');
      await expect(groups.first()).toHaveAccessibleName(name);
      for (const [label, expanded] of [
        [name, 'true'],
        [other, 'false'],
      ] as const) {
        const group = drawer.getByRole('region', { name: label, exact: true });
        const header = group.getByRole('button', { name: label, exact: true });
        await expect(header).toBeVisible();
        await expect(header).toHaveAttribute('aria-expanded', expanded);
      }
      expect(redemptions).toBe(1);
      expect(previews).toBe(1);
    } finally {
      await stack.stop();
    }
  });
}
