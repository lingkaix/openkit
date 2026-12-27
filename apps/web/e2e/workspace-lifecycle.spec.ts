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
    await expect(dialog.getByText('Backups that remain after deletion')).toBeVisible();
    await expect(
      dialog.getByText(
        /Which earlier backups remain on this server is not known until deletion finishes/
      )
    ).toBeVisible();
    await expect(
      dialog.getByText(/can still hold encrypted saved secrets \(without the master key\)/)
    ).toBeVisible();
    await expect(
      dialog.getByText(/As a server administrator, you can permanently remove any remaining/)
    ).toBeVisible();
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
    await expect(
      dialog.getByText('Deletion conflicts with the current Workspace state.')
    ).toBeVisible();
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

    const backupsSection = page.getByRole('region', { name: 'Backups that remain' });
    await expect(backupsSection).toBeVisible();
    await expect(
      backupsSection.getByRole('list', { name: 'Earlier Workspace backups that remain' })
    ).toContainText(EARLIER_BACKUP_ID);
    if (body.deletion.recoveryBackupId) {
      await expect(backupsSection.getByText(/Final copy made at deletion:/)).toContainText(
        body.deletion.recoveryBackupId
      );
      await expect(
        backupsSection.getByText(/This final copy holds no saved secrets/)
      ).toBeVisible();
    }
    await expect(
      backupsSection.getByText(
        /These earlier Workspace backups stay on this server after deletion\..*can still hold encrypted saved secrets \(without the master key\)/
      )
    ).toBeVisible();
    await expect(
      backupsSection.getByText(
        /Any deployment backups taken separately are not removed by Workspace deletion.*can still hold encrypted saved secrets \(without the master key\)/
      )
    ).toBeVisible();
    await expect(
      backupsSection.getByText(/workspace\.backup-remove using confirmation/)
    ).toBeVisible();
  } finally {
    await stack?.stop();
  }
});
