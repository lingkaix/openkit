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

let stack: IsolatedWebStack;
let client: CoreClient;
let workspaceId: string;

test.describe('RA3 inert placement resumption', () => {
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

  for (const owner of ['self', 'ancestor'] as const) {
    test(`${owner} inertness resumes the addressed run after its owner clears`, async ({
      page,
    }) => {
      await journey(page, owner);
    });
  }
});

async function frames(
  page: Page,
  total: number,
  targetId: string,
  phase: 'self' | 'ancestor' | 'focused'
) {
  await page.evaluate(
    async ({ total, targetId, phase }) => {
      const active = document.activeElement;
      let reading: { row: Element; top: number } | undefined;
      for (let index = 0; index < total; index += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const entry = document.querySelector<HTMLElement>(
          `[data-timeline-entry="${CSS.escape(targetId)}"]`
        );
        if (!entry?.getClientRects().length)
          throw new Error(`Addressed run missing during ${phase} frame ${index + 1}`);
        const port = entry.closest('[data-timeline-scroll]');
        if (!port) throw new Error('The addressed run has no scrollport');
        const viewport = port.getBoundingClientRect();
        const visible = (row: Element) => {
          const box = row.getBoundingClientRect();
          return box.height > 0 && box.bottom > viewport.top && box.top < viewport.bottom;
        };
        // Layout above the reader can change scrollTop while the same text stays in place.
        if (!reading) {
          const row =
            phase === 'focused'
              ? entry
              : Array.from(port.querySelectorAll('[data-timeline-entry]')).find(visible);
          if (!row) throw new Error('No visible reading entry supplied a baseline');
          reading = { row, top: row.getBoundingClientRect().top };
        }
        if (
          !visible(reading.row) ||
          Math.abs(reading.row.getBoundingClientRect().top - reading.top) > 2
        )
          throw new Error(`Reading position moved during ${phase} at frame ${index + 1}`);
        const focused = entry.contains(document.activeElement);
        if (phase === 'focused') {
          if (!focused || entry.closest('[inert]'))
            throw new Error(`Addressed run lost focus at frame ${index + 1}`);
        } else {
          const held = phase === 'self' ? entry : entry.parentElement;
          if (
            !held?.inert ||
            entry.inert !== (phase === 'self') ||
            focused ||
            document.activeElement !== active ||
            visible(entry)
          )
            throw new Error(`Inert placement changed during ${phase} frame ${index + 1}`);
        }
      }
    },
    { total, targetId, phase }
  );
}

async function journey(page: Page, owner: 'self' | 'ancestor') {
  const name = `RA3 ${owner} inert owner`;
  const thread = await client.operations['thread.create']({
    workspaceId,
    name,
    visibility: 'workspace',
  });
  const threadId = thread.id;
  if (!isThreadId(threadId)) throw new Error('The native owner returned no Thread identity.');
  const latest = await client.operations['turn.start']({
    workspaceId,
    threadId,
    agentId: 'agent_codex_host',
    modelId: STAND_IN_LOGICAL_MODEL.id,
    input: 'Reply with one short sentence.',
  });
  await expect
    .poll(
      async () => {
        const dashboard = await client.operations['thread.dashboard']({ workspaceId, threadId });
        return dashboard.turns.find((turn) => turn.id === latest.id)?.status;
      },
      { timeout: 45_000 }
    )
    .toMatch(/completed|failed|cancelled/);

  // The shared fixture's prefix types are narrower than SDK response strings;
  // the native identities have been checked by public protocol validators.
  const f = tw8Fixture(
    workspaceId as NonNullable<Parameters<typeof tw8Fixture>[0]>,
    threadId as NonNullable<Parameters<typeof tw8Fixture>[1]>
  );
  const targetId = allocateEntityId('tu');
  const targetText = 'RA3 addressed historical run';
  const runs = Array.from({ length: 31 }, (_, index) =>
    f.run(
      index + 1,
      index === 20 ? targetId : index === 30 ? latest.id : allocateEntityId('tu'),
      index === 20
        ? targetText
        : index === 30
          ? 'RA3 latest run'
          : `Earlier run ${index + 1}: ${'retained context '.repeat(8)}`
    )
  );
  let anchoredReadDelivered = false;
  await page.route(`**${operationHttpPath('thread.timeline')}`, async (route) => {
    const input = ThreadTimelineInputSchema.parse(route.request().postDataJSON());
    const addressed = input.anchor?.kind === 'turn' && input.anchor.turnId === targetId;
    await route.fulfill({
      json: ThreadTimelineResponseSchema.parse(
        f.page(runs, addressed ? { turnId: targetId } : null)
      ),
    });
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
            threadId,
            turnId: targetId,
            category: 'artifact',
            action: 'artifact.version-commit',
            outcome: 'succeeded',
            summary: 'RA3 historical Audit event',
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
  await page.goto(`${stack.webUrl}/chat/${workspaceId}/${threadId}`);
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('RA3 latest run', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.goto(`${stack.webUrl}/workspace/usage`);
  await page.getByRole('button', { name: 'Records', exact: true }).click();
  const source = page
    .getByText('RA3 historical Audit event', { exact: true })
    .locator('..')
    .getByRole('link', { name: new RegExp(`^From: ${name}`) });
  await expect(source).toBeVisible();

  let release = () => {};
  const reveal = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gateEntered = false;
  let catalogDelivered = false;
  await page.route(`**${operationHttpPath('conversation.targets')}`, async (route) => {
    const definition = OPERATION_DEFINITIONS['conversation.targets'];
    const input = definition.inputSchema.parse(route.request().postDataJSON());
    if (input.threadId !== threadId) {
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

  let clearInert: (() => Promise<void>) | undefined;
  try {
    await source.click();
    const content = page.getByText(targetText, { exact: true });
    await expect.poll(() => gateEntered).toBe(true);
    await expect.poll(() => anchoredReadDelivered).toBe(true);
    await expect(content).toBeAttached();
    await expect(content).not.toBeVisible();
    // Browser-boundary fault injection, not a retained-record or query write.
    // Attribute ownership is the only difference between the two cases.
    const inertOwner = await content.evaluateHandle((node, kind) => {
      const entry = node.closest<HTMLElement>('[data-timeline-entry]');
      const held = kind === 'ancestor' ? entry?.parentElement : entry;
      if (!held) throw new Error('The addressed run has no inert owner.');
      held.inert = true;
      return held;
    }, owner);
    clearInert = () =>
      inertOwner.evaluate((node) => {
        node.inert = false;
      });
    release();
    await expect.poll(() => catalogDelivered).toBe(true);
    await expect
      .poll(() => content.evaluate((node) => node.getBoundingClientRect().height > 0))
      .toBe(true);
    const blocked = await content.evaluate((node) => {
      const entry = node.closest<HTMLElement>('[data-timeline-entry]')!;
      return { own: entry.inert, inherited: Boolean(entry.closest('[inert]')) };
    });
    expect(blocked).toEqual({ own: owner === 'self', inherited: true });
    expect(
      await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="dialog"], [role="menu"]'))
      )
    ).toBe(false);
    await frames(page, 45, targetId, owner);
    await clearInert();
    expect(await content.evaluate((node) => Boolean(node.closest('[inert]')))).toBe(false);
    // No user scroll, navigation or competing focus occurs. The pending intent
    // must therefore survive until its inert owner clears, regardless of where
    // the attribute was attached.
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
          message: 'Clearing the inert owner must resume focus on the addressed run',
        }
      )
      .toBe(true);
    await frames(page, 30, targetId, 'focused');
    await expect(content).toBeInViewport();
  } finally {
    release();
    await clearInert?.();
  }
}
