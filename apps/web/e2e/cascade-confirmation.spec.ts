import { expect, test } from '@playwright/test';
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

test('a person sees what the cancel of a Goal affects before they confirm it, on a desktop and a phone', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withWorkers: true });
  const { demo } = stack;
  if (!demo) throw new Error('Expected Demo Workspace.');
  const { workspaceId } = demo;
  const operation = ownerOperations(stack);
  await signInStandInOwner(stack, page);

  const createdGoal = (await operation('goal.create', {
    workspaceId,
    intent: 'Write the release guide',
  })) as { goal: { goalId: string; threadId: string } };
  await operation('goal.card.create', {
    workspaceId,
    threadId: createdGoal.goal.threadId,
    goalId: createdGoal.goal.goalId,
    description: 'Check the guide on a phone',
  });

  // Wait through public Goal and Target reads until the Coordinator finishes considering the
  // newly created card and is idle, so Cancel runs from a defined state instead of racing a wake.
  // Observe target availability strictly after goal.read reports caught up so an earlier pre-wake
  // idle reading cannot pair with a later post-wake caught-up reading.
  await expect
    .poll(
      async () => {
        const view = (await operation('goal.read', {
          workspaceId,
          threadId: createdGoal.goal.threadId,
        })) as {
          goal?: { changeRevision: number; consideredRevision: number };
        };
        if (view.goal === undefined || view.goal.consideredRevision < view.goal.changeRevision) {
          return { caughtUp: false, availability: null };
        }
        const targets = (await operation('conversation.targets', {
          workspaceId,
          threadId: createdGoal.goal.threadId,
        })) as {
          targets: Array<{ kind: string; availability: string }>;
        };
        const coordinator = targets.targets.find((target) => target.kind === 'goal-coordinator');
        return {
          caughtUp: true,
          availability: coordinator?.availability ?? null,
        };
      },
      { timeout: 30_000 }
    )
    .toEqual({ caughtUp: true, availability: 'available' });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${createdGoal.goal.threadId}`);
  const reasonBox = page.getByRole('textbox', { name: 'Goal cancellation reason' });
  await expect(reasonBox).toBeVisible({ timeout: 20_000 });
  await reasonBox.fill('Replaced by next sprint');
  await page.getByRole('button', { name: 'Cancel Goal' }).click();

  const cancelDialog = page.getByRole('dialog', { name: 'Cancel Goal' });
  await expect(cancelDialog).toBeVisible();
  await expect(cancelDialog.getByText('What this will affect')).toBeVisible();
  await expect(cancelDialog.getByText('Check the guide on a phone')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(cancelDialog).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await cancelDialog.getByRole('button', { name: 'Confirm cancel' }).click();
  await expect(cancelDialog).toBeHidden();
});
