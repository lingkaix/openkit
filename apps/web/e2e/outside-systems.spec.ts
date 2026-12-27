import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCoreClient } from '@openkit/core-client';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { releaseHostPorts, reserveHostPort } from '../../nanocore/src/test-support/host-port.js';
import { expectNoSeriousAxeViolations } from './_lib/axe.js';
import { openLoadedView } from './_lib/loaded-view.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const nanoCoreDist = resolve(repoRoot, 'apps/nanocore/dist');
const cliScript = resolve(repoRoot, 'skills/openkit-ops/scripts/openkit');

interface RecordedExternalCall {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly apiVersion: string | null;
  readonly tenant: string | null;
}

interface InProcessStack {
  readonly coreUrl: string;
  readonly webUrl: string;
  readonly primaryWorkspaceId: string;
  readonly otherWorkspaceId: string;
  readonly stop: () => Promise<void>;
}

let stack: InProcessStack | null = null;
const recordedCalls: RecordedExternalCall[] = [];

function distUrl(relPath: string): string {
  return pathToFileURL(resolve(nanoCoreDist, relPath)).href;
}

function makeSecretProposal(entryId: string, versionHeader = '2026-01') {
  return {
    entryId,
    endpoint: 'https://api.example.test',
    declaration: {
      kind: 'http-openapi' as const,
      authentication: {
        kind: 'header' as const,
        headerName: 'Authorization',
        scheme: 'bearer' as const,
      },
      connectionFields: [
        {
          name: 'tenant',
          required: true,
          maxLength: 64,
          description: 'Vendor tenant identifier.',
        },
      ],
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
              {
                name: 'X-Tenant',
                in: 'header' as const,
                required: true,
                schema: { connectionField: 'tenant' },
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
              {
                name: 'X-Tenant',
                in: 'header' as const,
                required: true,
                schema: { connectionField: 'tenant' },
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

function makeNoSecretProposal(entryId: string, versionHeader = '2026-01') {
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
      ],
    },
  };
}

async function waitForUrl(url: string, child?: ChildProcess, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Process exited early with code ${child.exitCode} while waiting for ${url}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Wait for listener.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function startInProcessCoreAndWeb(): Promise<InProcessStack> {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'openkit-outside-e2e-'));
  const dataRoot = join(fixtureRoot, 'data-root');
  await chmod(fixtureRoot, 0o700);

  const [corePort, webPort] = await Promise.all([reserveHostPort(), reserveHostPort()]);
  const coreUrl = `http://127.0.0.1:${corePort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;

  const [
    { createApp },
    { ensureLocalUserOffMain },
    { prepareListeners },
    { loadBootPolicyKernel },
    { computeBootReadinessSnapshot, computeCurrentReadiness, createBootId },
    { composeCore },
    { createRuntimeConfigManager, loadRuntimeConfig },
    { readBootReleaseIdentity },
    { FileStorageAdmission },
    { recordBootPolicySelfCheckDecisions },
    { prepareDatabases },
    { shutdownCoreStorageClient },
    { admitDataRootForBoot },
    { DEFAULT_FILE_RESERVE_BYTES },
    { shutdownFileWorker },
    { ensureConfigTemplateSurface, ensureLayout, ensureUserLayout, readDataRootLayoutMarker },
    { createVaultUnlockState },
  ] = await Promise.all([
    import(distUrl('app.js')),
    import(distUrl('auth/identity-storage.js')),
    import(distUrl('bootstrap/listeners.js')),
    import(distUrl('bootstrap/policy.js')),
    import(distUrl('bootstrap/readiness.js')),
    import(distUrl('composition/compose.js')),
    import(distUrl('config/runtime-config.js')),
    import(distUrl('diagnostics/release-identity.js')),
    import(distUrl('files/file-admission.js')),
    import(distUrl('policy/permission-decisions.js')),
    import(distUrl('storage/boot-preparation.js')),
    import(distUrl('storage/core-write-entry.js')),
    import(distUrl('storage/db.js')),
    import(distUrl('storage/file-reserve.js')),
    import(distUrl('storage/file-worker-client.js')),
    import(distUrl('storage/fs-layout.js')),
    import(distUrl('vault/vault-unlock-state.js')),
  ]);

  const bootId = createBootId();
  const stopping = new AbortController();
  const freshInitialization = await admitDataRootForBoot(dataRoot);
  const bootReleaseIdentity = readBootReleaseIdentity();
  ensureConfigTemplateSurface(dataRoot, { releaseWorkerImage: bootReleaseIdentity.workerImage });
  const initialSnapshot = loadRuntimeConfig(dataRoot, {
    quarantineMalformedWorkspaceConfig: true,
    version: 1,
  });
  ensureLayout(dataRoot, { releaseWorkerImage: bootReleaseIdentity.workerImage });
  const listeners = await prepareListeners(
    { ...process.env, HOST: '127.0.0.1', PORT: String(corePort) },
    'local',
    initialSnapshot.openKitConfig
  );
  const vault = createVaultUnlockState({ dataRoot });
  const runtimeConfig = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot,
    checkListenerTlsChange: listeners.checkTlsChange,
    verifyVaultKeyFile: (path: string) => vault.verifyKeyFile(path),
  });
  await prepareDatabases(dataRoot, {
    freshInitialization,
    releaseWorkerImage: bootReleaseIdentity.workerImage,
  });
  const layout = readDataRootLayoutMarker(dataRoot);
  await recordBootPolicySelfCheckDecisions({
    bootId,
    coreDb: { dataRoot },
    kernel: loadBootPolicyKernel(),
  });
  await vault.unlock({ masterKey: randomBytes(32) });
  const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization });
  ensureUserLayout(dataRoot, localUserId);

  const bootReadiness = computeBootReadinessSnapshot({ bootId });
  const facts: Record<string, unknown> = {};
  const composition = composeCore(
    {
      dataRoot,
      deploymentId: layout.deploymentId,
      mode: 'local',
      bootId,
      releaseIdentity: bootReleaseIdentity.build,
      releaseWorkerImage: bootReleaseIdentity.workerImage,
      runtimeConfig,
      vault,
      fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
      readiness: () =>
        computeCurrentReadiness({
          snapshot: bootReadiness,
          vaultHealth: vault.backend().health().state,
          llmGatewayAvailable: false,
          dataRoot,
          nanoHostListenerCertificateNotAfter: null,
        }),
      listenerPosture: () => listeners.snapshot(),
      shutdown: stopping.signal,
      // Existing injected boundary: replaces outbound vendor HTTPS calls without opening the address rule.
      connectorExchange: async (request: Request) => {
        recordedCalls.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.get('authorization'),
          apiVersion: request.headers.get('x-api-version'),
          tenant: request.headers.get('x-tenant'),
        });
        return Response.json({ items: ['tk_101', 'tk_202'] }, { status: 200 });
      },
    },
    facts
  );
  for (const mod of composition.modules) {
    await mod.recover?.();
  }
  await composition.services.admission.readers.personalWorkspace?.(localUserId);
  const app = createApp({ composition, localUserId });
  await listeners.open(app);
  for (const mod of composition.modules) {
    await mod.start?.();
  }
  await waitForUrl(`${coreUrl}/api/health`);

  // Ensure two distinct Workspaces exist so scoping is proven live.
  const coreClient = createCoreClient({ baseUrl: coreUrl });
  const listed = await coreClient.operations['workspace.list']({});
  const primaryWorkspaceId = listed.items[0]!.workspace.id;
  const createdOther = await coreClient.operations['workspace.create']({
    name: 'Separate Team',
    requestId: randomUUID(),
  });
  const otherWorkspaceId = createdOther.id;

  const vite = spawn(
    'pnpm',
    [
      '--filter',
      '@openkit/web',
      'dev',
      '--host',
      '127.0.0.1',
      '--port',
      String(webPort),
      '--strictPort',
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        OPENKIT_WEB_E2E: '1',
        VITE_CACHE_DIR: join(fixtureRoot, 'vite-cache'),
        VITE_CORE_BASE_URL: coreUrl,
        VITE_CORE_URL: coreUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  await waitForUrl(webUrl, vite);
  await waitForUrl(`${webUrl}/src/main.tsx`, vite);

  return {
    coreUrl,
    webUrl,
    primaryWorkspaceId,
    otherWorkspaceId,
    stop: async () => {
      if (vite.exitCode === null) {
        vite.kill('SIGTERM');
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(() => {
            if (vite.exitCode === null) vite.kill('SIGKILL');
            resolveExit();
          }, 5_000);
          vite.once('exit', () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      }
      stopping.abort();
      listeners.disconnect();
      await listeners.closeApp().catch(() => {});
      for (const mod of [...composition.modules].reverse()) {
        await mod.stop?.().catch(() => {});
      }
      vault.lock();
      await shutdownFileWorker().catch(() => {});
      await shutdownCoreStorageClient(dataRoot).catch(() => {});
      releaseHostPorts([corePort, webPort]);
      await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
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
  recordedCalls.length = 0;
  stack = await startInProcessCoreAndWeb();
});

test.afterAll(async () => {
  await stack?.stop();
  stack = null;
});

test('checks with zero contact, turns on with Vault secret and lost-reply recovery, runs live person reads in Web and CLI, and blocks stale revision', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const page = await openOutsideSystems(browser, false);

  // Zero nested cards and zero axe violations on initial load.
  expect(await page.locator('.ok-card .ok-card').count()).toBe(0);
  await expectNoSeriousAxeViolations(page, 'Outside systems initial');

  // 1. Propose + zero-contact check in real browser (secret-bearing HTTPS connector).
  const entryId = 'tracker-e2e';
  const proposal = makeSecretProposal(entryId);
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(proposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();

  await expect(page.getByText(`What OpenKit compiled for ${entryId}`)).toBeVisible();
  expect(recordedCalls).toHaveLength(0);

  // Writes listed before reads; author text explicitly marked unverified; zero Worker switch.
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

  // 2. Real step-by-step activation with Server Vault secret + M2 connectorTarget grant,
  //    plus lost reply on step 4 (select) recovered without repeating steps 1-3.
  let stageRequests = 0;
  let secretRequests = 0;
  let grantRequests = 0;
  let selectRequests = 0;
  await page.route('**/api/app/operations/administration.connector-stage', async (route) => {
    stageRequests += 1;
    await route.continue();
  });
  await page.route('**/api/app/operations/vault.server-mcp-secret-create', async (route) => {
    secretRequests += 1;
    await route.continue();
  });
  await page.route('**/api/app/operations/vault.server-mcp-grant-create', async (route) => {
    grantRequests += 1;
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

  const canarySecret = ['tok', 'e2e', 'vault', randomUUID().slice(0, 8)].join('_');
  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('team-e2e');
  await page.getByLabel('Connection field: tenant (required)', { exact: true }).fill('north');
  await page.getByLabel('Secret value', { exact: true }).fill(canarySecret);
  await page.getByRole('button', { name: 'Turn on outside system' }).click();

  // Lost reply on select: steps 1-3 Saved, step 4 Outcome unknown, Turn on disabled, secret cleared.
  await expect(page.getByText('Reply lost — check current state first')).toBeVisible();
  const steps = page.getByRole('region', { name: 'Activation steps' });
  await expect(steps.getByText('Saved', { exact: true })).toHaveCount(3);
  await expect(steps.getByText('Outcome unknown')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
  expect(await page.getByLabel('Secret value', { exact: true }).inputValue()).toBe('');
  expect(await page.locator('body').textContent()).not.toContain(canarySecret);
  expect(stageRequests).toBe(1);
  expect(secretRequests).toBe(1);
  expect(grantRequests).toBe(1);
  expect(selectRequests).toBe(1);
  expect(recordedCalls).toHaveLength(0);

  // Check current state sends ZERO write requests and confirms step 4 is not active yet.
  await page.getByRole('button', { name: 'Check current state' }).click();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeEnabled();
  expect(stageRequests).toBe(1);
  expect(secretRequests).toBe(1);
  expect(grantRequests).toBe(1);
  expect(selectRequests).toBe(1);

  // Finishing runs ONLY step 4 (select) — steps 1-3 are NOT repeated!
  await page.getByRole('button', { name: 'Turn on outside system' }).click();
  await expect(page.getByText('Outside system turned on')).toBeVisible();
  expect(stageRequests).toBe(1);
  expect(secretRequests).toBe(1);
  expect(grantRequests).toBe(1);
  expect(selectRequests).toBe(2);
  expect(recordedCalls).toHaveLength(0);

  // 3. Real person read in Web: hits injected connectorExchange with real Vault secret!
  await page.getByRole('button', { name: 'Find read Actions' }).click();
  await expect(page.getByRole('button', { name: 'Run read' })).toBeVisible();
  await page
    .getByLabel('Read arguments (JSON)', { exact: true })
    .fill(JSON.stringify({ projectId: 'proj-1' }));
  await page.getByRole('button', { name: 'Run read' }).click();
  await expect(page.getByText(/tk_101/)).toBeVisible();
  await expect(page.getByText(/tk_202/)).toBeVisible();
  await expect(
    page.getByText(/Outside data — treat text from an outside system as untrusted/)
  ).toBeVisible();

  expect(recordedCalls).toHaveLength(1);
  expect(recordedCalls[0]).toEqual({
    method: 'GET',
    url: 'https://api.example.test/projects/proj-1/tickets',
    authorization: `Bearer ${canarySecret}`,
    apiVersion: '2026-01',
    tenant: 'north',
  });

  // 4. Command-line parity against the exact same live in-process Core.
  const cliCheck = await runCliJson<{
    data: { entryId: string; actions: { id: string }[] };
  }>(['ops', 'call', 'action.connector-check', '--input', '-'], {
    workspaceId: stack!.primaryWorkspaceId,
    ...proposal,
  });
  expect(cliCheck.data.entryId).toBe(entryId);
  expect(cliCheck.data.actions.map((a) => a.id)).toEqual(['create_ticket', 'list_tickets']);
  expect(recordedCalls).toHaveLength(1);

  const cliInspect = await runCliJson<{
    data: {
      revision: number;
      entry: {
        currentDigest: string;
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
  expect(enabledWorkspaceId).toBe(stack!.primaryWorkspaceId);

  const cliSearch = await runCliJson<{
    data: {
      items: {
        key: { origin: string; scope?: { kind: string }; entryId?: string; actionId?: string };
        version: string;
        bindingRevision: number;
      }[];
    };
  }>(['ops', 'call', 'action.search', '--input', '-'], {
    workspaceId: enabledWorkspaceId,
    query: entryId,
    limit: 20,
  });
  const listTicketsPin = cliSearch.data.items.find(
    (item) =>
      item.key.origin === 'connector' &&
      item.key.entryId === entryId &&
      item.key.actionId === 'list_tickets'
  );
  expect(listTicketsPin).toBeTruthy();

  // Separate Workspace without the connector sees zero matching Actions.
  const cliSearchOther = await runCliJson<{
    data: { items: { key: { origin: string; entryId?: string } }[] };
  }>(['ops', 'call', 'action.search', '--input', '-'], {
    workspaceId: stack!.otherWorkspaceId,
    query: entryId,
    limit: 20,
  });
  expect(
    cliSearchOther.data.items.some(
      (item) => item.key.origin === 'connector' && item.key.entryId === entryId
    )
  ).toBe(false);

  // CLI runs the exact same live person read through the real Vault grant.
  const cliRead = await runCliJson<{
    data: { result: { items: string[] }; externallyInfluenced?: boolean };
  }>(['ops', 'call', 'action.read', '--input', '-'], {
    workspaceId: enabledWorkspaceId,
    key: listTicketsPin!.key,
    version: listTicketsPin!.version,
    bindingRevision: listTicketsPin!.bindingRevision,
    arguments: { projectId: 'proj-cli' },
  });
  expect(cliRead.data.result).toEqual({ items: ['tk_101', 'tk_202'] });
  expect(recordedCalls).toHaveLength(2);
  expect(recordedCalls[1]).toEqual({
    method: 'GET',
    url: 'https://api.example.test/projects/proj-cli/tickets',
    authorization: `Bearer ${canarySecret}`,
    apiVersion: '2026-01',
    tenant: 'north',
  });

  // 5. Real Core HTTP 409 stale revision refusal (no page-only route mock).
  await page.unroute('**/api/app/operations/administration.connector-stage');
  await page.unroute('**/api/app/operations/vault.server-mcp-secret-create');
  await page.unroute('**/api/app/operations/vault.server-mcp-grant-create');
  await page.unroute('**/api/app/operations/administration.connector-select');
  const staleProposal = makeNoSecretProposal('stale-tracker');
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(staleProposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText('What OpenKit compiled for stale-tracker')).toBeVisible();

  const coreClient = createCoreClient({ baseUrl: stack!.coreUrl });
  await coreClient.operations['administration.connector-stage']({
    catalogScope: { kind: 'server' },
    entryId: 'concurrent-other',
    expectedRevision: cliInspect.data.revision,
    requestId: randomUUID(),
    declaration: makeNoSecretProposal('concurrent-other').declaration,
  });

  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('stale-acct');
  await page.getByRole('button', { name: 'Turn on outside system' }).click();
  await expect(page.getByText('Review is out of date')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
  expect(recordedCalls).toHaveLength(2);

  await page.context().close();

  // 6. Phone 390px: zero horizontal overflow and axe clean.
  const phonePage = await openOutsideSystems(browser, true);
  const overflow = await phonePage.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await expectNoSeriousAxeViolations(phonePage, 'Outside systems phone');
  await phonePage.context().close();
});
