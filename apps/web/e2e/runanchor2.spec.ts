import {
  OPERATION_DEFINITIONS,
  operationHttpPath,
  ThreadTimelineInputSchema,
  ThreadTimelineResponseSchema,
} from '@openkit/app-api-schemas';
import { type CoreClient, createCoreClient } from '@openkit/core-client';
import { allocateEntityId, isThreadId, isWorkspaceId } from '@openkit/protocol';
import { expect, type Page, test } from '@playwright/test';
import { tw8Fixture } from '../src/screens/chat/timeline/tw8-verify-fixture';
import {
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startWorkerWebStack,
} from './_lib/servers.js';
import { STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

// DESIGN.md §§2.7, 3.4, 13. Back-links preserve the reader's control of focus and scrolling.
type Journey = 'inside' | 'outside' | 'delayed' | 'modal';
let stack: IsolatedWebStack;
let client: CoreClient;
let workspaceId: string;

test.describe('RUNANCHOR2 placement respects modal-owned focus', () => {
  test.setTimeout(180_000);
  test.beforeAll(async () => {
    stack = await startWorkerWebStack();
    client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });
    const demoWorkspaceId = stack.demo?.workspaceId;
    if (!demoWorkspaceId || !isWorkspaceId(demoWorkspaceId))
      throw new Error('The server stack created no Demo Workspace.');
    workspaceId = demoWorkspaceId;
  });
  test.afterAll(async () => {
    await stack?.stop();
  });

  for (const kind of ['inside', 'outside', 'delayed'] as const) {
    test(`${kind} run back-link brings the addressed run into view and focus`, async ({ page }) => {
      await runJourney(page, kind);
    });
  }
  test('More keeps focus until dismissal and the pending run then receives focus', async ({
    page,
  }) => {
    await runJourney(page, 'modal');
  });
});

/** A fixed browser-frame window, not an elapsed-time guess or a mocked clock. */
async function frames(page: Page, count: number) {
  await page.evaluate(
    (total) =>
      new Promise<void>((resolve) => {
        let remaining = total;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count
  );
}

async function runJourney(page: Page, kind: Journey) {
  const threadName = `Independent ${kind} run anchor`;
  const thread = await client.operations['thread.create']({
    workspaceId,
    name: threadName,
    visibility: 'workspace',
  });
  const threadId = thread.id;
  if (!isThreadId(threadId)) throw new Error('The native owner returned no Thread identity.');
  const latest = await client.operations['turn.start']({
    workspaceId,
    threadId: thread.id,
    agentId: 'agent_codex_host',
    modelId: STAND_IN_LOGICAL_MODEL.id,
    input: 'Reply with one short sentence.',
  });
  await expect
    .poll(
      async () => {
        const dashboard = await client.operations['thread.dashboard']({
          workspaceId,
          threadId: thread.id,
        });
        return dashboard.turns.find((run) => run.id === latest.id)?.status;
      },
      { timeout: 45_000 }
    )
    .toMatch(/completed|failed|cancelled/);

  // The shared fixture's prefix types are narrower than SDK response strings.
  // Both native identities were checked with the public protocol validators.
  const f = tw8Fixture(
    workspaceId as NonNullable<Parameters<typeof tw8Fixture>[0]>,
    threadId as NonNullable<Parameters<typeof tw8Fixture>[1]>
  );
  const targetId = allocateEntityId('tu');
  const total = kind === 'outside' ? 93 : 31;
  const targetText = 'Independent historical run target';
  const runs = Array.from({ length: total }, (_, index) =>
    f.run(
      index + 1,
      index === 20 ? targetId : index === total - 1 ? latest.id : allocateEntityId('tu'),
      index === 20
        ? targetText
        : index === total - 1
          ? 'Latest admitted run'
          : `Earlier run ${index + 1}: ${'retained context '.repeat(8)}`
    )
  );
  // c7ec1896e reads displayed messages through thread.read-state. These runs exist
  // only in the timeline mock, so the live read fails and the receipt strip grows
  // inside the scroller. d364fb986 then holds the visible text by moving scrollTop.
  await page.route(`**${operationHttpPath('thread.read-state')}`, async (route) => {
    const definition = OPERATION_DEFINITIONS['thread.read-state'];
    const input = definition.inputSchema.parse(route.request().postDataJSON());
    await route.fulfill({
      json: definition.outputSchema.parse({
        scope: 'window',
        readItemIds: input.itemIds,
        unreadItemIds: [],
      }),
    });
  });
  await page.route(`**${operationHttpPath('thread.mark-read')}`, async (route) => {
    const definition = OPERATION_DEFINITIONS['thread.mark-read'];
    const input = definition.inputSchema.parse(route.request().postDataJSON());
    await route.fulfill({
      json: definition.outputSchema.parse(
        input.itemIds
          ? { scope: 'window', acknowledgedItemIds: input.itemIds }
          : { scope: 'thread', acknowledgedCount: 0 }
      ),
    });
  });
  let anchoredReadDelivered = false;
  await page.route(`**${operationHttpPath('thread.timeline')}`, async (route) => {
    const input = ThreadTimelineInputSchema.parse(route.request().postDataJSON());
    const addressed = input.anchor?.kind === 'turn' && input.anchor.turnId === targetId;
    const selected = kind === 'outside' ? (addressed ? runs.slice(5, 36) : runs.slice(-31)) : runs;
    const body = ThreadTimelineResponseSchema.parse(
      f.page(selected, addressed ? { turnId: targetId } : null)
    );
    await route.fulfill({ json: body });
    if (addressed) anchoredReadDelivered = true;
  });
  await page.route(`**${operationHttpPath('audit.workspace-list')}`, async (route) => {
    const definition = OPERATION_DEFINITIONS['audit.workspace-list'];
    definition.inputSchema.parse(route.request().postDataJSON());
    const response = await route.fetch();
    const body = definition.outputSchema.parse(await response.json());
    await route.fulfill({
      json: definition.outputSchema.parse({
        ...body,
        auditEvents: [
          {
            id: 'aud_11111111-2222-5333-8444-555555555555',
            workspaceId,
            threadId: thread.id,
            turnId: targetId,
            category: 'artifact',
            action: 'artifact.version-commit',
            outcome: 'succeeded',
            summary: 'Independent historical Audit event',
            severity: 'info',
            createdAt: f.at,
          },
          ...body.auditEvents,
        ].slice(0, 50),
      }),
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await signInStandInOwner(stack, page);
  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${thread.id}`);
  await expect(page.getByRole('heading', { name: threadName, exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('Latest admitted run', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  if (kind === 'outside') await expect(page.getByText(targetText, { exact: true })).toHaveCount(0);
  await page.goto(`${stack.webUrl}/workspace/usage`);
  await page.getByRole('button', { name: 'Records', exact: true }).click();
  const auditRow = page
    .getByText('Independent historical Audit event', { exact: true })
    .locator('..');
  const source = auditRow.getByRole('link', { name: new RegExp(`^From: ${threadName}`) });
  await expect(source).toBeVisible();

  let releaseReveal: (() => void) | undefined;
  let gateEntered = false;
  let catalogDelivered = false;
  if (kind === 'delayed' || kind === 'modal') {
    const reveal = new Promise<void>((resolve) => {
      releaseReveal = resolve;
    });
    await page.route(`**${operationHttpPath('conversation.targets')}`, async (route) => {
      const definition = OPERATION_DEFINITIONS['conversation.targets'];
      const input = definition.inputSchema.parse(route.request().postDataJSON());
      if (input.threadId !== thread.id) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      definition.outputSchema.parse(await response.json());
      gateEntered = true;
      await reveal;
      await route.fulfill({ response });
      catalogDelivered = true;
    });
  }

  try {
    await source.click();
    const content = page.getByText(targetText, { exact: true });
    if (releaseReveal) {
      await expect.poll(() => gateEntered).toBe(true);
      await expect.poll(() => anchoredReadDelivered).toBe(true);
      await expect(content).not.toBeVisible();
      await frames(page, 3);
      await expect(content).not.toBeVisible();
      expect(
        await content.evaluateAll((nodes) =>
          nodes.some((node) => node.contains(document.activeElement))
        )
      ).toBe(false);
      if (kind === 'modal') {
        await page.setViewportSize({ width: 360, height: 740 });
        await page
          .getByRole('navigation', { name: 'Sections' })
          .getByRole('button', { name: 'More', exact: true })
          .click();
        const dialog = page.getByRole('dialog', { name: 'More', exact: true });
        await expect(dialog).toBeVisible();
        await expect
          .poll(() => dialog.evaluate((node) => node.contains(document.activeElement)))
          .toBe(true);
        // DESIGN.md §13. Detect even a transient escape while the drawer owns focus.
        const focusGuard = await dialog.evaluateHandle((node) => {
          let escaped = false;
          const observe = (event: FocusEvent) => {
            if (!(event.target instanceof Node) || !node.contains(event.target)) escaped = true;
          };
          document.addEventListener('focusin', observe, true);
          return () => {
            document.removeEventListener('focusin', observe, true);
            return !escaped && node.contains(document.activeElement);
          };
        });
        releaseReveal();
        await expect.poll(() => catalogDelivered).toBe(true);
        await frames(page, 45);
        await expect(dialog).toBeVisible();
        expect.soft(await focusGuard.evaluate((finish) => finish())).toBe(true);
        await focusGuard.dispose();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      } else {
        releaseReveal();
      }
    }

    await expect(content).toBeInViewport({ timeout: 10_000 });
    await expect
      .poll(
        () =>
          content.evaluate((node) => {
            const entry = node.closest('[data-timeline-entry]');
            return Boolean(
              entry &&
                document.activeElement !== document.body &&
                entry.contains(document.activeElement)
            );
          }),
        {
          timeout: 10_000,
          message: 'The addressed run must own focus after it becomes addressable',
        }
      )
      .toBe(true);

    // Successful placement must finish: later human focus/scroll is not reclaimed.
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    await message.click();
    const scroller = page.locator('[data-timeline-scroll]');
    await scroller.hover();
    const startingTop = await scroller.evaluate((node) => node.scrollTop);
    await page.mouse.wheel(0, startingTop > 0 ? -500 : 500);
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).not.toBe(startingTop);
    let previous = -1;
    await expect
      .poll(async () => {
        const next = await scroller.evaluate((node) => node.scrollTop);
        const stable = previous === next;
        previous = next;
        return stable;
      })
      .toBe(true);
    const heldTop = await scroller.evaluate((node) => node.scrollTop);
    await frames(page, 30);
    await expect(message).toBeFocused();
    expect(
      Math.abs((await scroller.evaluate((node) => node.scrollTop)) - heldTop)
    ).toBeLessThanOrEqual(2);
  } finally {
    releaseReveal?.();
  }
}
