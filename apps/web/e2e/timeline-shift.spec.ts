import { createCoreClient } from '@openkit/core-client';
import { expect, type Page, test } from '@playwright/test';
import {
  ownerCookie,
  signInStandInOwner,
  startIsolatedWebStack,
  startWorkerWebStack,
} from './_lib/servers.js';
import { STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

/** Records layout shift for the next document, ignoring shifts caused by input. */
async function armLayoutShift(page: Page) {
  await page.addInitScript(() => {
    const bucket = { value: 0 };
    (window as unknown as { __cls: { value: number } }).__cls = bucket;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number };
        if (!shift.hadRecentInput && typeof shift.value === 'number') bucket.value += shift.value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
}

/** Cumulative layout shift recorded since this document started. */
async function layoutShift(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __cls: { value: number } }).__cls.value);
}

// DESIGN.md §§6, 12. Measure after the browser has laid out the rendered content.
async function settleLayout(page: Page) {
  await page.evaluate(async () => {
    if (!PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
      throw new Error('This browser cannot observe layout shifts.');
    }
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
  });
}

/**
 * U8: first paint and a short reserved-height stream stay within the shift budget.
 * The fixture route is the same dev-only surface the other timeline checks open.
 */
test('keeps first load and a short stream within the shift budget', async ({ page }) => {
  test.setTimeout(180_000);
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  try {
    await armLayoutShift(page);
    await page.goto(`${stack.webUrl}/__timeline-fixture`);
    await expect(page.getByRole('heading', { name: 'Timeline fixture' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText('Run accepted')).toBeVisible();
    await settleLayout(page);
    expect(await layoutShift(page)).toBeLessThanOrEqual(0.05);

    await page.goto(`${stack.webUrl}/__timeline-fixture?stream=1`);
    await expect(
      page.getByText('The first run appeared with its plan and progress.')
    ).toBeVisible();
    await settleLayout(page);
    expect(await layoutShift(page)).toBeLessThanOrEqual(0.05);
  } finally {
    await stack.stop();
  }
});

async function phonePositions(page: Page) {
  await settleLayout(page);
  const position = (selector: string) =>
    page.locator(selector).evaluate((node) => {
      const { x, y } = node.getBoundingClientRect();
      return { x, y };
    });
  return {
    latest: await position('button[aria-keyshortcuts="Control+Shift+2"]'),
    help: await position('button[aria-keyshortcuts="Control+Shift+5"]'),
    timeline: await position('.ok-timeline'),
    run: await position('article[data-timeline-entry]'),
    answer: await page
      .getByRole('article')
      .getByText('The work is done.', { exact: true })
      .evaluate((node) => node.getBoundingClientRect().y),
  };
}

// U8: delay the initial receipt until the answer paints. Then deliver the navigation count and the refreshed Item receipts in both orders.
test.describe('Phone read receipts', () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const last of ['conversation.navigation', 'thread.read-state']) {
    test(`phone keeps the Timeline still when ${last} settles last`, async ({ page }) => {
      test.setTimeout(180_000);
      const stack = await startWorkerWebStack();
      const read = Promise.withResolvers<void>();
      const mark = Promise.withResolvers<void>();
      const refresh = Promise.withResolvers<void>();
      try {
        const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });
        const workspaceId = stack.demo?.workspaceId;
        if (!workspaceId) throw new Error('The Worker fixture requires its Demo Workspace.');
        const thread = await client.operations['thread.create']({
          workspaceId,
          name: 'Phone receipt layout',
          visibility: 'workspace',
        });
        await page.setViewportSize({ width: 360, height: 800 });
        await signInStandInOwner(stack, page);
        await armLayoutShift(page);
        await page.goto(`${stack.webUrl}/chat/${workspaceId}/${thread.id}`);
        await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
        await page.route('**/api/app/operations/thread.read-state', async (route) => {
          await read.promise;
          await route.continue();
        });
        await page.route('**/api/app/operations/thread.mark-read', async (route) => {
          await mark.promise;
          await route.continue();
        });
        await client.operations['turn.start']({
          workspaceId,
          threadId: thread.id,
          agentId: 'agent_codex_host',
          modelId: STAND_IN_LOGICAL_MODEL.id,
          input: 'Prepare a deterministic plan.',
        });
        const answer = page.getByRole('article').getByText('The work is done.', { exact: true });
        const jump = page.getByRole('button', { name: 'New since you were here', exact: true });
        const action = page.getByRole('button', { name: 'Mark read', exact: true });
        const allRead = page.getByText('All replies read', { exact: true });
        await expect(answer).toBeVisible({ timeout: 60_000 });
        await expect(jump).toBeHidden();
        const initial = await phonePositions(page);
        read.resolve();
        await expect(jump).toBeVisible();
        await expect(action).toBeVisible();
        await expect(page.getByText('1 unread reply', { exact: true })).toBeVisible();
        const unread = await phonePositions(page);
        await page.route(`**/api/app/operations/${last}`, async (route) => {
          await refresh.promise;
          await route.continue();
        });
        mark.resolve();
        if (last === 'conversation.navigation') {
          await expect(jump).toBeHidden();
          await expect(allRead).toBeHidden();
        } else {
          await expect(allRead).toBeVisible();
          await expect(jump).toBeVisible();
        }
        const partial = await phonePositions(page);
        refresh.resolve();
        await expect(allRead).toBeVisible();
        await expect(jump).toBeHidden();
        await expect(action).toBeHidden();
        await expect(answer).toBeVisible();
        const settled = await phonePositions(page);
        const cls = await layoutShift(page);
        console.log(JSON.stringify({ last, initial, unread, partial, settled, cls }));
        expect(cls).toBeLessThanOrEqual(0.05);
        expect(unread).toEqual(initial);
        expect(partial).toEqual(initial);
        expect(settled).toEqual(initial);
      } finally {
        read.resolve();
        mark.resolve();
        refresh.resolve();
        await stack.stop();
      }
    });
  }
});

test('every answer stays in place when two earlier replies are marked unread', async ({ page }) => {
  test.setTimeout(180_000);
  const stack = await startWorkerWebStack();
  const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });
  const answers = ['First reply', 'Second reply', 'Third reply', 'Latest reply'];
  try {
    const workspaceId = stack.demo?.workspaceId;
    if (!workspaceId || !stack.host)
      throw new Error('The Worker fixture requires its Demo Workspace and Host.');
    const thread = await client.operations['thread.create']({
      workspaceId,
      name: 'Earlier replies',
      visibility: 'workspace',
    });
    const selector = { workspaceId, threadId: thread.id };
    const ids: string[] = [];
    for (const answer of answers) {
      stack.host.worker = async (turn) => {
        await turn.start();
        turn.say(answer);
        await turn.finish();
      };
      const turn = await client.operations['turn.start']({
        ...selector,
        agentId: 'agent_codex_host',
        modelId: STAND_IN_LOGICAL_MODEL.id,
        input: 'Reply briefly.',
      });
      await expect
        .poll(
          async () => {
            const { turns } = await client.operations['thread.dashboard'](selector);
            return turns.find((entry) => entry.id === turn.id)?.status;
          },
          { timeout: 30_000 }
        )
        .toBe('completed');
      const { items } = await client.operations['thread.items'](selector);
      const reply = items.find(
        (item) => item.turnId === turn.id && item.type === 'assistant-message'
      );
      if (!reply) throw new Error('The completed turn has no answer.');
      ids.push(reply.id);
    }
    await signInStandInOwner(stack, page);
    await page.setViewportSize({ width: 360, height: 2000 });
    // Keep the same history and boundary on both visits. Only the receipt
    // can distinguish which of the other two earlier answers is unread.
    await page.route('**/api/app/operations/thread.mark-read', async (route) => {
      const { itemIds } = route.request().postDataJSON() as { itemIds: string[] };
      await route.fulfill({ json: { scope: 'window', acknowledgedItemIds: itemIds } });
    });
    await page.route('**/api/app/operations/thread.timeline', async (route) => {
      const response = await route.fetch();
      const history = await response.json();
      if (history.earlierUnread) history.earlierUnread.count = 2;
      await route.fulfill({ response, json: history });
    });
    const position = () =>
      Promise.all(
        answers.map((text) =>
          page.getByText(text, { exact: true }).evaluate((node) => node.getBoundingClientRect().y)
        )
      );
    for (const second of [1, 2]) {
      const held = Promise.withResolvers<void>();
      const receipt = '**/api/app/operations/thread.read-state';
      await page.route(receipt, async (route) => {
        const { itemIds } = route.request().postDataJSON() as { itemIds: string[] };
        const unread = [ids[0], ids[second]];
        await held.promise;
        await route.fulfill({
          json: {
            scope: 'window',
            readItemIds: itemIds.filter((id) => ids.includes(id) && !unread.includes(id)),
            unreadItemIds: itemIds.filter((id) => unread.includes(id)),
          },
        });
      });
      try {
        await page.goto(`${stack.webUrl}/chat/${workspaceId}/${thread.id}`);
        for (const text of answers)
          await expect(page.getByText(text, { exact: true })).toBeVisible();
        const marks = page.getByText('Unread', { exact: true });
        await expect(marks).toHaveCount(0);
        const before = await position();
        held.resolve();
        await expect(marks).toHaveCount(2);
        await expect(page.getByRole('group', { name: 'New since you were here' })).toBeVisible();
        expect(await position()).toEqual(before);
      } finally {
        held.resolve();
        await page.unroute(receipt);
      }
    }
  } finally {
    await stack.stop();
  }
});
