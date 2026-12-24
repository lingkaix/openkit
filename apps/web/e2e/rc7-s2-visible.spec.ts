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

const NON_GIT_DIFF = Buffer.from(
  [
    'diff --git a/notes/summary.md b/notes/summary.md',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/notes/summary.md',
    '@@ -0,0 +1,2 @@',
    '+First line of notes',
    '+Second line of notes',
    'diff --git a/README.md b/README.md',
    'index 2222222..3333333 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-Old heading',
    '+New heading',
    ' Body line',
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

  // --- #1114: Worker file changes & non-Git review (desktop + phone + Core restart) ---
  host.worker = async (turn) => {
    host.leave(turn, NON_GIT_DIFF);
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
  await expect(changesPanel.getByText('Rejected — these changes were refused.')).toBeVisible();

  await stack.restartCore();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await page.getByRole('button', { name: '2 files changed' }).click();
  await expect(
    page.getByTestId('turn-changes-panel').getByText('Rejected — these changes were refused.')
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
  await expect(page.getByText('Active desk')).toBeVisible({ timeout: 20_000 });

  // Trigger a completed Turn in Thread B while viewing Thread A -> completion toast appears.
  host.worker = completeTurn;
  host.collected = () => undefined;
  await operation('task.start', {
    workspaceId,
    threadId: threadB.id,
    input: 'Compile background report.',
  });

  await expect(page.getByText(/Run finished.*Background report/).last()).toBeVisible({
    timeout: 20_000,
  });
  await maybeScreenshot(page, '04-turn-outcome-toast-desktop.png');
  await page.getByRole('button', { name: 'Dismiss notification' }).click();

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

  await expect(page.getByText(/Run failed.*Background report/).last()).toBeVisible({
    timeout: 20_000,
  });
  await expectNoHorizontalOverflow(page);
  await maybeScreenshot(page, '04-turn-outcome-toast-phone.png');
});
