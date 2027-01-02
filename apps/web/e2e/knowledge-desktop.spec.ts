import { expect, test } from '@playwright/test';
import { waitForStableNotebookList } from './_lib/notebook-list.js';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

/**
 * Desktop initial navigation for Knowledge.
 * The viewport is set before the first document load. Width stays at or above the
 * 800px persistent sidebar. The 360px initial opening belongs to the phone acceptance.
 */

const TITLE = 'Desk catalog page';
const BODY = 'Desktop acceptance keeps this page in the notebook.';
const SUMMARY = 'Archive the desktop acceptance page.';

let stack: IsolatedWebStack | null = null;

test.afterEach(async () => {
  const current = stack;
  stack = null;
  if (current) await current.stop();
});

test('publishes a structured Knowledge page from the desktop sidebar', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await expect(navigation).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sections' })).toHaveCount(0);
  await navigation.getByRole('button', { name: 'Knowledge', exact: true }).click();
  await expect(page).toHaveURL(/\/knowledge$/);
  await expect(page.getByRole('heading', { name: 'Knowledge', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Maintain', exact: true })).toHaveAttribute(
    'aria-expanded',
    'false'
  );

  const add = page.getByRole('button', { name: 'Add knowledge', exact: true });
  await expect(add).toBeEnabled();
  await add.click();
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill(TITLE);
  await page.getByRole('textbox', { name: 'Content', exact: true }).fill(BODY);
  await page.getByRole('button', { name: /Page state/ }).click();
  await page.getByRole('option', { name: 'Draft — not retrieved by default', exact: true }).click();

  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/knowledge.notebook.create' &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const createResponse = await created;
  expect(createResponse.status()).toBe(200);
  const createdPage = createResponse.request().postDataJSON() as { content?: string };
  expect(createdPage.content).toContain(
    'x-openkit-schema-version: openkit-scope-knowledge-schema-v2'
  );
  expect(createdPage.content).toContain('status: draft');
  expect(createdPage.content).toContain('type: KnowledgePage');

  const pages = page.getByRole('list', { name: 'Pages' });
  await expect(pages.getByRole('button', { name: TITLE, exact: true })).toBeVisible();
  await expect(pages.getByText('State: draft', { exact: true })).toBeVisible();
  await expect(page.getByText('Content digest:', { exact: false })).toHaveCount(0);
  await expect(page.getByText('Type: KnowledgePage', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: `Details for ${TITLE}`, exact: true }).click();
  const pathLine = page.getByText(/^notes\/.+\.md$/);
  await expect(pathLine).toBeVisible();
  const path = (await pathLine.textContent())?.trim() ?? '';
  expect(path).toMatch(/^notes\/.+\.md$/);
  await expect(page.getByText('Type: KnowledgePage', { exact: true })).toBeVisible();
  await expect(page.getByText('Content digest:', { exact: false })).toBeVisible();

  await page.getByRole('button', { name: `Edit ${TITLE}`, exact: true }).click();
  await page.getByRole('button', { name: /Page state/ }).click();
  await page
    .getByRole('option', { name: 'Deprecated — kept, not retrieved by default', exact: true })
    .click();
  const archived = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/knowledge.notebook.update' &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  const archivedResponse = await archived;
  expect(archivedResponse.status()).toBe(200);
  const archivedPage = archivedResponse.request().postDataJSON() as {
    changes?: Array<{ content?: string }>;
    summary?: string;
  };
  expect(archivedPage.summary).toBe(`Edit ${path}`);
  expect(archivedPage.changes?.[0]?.content).toContain('status: deprecated');
  await expect(pages.getByText('State: deprecated', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Notebook history', exact: true }).click();
  const revision = page.getByRole('radio', { name: `Create ${path}`, exact: true });
  // The revision card text covers the native input's center. A person selects the card.
  await revision.locator('xpath=ancestor::label[1]').click();
  await expect(revision).toBeChecked();
  const editCurrent = page.getByRole('button', { name: `Edit current ${path}`, exact: true });
  await expect(editCurrent).toBeVisible();
  await editCurrent.click();
  await expect(page.getByRole('region', { name: `Edit ${path}` })).toBeVisible();
  await page.getByRole('button', { name: /Page state/ }).click();
  await page
    .getByRole('option', { name: 'Stable — default retrieval includes it', exact: true })
    .click();
  await page.getByRole('textbox', { name: 'Edit summary', exact: true }).fill(SUMMARY);
  const restored = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/knowledge.notebook.update' &&
      response.request().method() === 'POST'
  );
  const listed = waitForStableNotebookList(page);
  await page.getByRole('button', { name: 'Apply page edit', exact: true }).click();
  const restoredResponse = await restored;
  await listed;
  expect(restoredResponse.status()).toBe(200);
  const published = restoredResponse.request().postDataJSON() as {
    changes?: Array<{ content?: string }>;
    summary?: string;
  };
  expect(published.summary).toBe(SUMMARY);
  expect(published.changes?.[0]?.content).toContain('status: stable');
  await expect(
    page.getByText('Page was published in a new revision.', { exact: true })
  ).toBeVisible();
  await expect(pages.getByText('State: stable', { exact: true })).toBeVisible();

  await pages.getByRole('button', { name: TITLE, exact: true }).click();
  await expect(page.getByRole('article', { name: 'Preview' })).toBeVisible();
  await expect(pages).toBeVisible();
  await expect(page.getByRole('heading', { name: TITLE, exact: true })).toBeVisible();

  await page.setViewportSize({ width: 900, height: 800 });
  await expect(
    page.getByRole('navigation', { name: 'Primary workspace navigation' })
  ).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sections' })).toHaveCount(0);
  await expect(pages.getByRole('button', { name: TITLE, exact: true })).toBeVisible();
  await expect(page.getByRole('article', { name: 'Preview' })).toBeVisible();

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await page.getByRole('button', { name: 'Back to app', exact: true }).click();
  await page
    .getByRole('navigation', { name: 'Primary workspace navigation' })
    .getByRole('button', { name: 'Knowledge', exact: true })
    .click();
  await expect(
    page.getByRole('list', { name: 'Pages' }).getByRole('button', { name: TITLE, exact: true })
  ).toBeVisible();
  await expect(page.getByText('State: stable', { exact: true })).toBeVisible();
});

test('masks a Knowledge page with impact preview, hides it, and brings it back with unmask and restore', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  const navigation = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await navigation.getByRole('button', { name: 'Knowledge', exact: true }).click();
  await expect(page).toHaveURL(/\/knowledge$/);

  const maskTitle = 'Masked desk note';
  const maskBody = 'Sensitive desk paragraph kept only in history.';
  const maskReason = 'Accidental internal dump';

  const add = page.getByRole('button', { name: 'Add knowledge', exact: true });
  await expect(add).toBeEnabled();
  await add.click();
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill(maskTitle);
  await page.getByRole('textbox', { name: 'Content', exact: true }).fill(maskBody);
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/knowledge.notebook.create' &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await created).status()).toBe(200);

  const pages = page.getByRole('list', { name: 'Pages' });
  await expect(pages.getByRole('button', { name: maskTitle, exact: true })).toBeVisible();
  await expect(pages.getByText(maskBody, { exact: true })).toBeVisible();

  await page.getByRole('button', { name: `Mask ${maskTitle}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Mask ${maskTitle}` });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Reason', exact: true }).fill(maskReason);
  await dialog.getByRole('button', { name: 'Review mask impact', exact: true }).click();

  await expect(dialog.getByText('No other pages cite this page.', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Overview entries removed:/)).toBeVisible();
  await expect(
    dialog.getByText('Conversations that quoted this page keep the quoted text.', { exact: true })
  ).toBeVisible();

  await dialog.getByRole('button', { name: 'Confirm mask', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: maskTitle, exact: true })).toHaveCount(0);

  const masksRegion = page.getByRole('region', { name: 'Masked pages' });
  await expect(masksRegion).toBeVisible();
  await expect(masksRegion.getByText(maskReason, { exact: true })).toBeVisible();
  await expect(masksRegion).not.toContainText(maskBody);

  await masksRegion.getByRole('button', { name: 'Select all', exact: true }).click();
  await masksRegion.getByRole('button', { name: 'Unmask and restore', exact: true }).click();

  await expect(
    masksRegion.getByText('Unmasked and restored 1 page.', { exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'Pages' }).getByRole('button', { name: maskTitle, exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'Pages' }).getByText(maskBody, { exact: true })
  ).toBeVisible();
});

test('keeps a page edit whose answer was lost, and saves it once', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  await page.goto(stack.webUrl);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page
    .getByRole('navigation', { name: 'Primary workspace navigation' })
    .getByRole('button', { name: 'Knowledge', exact: true })
    .click();
  await button('Add knowledge').click();
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill(TITLE);
  await page.getByRole('textbox', { name: 'Content', exact: true }).fill(BODY);
  await button('Save').click();
  await button(`Details for ${TITLE}`).click();
  const path = (await page.getByText(/^notes\/.+\.md$/).textContent())?.trim() ?? '';
  expect(path).toMatch(/^notes\/.+\.md$/);
  const editPath = '**/api/app/operations/knowledge.notebook.update';
  const attempts: { input: unknown; id: string | undefined }[] = [];
  await page.route(editPath, async (route) => {
    const request = route.request();
    attempts.push({ input: request.postDataJSON(), id: request.headers()['x-openkit-request-id'] });
    if (attempts.length === 1) {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('failed');
    } else await route.continue();
  });
  const revised = 'The reading room opens at ten.';
  await button(`Edit ${TITLE}`).click();
  await page.getByRole('textbox', { name: 'Content', exact: true }).fill(revised);
  await button('Save changes').click();
  await expect(
    page.getByText(`We don't know if the changes to ${path} were saved.`, { exact: true })
  ).toBeVisible();
  await button('Notebook history').click();
  await page
    .getByRole('radio', { name: `Create ${path}`, exact: true })
    .locator('xpath=ancestor::label[1]')
    .click();
  await button(`Edit current ${path}`).click();
  const text = page.getByRole('textbox', { name: 'Page text/Markdown' });
  await expect(text).toBeDisabled();
  await expect(text).toHaveValue(new RegExp(revised));
  expect(attempts).toHaveLength(1);
  await button('Send the same again').click();
  // The saved text is in the list before the repeat. The closed editor shows that the repeat was answered.
  await expect(page.getByRole('textbox', { name: 'Content', exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('list', { name: 'Pages' }).getByText(revised, { exact: true })
  ).toBeVisible();
  expect(attempts[0]?.id).toBeTruthy();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  await page.reload();
  await button('Notebook history').click();
  await expect(page.getByRole('radio', { name: `Edit ${path}`, exact: true })).toHaveCount(1);
});
