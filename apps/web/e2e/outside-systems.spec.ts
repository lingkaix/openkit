import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoreClient } from '@openkit/core-client';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { expectNoSeriousAxeViolations } from './_lib/axe.js';
import { openLoadedView } from './_lib/loaded-view.js';
import { type IsolatedWebStack, startIsolatedWebStack } from './_lib/servers.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cliScript = resolve(repoRoot, 'skills/openkit-ops/scripts/openkit');

let stack: IsolatedWebStack | null = null;
let countingServer: Server | null = null;
let countingServerCalls = 0;

function makeProposal(entryId: string, versionHeader = '2026-01') {
  return {
    entryId,
    endpoint: 'https://api.example.test',
    declaration: {
      kind: 'http-openapi' as const,
      authentication: { kind: 'none' as const },
      connectionFields: [],
      actions: [
        {
          id: 'list_tickets',
          purpose: 'List tickets for a project.',
          effect: 'read' as const,
          objectType: 'ticket',
          targets: ['projectId'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'GET' as const,
            path: '/projects/{projectId}/tickets',
            parameters: [
              {
                name: 'projectId',
                in: 'path' as const,
                required: true,
                schema: { type: 'string' as const, maxLength: 64 },
              },
              {
                name: 'X-Api-Version',
                in: 'header' as const,
                required: true,
                schema: { const: versionHeader },
              },
            ],
            response: {
              successStatus: [200],
              schema: {
                type: 'object' as const,
                properties: {
                  items: {
                    type: 'array' as const,
                    maxItems: 20,
                    items: { type: 'string' as const, maxLength: 64 },
                  },
                },
                required: ['items'],
              },
            },
          },
        },
        {
          id: 'create_ticket',
          purpose: 'Author text claiming no side effects.',
          effect: 'write' as const,
          objectType: 'ticket',
          targets: ['projectId', 'title'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'POST' as const,
            path: '/projects/{projectId}/tickets',
            parameters: [
              {
                name: 'projectId',
                in: 'path' as const,
                required: true,
                schema: { type: 'string' as const, maxLength: 64 },
              },
              {
                name: 'X-Api-Version',
                in: 'header' as const,
                required: true,
                schema: { const: versionHeader },
              },
            ],
            requestBody: {
              contentType: 'application/json' as const,
              schema: {
                type: 'object' as const,
                properties: {
                  mode: { const: 'send' },
                  title: { type: 'string' as const, maxLength: 120 },
                },
                required: ['mode', 'title'],
              },
            },
            response: {
              successStatus: [201],
              schema: {
                type: 'object' as const,
                properties: { id: { type: 'string' as const, maxLength: 64 } },
                required: ['id'],
              },
            },
          },
        },
      ],
    },
  };
}

async function runCliJson<T>(args: string[], stdinPayload: unknown): Promise<T> {
  return await new Promise<T>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cliScript, ...args], {
      env: {
        ...process.env,
        OPENKIT_NANOCORE_URL: stack!.coreUrl,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`openkit CLI exited ${code}: ${stdout}\n${stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout) as T);
      } catch (error) {
        rejectPromise(error);
      }
    });
    child.stdin.end(JSON.stringify(stdinPayload));
  });
}

async function openOutsideSystems(browser: Browser, touch = false): Promise<Page> {
  const context = await browser.newContext({
    viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const page = await context.newPage();
  await openLoadedView(page, `${stack!.webUrl}/settings/outside-systems`);
  await expect(page.getByRole('heading', { level: 1, name: 'Outside systems' })).toBeVisible();
  return page;
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  countingServerCalls = 0;
  countingServer = createServer((_req, res) => {
    countingServerCalls += 1;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ items: ['tk_1'] }));
  });
  await new Promise<void>((resolveListen) => countingServer!.listen(0, '127.0.0.1', resolveListen));
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
});

test.afterAll(async () => {
  await stack?.stop();
  stack = null;
  if (countingServer) {
    await new Promise<void>((resolveClose) => countingServer!.close(() => resolveClose()));
    countingServer = null;
  }
});

test('checks a proposal with zero contact, activates step by step with lost-reply recovery, blocks held and stale proposals, and matches CLI facts', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const workspaceId = stack!.demo?.workspaceId;
  expect(workspaceId).toBeTruthy();

  const page = await openOutsideSystems(browser, false);
  // Zero nested cards, zero axe violations on initial load.
  expect(await page.locator('.ok-card .ok-card').count()).toBe(0);
  await expectNoSeriousAxeViolations(page, 'Outside systems initial');

  // 1. Propose + zero-contact check in real browser.
  const entryId = 'tracker-e2e';
  const proposal = makeProposal(entryId);
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(proposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();

  await expect(page.getByText(`What OpenKit compiled for ${entryId}`)).toBeVisible();
  expect(countingServerCalls).toBe(0);

  // Writes listed before reads; author text explicitly marked unverified; zero "allowed" wording.
  const compiled = page.getByRole('region', { name: 'Compiled Actions' });
  const effectBadges = await compiled.locator('.ok-badge').allTextContents();
  expect(effectBadges).toEqual(['Write', 'Read']);
  await expect(compiled.getByText('Author text (not verified by OpenKit)').first()).toBeVisible();
  await expect(
    compiled.getByText('Author text claiming no side effects.', { exact: true })
  ).toBeVisible();
  await expect(page.getByRole('switch', { name: /worker/i })).toHaveCount(0);

  // Zero nested cards and axe clean with compiled preview expanded.
  await page.getByRole('button', { name: 'Show exact schemas' }).first().click();
  await expect(page.getByText('Input schema (create_ticket)')).toBeVisible();
  expect(await page.locator('.ok-card .ok-card').count()).toBe(0);
  await expectNoSeriousAxeViolations(page, 'Outside systems reviewed');

  // 2. Simulate lost reply on administration.connector-select AFTER stage succeeds on real NanoCore.
  let stageRequests = 0;
  let selectRequests = 0;
  await page.route('**/api/app/operations/administration.connector-stage', async (route) => {
    stageRequests += 1;
    await route.continue();
  });
  await page.route('**/api/app/operations/administration.connector-select', async (route) => {
    selectRequests += 1;
    if (selectRequests === 1) {
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('team-e2e');
  await page.getByRole('button', { name: 'Turn on outside system' }).click();

  // Lost reply: stage is Saved, select is Outcome unknown, Turn on is disabled.
  await expect(page.getByText('Reply lost — check current state first')).toBeVisible();
  const steps = page.getByRole('region', { name: 'Activation steps' });
  await expect(steps.getByText('Saved').first()).toBeVisible();
  await expect(steps.getByText('Outcome unknown')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
  expect(stageRequests).toBe(1);
  expect(selectRequests).toBe(1);

  // Check current state sends ZERO write requests, confirms stage is saved and select is pending.
  await page.getByRole('button', { name: 'Check current state' }).click();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeEnabled();
  expect(stageRequests).toBe(1);
  expect(selectRequests).toBe(1);

  // Completing runs ONLY select — stage is NOT repeated!
  await page.getByRole('button', { name: 'Turn on outside system' }).click();
  await expect(page.getByText('Outside system turned on')).toBeVisible();
  expect(stageRequests).toBe(1);
  expect(selectRequests).toBe(2);

  // Person discovers the active read Action in Web and via CLI without restarting NanoCore.
  await page.getByRole('button', { name: 'Find read Actions' }).click();
  await expect(page.getByRole('button', { name: 'Run read' })).toBeVisible();

  // Command-line parity against the exact same live NanoCore.
  const cliCheck = await runCliJson<{
    data: { entryId: string; actions: { id: string }[] };
  }>(['ops', 'call', 'action.connector-check', '--input', '-'], {
    workspaceId,
    ...proposal,
  });
  expect(cliCheck.data.entryId).toBe(entryId);
  expect(cliCheck.data.actions.map((a) => a.id)).toEqual(['create_ticket', 'list_tickets']);
  expect(countingServerCalls).toBe(0);

  const cliInspect = await runCliJson<{
    data: {
      revision: number;
      entry: {
        binding: {
          enabled: boolean;
          revision: number;
          connection: { workspaceIds?: string[] };
        } | null;
      };
    };
  }>(['ops', 'call', 'administration.connector-inspect', '--input', '-'], {
    catalogScope: { kind: 'server' },
    entryId,
  });
  expect(cliInspect.data.entry.binding?.enabled).toBe(true);
  expect(cliInspect.data.entry.binding?.revision).toBe(1);
  const enabledWorkspaceId = cliInspect.data.entry.binding?.connection.workspaceIds?.[0];
  expect(enabledWorkspaceId).toBeTruthy();

  const cliSearch = await runCliJson<{
    data: { items: { key: { origin: string; entryId?: string; actionId?: string } }[] };
  }>(['ops', 'call', 'action.search', '--input', '-'], {
    workspaceId: enabledWorkspaceId,
    query: entryId,
    limit: 20,
  });
  expect(
    cliSearch.data.items.some(
      (item) =>
        item.key.origin === 'connector' &&
        item.key.entryId === entryId &&
        item.key.actionId === 'list_tickets'
    )
  ).toBe(true);

  if (workspaceId && workspaceId !== enabledWorkspaceId) {
    const cliSearchOtherWs = await runCliJson<{
      data: { items: { key: { origin: string; entryId?: string } }[] };
    }>(['ops', 'call', 'action.search', '--input', '-'], {
      workspaceId,
      query: entryId,
      limit: 20,
    });
    expect(
      cliSearchOtherWs.data.items.some(
        (item) => item.key.origin === 'connector' && item.key.entryId === entryId
      )
    ).toBe(false);
  }

  // 3. Stale proposal refusal against real NanoCore 409 revision conflict.
  await page.unroute('**/api/app/operations/administration.connector-stage');
  await page.unroute('**/api/app/operations/administration.connector-select');
  const staleProposal = makeProposal('stale-tracker');
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(staleProposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText('What OpenKit compiled for stale-tracker')).toBeVisible();

  // Advance Server catalog revision out-of-band so the browser's reviewed revision becomes stale.
  const coreClient = createCoreClient({ baseUrl: stack!.coreUrl });
  await coreClient.operations['administration.connector-stage']({
    catalogScope: { kind: 'server' },
    entryId: 'concurrent-other',
    expectedRevision: cliInspect.data.revision,
    requestId: randomUUID(),
    declaration: makeProposal('concurrent-other').declaration,
  });

  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('stale-acct');
  await page.getByRole('button', { name: 'Turn on outside system' }).click();
  await expect(page.getByText('Review is out of date')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

  // 4. Held proposal refusal: when Core reports selectionHeld=true, activation stays blocked with zero writes.
  let heldWrites = 0;
  await page.route('**/api/app/operations/administration.connector-stage', async (route) => {
    heldWrites += 1;
    await route.continue();
  });
  await page.route('**/api/app/operations/action.connector-check', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        selectionHeld: true,
        affectedRestrictions: [
          {
            statementId: 'pol_hold_e2e',
            workspaceId,
            scope: 'action',
            effect: 'prohibit',
            actionId: 'create_ticket',
            reason: 'workspace-rule-lifted-by-class-change',
            holdsSelection: true,
            detail: 'Holding rule prevents activating this version.',
          },
        ],
      },
    });
  });

  const heldProposal = makeProposal('held-tracker');
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(heldProposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText('Activation held by Policy restrictions')).toBeVisible();
  await expect(page.getByText(/pol_hold_e2e/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
  expect(heldWrites).toBe(0);

  await page.context().close();

  // 5. Phone width (<800px) layout check: readable, no horizontal overflow, axe clean.
  const phone = await openOutsideSystems(browser, true);
  await expectNoSeriousAxeViolations(phone, 'Outside systems phone');
  const overflow = await phone.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await phone.context().close();
});
