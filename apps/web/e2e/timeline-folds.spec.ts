import { randomUUID } from 'node:crypto';
import { createCoreClient } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import { accepted, toolResult } from '../../nanocore/src/test-support/outside-host.js';
import {
  bindTeamEcho,
  ownerCookie,
  signInStandInOwner,
  startWorkerWebStack,
} from './_lib/servers.js';
import { STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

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
    const adminClient = createCoreClient({
      baseUrl: stack.coreUrl,
      headers: { authorization: `Bearer ${stack.owner.token}` },
    });
    const catalog = await adminClient.operations['catalog.read']({ workspaceId });
    const echoEntry = catalog.mcp.find((server) => server.id === 'echo');
    if (!echoEntry?.currentVersionDigest) throw new Error('Expected bound echo MCP entry.');
    const echoPreview = await adminClient.operations['administration.mcp-discovery-preview']({
      catalogScope: { kind: 'workspace', workspaceId },
      mcpId: echoEntry.id,
      versionDigest: echoEntry.currentVersionDigest,
      expectedRevision: catalog.revision,
      expectedBindingRevision: echoEntry.bindingRevision || null,
      credentialBindings: [],
      timeoutMs: 10_000,
    });
    const echoDef = echoPreview.tools.find((tool) => tool.name === 'echo');
    if (!echoDef) throw new Error('Expected discovered echo tool definition.');
    await adminClient.operations['catalog.mcp-binding']({
      workspaceId,
      mcpId: echoEntry.id,
      allowedTools: ['echo'],
      enabled: true,
      schemaPolicy: 'tracking',
      timeoutMs: 10_000,
      credentialBindings: [],
      bindingRevision: echoEntry.bindingRevision,
      expectedRevision: catalog.revision,
      personActions: {
        tools: [{ name: 'echo', effect: 'read', definition: echoDef }],
        credentialBindings: [],
      },
      requestId: randomUUID(),
    });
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
      const place = (element: HTMLElement) => {
        const scroller = element.closest('.overflow-y-auto') ?? document.documentElement;
        return (
          element.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop
        );
      };
      await control.scrollIntoViewIfNeeded();
      const before = await control.evaluate(place);
      const screenBefore = await control.evaluate((element) => element.getBoundingClientRect().top);
      await control.click();
      await expect(control).toHaveAttribute('aria-expanded', 'true');
      const after = await control.evaluate(place);
      const screenAfter = await control.evaluate((element) => element.getBoundingClientRect().top);
      expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
      if (viewport.width === 360) {
        const pageWidth = await page.evaluate(() => {
          const timeline = document.querySelector('.ok-timeline');
          const scrollport =
            timeline instanceof HTMLElement ? timeline.closest('[data-timeline-scroll]') : null;
          const column = timeline instanceof HTMLElement ? timeline.closest('.px-6') : null;
          const columnPad =
            column instanceof HTMLElement
              ? Number.parseFloat(getComputedStyle(column).paddingLeft) +
                Number.parseFloat(getComputedStyle(column).paddingRight)
              : null;
          return {
            scroll: document.documentElement.scrollWidth,
            client: document.documentElement.clientWidth,
            scrollportClient: scrollport instanceof HTMLElement ? scrollport.clientWidth : null,
            scrollportScroll: scrollport instanceof HTMLElement ? scrollport.scrollWidth : null,
            timelineClient: timeline instanceof HTMLElement ? timeline.clientWidth : null,
            timelineScroll: timeline instanceof HTMLElement ? timeline.scrollWidth : null,
            columnPad,
          };
        });
        // The document and the timeline scrollport are the 360 px viewport.
        // .ok-timeline sits inside the thread column's px-6, so its content box
        // is that viewport minus the column padding, with no horizontal scroll.
        expect(pageWidth.client).toBe(360);
        expect(pageWidth.scroll).toBeLessThanOrEqual(360);
        expect(pageWidth.scrollportClient).toBe(360);
        expect(pageWidth.scrollportScroll).toBeLessThanOrEqual(360);
        expect(pageWidth.columnPad).toBe(48);
        expect(pageWidth.timelineClient).toBe(360 - 48);
        expect(pageWidth.timelineScroll).toBeLessThanOrEqual(pageWidth.timelineClient ?? 0);
        console.log(
          `width360 document=${pageWidth.client}/${pageWidth.scroll} scrollport=${pageWidth.scrollportClient}/${pageWidth.scrollportScroll} timeline=${pageWidth.timelineClient}/${pageWidth.timelineScroll} pad=${pageWidth.columnPad}`
        );
      } else {
        expect(Math.abs(screenAfter - screenBefore)).toBeLessThanOrEqual(2);
      }
    }
  } finally {
    await echo?.close();
    await stack.stop();
  }
});
