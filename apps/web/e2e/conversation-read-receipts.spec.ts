import { createCoreClient } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import { ownerCookie, signInStandInOwner, startWorkerWebStack } from './_lib/servers.js';
import { STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

/** Real API reads do not mark a reply read; its displayed body does, and Core retains that receipt. */
test('records an actually displayed reply and retains it after Core restart', async ({ page }) => {
  const stack = await startWorkerWebStack();
  const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });

  try {
    const workspaceId = stack.demo?.workspaceId;
    if (!workspaceId) throw new Error('The server stack created no Demo Workspace.');
    const thread = await client.operations['thread.create']({
      workspaceId,
      name: 'Read receipt browser proof',
      visibility: 'workspace',
    });
    const selector = { workspaceId, threadId: thread.id };
    const turn = await client.operations['turn.start']({
      ...selector,
      agentId: 'agent_codex_host',
      modelId: STAND_IN_LOGICAL_MODEL.id,
      input: 'Prepare the reply for the read receipt check.',
    });
    await expect
      .poll(
        async () => {
          const { items } = await client.operations['thread.items'](selector);
          return items.some(
            (item) =>
              item.turnId === turn.id &&
              item.type === 'assistant-message' &&
              item.status === 'completed' &&
              item.text.trim().length > 0
          );
        },
        { timeout: 20_000, message: 'The Worker must publish a completed assistant body.' }
      )
      .toBe(true);
    const { items } = await client.operations['thread.items'](selector);
    const message = items.find(
      (item) =>
        item.turnId === turn.id && item.type === 'assistant-message' && item.status === 'completed'
    );
    if (!message || message.type !== 'assistant-message') {
      throw new Error('The completed assistant message is missing.');
    }

    // Fetch every existing Thread projection while the browser has displayed no message body.
    const [, , navigation] = await Promise.all([
      client.operations['thread.items'](selector),
      client.operations['thread.dashboard'](selector),
      client.operations['conversation.navigation']({ workspaceId }),
      client.operations['thread.read-state']({ ...selector, itemIds: [message.id] }),
    ]);
    expect(navigation.items.find((item) => item.thread.id === thread.id)?.unreadCount).toBe(1);
    expect(
      await client.operations['thread.read-state']({ ...selector, itemIds: [message.id] })
    ).toEqual({ scope: 'window', readItemIds: [], unreadItemIds: [message.id] });

    let displayedItemIds: unknown;
    page.on('request', (request) => {
      if (
        request.method() !== 'POST' ||
        new URL(request.url()).pathname !== '/api/app/operations/thread.mark-read'
      )
        return;
      const input = request.postDataJSON();
      if (input.workspaceId === workspaceId && input.threadId === thread.id) {
        displayedItemIds = input.itemIds;
      }
    });
    await page.setViewportSize({ width: 1000, height: 900 });
    await signInStandInOwner(stack, page);
    await page.goto(`${stack.webUrl}/chat/${workspaceId}/${thread.id}`);
    await page.bringToFront();
    const body = page.getByRole('article').getByText(message.text, { exact: true });
    await expect(body).toBeVisible();
    // Receipt refresh can replace the body; the viewport assertion retries the current locator.
    await expect(body).toBeInViewport();
    await expect.poll(() => displayedItemIds).toEqual([message.id]);
    const readState = { scope: 'window', readItemIds: [message.id], unreadItemIds: [] };
    await expect
      .poll(() => client.operations['thread.read-state']({ ...selector, itemIds: [message.id] }))
      .toEqual(readState);

    // Leave the body before restart so a second display cannot hide lost server persistence.
    await page.goto('about:blank');
    await stack.restartCore();
    expect(
      await client.operations['thread.read-state']({ ...selector, itemIds: [message.id] })
    ).toEqual(readState);
  } finally {
    await stack.stop();
  }
});

/** Keeps the message timestamp on one line while a long Agent name wraps on a 360 px phone. */
test('keeps the message time on one line while a long Agent name wraps at 360 px', async ({
  page,
}) => {
  const longAgentName = '负责调查问题的团队成员 Alexandra Thomas – coordinator for operations';
  const stack = await startWorkerWebStack();
  const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });

  try {
    const workspaceId = stack.demo?.workspaceId;
    if (!workspaceId) throw new Error('The server stack created no Demo Workspace.');
    const thread = await client.operations['thread.create']({
      workspaceId,
      name: 'Phone message header wrap',
      visibility: 'workspace',
    });
    const selector = { workspaceId, threadId: thread.id };
    const turn = await client.operations['turn.start']({
      ...selector,
      agentId: 'agent_codex_host',
      modelId: STAND_IN_LOGICAL_MODEL.id,
      input: 'Reply briefly for the 360 px header check.',
    });
    await expect
      .poll(
        async () => {
          const { items } = await client.operations['thread.items'](selector);
          return items.some(
            (item) =>
              item.turnId === turn.id &&
              item.type === 'assistant-message' &&
              item.status === 'completed' &&
              item.text.trim().length > 0
          );
        },
        { timeout: 20_000 }
      )
      .toBe(true);

    await page.route('**/api/app/operations/thread.dashboard', async (route) => {
      const response = await route.fetch();
      const dashboard = (await response.json()) as {
        participants?: { kind?: string; displayName?: string }[];
      };
      for (const participant of dashboard.participants ?? []) {
        if (participant.kind === 'agent') participant.displayName = longAgentName;
      }
      await route.fulfill({ response, json: dashboard });
    });

    await page.setViewportSize({ width: 360, height: 800 });
    await signInStandInOwner(stack, page);
    await page.goto(`${stack.webUrl}/chat/${workspaceId}/${thread.id}`);

    const message = page.getByRole('article', { name: `Message from ${longAgentName}` });
    await expect(message).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    const layout = await message.evaluate((article, expectedAuthor) => {
      const time = article.querySelector('time[datetime]');
      const author = Array.from(article.querySelectorAll('span')).find(
        (span) => span.textContent === expectedAuthor
      );
      if (!time || !author) throw new Error('Message header is missing author or time.');
      const lineCount = (node: Element) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length;
      };
      const timeRect = time.getBoundingClientRect();
      return {
        authorLines: lineCount(author),
        timeLines: lineCount(time),
        timeRight: timeRect.right,
        timeText: time.textContent ?? '',
      };
    }, longAgentName);

    expect(layout.authorLines).toBeGreaterThan(1);
    expect(layout.timeLines).toBe(1);
    expect(layout.timeRight).toBeLessThanOrEqual(360);
    expect(layout.timeText.trim().length).toBeGreaterThan(0);
  } finally {
    await stack.stop();
  }
});
