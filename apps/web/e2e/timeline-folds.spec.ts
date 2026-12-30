import { createCoreClient } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import { accepted, toolResult } from '../../nanocore/src/test-support/outside-host.js';
import {
  bindTeamEcho,
  ownerCookie,
  signInStandInOwner,
  startWorkerWebStack,
} from './_lib/servers.js';
import { markTeamEchoRead, STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

/**
 * U7: expanding a run's step fold keeps the control in place.
 * U3: the timeline does not widen the page at 360 px.
 */
test('keeps the step fold in place on desktop and at 360px', async ({ page }) => {
  test.setTimeout(120_000);
  const stack = await startWorkerWebStack();
  const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });
  let echo: { close(): Promise<void> } | null = null;
  try {
    const workspaceId = stack.demo?.workspaceId;
    if (!workspaceId) throw new Error('The server stack created no Demo Workspace.');
    if (!stack.owner) throw new Error('The server stack created no owner session.');
    echo = await bindTeamEcho(stack.coreUrl, workspaceId, stack.owner.token);
    await markTeamEchoRead(stack.coreUrl, workspaceId, stack.owner.token);
    const thread = await client.operations['thread.create']({
      workspaceId,
      name: 'Fold check',
      visibility: 'workspace',
    });
    const selector = { workspaceId, threadId: thread.id };
    const host = stack.host;
    if (!host) throw new Error('The server stack prepared no stand-in Host.');
    host.worker = async (turn) => {
      await turn.start();
      toolResult(await turn.tool('echo', 'echo', { message: 'fold-check' }));
      turn.say('The work is done.');
      accepted(await turn.finish());
    };
    const turn = await client.operations['turn.start']({
      ...selector,
      agentId: 'agent_codex_host',
      modelId: STAND_IN_LOGICAL_MODEL.id,
      input: 'Prepare a short reply so the fold check has a run.',
    });
    await expect
      .poll(
        async () => {
          if (stack.host?.failure) throw stack.host.failure;
          const { items } = await client.operations['thread.items'](selector);
          return items.some((item) => item.turnId === turn.id && item.type === 'assistant-message');
        },
        { timeout: 20_000 }
      )
      .toBe(true);

    await signInStandInOwner(stack, page);
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 360, height: 740 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(`${stack.webUrl}/chat/${workspaceId}/${thread.id}`);
      const control = page.getByRole('button', { name: /^\d+ steps$/ });
      await expect(control).toBeVisible({ timeout: 15_000 });
      let seen = '';
      await expect
        .poll(
          async () => {
            const text = (await control.textContent()) ?? '';
            const stable = text.length > 0 && text === seen;
            seen = text;
            return stable;
          },
          { timeout: 20_000 }
        )
        .toBe(true);
      // DESIGN.md §§3.4, 9.3, 12. Opening work preserves the reader's position.
      await control.scrollIntoViewIfNeeded();
      await expect(control).toBeInViewport();
      const before = await control.boundingBox();
      expect(before).not.toBeNull();
      await control.click();
      if (viewport.width === 360) {
        const sheet = page.getByRole('dialog', { name: 'Steps', exact: true });
        await expect(sheet).toBeVisible();
        await page.goBack();
        await expect(sheet).toBeHidden();
        await expect(control).toBeFocused();
      } else {
        await expect(control).toHaveAttribute('aria-expanded', 'true');
      }
      await expect(control).toBeInViewport();
      const after = await control.boundingBox();
      expect(after).not.toBeNull();
      expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(2);
      if (viewport.width === 360) {
        for (const region of [
          page.locator('html'),
          page.locator('[data-timeline-scroll]'),
          page.getByRole('feed'),
        ]) {
          const width = await region.evaluate((node) => ({
            client: node.clientWidth,
            scroll: node.scrollWidth,
          }));
          expect(width.client).toBeGreaterThan(0);
          expect(width.scroll).toBeLessThanOrEqual(width.client);
        }
      }
    }
  } finally {
    await echo?.close();
    await stack.stop();
  }
});
