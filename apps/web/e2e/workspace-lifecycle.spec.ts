import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

const EARLIER_BACKUP_ID = 'wsbak_00000000-0000-7000-8000-000000000099';

/** Retains the confirmation, refusal, and remaining-backup disclosure through Workspace settings. */
test('refuses direct deletion of an Active Workspace after exact confirmation and names remaining backups after archived deletion', async ({
  page,
}) => {
  test.setTimeout(120_000);
  let stack: IsolatedWebStack | null = null;
  try {
    stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
    const demo = stack.demo;
    if (!demo) throw new Error('The local stack created no Demo Workspace.');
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
      [demo.workspaceId, demo.personalWorkspaceId]
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${stack.webUrl}/settings/general`);

    const displayName = page.getByLabel('Display name');
    await expect(displayName).toHaveValue(demo.workspaceName);
    await page.getByRole('button', { name: 'Delete Workspace' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete Workspace' });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        'Backups are not deleted. Earlier backups of this Workspace stay on this server and can still contain its saved secrets in encrypted form. After deletion, OpenKit shows which backups remain if it can check them.'
      )
    ).toBeVisible();
    await expect(dialog.getByText(/You can remove them afterwards\./)).toBeVisible();
    await expect(dialog.getByRole('link', { name: 'Operator guide' })).toBeVisible();
    const confirm = dialog.getByRole('button', { name: 'Permanently delete' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Type the Workspace name').fill('Wrong name');
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Type the Workspace name').fill(demo.workspaceName);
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
      message: 'Workspace must be archived before permanent deletion.',
    });
    await expect(dialog.getByText(/archive this Workspace first/i)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(displayName).toHaveValue(demo.workspaceName);

    const backup = await fetch(`${stack.coreUrl}/api/app/operations/workspace.backup-capture`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': randomUUID(),
      },
      body: JSON.stringify({
        workspaceId: demo.workspaceId,
        backupId: EARLIER_BACKUP_ID,
        purpose: 'backup',
      }),
    });
    expect(backup.status, await backup.text()).toBe(200);

    const archived = await fetch(`${stack.coreUrl}/api/app/operations/workspace.archive`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': randomUUID(),
      },
      body: JSON.stringify({ workspaceId: demo.workspaceId }),
    });
    expect(archived.status, await archived.text()).toBe(200);

    await page.reload();
    await expect(displayName).toHaveValue(demo.workspaceName);
    await page.getByRole('button', { name: 'Delete Workspace' }).click();
    const archivedDialog = page.getByRole('dialog', { name: 'Delete Workspace' });
    await expect(archivedDialog).toBeVisible();
    await archivedDialog.getByLabel('Type the Workspace name').fill(demo.workspaceName);
    const archivedDelete = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/app/operations/workspace.delete' &&
        response.request().method() === 'POST'
    );
    await archivedDialog.getByRole('button', { name: 'Permanently delete' }).click();
    const archivedResponse = await archivedDelete;
    expect(archivedResponse.status(), await archivedResponse.text()).toBe(200);
    const body = (await archivedResponse.json()) as {
      deletion: { recoveryBackupId: string | null; remainingBackupIds?: string[] };
    };
    expect(body.deletion.remainingBackupIds).toContain(EARLIER_BACKUP_ID);

    const backupsSection = page.getByRole('region', { name: 'Backups' });
    await expect(backupsSection).toBeVisible();
    await expect(
      backupsSection.getByText(
        'These backups are still on this server and can contain saved secrets in encrypted form:'
      )
    ).toBeVisible();
    await expect(
      backupsSection.getByRole('list', { name: 'Earlier backups of this Workspace' })
    ).toContainText(EARLIER_BACKUP_ID);
    if (body.deletion.recoveryBackupId) {
      await expect(backupsSection.getByText(/A last copy was made at the deletion:/)).toContainText(
        `${body.deletion.recoveryBackupId}. It contains no saved secrets.`
      );
    }
    await expect(backupsSection.getByText(/You can remove them afterwards\./)).toBeVisible();
    await expect(backupsSection.getByRole('link', { name: 'Operator guide' })).toBeVisible();
    await expect(
      backupsSection.getByText(
        'Backups of the whole server are kept separately and can also contain this Workspace.'
      )
    ).toBeVisible();
  } finally {
    await stack?.stop();
  }
});

/** End-to-end Workspace archive, archived list disclosure, read-only banner, and reopen flow. */
test('archives a Workspace from General settings, groups it under Archived Workspaces, shows read-only notice, and reopens it', async ({
  page,
}) => {
  test.setTimeout(120_000);
  let stack: IsolatedWebStack | null = null;
  try {
    stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
    const demo = stack.demo;
    if (!demo) throw new Error('The local stack created no Demo Workspace.');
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
      [demo.workspaceId, demo.personalWorkspaceId]
    );
    // Initialize the notebook while active so archived Knowledge opens on an empty read-only notebook.
    const notebookInit = await fetch(
      `${stack.coreUrl}/api/app/operations/knowledge.notebook.list`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: demo.workspaceId, limit: 50 }),
      }
    );
    expect(notebookInit.status, await notebookInit.text()).toBe(200);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${stack.webUrl}/settings/general`);

    const displayName = page.getByLabel('Display name');
    await expect(displayName).toHaveValue(demo.workspaceName);

    const lifecycle = page.getByRole('region', { name: 'Lifecycle' });
    await lifecycle.getByRole('button', { name: 'Archive Workspace' }).click();
    const archiveDialog = page.getByRole('dialog', { name: 'Archive Workspace' });
    await expect(archiveDialog).toBeVisible();
    await expect(
      archiveDialog.getByText('Nothing is running in this Workspace right now.')
    ).toBeVisible();
    await expect(
      archiveDialog.getByText(
        /archived, read only.*earlier Threads, Knowledge pages, and Artifacts/i
      )
    ).toBeVisible();

    const archiveResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/app/operations/workspace.archive' &&
        response.request().method() === 'POST'
    );
    await archiveDialog.getByRole('button', { name: 'Archive Workspace' }).click();
    const archived = await archiveResponse;
    expect(archived.status()).toBe(200);
    expect(archived.request().postDataJSON()).toMatchObject({
      workspaceId: demo.workspaceId,
      confirmCascadeDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });

    await expect(lifecycle.getByText('Archived, read only')).toBeVisible();
    await expect(page.getByLabel('Display name')).toBeDisabled();
    await expect(page.getByLabel('Repository URL')).toBeDisabled();
    await expect(page.getByLabel('Branch')).toBeDisabled();
    const banner = page.getByRole('region', { name: 'Archived Workspace' });
    await expect(banner).toContainText(`${demo.workspaceName} is archived, read only.`);
    await expect(banner.getByRole('button', { name: 'Reopen' })).toBeVisible();

    await page.getByRole('button', { name: 'Back to app' }).click();
    const nav = page.getByRole('navigation', { name: 'Primary workspace navigation' });
    const archivedToggle = nav.getByRole('button', { name: 'Archived Workspaces (1)' });
    await expect(archivedToggle).toBeVisible();
    await expect(archivedToggle).toHaveAttribute('aria-expanded', 'true');
    await archivedToggle.click();
    await expect(archivedToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(nav.getByRole('region', { name: demo.workspaceName })).toHaveCount(0);

    await page.goto(`${stack.webUrl}/knowledge`);
    const knowledgeBanner = page.getByRole('region', { name: 'Archived Workspace' });
    await expect(knowledgeBanner).toContainText(`${demo.workspaceName} is archived, read only.`);
    await expect(page.getByRole('button', { name: 'Add knowledge' })).toHaveCount(0);
    await expect(page.getByText('This Workspace is archived, read only.')).toBeVisible();
    await knowledgeBanner.getByRole('button', { name: 'Reopen' }).click();
    const reopenDialog = page.getByRole('dialog', { name: 'Reopen Workspace' });
    await expect(reopenDialog).toBeVisible();
    await expect(
      reopenDialog.getByText(/Runs missed while archived do not all run at once\./)
    ).toBeVisible();
    await expect(reopenDialog.getByRole('link', { name: 'Open Automations' })).toBeVisible();

    const unarchiveResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/app/operations/workspace.unarchive' &&
        response.request().method() === 'POST'
    );
    await reopenDialog.getByRole('button', { name: 'Reopen Workspace' }).click();
    expect((await unarchiveResponse).status()).toBe(200);
    await expect(page.getByRole('region', { name: 'Archived Workspace' })).toHaveCount(0);
    await expect(nav.getByRole('button', { name: /Archived Workspaces/ })).toHaveCount(0);
    await expect(nav.getByRole('region', { name: demo.workspaceName })).toBeVisible();
  } finally {
    await stack?.stop();
  }
});

test('keeps the chosen Workspace across reloads and tabs for the same person', async ({ page }) => {
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  try {
    const demo = stack.demo;
    if (!demo) throw new Error('The local stack created no Demo Workspace.');
    await page.goto(stack.webUrl);
    await page.getByRole('button', { name: `${demo.workspaceName} options`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
    const displayName = page.getByLabel('Display name');
    await expect(displayName).toHaveValue(demo.workspaceName);

    await page.reload();
    await expect(displayName).toHaveValue(demo.workspaceName);
    const tab = await page.context().newPage();
    await tab.goto(`${stack.webUrl}/settings/general`);
    await expect(tab.getByLabel('Display name')).toHaveValue(demo.workspaceName);
    await tab.close();

    // A browser that predates the account marker still has the person's Workspace choice.
    await page.evaluate(() => localStorage.removeItem('openkit-account'));
    await page.reload();
    await expect(displayName).toHaveValue(demo.workspaceName);
  } finally {
    await stack.stop();
  }
});

test('a lost archive answer can be checked and repeated without archiving twice', async ({
  page,
}) => {
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  try {
    const demo = stack.demo;
    if (!demo) throw new Error('The local stack created no Demo Workspace.');
    const attempts: { id: string | undefined; body: unknown; result: unknown }[] = [];
    await page.route('**/api/app/operations/workspace.archive', async (route) => {
      const request = route.request();
      const response = await route.fetch({ maxRetries: 0 });
      expect(response.status()).toBe(200);
      attempts.push({
        id: request.headers()['x-openkit-request-id'],
        body: request.postDataJSON(),
        result: await response.json(),
      });
      // Drop only the response. The real archive and receipt have already committed.
      if (attempts.length === 1) await route.abort('failed');
      else await route.fulfill({ response });
    });
    await page.goto(stack.webUrl);
    await page.getByRole('button', { name: `${demo.workspaceName} options`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
    const lifecycle = page.getByRole('region', { name: 'Lifecycle' });
    await lifecycle.getByRole('button', { name: 'Archive Workspace' }).click();
    const dialog = page.getByRole('dialog', { name: 'Archive Workspace' });
    await dialog.getByRole('button', { name: 'Archive Workspace' }).click();
    const unknown = page.getByText(
      `We don't know if archiving started for ${demo.workspaceName}.`,
      {
        exact: true,
      }
    );
    await expect(unknown).toBeVisible();
    await page.getByRole('button', { name: 'Look again', exact: true }).click();
    await expect(
      page.getByText(`${demo.workspaceName} is archived now. You can leave it.`, { exact: true })
    ).toBeVisible();
    await expect(unknown).toBeVisible();
    expect(attempts).toHaveLength(1);
    const original = attempts[0]!;
    expect(original.id).toBeTruthy();
    expect(original.body).toMatchObject({
      workspaceId: demo.workspaceId,
      confirmCascadeDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    expect(original.result).toHaveProperty('affected');
    await page.getByRole('button', { name: 'Send the same again', exact: true }).click();
    await expect(unknown).toHaveCount(0);
    await expect(lifecycle.getByText('Archived, read only')).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.id).toBe(original.id);
    expect(attempts[1]?.body).toEqual(original.body);
    expect(attempts[1]?.result).not.toHaveProperty('affected');
  } finally {
    await stack.stop();
  }
});
