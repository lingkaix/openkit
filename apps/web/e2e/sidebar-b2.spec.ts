import { createCoreClient } from '@openkit/core-client';
import { expect, type Locator, type Page, type Request, test } from '@playwright/test';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

/**
 * WEB-UX B2: the sidebar is one creation control, a top block, and one Thread list per
 * Workspace group, with a Task nested under its Goal (DESIGN.md §3.1).
 *
 * The isolated simulator cannot admit a Goal Task without a coordinator run, and
 * conversation.navigation lists only Threads with activity. So the three Threads are created on
 * the live stack and the browser's conversation.navigation response lists them: one as a Goal and
 * one as its Task through `thread.parentThreadId`, the protocol field Goal Task admission sets.
 * Opening a row reads the real Thread.
 */
test.describe.configure({ mode: 'serial' });

const GOAL = 'Spring launch plan';
const TASK = 'Draft pricing page';
const CHAT = 'Loose ideas';

let stack: IsolatedWebStack | null = null;
let workspaceId = '';
let workspaceName = '';
let goalId = '';
let taskId = '';
let threads: Awaited<
  ReturnType<ReturnType<typeof createCoreClient>['operations']['thread.create']>
>[] = [];

test.beforeAll(async () => {
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const client = createCoreClient({ baseUrl: stack.coreUrl });
  // A shared Workspace, not the Personal one the shell opens first.
  const { items } = await client.operations['workspace.list']({});
  const workspace = items.find((item) => item.workspace.kind !== 'personal')?.workspace;
  if (!workspace) throw new Error('The isolated simulator has no accessible Workspace.');
  workspaceId = workspace.id;
  workspaceName = workspace.name;
  const create = (name: string) =>
    client.operations['thread.create']({ workspaceId, name, visibility: 'workspace' });
  threads = [await create(GOAL), await create(TASK), await create(CHAT)];
  goalId = threads[0]!.id;
  taskId = threads[1]!.id;
});

test.afterEach(async ({ page }) => {
  // The refresh request can outlive the assertion that observed its start.
  await page.unrouteAll({ behavior: 'wait' });
});

test.afterAll(async () => {
  await stack?.stop();
  stack = null;
});

/**
 * Failure-only diagnostic timeline for the phone case. Events carry relative milliseconds and
 * fixed labels only: no payloads, no Workspace or Thread identifiers.
 */
interface SidebarTrace {
  record(event: string, detail: string): void;
  lines(): string[];
}

/** Serves the live navigation rows with the Goal and its Task marked; counts goal.read calls. */
async function prepare(page: Page): Promise<{
  goalReads: () => number;
  groupReads: () => number;
  trace: SidebarTrace;
}> {
  let goalReads = 0;
  let groupReads = 0;
  const startedAt = Date.now();
  const events: string[] = [];
  const trace: SidebarTrace = {
    record(event, detail) {
      events.push(`t=${Date.now() - startedAt}ms ${event} ${detail}`);
    },
    lines: () => [...events],
  };
  const sequenceByRequest = new WeakMap<Request, number>();
  let nextSequence = 0;
  /** Assigns one correlation sequence per navigation request whichever hook observes it first. */
  const sequenceFor = (request: Request): number => {
    let sequence = sequenceByRequest.get(request);
    if (sequence === undefined) {
      sequence = ++nextSequence;
      sequenceByRequest.set(request, sequence);
    }
    return sequence;
  };
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/app/operations/goal.read') goalReads += 1;
    if (pathname === '/api/app/operations/conversation.navigation') {
      const target = request.postDataJSON()?.workspaceId === workspaceId;
      trace.record(
        'request',
        `seq=${sequenceFor(request)} operation=conversation.navigation workspace=${target ? 'target' : 'other'}`
      );
      if (target) groupReads += 1;
    }
  });
  await page.route('**/api/app/operations/conversation.navigation', async (route) => {
    const sequence = sequenceFor(route.request());
    trace.record('fetch', `seq=${sequence}`);
    const response = await route.fetch();
    if (route.request().postDataJSON().workspaceId !== workspaceId) {
      await route.fulfill({ response });
      trace.record('fulfill', `seq=${sequence} branch=passthrough`);
      return;
    }
    const body = (await response.json()) as { items: { thread: { id: string } }[] };
    const ours = new Set(threads.map((thread) => thread.id));
    const items = [
      ...threads.map((thread) => ({
        thread: thread.id === taskId ? { ...thread, parentThreadId: goalId } : thread,
        activity: thread.id === goalId ? 'goal' : thread.id === taskId ? 'task' : 'chat',
        state: 'idle',
        unreadCount: 0,
        lastActivityAt: thread.updatedAt,
      })),
      ...body.items.filter((item) => !ours.has(item.thread.id)),
    ];
    await route.fulfill({ response, json: { ...body, items } });
    trace.record('fulfill', `seq=${sequence} branch=synthesized`);
  });
  return { goalReads: () => goalReads, groupReads: () => groupReads, trace };
}

function rowOf(page: Page, name: string) {
  return page.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
}

/**
 * Records expansion and goal-link visibility transitions into the trace until stopped.
 * Observation only: it adds no wait and never changes what the test asserts.
 */
function startStateSampler(
  trace: SidebarTrace,
  header: Locator,
  goalLink: Locator
): () => Promise<void> {
  let stopped = false;
  let lastExpansion: string | null | undefined;
  let lastVisible: boolean | undefined;
  const loop = (async () => {
    while (!stopped) {
      try {
        const expanded = await header.getAttribute('aria-expanded', { timeout: 500 });
        const visible = await goalLink.isVisible();
        if (expanded !== lastExpansion) {
          trace.record('expansion', `value=${expanded}`);
          lastExpansion = expanded;
        }
        if (visible !== lastVisible) {
          trace.record('goal-link-visible', `value=${visible}`);
          lastVisible = visible;
        }
      } catch {
        /* A closing drawer or navigated page only ends the evidence window. The bounded
           attribute read cannot hold the sampler past a detached header. */
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  return async () => {
    stopped = true;
    await loop.catch(() => {});
  };
}

async function boxOf(target: Locator) {
  await expect(target).toBeVisible();
  return (await target.boundingBox())!;
}

/** The wordmark leads home on the left; Search and New are beside it on the right. */
async function expectOneTopRow(nav: Locator) {
  const home = await boxOf(nav.getByRole('link', { name: 'OpenKit', exact: true }));
  const search = await boxOf(nav.getByRole('button', { name: 'Search', exact: true }));
  const create = await boxOf(nav.getByRole('button', { name: 'New', exact: true }));
  const middle = (box: typeof home) => box.y + box.height / 2;
  expect(Math.abs(middle(search) - middle(home))).toBeLessThanOrEqual(4);
  expect(Math.abs(middle(create) - middle(home))).toBeLessThanOrEqual(4);
  expect(search.x).toBeGreaterThanOrEqual(home.x + home.width);
  expect(create.x).toBeGreaterThanOrEqual(search.x + search.width);
}

test('desktop: one creation control, one Thread list, a nested Task, no goal.read', async ({
  page,
}) => {
  if (!stack) throw new Error('stack not started');
  await page.setViewportSize({ width: 1280, height: 800 });
  const { goalReads, groupReads } = await prepare(page);
  // Needs you composes conversation.navigation across member Workspaces; this shell route
  // leaves the read count to the sidebar group whose lazy loading this test proves.
  await page.goto(`${stack.webUrl}/artifacts`);
  const nav = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await expect(nav).toBeVisible();
  expect((await nav.boundingBox())?.width).toBe(240);

  // The way home, Search and New share one row, above the places (DESIGN.md §3.1).
  await expectOneTopRow(nav);
  const places = ['Needs you', 'Personal Assistant', 'Artifacts', 'Knowledge', 'Automations'];
  const top = await Promise.all(
    ['New', ...places].map((name) => boxOf(nav.getByRole('button', { name, exact: true })))
  );
  for (const [index, box] of top.slice(1).entries())
    expect(box.y).toBeGreaterThanOrEqual(top[index]!.y + top[index]!.height);

  // One creation control stays on screen. A new Workspace begins in Settings.
  await expect(nav.getByRole('button', { name: /^New\b/ })).toHaveCount(1);
  for (const name of ['New Task', 'New Goal', 'New Chat']) {
    await expect(nav.getByRole('button', { name, exact: true })).toHaveCount(0);
  }

  // No section partitioned by type: one group per Workspace with one Thread list.
  const group = nav.getByRole('region', { name: workspaceName, exact: true });
  await expect(group).toBeVisible();
  for (const name of ['Assistant', 'Chats', 'Tasks', 'Goals']) {
    await expect(nav.getByRole('heading', { name, exact: true })).toHaveCount(0);
    await expect(nav.getByRole('region', { name, exact: true })).toHaveCount(0);
  }
  // G5: a closed group reads its Threads only when it opens.
  const header = group.getByRole('button', { name: workspaceName, exact: true });
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  expect(groupReads()).toBe(0);
  await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(group.getByRole('treegrid').or(group.getByRole('tree'))).toHaveCount(1);
  expect(groupReads()).toBeGreaterThan(0);
  // G3: the nesting below comes from conversation.navigation, not goal.read.
  expect(goalReads()).toBe(0);
  await expect(group.getByRole('link', { name: CHAT, exact: true })).toBeVisible();

  // The Task sits under its Goal; the arrow keys expand and collapse it.
  const goal = group.getByRole('link', { name: GOAL, exact: true });
  await expect(rowOf(page, GOAL)).toHaveAttribute('aria-expanded', 'false');
  await expect(group.getByRole('link', { name: TASK, exact: true })).toHaveCount(0);
  await goal.click();
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/t/${goalId}$`));
  await expect(goal).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('ArrowRight');
  const task = group.getByRole('link', { name: TASK, exact: true });
  await expect(task).toBeVisible();
  await expect(rowOf(page, GOAL)).toHaveAttribute('aria-expanded', 'true');
  await expect(rowOf(page, TASK)).toHaveAttribute('aria-level', '2');
  const goalBox = await goal.boundingBox();
  const taskBox = await task.boundingBox();
  expect(taskBox!.y).toBeGreaterThan(goalBox!.y);
  expect(taskBox!.x).toBeGreaterThan(goalBox!.x);
  await page.keyboard.press('ArrowLeft');
  await expect(task).toHaveCount(0);
  await expect(rowOf(page, GOAL)).toHaveAttribute('aria-expanded', 'false');

  // Opening the Task keeps its Goal expanded.
  await page.keyboard.press('ArrowRight');
  await task.click();
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/t/${taskId}$`));
  await expect(task).toHaveAttribute('aria-current', 'page');

  // The group ⋯ menu replaces the switcher pill and the icon grid.
  await group.getByRole('button', { name: `${workspaceName} options`, exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'New Task', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: 'All', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await page.keyboard.press('Escape');

  // G3: the sidebar never polls goal.read. The Goal page read it once while it was open;
  // after a reload onto Needs you no further read comes from the sidebar.
  await page.clock.install();
  await page.goto(`${stack.webUrl}/needs-you`);
  await expect(group.getByRole('link', { name: GOAL, exact: true })).toBeVisible();
  const settled = goalReads();
  const navigation = groupReads();
  // Advance one conversation.navigation refresh and observe the read before checking Goal traffic.
  await page.clock.runFor(5_000);
  await expect.poll(groupReads).toBeGreaterThan(navigation);
  expect(goalReads()).toBe(settled);
});

test('phone: the drawer shows the same sidebar content', async ({ page }, testInfo) => {
  if (!stack) throw new Error('stack not started');
  await page.setViewportSize({ width: 360, height: 800 });
  const { trace } = await prepare(page);
  await page.goto(`${stack.webUrl}/needs-you`);
  await expect(page.getByRole('heading', { name: 'Needs you', exact: true })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('button', { name: 'More', exact: true })
    .click();
  const drawer = page.getByRole('dialog', { name: 'More' });
  for (const name of ['New', 'Search', 'Personal Assistant', 'Artifacts', 'Knowledge']) {
    await expect(drawer.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expectOneTopRow(drawer);
  const group = drawer.getByRole('region', { name: workspaceName, exact: true });
  const header = group.getByRole('button', { name: workspaceName, exact: true });
  const goalLink = group.getByRole('link', { name: GOAL, exact: true });
  trace.record('click', 'target=workspace-group');
  const stopSampling = startStateSampler(trace, header, goalLink);
  try {
    await header.click();
    await expect(group.getByRole('link', { name: GOAL, exact: true })).toBeVisible();
    await expect(
      group.getByRole('button', { name: `${workspaceName} options`, exact: true })
    ).toBeVisible();
    await group.getByRole('link', { name: CHAT, exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/t/[^/]+$`));
  } catch (error) {
    // Failure only. Retention cannot replace or complete the original failure.
    await stopSampling();
    trace.record('evidence-end', 'outcome=failure');
    try {
      await testInfo.attach('phone-sidebar-trace', {
        body: `${trace.lines().join('\n')}\n`,
        contentType: 'text/plain',
      });
    } catch {
      // The attachment is optional. The original exception continues below.
    }
    throw error;
  }
  await stopSampling();
});
