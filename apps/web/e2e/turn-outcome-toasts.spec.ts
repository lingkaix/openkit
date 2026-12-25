import { expect, test } from '@playwright/test';
import { completeTurn } from '../../nanocore/src/test-support/outside-host.js';
import { expectNoHorizontalOverflow, ownerOperations } from './_lib/person-operations.js';
import {
  type IsolatedWebStack,
  signInStandInOwner,
  startIsolatedWebStack,
} from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;
test.afterEach(async () => {
  await stack?.stop();
  stack = null;
});

test('a person is told on the page that a run in another Thread finished or failed, on a desktop and a phone', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withWorkers: true });
  const { demo, host } = stack;
  if (!demo || !host) throw new Error('Expected Demo Workspace and stand-in Host.');
  const { workspaceId } = demo;
  const operation = ownerOperations(stack);
  await signInStandInOwner(stack, page);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/settings/appearance`);
  const notifySwitch = page.getByRole('switch', { name: 'Notify when work finishes' });
  await expect(notifySwitch).toBeVisible({ timeout: 20_000 });
  await expect(notifySwitch).not.toBeChecked();
  await expect(page.getByText('Saved in this browser only.')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notifySwitch).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.getByText('Notify when work finishes').click();
  await expect(notifySwitch).toBeChecked();

  const threadA = (await operation('thread.create', {
    workspaceId,
    name: 'Active desk',
    visibility: 'workspace',
  })) as { id: string };
  const threadB = (await operation('thread.create', {
    workspaceId,
    name: 'Background report',
    visibility: 'workspace',
  })) as { id: string };

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${threadA.id}`);
  await expect(page.getByRole('heading', { name: 'Active desk' })).toBeVisible({ timeout: 20_000 });

  // Trigger a completed Turn in Thread B while viewing Thread A -> completion toast appears.
  host.worker = completeTurn;
  host.collected = () => undefined;
  await operation('task.start', {
    workspaceId,
    threadId: threadB.id,
    input: 'Compile background report.',
  });

  const desktopToast = page.getByRole('region', { name: 'Notifications' }).getByRole('alertdialog');
  await expect(page.getByText(/Run finished.*Background report/).last()).toBeVisible({
    timeout: 20_000,
  });
  await expect(desktopToast).toHaveCount(1);
  // Toast must sit bottom-center above the message box on desktop, covering zero composer controls.
  const [desktopToastBox, desktopDockBox] = await Promise.all([
    desktopToast.boundingBox(),
    page.locator('[data-composer-dock="true"]').boundingBox(),
  ]);
  expect(desktopToastBox).not.toBeNull();
  expect(desktopDockBox).not.toBeNull();
  expect(desktopToastBox!.y + desktopToastBox!.height).toBeLessThanOrEqual(desktopDockBox!.y);
  // Keyboard reachability: focus Dismiss notification and trigger via Enter.
  const dismissButton = page.getByRole('button', { name: 'Dismiss notification' });
  await dismissButton.focus();
  await expect(dismissButton).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(desktopToast).toHaveCount(0);

  // Switch to Phone width and trigger a failing Turn in Thread B -> failure toast appears cleanly.
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  host.collected = (mode) =>
    mode === 'capture' ? { outcome: 'credential_hit', file: 'secret.env' } : undefined;
  await operation('task.start', {
    workspaceId,
    threadId: threadB.id,
    input: 'Trigger secret detection failure.',
  });

  const phoneToast = page.getByRole('region', { name: 'Notifications' }).getByRole('alertdialog');
  await expect(page.getByText(/Run failed.*Background report/).last()).toBeVisible({
    timeout: 20_000,
  });
  await expect(phoneToast).toHaveCount(1);
  const [phoneToastBox, phoneDockBox] = await Promise.all([
    phoneToast.boundingBox(),
    page.locator('[data-composer-dock="true"]').boundingBox(),
  ]);
  expect(phoneToastBox).not.toBeNull();
  expect(phoneDockBox).not.toBeNull();
  expect(phoneToastBox!.y + phoneToastBox!.height).toBeLessThanOrEqual(phoneDockBox!.y);
  await expectNoHorizontalOverflow(page);
});
