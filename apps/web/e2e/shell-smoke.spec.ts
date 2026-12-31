import { allocateEntityId } from '@openkit/protocol';
import { expect, type Page, test } from '@playwright/test';
import { openLoadedView } from './_lib/loaded-view.js';
import {
  completeServerBootstrap,
  type IsolatedWebStack,
  signInWithSupplyOperator,
  startIsolatedWebStack,
} from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;

/** Oversized conversation hints must fit the viewport without intercepting adjacent rows. */
test('contains long conversation previews and keeps the next row clickable', async ({ page }) => {
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const threadIds = [allocateEntityId('th'), allocateEntityId('th')];
  const title = `Improve the observed retained_baseline_conflict ${'VeryLongUnbrokenTaskIdentifier'.repeat(80)}`;
  await page.route('**/api/app/operations/conversation.navigation', async (route) => {
    const workspaceId = route.request().postDataJSON().workspaceId;
    await route.fulfill({
      json: {
        items: [title, 'Next conversation'].map((name, index) => ({
          thread: {
            id: threadIds[index],
            owner: { kind: 'workspace', workspaceId: workspaceId },
            name,
            preview: 'Conversation preview',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: '2026-09-18T00:00:00.000Z',
            updatedAt: '2026-09-18T00:00:00.000Z',
          },
          activity: index === 0 ? 'goal' : 'chat',
          state: 'idle',
          unreadCount: 0,
          lastActivityAt: '2026-09-18T00:00:00.000Z',
        })),
      },
    });
  });
  await page.setViewportSize({ width: 824, height: 803 });
  await page.goto(stack.webUrl);
  const row = page.getByRole('link', { name: title, exact: true });
  // Thread rows are links in the Workspace group's tree (B2).
  const next = page.getByRole('link', { name: 'Next conversation', exact: true });
  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await expect(row).toBeVisible();
  const navigationBounds = await navigation.boundingBox();
  const rowBounds = await row.boundingBox();
  expect(navigationBounds).not.toBeNull();
  expect(rowBounds).not.toBeNull();
  expect(rowBounds!.x).toBeGreaterThanOrEqual(navigationBounds!.x);
  expect(rowBounds!.x + rowBounds!.width).toBeLessThanOrEqual(
    navigationBounds!.x + navigationBounds!.width
  );
  const navigationOverflow = await navigation.evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(navigationOverflow.scroll).toBeLessThanOrEqual(navigationOverflow.client);
  await page.mouse.move(824 - 20, 100);
  await row.hover();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  const bounds = await tooltip.boundingBox();
  expect(bounds!.height).toBeLessThan(160);
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(824);
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(803);
  await expect(tooltip).toHaveCSS('pointer-events', 'none');
  const hit = await next.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return element.contains(
      document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    );
  });
  expect(hit).toBe(true);
  await next.click({ timeout: 2000 });
  await expect(page).toHaveURL(new RegExp(`/w/[^/]+/t/${threadIds[1]}$`));
  await expect(next).toHaveAttribute('aria-current', 'page');

  // Below 800px the sidebar is replaced by the phone row. The same Thread list is in More.
  await page.setViewportSize({ width: 600, height: 803 });
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('button', { name: 'More', exact: true })
    .click();
  await expect(page.getByRole('dialog', { name: 'More' })).toBeVisible();
  await expect(row).toBeVisible();
  const phoneRowBounds = await row.boundingBox();
  expect(phoneRowBounds).not.toBeNull();
  expect(phoneRowBounds!.x).toBeGreaterThanOrEqual(0);
  expect(phoneRowBounds!.x + phoneRowBounds!.width).toBeLessThanOrEqual(600);
  await page.mouse.move(600 - 20, 100);
  await row.hover();
  await expect(tooltip).toBeVisible();
  const phoneTooltipBounds = await tooltip.boundingBox();
  expect(phoneTooltipBounds!.x).toBeGreaterThanOrEqual(0);
  expect(phoneTooltipBounds!.x + phoneTooltipBounds!.width).toBeLessThanOrEqual(600);
});

test.afterEach(async () => {
  const current = stack;
  stack = null;

  if (current) {
    await current.stop();
  }
});

/**
 * Minimal L4 smoke: rebuilt shell loads against a live NanoCore and reaches Settings → Diagnostics.
 */
test('loads the rebuilt shell against a live NanoCore', async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text());
  });
  page.on('pageerror', (error) => runtimeErrors.push(error.message));

  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto(stack.webUrl);

  await expect(page.getByRole('img', { name: 'OpenKit', exact: true })).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Primary workspace navigation' })
  ).toBeVisible();
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Needs you$/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();

  const sidebar = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  const sidebarSize = await sidebar.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(sidebarSize.width).toBe(240);
  expect(sidebarSize.scroll).toBeLessThanOrEqual(sidebarSize.client);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Search', exact: true })).toBeVisible();
  const searchSize = await sidebar.evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(searchSize.scroll).toBeLessThanOrEqual(searchSize.client);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Search', exact: true })).toBeHidden();

  const settings = page.getByRole('button', { name: /^Settings$/ });
  await settings.focus();
  await expect(settings).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await page.getByRole('button', { name: /^Diagnostics$/ }).click();
  await expect(page.getByRole('heading', { name: 'Diagnostics' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Evidence bundles' })).toBeVisible();

  const viewport = await page.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(viewport.bodyWidth).toBeLessThanOrEqual(viewport.viewportWidth);
  expect(runtimeErrors).toEqual([]);
});

/**
 * Reads page-level horizontal overflow against the current viewport.
 *
 * @param page Playwright page under test.
 */
async function pageOverflow(page: Page) {
  return page.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  }));
}

/**
 * Narrow workbench: no minimum floor, phone row below 800px, persistent nav at 800px.
 */
test('keeps Settings and Chat usable at 600 and 742 without page overflow', async ({ page }) => {
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });

  await page.setViewportSize({ width: 600, height: 600 });
  // The root redirects after Assistant discovery, which also closes an open drawer.
  // This case tests user-controlled dismissal, so begin on the non-redirecting destination.
  await page.goto(`${stack.webUrl}/needs-you`);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Needs you', exact: true })).toBeVisible();
  const phoneDestinations = page.getByRole('navigation').getByRole('button');
  await expect(phoneDestinations).toHaveCount(5);
  await expect(
    page
      .getByRole('navigation', { name: 'Sections' })
      .getByRole('button', { name: 'Needs you', exact: true })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Navigation' })).toHaveCount(0);
  let overflow = await pageOverflow(page);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);

  await page.setViewportSize({ width: 360, height: 640 });
  await expect(phoneDestinations).toHaveCount(5);
  await expect(page.getByRole('button', { name: 'Assistant', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Artifacts', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Navigation' })).toHaveCount(0);
  overflow = await pageOverflow(page);
  expect(overflow.viewportWidth).toBeLessThanOrEqual(360);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);
  await page.setViewportSize({ width: 600, height: 600 });

  const more = page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('button', { name: 'More', exact: true });
  await more.click();
  const dialog = page.getByRole('dialog', { name: 'More', exact: true });
  await expect(dialog).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Primary workspace navigation' })
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();

  await more.click();
  await expect(dialog).toBeVisible();
  const close = () => dialog.getByRole('button', { name: 'Close navigation', exact: true });
  await close().click({ trial: true });
  await close().click();
  await expect(dialog).toBeHidden();

  await more.click();
  await dialog.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();

  await page.goto(`${stack.webUrl}/settings/account`);
  await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await expect(more).toBeVisible();
  overflow = await pageOverflow(page);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);

  await page.goto(`${stack.webUrl}/new`);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  overflow = await pageOverflow(page);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);

  await page.setViewportSize({ width: 742, height: 600 });
  await page.goto(`${stack.webUrl}/settings/account`);
  await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await expect(more).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  overflow = await pageOverflow(page);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);

  await page.goto(`${stack.webUrl}/new`);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  overflow = await pageOverflow(page);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);

  await more.click();
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole('navigation', { name: 'Primary workspace navigation' })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'More' })).toHaveCount(0);
  overflow = await pageOverflow(page);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth);

  await page.setViewportSize({ width: 600, height: 600 });
  await expect(phoneDestinations).toHaveCount(5);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('keeps Appearance under the pointer when administrator sections arrive', async ({ page }) => {
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  await page.setViewportSize({ width: 800, height: 600 });
  await signInWithSupplyOperator(stack, page);
  const credentials = Promise.withResolvers<void>();
  await page.route('**/api/app/operations/credential.list', async (route) => {
    await credentials.promise;
    await route.continue();
  });
  try {
    await page.goto(stack.webUrl);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const nav = page.getByRole('navigation', { name: 'Settings sections' });
    const appearance = nav.getByRole('button', { name: 'Appearance' });
    const administration = nav.getByRole('button', { name: 'Administration', exact: true });
    await expect(appearance).toBeVisible();
    await expect(administration).toHaveCount(0);
    const before = await appearance.boundingBox();
    if (!before) throw new Error('Appearance has no pointer target.');
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    credentials.resolve();
    await expect(administration).toBeVisible();
    await expect(nav.getByRole('button', { name: 'General', exact: true })).toBeVisible();
    expect(await appearance.boundingBox()).toEqual(before);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByRole('button', { name: 'All components' })).toBeVisible();
  } finally {
    credentials.resolve();
  }
});

/**
 * Shared modal layout keeps an action reachable when dialog content exceeds the viewport.
 */
test('keeps a tall dialog action reachable by normal pointer interaction', async ({ page }) => {
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  await page.setViewportSize({ width: 800, height: 600 });
  // Wait for actual browser admission before checking the unauthenticated account surface.
  const admission = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/app/operations/workspace.list') &&
      response.request().method() === 'POST'
  );
  await page.goto(stack.webUrl);
  expect((await admission).status()).toBe(401);
  await expect(page.getByRole('heading', { name: 'Account access' })).toBeVisible();
  const owner = {
    email: 'dialog@example.test',
    name: 'Dialog Test User',
    password: 'OpenKit-dialog-test-password-2026!',
  };
  await completeServerBootstrap(stack, owner);
  await page.getByRole('textbox', { name: 'Email' }).fill(owner.email);
  await page.getByLabel('Password').fill(owner.password);
  // Start the layout assertion after account creation, as in the account-sharing fixture.
  const signInResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/auth/sign-in/email') && response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Sign in' }).last().click();
  expect((await signInResponse).status()).toBe(200);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();
  await page.getByRole('button', { name: /^Settings$/ }).click();
  await page.getByRole('button', { name: /^Appearance$/ }).click();
  await page.getByRole('button', { name: 'All components' }).click();

  const trigger = page.getByRole('button', { name: 'Open dialog' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Confirm change' });
  await expect(dialog).toBeVisible();

  await page.setViewportSize({ width: 800, height: 120 });
  const modalBounds = await dialog.locator('..').boundingBox();
  expect(modalBounds).not.toBeNull();
  expect(modalBounds!.y).toBeGreaterThanOrEqual(0);
  expect(modalBounds!.y + modalBounds!.height).toBeLessThanOrEqual(120);
  const action = page.getByRole('button', { name: 'Done' });
  await action.scrollIntoViewIfNeeded();
  const actionBounds = await action.boundingBox();
  expect(actionBounds).not.toBeNull();
  expect(actionBounds!.y).toBeGreaterThanOrEqual(0);
  expect(actionBounds!.y + actionBounds!.height).toBeLessThanOrEqual(120);
  await action.click();
  await page.keyboard.press('Escape');

  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

/**
 * Over HTTP/1.1 a browser gives all tabs together six connections to one server. A tab that is not
 * shown must not hold one for good, or the next tab gets no answer at all.
 */
test('opens in one more tab while more tabs are open than a browser has connections', async ({
  context,
}) => {
  test.setTimeout(120_000);
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  for (let tab = 1; tab <= 8; tab += 1) {
    const page = await context.newPage();
    const stream = page.waitForRequest((request) => request.url().includes('/turn-outcomes'));
    await openLoadedView(page, `${stack.webUrl}/needs-you`);
    await stream;
    // The browser of this test shows every tab, so the test says that this one is left.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }
});
