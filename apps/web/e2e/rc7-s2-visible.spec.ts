import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { completeTurn } from '../../nanocore/src/test-support/outside-host.js';
import {
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startIsolatedWebStack,
} from './_lib/servers.js';

const NON_GIT_DIFF_TURN_1 = Buffer.from(
  [
    'diff --git a/notes/summary.md b/notes/summary.md',
    'new file mode 100644',
    'index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111',
    '--- /dev/null',
    '+++ b/notes/summary.md',
    '@@ -0,0 +1,2 @@',
    '+First line of notes',
    '+Second line of notes',
    'diff --git a/README.md b/README.md',
    'index 2222222222222222222222222222222222222222..3333333333333333333333333333333333333333 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-Old heading',
    '+New heading',
    ' Body line',
    '',
  ].join('\n')
);

const NON_GIT_DIFF_TURN_2_CUMULATIVE = Buffer.from(
  [
    'diff --git a/notes/summary.md b/notes/summary.md',
    'new file mode 100644',
    'index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111',
    '--- /dev/null',
    '+++ b/notes/summary.md',
    '@@ -0,0 +1,2 @@',
    '+First line of notes',
    '+Second line of notes',
    'diff --git a/README.md b/README.md',
    'index 2222222222222222222222222222222222222222..3333333333333333333333333333333333333333 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-Old heading',
    '+New heading',
    ' Body line',
    'diff --git a/changelog.md b/changelog.md',
    'new file mode 100644',
    'index 0000000000000000000000000000000000000000..4444444444444444444444444444444444444444',
    '--- /dev/null',
    '+++ b/changelog.md',
    '@@ -0,0 +1,2 @@',
    '+# Changelog',
    '+Added release summary',
    '',
  ].join('\n')
);

async function maybeScreenshot(page: Page, filename: string): Promise<void> {
  const dir = process.env.RC7_S2_SCREENSHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, filename), fullPage: false });
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 2);
}

let stack: IsolatedWebStack | null = null;
test.afterEach(async () => {
  await stack?.stop();
  stack = null;
});

test('rc7-S2 visible outcomes: worker file changes & non-Git review (#1114), cascade preview (#978), and turn-outcome toasts (#644) at desktop and phone widths', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startIsolatedWebStack({
    mode: 'server',
    useSimulator: true,
    withWorkers: true,
  });
  const demo = stack.demo;
  const host = stack.host;
  if (!demo || !host) throw new Error('Expected Demo Workspace and stand-in Host.');

  const session = ownerCookie(stack);
  const { workspaceId, threadId } = demo;
  const coreUrl = stack.coreUrl;

  const operation = async (name: string, input: Record<string, unknown>) => {
    const requestId =
      typeof input.requestId === 'string' && input.requestId.length > 0
        ? input.requestId
        : randomUUID();
    const response = await fetch(`${coreUrl}/api/app/operations/${name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': requestId,
        ...session,
      },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    expect(response.ok, `${name} HTTP ${response.status}: ${text}`).toBe(true);
    return JSON.parse(text) as Record<string, unknown>;
  };

  await signInStandInOwner(stack, page);

  // --- #1114: Worker file changes & non-Git review (desktop + phone + Core restart + refused reappearance + accept) ---
  host.worker = async (turn) => {
    host.leave(turn, NON_GIT_DIFF_TURN_1);
    await completeTurn(turn);
  };
  const started = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Update README and add summary notes.',
  })) as { turn: { id: string } };
  const turnId = started.turn.id;

  await expect
    .poll(async () => {
      const res = (await operation('sync.turn-changes', {
        workspaceId,
        threadId,
        turnId,
      })) as { status?: string };
      return res.status;
    })
    .toBe('changed');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${threadId}`);

  const filesButton = page.getByRole('button', { name: '2 files changed' });
  await expect(filesButton).toBeVisible({ timeout: 20_000 });
  await filesButton.click();

  const changesPanel = page.getByTestId('turn-changes-panel');
  await expect(changesPanel).toBeVisible();
  await expect(changesPanel.getByText('Changes since the last accepted state.')).toBeVisible();
  await expect(changesPanel.getByText('notes/summary.md')).toBeVisible();
  await expect(changesPanel.getByText('README.md')).toBeVisible();
  await changesPanel.getByRole('button', { name: 'View diff' }).click();
  await expect(changesPanel.getByText('+New heading')).toBeVisible();
  await maybeScreenshot(page, '01-turn-changes-desktop.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(changesPanel).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await maybeScreenshot(page, '01-turn-changes-phone.png');

  await changesPanel.getByRole('button', { name: 'Reject changes' }).click();
  await expect(
    changesPanel.getByText(
      "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
    )
  ).toBeVisible();

  await stack.restartCore();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await page.getByRole('button', { name: '2 files changed' }).click();
  await expect(
    page
      .getByTestId('turn-changes-panel')
      .getByText(
        "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
      )
  ).toBeVisible();

  // Turn 2 adds changelog.md while the rejected Turn 1 files remain in the Worker directory.
  host.worker = async (turn) => {
    host.leave(turn, NON_GIT_DIFF_TURN_2_CUMULATIVE);
    await completeTurn(turn);
  };
  const started2 = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Add changelog entry.',
  })) as { turn: { id: string } };
  const turn2Id = started2.turn.id;

  await expect
    .poll(async () => {
      const res = (await operation('sync.turn-changes', {
        workspaceId,
        threadId,
        turnId: turn2Id,
      })) as { status?: string };
      return res.status;
    })
    .toBe('changed');

  await page.reload();
  // Turn 1 keeps its Rejected decision (N4-A2), never overwritten as replaced.
  await page.getByRole('button', { name: '2 files changed' }).click();
  await expect(
    page
      .getByTestId('turn-changes-panel')
      .first()
      .getByText(
        "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
      )
  ).toBeVisible();

  // Turn 2 reports its own 1 changed file (N4-B2) alongside cumulative 3 files and rejected notice (B2).
  const turn2FilesButton = page.getByRole('button', { name: '1 file changed' });
  await expect(turn2FilesButton).toBeVisible({ timeout: 20_000 });
  await turn2FilesButton.click();

  const turn2Panel = page.getByTestId('turn-changes-panel').last();
  await expect(turn2Panel).toBeVisible();
  await expect(turn2Panel.getByText('1 file in this run')).toBeVisible();
  await expect(turn2Panel.getByText('3 total in review')).toBeVisible();
  await expect(turn2Panel.getByTestId('previously-refused-notice')).toHaveText(
    'Includes previously rejected changes: README.md, notes/summary.md. Accepting this review accepts the full diff shown.'
  );
  await expect(turn2Panel.getByText('changelog.md').first()).toBeVisible();
  await turn2Panel.scrollIntoViewIfNeeded();
  await maybeScreenshot(page, '01b-turn-changes-refused-reappear-desktop.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(turn2Panel).toBeVisible();
  await turn2Panel.scrollIntoViewIfNeeded();
  await expectNoHorizontalOverflow(page);
  await maybeScreenshot(page, '01b-turn-changes-refused-reappear-phone.png');

  // Accepting Turn 2 advances the accepted files cleanly and stays Accepted (clean-room accept rule + N4-A2).
  await turn2Panel.getByRole('button', { name: 'Accept changes' }).click();
  await expect(
    turn2Panel.getByText('Accepted. Later runs will compare against these files.')
  ).toBeVisible();

  // --- #978: Cascade blast-radius confirmation dialog (desktop + phone) ---
  const createdGoal = (await operation('goal.create', {
    workspaceId,
    intent: 'Ship rc7 visible checks',
    requestId: randomUUID(),
  })) as { goal: { goalId: string; threadId: string } };
  await operation('goal.card.create', {
    workspaceId,
    threadId: createdGoal.goal.threadId,
    goalId: createdGoal.goal.goalId,
    description: 'Verify desktop and phone screenshots',
    priority: 1,
    requestId: randomUUID(),
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${createdGoal.goal.threadId}`);
  const reasonBox = page.getByRole('textbox', { name: 'Goal cancellation reason' });
  await expect(reasonBox).toBeVisible({ timeout: 20_000 });
  await reasonBox.fill('Replaced by next sprint');
  await page.getByRole('button', { name: 'Cancel Goal' }).click();

  const cancelDialog = page.getByRole('dialog', { name: 'Cancel Goal' });
  await expect(cancelDialog).toBeVisible();
  await expect(cancelDialog.getByText('What this will affect')).toBeVisible();
  await expect(cancelDialog.getByText('Verify desktop and phone screenshots')).toBeVisible();
  await maybeScreenshot(page, '02-cascade-goal-desktop.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(cancelDialog).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await maybeScreenshot(page, '02-cascade-goal-phone.png');

  await cancelDialog.getByRole('button', { name: 'Confirm cancel' }).click();
  await expect(cancelDialog).toBeHidden();

  // --- #644: Settings completion opt-in + live Turn-outcome toasts (desktop + phone) ---
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/settings/appearance`);
  const notifySwitch = page.getByRole('switch', { name: 'Notify when work finishes' });
  await expect(notifySwitch).toBeVisible({ timeout: 20_000 });
  await expect(notifySwitch).not.toBeChecked();
  await expect(page.getByText('Saved in this browser only.')).toBeVisible();
  await maybeScreenshot(page, '03-notifications-settings-desktop.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notifySwitch).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await maybeScreenshot(page, '03-notifications-settings-phone.png');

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
  await maybeScreenshot(page, '04-turn-outcome-toast-desktop.png');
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
  await maybeScreenshot(page, '04-turn-outcome-toast-phone.png');
});
