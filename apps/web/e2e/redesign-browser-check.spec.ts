import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CoreClient, createCoreClient, createRequestId } from '@openkit/core-client';
import {
  expect,
  type Frame,
  type Locator,
  type Page,
  type Request,
  type Response,
  test,
} from '@playwright/test';
import { accepted, toolResult } from '../../nanocore/src/test-support/outside-host.js';
import { hitArea } from './_lib/hit-area.js';
import {
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startWorkerWebStack,
} from './_lib/servers.js';
import { STAND_IN_LOGICAL_MODEL } from './_lib/stand-in-workers.js';

/**
 * Browser check for the Web surfaces landed on 2026-11-06.
 * Phone is 390 by 844. Desktop is 1280 by 800. The isolated stack is the
 * existing local fixture. Screenshots are evidence, not a second harness.
 */

// Set OPENKIT_E2E_SHOTS_DIR to keep the screenshots.
const EVIDENCE =
  process.env.OPENKIT_E2E_SHOTS_DIR ??
  join(tmpdir(), 'openkit-e2e-shots', 'redesign-browser-check');
const PAGED_OPERATIONS = new Set([
  '/api/app/operations/conversation.navigation',
  '/api/app/operations/knowledge.notebook.list',
  '/api/app/operations/notification.list',
]);
const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
] as const;

let stack: IsolatedWebStack | null = null;

test.afterEach(async () => {
  const current = stack;
  stack = null;
  if (current) await current.stop();
});

test('checks the landed surfaces at phone and desktop widths', async ({ page }) => {
  test.setTimeout(360_000);
  await mkdir(EVIDENCE, { recursive: true });
  stack = await startWorkerWebStack();
  const client = createCoreClient({ baseUrl: stack.coreUrl, headers: ownerCookie(stack) });
  const seeded = await seedConversationAndKnowledge(client);
  await installSmallPageLimit(page);
  await signInStandInOwner(stack, page);

  const defects: string[] = [];
  const notes: string[] = [];

  async function shot(name: string) {
    await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  }

  async function check(name: string, run: () => Promise<void>) {
    try {
      await run();
    } catch (error) {
      defects.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await page.goto(stack.webUrl);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeVisible();

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    // The root may redirect after Assistant discovery; use a settled shell route for layout checks.
    await page.goto(`${stack.webUrl}/needs-you`);
    await expect(page.getByRole('heading', { name: 'Needs you', exact: true })).toBeVisible();
    const phone = viewport.name === 'phone';

    await check(`${viewport.name} section bar`, async () => {
      const sections = page.getByRole('navigation', { name: 'Sections' });
      const sidebar = page.getByRole('navigation', { name: 'Primary workspace navigation' });
      if (phone) {
        await expect(sections.getByRole('button')).toHaveCount(5);
        await expect(sidebar).toHaveCount(0);
        for (const label of ['Assistant', 'Needs you', 'Knowledge', 'Artifacts', 'More']) {
          const button = sections.getByRole('button', { name: label, exact: true });
          const box = await button.boundingBox();
          expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
          expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
        }
      } else {
        await expect(sections).toHaveCount(0);
        await expect(sidebar).toBeVisible();
      }
      const overflow = await horizontalOverflow(page);
      expect(overflow).toBeLessThanOrEqual(1);
      await shot(`${viewport.name}-section-bar`);
    });

    await check(`${viewport.name} more drawer`, async () => {
      if (!phone) {
        await expect(page.getByRole('button', { name: 'Needs you', exact: true })).toBeVisible();
        await shot(`${viewport.name}-more-drawer`);
        return;
      }
      await page
        .getByRole('navigation', { name: 'Sections' })
        .getByRole('button', { name: 'More', exact: true })
        .click();
      const drawer = page.getByRole('dialog', { name: 'More', exact: true });
      await expect(drawer).toBeVisible();
      await shot(`${viewport.name}-more-drawer`);
      await expect(drawer.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
      await expect(drawer.getByRole('button', { name: /^Needs you/ })).toBeVisible();
      const close = () => drawer.getByRole('button', { name: 'Close navigation', exact: true });
      await close().click({ trial: true });
      await close().click();
      await expect(drawer).toBeHidden();
    });

    await check(`${viewport.name} sandbox select`, async () => {
      if (phone) {
        // B2: on a phone, New Task lives in the More drawer's Workspace group ⋯ menu.
        await page
          .getByRole('navigation', { name: 'Sections' })
          .getByRole('button', { name: 'More', exact: true })
          .click();
        await page
          .getByRole('dialog', { name: 'More' })
          .getByRole('button', { name: / options$/ })
          .first()
          .click();
        await page.getByRole('menuitem', { name: 'New Task', exact: true }).click();
      } else {
        // B2: New Task lives in the Workspace group's ⋯ menu until the B3 Composer.
        await page
          .getByRole('navigation', { name: 'Primary workspace navigation' })
          .getByRole('button', { name: / options$/ })
          .first()
          .click();
        await page.getByRole('menuitem', { name: 'New Task', exact: true }).click();
      }
      const dialog = page.getByRole('dialog', { name: 'New Task' });
      const sandbox = dialog.getByRole('button', { name: /Sandbox/ });
      await expect(sandbox).toBeVisible();
      const box = await sandbox.boundingBox();
      // Spectrum 2 desktop component height on a fine pointer at any width (WEB-UX A2);
      // the touch scale and its 44px hit area are measured in scale-and-type.spec.ts.
      expect(Math.round(box?.height ?? 0)).toBe(32);
      await sandbox.click();
      await expect(page.getByRole('option', { name: 'Fresh', exact: true })).toBeVisible();
      await shot(`${viewport.name}-sandbox-select`);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
    });

    await check(`${viewport.name} conversation load more`, async () => {
      const recent = page
        .getByRole('main')
        .locator('section')
        .filter({ has: page.getByText('Recent', { exact: true }) });
      await proveContinuation(page, {
        pathname: '/api/app/operations/conversation.navigation',
        url: `${stack!.webUrl}/new`,
        ready: async () => {
          await expect(page.getByRole('heading', { name: 'What can we get done?' })).toBeVisible();
        },
        button: () => recent.getByRole('button', { name: 'Load more', exact: true }),
        names: async () =>
          (await recent.getByRole('button').allTextContents())
            .map((name) => name.trim())
            .filter((name) => name.length > 0 && name !== 'Load more'),
      });
      notes.push(`${viewport.name} conversation: page 2 appended`);
      await shot(`${viewport.name}-conversation-load-more`);
    });

    await check(`${viewport.name} governance usage`, async () => {
      const url = `${stack!.webUrl}/workspace/usage`;
      const capture = startNavigationCapture(page, url, [
        {
          pathname: '/api/app/operations/usage.read',
          expectNoCursor: true,
          requireOk: true,
          timeoutMs: 15_000,
        },
        {
          pathname: '/api/app/operations/audit.workspace-list',
          expectNoCursor: true,
          requireOk: true,
          timeoutMs: 15_000,
        },
        {
          pathname: '/api/app/operations/permission.workspace-list',
          expectNoCursor: true,
          requireOk: true,
          timeoutMs: 15_000,
        },
      ]);
      try {
        await page.goto(url);
        const [, bodies] = await Promise.all([
          expect(page.getByRole('heading', { name: 'Usage & audit', exact: true })).toBeVisible(),
          capture.results,
        ]);
        await expectLoadMoreMatchesCursor(
          page,
          'Load more',
          bodies.map((body) => body.nextCursor ?? null)
        );
      } finally {
        capture.dispose();
      }
      await shot(`${viewport.name}-governance-usage`);
    });

    await check(`${viewport.name} governance server audit`, async () => {
      const url = `${stack!.webUrl}/settings/server-audit`;
      const capture = startNavigationCapture(page, url, [
        {
          pathname: '/api/app/operations/audit.server-list',
          expectNoCursor: true,
          requireOk: true,
          timeoutMs: 15_000,
        },
        {
          pathname: '/api/app/operations/permission.server-list',
          expectNoCursor: true,
          requireOk: true,
          timeoutMs: 15_000,
        },
      ]);
      try {
        await page.goto(url);
        const [, bodies] = await Promise.all([
          expect(page.getByRole('heading', { name: 'Server audit', exact: true })).toBeVisible(),
          capture.results,
        ]);
        await expectLoadMoreMatchesCursor(
          page,
          'Load more',
          bodies.map((body) => body.nextCursor ?? null)
        );
      } finally {
        capture.dispose();
      }
      await shot(`${viewport.name}-governance-audit`);
    });

    await check(`${viewport.name} knowledge list`, async () => {
      const pages = page.getByRole('list', { name: 'Pages' });
      await proveContinuation(page, {
        pathname: '/api/app/operations/knowledge.notebook.list',
        url: `${stack!.webUrl}/knowledge`,
        ready: async () => {
          await expect(page.getByRole('heading', { name: 'Knowledge', exact: true })).toBeVisible();
          await expect(pages.locator('.knowledge-ui-title').first()).toBeVisible();
        },
        button: () => page.getByRole('button', { name: 'Load earlier', exact: true }),
        names: async () =>
          (await pages.locator('.knowledge-ui-title').allTextContents()).map((name) => name.trim()),
      });
      notes.push(`${viewport.name} knowledge: page 2 appended`);
      await shot(`${viewport.name}-knowledge-list`);
    });

    await check(`${viewport.name} administration sandboxes`, async () => {
      await page.goto(`${stack!.webUrl}/settings/administration`);
      await expect(
        page.getByRole('heading', { name: 'Administration', exact: true })
      ).toBeVisible();
      await expect(page.getByText(/retained Sandboxes/)).toBeVisible();
      await expect(page.getByText('Worker environment', { exact: true })).toHaveCount(0);
      const sandboxes = page.getByRole('heading', { name: 'Sandboxes', exact: true });
      if ((await sandboxes.count()) > 0) await expect(sandboxes).toBeVisible();
      await shot(`${viewport.name}-sandboxes`);
    });

    await check(`${viewport.name} gateway family`, async () => {
      const diagnostics = await client.operations['diagnostics.app']({});
      const model = diagnostics.gateway.models.find(
        (item) => item.displayName === STAND_IN_LOGICAL_MODEL.displayName
      );
      if (!model) {
        throw new Error(`The fixture has no ${STAND_IN_LOGICAL_MODEL.displayName} logical model.`);
      }
      const published = Object.hasOwn(model.contract ?? {}, 'modelFamilyId')
        ? model.contract?.modelFamilyId
        : Object.hasOwn(model, 'modelFamilyId')
          ? model.modelFamilyId
          : undefined;
      const expected =
        published === undefined
          ? 'Family unknown'
          : published === null
            ? 'mixed'
            : `Family ${published}`;
      await page.goto(`${stack!.webUrl}/settings/gateway`);
      const card = page.getByRole('region', { name: STAND_IN_LOGICAL_MODEL.displayName });
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: 'Contract', exact: true }).click();
      await expect(card.getByText(expected, { exact: true })).toBeVisible();
      notes.push(`${viewport.name} gateway family: ${expected}`);
      await shot(`${viewport.name}-gateway-family`);
    });
  }

  await check('notification list', async () => {
    await seedNotifications(client, seeded.workspaceId);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const region = page.getByRole('region', { name: 'Notification deliveries' });
      const phoneList = viewport.name === 'phone';
      await proveContinuation(page, {
        pathname: '/api/app/operations/notification.list',
        url: `${stack!.webUrl}/settings/channels`,
        ready: async () => {
          await expect(page.getByRole('heading', { name: 'Channels', exact: true })).toBeVisible();
          if (!phoneList) {
            await region.getByRole('button', { name: 'Records', exact: true }).click();
          }
        },
        button: () => region.getByRole('button', { name: 'Load more', exact: true }),
        names: async () =>
          phoneList
            ? distinctLabels(
                (
                  await region
                    .locator('p')
                    .filter({ hasText: 'an attention link' })
                    .allTextContents()
                ).map((name) => name.trim())
              )
            : region
                .getByRole('link', { name: 'Inspect request' })
                .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? '')),
      });
      notes.push(`${viewport.name} notification: page 2 appended`);
      await shot(`${viewport.name}-notification-list`);
    }
  });

  await check('toast', async () => {
    // The local fixture does not publish a goal or task handoff. The design
    // has no toast for a same-thread send, so this check measures the toast
    // primitive in Appearance → All components and confirms a thread page queues none.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${stack!.webUrl}/tasks/${seeded.workspaceId}/${seeded.threadId}`);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeVisible();
    await expect(page.locator('.ok-toast')).toHaveCount(0);
    await page.goto(`${stack!.webUrl}/settings/appearance/components`);
    const toast = page.locator('.ok-toast', { hasText: 'Scout finished the teardown.' });
    await toast.scrollIntoViewIfNeeded();
    await expect(toast).toBeVisible();
    const action = toast.getByRole('button', { name: 'View', exact: true });
    // A4: the toast action draws at the S2 S height; a fine pointer gets the WCAG 2.5.8
    // 24px floor and a coarse pointer the 44px hit area (scale-and-type.spec.ts).
    const actionBox = await hitArea(action);
    expect(actionBox.height).toBeGreaterThanOrEqual(24);
    expect(actionBox.width).toBeGreaterThanOrEqual(44);
    await shot('phone-toast');
    await page.setViewportSize({ width: 1280, height: 800 });
    await toast.scrollIntoViewIfNeeded();
    await expect(action).toBeVisible();
    const desktopBox = await hitArea(action);
    expect(desktopBox.height).toBeGreaterThanOrEqual(24);
    expect(desktopBox.width).toBeGreaterThanOrEqual(44);
    await shot('desktop-toast');
    notes.push(
      'toast: finding, the fixture cannot hand off; All components primitive View is an S2 S action (24px, 44px touch hit area); a thread page queues no toast'
    );
  });

  await check('offline banner and composer', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(stack!.webUrl);
    await expect(page.getByRole('button', { name: 'Personal Assistant', exact: true })).toBeVisible(
      {
        timeout: 20_000,
      }
    );
    await page.getByRole('button', { name: 'Personal Assistant', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
    await page.context().setOffline(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: /^OfflineYou are seeing what loaded at .+\. Sending is paused\./ })
    ).toBeVisible();
    await expect(page.getByPlaceholder('OpenKit needs a connection.')).toBeVisible();
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
    });
    await shot('phone-offline');
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: /^OfflineYou are seeing what loaded at .+\. Sending is paused\./ })
    ).toBeVisible();
    await expect(page.getByPlaceholder('OpenKit needs a connection.')).toBeVisible();
    await shot('desktop-offline');
    await page.context().setOffline(false);
  });

  test.info().annotations.push({ type: 'notes', description: notes.join(' | ') });
  expect(defects, defects.join('\n')).toEqual([]);
});

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
}

type NavigationCaptureSpec = {
  pathname: string;
  timeoutMs: number;
  requireOk?: boolean;
  expectNoCursor?: boolean;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function readRequestCursor(request: Request): unknown {
  try {
    const payload = request.postDataJSON() as { cursor?: unknown } | null;
    return payload?.cursor;
  } catch {
    return undefined;
  }
}

/**
 * Installs response capture before a main-frame document navigation.
 * Accepts only POST requests issued by the newly committed document (including
 * same-URL reloads), excluding prior-document polls, and reads each qualified
 * JSON body inside the response handler upon arrival.
 */
function startNavigationCapture(
  page: Page,
  targetUrl: string,
  expectations: readonly NavigationCaptureSpec[]
): {
  results: Promise<{ nextCursor?: unknown }[]>;
  dispose: () => void;
} {
  const expectedHref = new URL(targetUrl).href;
  const mainFrame = page.mainFrame();
  let navRequest: Request | null = null;
  let navResponseSeen = false;
  let documentCommitted = false;
  let listenersAttached = true;
  let disposed = false;
  const targetRequests = new WeakSet<Request>();

  const slots = expectations.map((spec) => {
    let claimed = false;
    let settled = false;
    let resolveSlot!: (body: { nextCursor?: unknown }) => void;
    let rejectSlot!: (error: Error) => void;
    const promise = new Promise<{ nextCursor?: unknown }>((resolve, reject) => {
      resolveSlot = resolve;
      rejectSlot = reject;
    });
    void promise.catch(() => {});
    const timer = setTimeout(() => {
      if (settled || disposed) return;
      settled = true;
      rejectSlot(
        new Error(
          `Timed out after ${spec.timeoutMs}ms waiting for ${spec.pathname} after navigating to ${targetUrl}`
        )
      );
    }, spec.timeoutMs);
    return {
      spec,
      promise,
      get claimed() {
        return claimed;
      },
      claim() {
        claimed = true;
      },
      finish(body: { nextCursor?: unknown }) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveSlot(body);
      },
      fail(error: Error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectSlot(error);
      },
      clearTimer() {
        clearTimeout(timer);
      },
    };
  });

  const detachListeners = () => {
    if (!listenersAttached) return;
    listenersAttached = false;
    page.off('request', onRequest);
    page.off('framenavigated', onFrameNavigated);
    page.off('response', onResponse);
  };

  const onRequest = (request: Request) => {
    if (request.frame() !== mainFrame) return;
    if (request.isNavigationRequest()) {
      if (
        (!navRequest && new URL(request.url()).href === expectedHref) ||
        (navRequest && request.redirectedFrom() === navRequest)
      ) {
        navRequest = request;
      }
      return;
    }
    if (documentCommitted) {
      targetRequests.add(request);
    }
  };

  const onFrameNavigated = (frame: Frame) => {
    if (navResponseSeen && frame === mainFrame) {
      documentCommitted = true;
    }
  };

  const onResponse = (response: Response) => {
    const request = response.request();
    if (request === navRequest && !REDIRECT_STATUSES.has(response.status())) {
      navResponseSeen = true;
      return;
    }
    if (!targetRequests.has(request) || request.method() !== 'POST') return;
    const pathname = new URL(response.url()).pathname;
    const slot = slots.find((candidate) => {
      if (candidate.claimed || candidate.spec.pathname !== pathname) return false;
      if (candidate.spec.requireOk && !response.ok()) return false;
      if (candidate.spec.expectNoCursor && readRequestCursor(request) !== undefined) return false;
      return true;
    });
    if (!slot) return;
    slot.claim();
    if (slots.every((candidate) => candidate.claimed)) {
      detachListeners();
    }
    response.json().then(
      (body) => slot.finish(body as { nextCursor?: unknown }),
      (error) => slot.fail(error instanceof Error ? error : new Error(String(error)))
    );
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    detachListeners();
    for (const slot of slots) slot.clearTimer();
  };

  page.on('request', onRequest);
  page.on('framenavigated', onFrameNavigated);
  page.on('response', onResponse);

  const results = Promise.all(slots.map((slot) => slot.promise));
  void results.catch(() => {});
  return { results, dispose };
}

/**
 * Installs response capture before an in-document continuation click.
 * Matches only the main-frame POST carrying the expected cursor and reads its
 * JSON body inside the response handler upon arrival.
 */
function startContinuationCapture(
  page: Page,
  spec: { pathname: string; cursor: string; timeoutMs: number }
): {
  result: Promise<{ nextCursor?: unknown }>;
  dispose: () => void;
} {
  const mainFrame = page.mainFrame();
  let matchedRequest: Request | null = null;
  let claimed = false;
  let settled = false;
  let disposed = false;
  let resolveResult!: (body: { nextCursor?: unknown }) => void;
  let rejectResult!: (error: Error) => void;
  const result = new Promise<{ nextCursor?: unknown }>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  void result.catch(() => {});

  const detachListeners = () => {
    page.off('request', onRequest);
    page.off('response', onResponse);
  };

  const timer = setTimeout(() => {
    if (settled || disposed) return;
    settled = true;
    detachListeners();
    rejectResult(
      new Error(
        `Timed out after ${spec.timeoutMs}ms waiting for continuation ${spec.pathname} (cursor=${spec.cursor})`
      )
    );
  }, spec.timeoutMs);

  const onRequest = (request: Request) => {
    if (matchedRequest || request.frame() !== mainFrame || request.method() !== 'POST') return;
    if (new URL(request.url()).pathname !== spec.pathname) return;
    if (readRequestCursor(request) === spec.cursor) {
      matchedRequest = request;
    }
  };

  const onResponse = (response: Response) => {
    if (claimed) return;
    if (response.request() !== matchedRequest || !response.ok()) return;
    claimed = true;
    detachListeners();
    response.json().then(
      (body) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveResult(body as { nextCursor?: unknown });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectResult(error instanceof Error ? error : new Error(String(error)));
      }
    );
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    detachListeners();
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  return { result, dispose };
}

async function expectLoadMoreMatchesCursor(page: Page, name: string, cursors: unknown[]) {
  const continued = cursors.some((cursor) => typeof cursor === 'string' && cursor.length > 0);
  const button = page.getByRole('main').getByRole('button', { name, exact: true });
  if (continued) await expect(button.first()).toBeVisible();
  else await expect(button).toHaveCount(0);
}

/** Rewrites only this spec's page size. The published clients keep limit 50. */
async function installSmallPageLimit(page: Page) {
  await page.route('**/api/app/operations/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() !== 'POST' || !PAGED_OPERATIONS.has(pathname)) {
      await route.continue();
      return;
    }
    const body = request.postDataJSON() as { limit?: unknown } | null;
    if (!body || body.limit !== 50) {
      await route.continue();
      return;
    }
    await route.continue({ postData: JSON.stringify({ ...body, limit: 2 }) });
  });
}

async function seedConversationAndKnowledge(client: CoreClient) {
  const workspaceId = stack?.demo?.personalWorkspaceId;
  if (!workspaceId) throw new Error('The server stack created no Personal Workspace.');
  const { items } = await client.operations['workspace.list']({});
  const workspace = items.find((item) => item.workspace.id === workspaceId)?.workspace;
  if (!workspace) throw new Error('The fixture has no Personal Workspace.');
  const created = await Promise.all(
    ['Paging alpha', 'Paging bravo', 'Paging charlie'].map((name) =>
      client.operations['thread.create']({
        workspaceId: workspace.id,
        name,
        visibility: 'workspace',
        requestId: randomUUID(),
      })
    )
  );
  for (const [path, title] of [
    ['aa-page.md', 'Alpha note'],
    ['bb-page.md', 'Bravo note'],
    ['cc-page.md', 'Charlie note'],
  ] as const) {
    const listed = await client.operations['knowledge.notebook.list']({
      workspaceId: workspace.id,
    });
    await client.operations['knowledge.notebook.create']({
      requestId: createRequestId(),
      workspaceId: workspace.id,
      baseRevision: listed.notebookRevision,
      path,
      content: knowledgePage(workspace.id, title),
      summary: `Create ${title}`,
    });
  }
  const navigation = await client.operations['conversation.navigation']({
    workspaceId: workspace.id,
    limit: 2,
  });
  if (typeof navigation.nextCursor !== 'string' || navigation.nextCursor.length === 0) {
    throw new Error('Conversation fixture has no second page.');
  }
  const notebook = await client.operations['knowledge.notebook.list']({
    workspaceId: workspace.id,
    limit: 2,
  });
  if (typeof notebook.nextCursor !== 'string' || notebook.nextCursor.length === 0) {
    throw new Error('Knowledge fixture has no second page.');
  }
  const threadId = created[0]?.id;
  if (!threadId) throw new Error('Conversation fixture did not create a thread.');
  return { workspaceId: workspace.id, threadId };
}

async function seedNotifications(client: CoreClient, workspaceId: string) {
  const host = stack?.host;
  if (!host) throw new Error('The server stack prepared no stand-in Host.');
  host.worker = async (turn) => {
    await turn.start();
    toolResult(
      await turn.tool('openkit-work', 'work_input_request', {
        requestId: randomUUID(),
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
  const threads = await Promise.all(
    ['Notice one', 'Notice two', 'Notice three'].map((name) =>
      client.operations['thread.create']({
        workspaceId,
        name,
        visibility: 'workspace',
        requestId: randomUUID(),
      })
    )
  );
  // These Turns share a Workspace submit scope. Join each original Turn and its
  // exact delivery before starting the next, under a single fixture deadline.
  const deadline = performance.now() + 60_000;
  for (const thread of threads) {
    const turn = await client.operations['turn.start']({
      workspaceId,
      threadId: thread.id,
      agentId: 'agent_codex_host',
      modelId: STAND_IN_LOGICAL_MODEL.id,
      input: 'Raise a Worker question for the notification page.',
    });
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('Notification fixture exceeded its seed deadline.');
    await expect
      .poll(
        async () => {
          const current = await client.operations['turn.read']({
            workspaceId,
            threadId: thread.id,
            turnId: turn.id,
          });
          if (current.status !== 'completed') return current.status;
          const listed = await client.operations['notification.list']({ limit: 50 });
          return listed.items.some(
            ({ source }) =>
              source.workspaceId === workspaceId &&
              source.threadId === thread.id &&
              source.kind === 'user-input-request'
          )
            ? 'delivered'
            : 'completed without a notification';
        },
        { timeout: remaining, message: `Notification fixture did not settle ${thread.name}.` }
      )
      .toBe('delivered');
  }
  const first = await client.operations['notification.list']({ limit: 2 });
  expect(first.items).toHaveLength(2);
  expect(first.nextCursor, 'Notification fixture has no second page.').toBeTruthy();
  const second = await client.operations['notification.list']({
    limit: 2,
    cursor: first.nextCursor!,
  });
  expect(second.items).toHaveLength(1);
  expect(second.nextCursor ?? null).toBeNull();
  expect([...first.items, ...second.items].map(({ source }) => source.threadId).sort()).toEqual(
    threads.map(({ id }) => id).sort()
  );
}

function knowledgePage(workspaceId: string, title: string): string {
  return [
    '---',
    'type: KnowledgePage',
    `title: ${title}`,
    'status: stable',
    'sources: []',
    'generated: {by: human:web, at: "2026-11-06T00:00:00.000Z"}',
    'x-openkit-schema-version: openkit-scope-knowledge-schema-v2',
    `x-openkit-scope: {kind: workspace, workspaceId: ${workspaceId}}`,
    'x-openkit-required-features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
    'x-openkit-review-state: user-authored',
    'x-openkit-sensitivity: normal',
    'x-openkit-freshness: unknown',
    '---',
    title,
    '',
  ].join('\n');
}

async function proveContinuation(
  page: Page,
  input: {
    pathname: string;
    url: string;
    ready: () => Promise<void>;
    button: () => Locator;
    names: () => Promise<string[]>;
  }
) {
  // Install response capture before navigating so a fast target-document
  // response cannot finish before listeners attach, while ignoring any
  // in-flight poll from the previous document (including same-URL reloads).
  let opened!: { nextCursor?: unknown };
  const firstCapture = startNavigationCapture(page, input.url, [
    { pathname: input.pathname, expectNoCursor: true, requireOk: true, timeoutMs: 20_000 },
  ]);
  try {
    await page.goto(input.url, { waitUntil: 'commit' });
    const [, [firstBody]] = await Promise.all([input.ready(), firstCapture.results]);
    opened = firstBody;
  } finally {
    firstCapture.dispose();
  }
  expect(typeof opened.nextCursor).toBe('string');
  const cursor = opened.nextCursor as string;
  const control = input.button();
  await expect(control).toBeVisible();
  const before = await input.names();
  expect(before.length).toBeGreaterThan(0);
  expect(new Set(before).size).toBe(before.length);
  let pageTwo!: { nextCursor?: unknown };
  const secondCapture = startContinuationCapture(page, {
    pathname: input.pathname,
    cursor,
    timeoutMs: 20_000,
  });
  try {
    await control.click();
    pageTwo = await secondCapture.result;
  } finally {
    secondCapture.dispose();
  }
  expect(pageTwo.nextCursor ?? null).toBeNull();
  await expect(control).toHaveCount(0);
  const after = await input.names();
  expect(after.length).toBeGreaterThan(before.length);
  expect(new Set(after).size).toBe(after.length);
  for (const name of before) expect(after).toContain(name);
}

/** Keeps repeated sentences distinct so one clock second does not collapse two rows. */
function distinctLabels(labels: string[]): string[] {
  const seen = new Map<string, number>();
  return labels.map((label) => {
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);
    return count === 1 ? label : `${label} (${count})`;
  });
}
