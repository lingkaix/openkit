import { expect, test } from '@playwright/test';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const PERSONAL_WORKSPACE_ID = 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28';
const DEMO_WORKSPACE_NAME = 'Demo Workspace';

/** Live delete-then-recover journey through the selected Workspace General settings surface. */
test('deletes then recovers a non-personal Workspace', async ({ page }, testInfo) => {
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
    const deletion = await (await deleteResponse).json();
    expect(deletion.deletion.workspaceId).toBe(DEMO_WORKSPACE_ID);
    expect(deletion.deletion.status).toBe('deleted');
    await expect(page.getByText('Workspace deleted')).toBeVisible();

    const recoverRequest = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/api/app/operations/workspace.deleted-recover' &&
        request.method() === 'POST'
    );
    const recoverResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/app/operations/workspace.deleted-recover' &&
        response.request().method() === 'POST'
    );
    await page.getByRole('button', { name: 'Recover Workspace' }).click();
    const recoveryWireRequest = await recoverRequest;
    expect(recoveryWireRequest.postDataJSON()).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      deletionRequestId: deletion.deletion.requestId,
    });
    expect(recoveryWireRequest.headers()['x-openkit-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const recovery = await (await recoverResponse).json();
    expect(recovery).toMatchObject({
      disposition: 'restored',
      workspaceId: DEMO_WORKSPACE_ID,
      nextAction: 'none',
    });
    await expect(page.getByText('Workspace recovered')).toBeVisible();
    await page.screenshot({
      path: process.env.ISSUE160_SCREENSHOT ?? testInfo.outputPath('workspace-recovered.png'),
    });

    await page.getByRole('button', { name: 'Done' }).click();
    await expect(displayName).toHaveValue(DEMO_WORKSPACE_NAME);
    await expect(page.getByRole('button', { name: 'Delete Workspace' })).toBeVisible();
  } finally {
    await stack?.stop();
  }
});
