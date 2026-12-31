import { expect, test } from '@playwright/test';
import { completeTurn } from '../../nanocore/src/test-support/outside-host.js';
import { expectNoSeriousAxeViolations } from './_lib/axe.js';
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

test('a person goes from a run to what it was started with and back, on a desktop and a phone', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withWorkers: true });
  const { demo, host } = stack;
  if (!demo || !host) throw new Error('Expected Demo Workspace and stand-in Host.');
  const { workspaceId, threadId } = demo;
  const operation = ownerOperations(stack);
  await signInStandInOwner(stack, page);
  host.worker = completeTurn;
  const { turn } = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Check the notes.',
  })) as { turn: { id: string } };
  await expect
    .poll(
      async () => {
        if (host.failure) throw host.failure;
        return (await operation('turn.read', { workspaceId, threadId, turnId: turn.id })).status;
      },
      { timeout: 30_000 }
    )
    .toBe('completed');
  const { items } = (await operation('environment.snapshot-list', {
    workspaceId,
    turnId: turn.id,
  })) as { items: { snapshot: { agent: { displayName: string } } }[] };
  expect(items).toHaveLength(1);

  const run = `${stack.webUrl}/w/${workspaceId}/t/${threadId}?turn=${turn.id}&turnId=${turn.id}`;
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(run);
    await page.getByRole('button', { name: 'Details', exact: true }).last().click();
    await page
      .getByRole('complementary', { name: 'Run details' })
      .or(page.getByRole('dialog', { name: 'Run details' }))
      .getByRole('link', { name: 'How this run started' })
      .click();

    await expect(
      page.getByRole('heading', { level: 1, name: 'How this run started' })
    ).toBeVisible();
    const start = page.getByRole('region', { name: 'Start', exact: true });
    await expect(start.getByText(items[0]!.snapshot.agent.displayName)).toBeVisible();
    await expect(start.getByText('openshell')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page, `run environment ${viewport.width}`);
    await page.screenshot({
      path: test.info().outputPath(`run-environment-${viewport.width}.png`),
      fullPage: true,
    });

    await page.getByRole('link', { name: /^From: / }).click();
    await expect(page).toHaveURL(run);
  }

  // A run that does not exist says nothing about itself.
  await page.goto(
    `${stack.webUrl}/w/${workspaceId}/t/${threadId}/runs/${turn.id.replace(/.$/, (last) => (last === '0' ? '1' : '0'))}/environment`
  );
  await expect(page.getByText('Nothing to show for this run')).toBeVisible();
});
