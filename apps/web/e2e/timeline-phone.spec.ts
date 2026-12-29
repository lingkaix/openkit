import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { expect, type Page, test } from '@playwright/test';
import { accepted, toolResult } from '../../nanocore/src/test-support/outside-host.js';
import { postWhenCaptureAllows } from './_lib/capture-fence.js';
import { hitArea } from './_lib/hit-area.js';
import {
  bindTeamEcho,
  holdTurn,
  ownerCookie,
  signInStandInOwner,
  startWorkerWebStack,
} from './_lib/servers.js';

// Screenshots are evidence, not assertions. Set OPENKIT_E2E_SHOTS_DIR to keep them.
const SHOTS =
  process.env.OPENKIT_E2E_SHOTS_DIR ?? join(tmpdir(), 'openkit-e2e-shots', 'timeline-phone');

test.use({ viewport: { width: 360, height: 740 } });

test('fits S1–S3 on a phone: bar, decision sheet, steps, inspector, composer', async ({ page }) => {
  test.setTimeout(240_000);
  await mkdir(SHOTS, { recursive: true });
  const stack = await startWorkerWebStack();
  const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });
  let echo: { close(): Promise<void> } | null = null;
  const held = holdTurn();
  try {
    const workspaceId = stack.demo?.workspaceId;
    if (!workspaceId) throw new Error('The server stack created no Demo Workspace.');
    if (!stack.owner) throw new Error('The server stack created no owner session.');
    const host = stack.host;
    if (!host) throw new Error('The server stack prepared no stand-in Host.');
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
    host.worker = async (turn) => {
      await turn.start();
      toolResult(await turn.tool('echo', 'echo', { message: 'phone-steps' }));
      const questionId = randomUUID();
      toolResult(
        await turn.tool('openkit-work', 'work_input_request', {
          requestId: questionId,
          prompt: 'Which summary tone should the Worker use?',
          questions: [
            {
              id: 'tone',
              header: 'Tone',
              question: 'Which summary tone should the Worker use?',
              options: null,
              isOther: false,
              isSecret: false,
            },
          ],
        })
      );
      turn.say('The work is done.');
      accepted(await turn.finish());
    };

    const thread = await client.operations['thread.create']({
      workspaceId,
      name: 'Phone timeline',
      visibility: 'workspace',
      requestId: randomUUID(),
    });
    const content = '# Release\n\nExact worker input.\n';
    const { materialId } = await client.operations['material.create']({
      workspaceId,
      title: 'Release Material',
      kind: 'markdown',
      sensitivity: 'internal',
      requestId: randomUUID(),
    });
    await client.operations['material.revision-save']({
      workspaceId,
      materialId,
      expectedRevisionId: null,
      content,
      contentDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
      requestId: randomUUID(),
    });
    await client.operations['material.bind']({
      workspaceId,
      threadId: thread.id,
      materialId,
      expectedBindingState: 'not_bound',
      requestId: randomUUID(),
    });
    const requestId = randomUUID();
    const started = await postWhenCaptureAllows(
      page.request,
      `${stack.coreUrl}/api/app/operations/task.start`,
      {
        headers: { 'x-openkit-request-id': requestId, ...ownerCookie(stack) },
        data: {
          workspaceId,
          threadId: thread.id,
          input: 'Create a summary from the exact first release revision.',
          requestId,
        },
      }
    );
    expect(started.status(), await started.text()).toBe(202);
    const taskUrl = `${stack.webUrl}/tasks/${workspaceId}/${thread.id}`;
    await signInStandInOwner(stack, page);
    await page.goto(taskUrl);
    await expect(page.getByText('Which summary tone should the Worker use?')).toBeVisible({
      timeout: 30_000,
    });
    const bar = page.locator('[data-phone-bar]');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('needs you');
    // The phone header is the title only: no trigger line drawn over the header icons.
    await expect(page.getByText(/^Triggered by/)).toHaveCount(0);
    const titleBox = await page.getByRole('heading', { level: 1 }).first().boundingBox();
    expect(titleBox?.width ?? 0).toBeGreaterThan(40);
    await page.screenshot({ path: `${SHOTS}/phone-bar.png` });

    await bar.click();
    const decision = page.getByRole('dialog', { name: 'Decision' });
    await expect(decision).toBeVisible();
    await expect(
      decision.getByText('The agent receives your answer on its next run.')
    ).toBeVisible();
    await expect(decision.getByText(/Work (is waiting|continues meanwhile)/)).toBeVisible();
    const primary = decision.getByRole('button', { name: 'Submit answers' });
    await expect(primary).toBeVisible();
    const primaryBox = await primary.boundingBox();
    expect(primaryBox).toBeTruthy();
    expect(primaryBox!.y).toBeGreaterThanOrEqual(740 * 0.6);
    await expect(page.getByRole('button', { name: 'Next decision (1 more) ›' })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/decision-sheet.png` });
    await assertTargets(page);
    await assertNoHorizontalScroll(page);

    await page.goBack();
    await expect(decision).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/t/${thread.id}`));
    await expect(bar).toBeFocused();

    const fold = page.getByRole('button', { name: /^\d+ steps/ }).first();
    await expect(fold).toBeVisible();
    await fold.click();
    const steps = page.getByRole('dialog', { name: 'Steps' });
    await expect(steps).toBeVisible();
    const stepsBox = await steps.boundingBox();
    expect(stepsBox).toBeTruthy();
    expect(stepsBox!.height).toBeGreaterThanOrEqual(740 * 0.55);
    expect(stepsBox!.height).toBeLessThanOrEqual(740 * 0.7);
    const stepsClose = steps.getByRole('button', { name: 'Close' });
    // The S2 icon control keeps its drawn size; on a coarse pointer its hit area is 44px (A4).
    const closeBox = await withCoarsePointer(page, () => hitArea(stepsClose));
    expect(closeBox.width).toBeGreaterThanOrEqual(44);
    expect(closeBox.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `${SHOTS}/steps-sheet.png` });
    await steps.getByRole('button', { name: 'Expand' }).click();
    await expect(steps).toHaveAttribute('data-expanded', 'true');
    await page.goBack();
    await expect(steps).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/t/${thread.id}`));

    await page.getByRole('button', { name: 'Inspect' }).first().click();
    const inspector = page.getByRole('dialog', { name: 'Inspector' });
    await expect(inspector).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/inspector-sheet.png` });
    await page.goBack();
    await expect(inspector).toBeHidden();

    await assertChips(page);
    await page.screenshot({ path: `${SHOTS}/composer.png` });

    const runThread = await client.operations['thread.create']({
      workspaceId,
      name: 'Phone run',
      visibility: 'workspace',
      requestId: randomUUID(),
    });
    const runUrl = `${stack.webUrl}/tasks/${workspaceId}/${runThread.id}`;
    host.worker = held.worker;
    const runRequestId = randomUUID();
    const runStarted = await postWhenCaptureAllows(
      page.request,
      `${stack.coreUrl}/api/app/operations/task.start`,
      {
        headers: { 'x-openkit-request-id': runRequestId, ...ownerCookie(stack) },
        data: {
          workspaceId,
          threadId: runThread.id,
          input: 'Keep this run on screen.',
          requestId: runRequestId,
        },
      }
    );
    expect(runStarted.status(), await runStarted.text()).toBe(202);
    await page.goto(runUrl);
    await page.getByRole('textbox', { name: 'Message' }).fill('Keep this run on screen.');
    const stop = page.getByRole('button', { name: 'Stop run' });
    const sawStop = await stop
      .waitFor({ state: 'visible', timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    await page.screenshot({ path: `${SHOTS}/composer-running.png` });
    if (sawStop) {
      const stopBox = await stop.boundingBox();
      expect(stopBox!.y).toBeGreaterThanOrEqual(740 * 0.6);
    }
    await expect(page.getByText("Steering isn't available yet.")).toHaveCount(0);
    if (sawStop) {
      const steer = page.getByRole('button', { name: 'Steer' });
      const keep = page.getByRole('button', { name: 'Keep draft' });
      if (await steer.isVisible()) {
        await expect(
          page.getByText(
            "Sends this note into the run in progress. Accepted means the worker's runtime took it, not that the model acted on it."
          )
        ).toBeVisible();
        await expect(keep).toHaveCount(0);
      } else {
        await expect(keep).toBeVisible();
        await expect(steer).toHaveCount(0);
      }
    } else {
      await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
    }

    const goalRequestId = randomUUID();
    let goalThreadId = '';
    try {
      const goalResponse = await page.request.post(
        `${stack.coreUrl}/api/app/operations/goal.create`,
        {
          timeout: 8_000,
          headers: { 'x-openkit-request-id': goalRequestId, ...ownerCookie(stack) },
          data: { workspaceId, intent: 'Phone goal', requestId: goalRequestId },
        }
      );
      if (goalResponse.ok()) {
        const goal = (await goalResponse.json()) as { goal?: { threadId?: string } | null };
        goalThreadId = goal.goal?.threadId ?? '';
      }
    } catch {
      // The coordinator run can hold the response open. The Thread is already addressable.
    }
    if (!goalThreadId) {
      const listed = await client.operations['thread.list']({ workspaceId });
      const match = listed.items.find((entry) => entry.name === 'Phone goal');
      goalThreadId = match?.id ?? '';
    }
    expect(goalThreadId.length).toBeGreaterThan(0);
    await page.goto(`${stack.webUrl}/goals/${workspaceId}/${goalThreadId}`);
    await expect(page.getByRole('heading', { name: 'Phone goal' })).toBeVisible({
      timeout: 20_000,
    });
    const card = page.locator('[id^="goal-card-"]').first();
    if ((await card.count()) > 0) {
      const cardBox = await card.boundingBox();
      const navBox = await page.getByRole('navigation', { name: 'Sections' }).boundingBox();
      if (cardBox && navBox) {
        const overlaps = cardBox.y < navBox.y && cardBox.y + cardBox.height > navBox.y + 1;
        expect(overlaps).toBe(false);
      }
    }
    await page.screenshot({ path: `${SHOTS}/goal.png`, fullPage: true });
    await assertNoHorizontalScroll(page);
  } finally {
    held.release();
    await echo?.close();
    await stack.stop();
  }
});

async function assertNoHorizontalScroll(page: Page) {
  const width = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(width.scroll).toBeLessThanOrEqual(width.client);
}

/**
 * Audits touch targets as a phone sees them: touch emulation turns on the coarse
 * pointer, so the Spectrum touch scale and the 44px button hit area apply (DESIGN.md §6).
 */
async function withCoarsePointer<T>(page: Page, run: () => Promise<T>): Promise<T> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  try {
    await expect
      .poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches))
      .toBe(true);
    return await run();
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp.detach();
  }
}

async function assertTargets(page: Page) {
  await withCoarsePointer(page, () => auditTargets(page));
}

async function auditTargets(page: Page) {
  const tooSmall = await page.evaluate(() => {
    const nodes = [
      ...document.querySelectorAll('button, a, input, textarea, [role="button"]'),
    ].filter((node) => {
      const box = node.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      const style = getComputedStyle(node);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      const target = hitArea(node);
      // Text fields draw at the S2 touch field height (40) and cannot carry a pseudo-element
      // hit area; they are wide, so only their height is held to that token.
      if (node.matches('input:not([type="checkbox"], [type="radio"]), textarea')) {
        return target.width < 44 || target.height < 40;
      }
      return target.width < 44 || target.height < 44;
    });
    /** The drawn box, or the larger touch hit area a button draws with ::after. */
    function hitArea(node: Element) {
      const box = node.getBoundingClientRect();
      const after = getComputedStyle(node, '::after');
      const extended = after.content !== 'none' && after.position === 'absolute';
      return {
        width: Math.max(box.width, extended ? Number.parseFloat(after.width) : 0),
        height: Math.max(box.height, extended ? Number.parseFloat(after.height) : 0),
      };
    }
    return nodes.slice(0, 8).map((node) => {
      const target = hitArea(node);
      return `${node.tagName} ${node.getAttribute('aria-label') ?? node.textContent?.trim().slice(0, 40)} ${Math.round(target.width)}x${Math.round(target.height)}`;
    });
  });
  expect(tooSmall, tooSmall.join('\n')).toEqual([]);
}

async function assertChips(page: Page) {
  const chips = page.locator('[data-composer-chip]');
  const count = await chips.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index += 1) {
    const chip = chips.nth(index);
    const text = ((await chip.textContent()) ?? '').replace(/\s+/g, ' ').trim();
    expect(text.length, `chip ${index}`).toBeGreaterThan(1);
    const clipped = await chip.evaluate((node) => {
      const label = node.querySelector('.whitespace-nowrap') ?? node;
      return label.scrollWidth > label.clientWidth + 1;
    });
    expect(clipped, text).toBe(false);
  }
}
