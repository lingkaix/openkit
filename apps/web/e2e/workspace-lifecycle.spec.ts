import { expect, test } from '@playwright/test';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const PERSONAL_WORKSPACE_ID = 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28';
const DEMO_WORKSPACE_NAME = 'Demo Workspace';

/** Retains the confirmation and refusal through the existing Workspace settings action. */
test('refuses direct deletion of an Active Workspace after exact confirmation', async ({
  page,
}) => {
  test.setTimeout(120_000);
  let stack: IsolatedWebStack | null = null;
  try {
    stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
    await page.addInitScript(
      ([workspaceId, personalWorkspaceId]) => {
        localStorage.setItem(
          'openkit-workspace',
          JSON.stringify({
            state: { currentWorkspaceId: workspaceId, selectionUserKey: personalWorkspaceId },
            version: 0,
          })
        );
      },
      [DEMO_WORKSPACE_ID, PERSONAL_WORKSPACE_ID]
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${stack.webUrl}/settings/general`);

    const displayName = page.getByLabel('Display name');
    await expect(displayName).toHaveValue(DEMO_WORKSPACE_NAME);
    await page.getByRole('button', { name: 'Delete Workspace' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete Workspace' });
    await expect(dialog).toBeVisible();
    const confirm = dialog.getByRole('button', { name: 'Permanently delete' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Type the Workspace name').fill('Wrong name');
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Type the Workspace name').fill(DEMO_WORKSPACE_NAME);
    await expect(confirm).toBeEnabled();

    const deleteResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/app/operations/workspace.delete' &&
        response.request().method() === 'POST'
    );
    await confirm.click();
    const response = await deleteResponse;
    expect(response.status()).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    await expect(
      dialog.getByText('Deletion conflicts with the current Workspace state.')
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(displayName).toHaveValue(DEMO_WORKSPACE_NAME);
  } finally {
    await stack?.stop();
  }
});
