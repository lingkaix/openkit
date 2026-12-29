import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { type APIRequestContext, type Browser, expect, type Page, test } from '@playwright/test';
import { releaseHostPorts, reserveHostPort } from '../../nanocore/src/test-support/host-port.js';
import { expectNoSeriousAxeViolations } from './_lib/axe.js';
import { openLoadedView } from './_lib/loaded-view.js';
import { startIsolatedWebDevServer } from './_lib/servers.js';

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
  readonly client: ReturnType<typeof createCoreClient>;
  readonly coreUrl: string;
  readonly webUrl: string;
  readonly primaryWorkspaceId: string;
  readonly otherWorkspaceId: string;
  readonly localUserId: string;
  readonly installActionProhibitionAndRestartCore: (input: {
    readonly statementId: string;
    readonly workspaceId: string;
    readonly entryId: string;
    readonly actionId: string;
  }) => Promise<void>;
  readonly stop: () => Promise<void>;
}

let stack: InProcessStack | null = null;
const recordedCalls: RecordedExternalCall[] = [];
const recordedWriteBodies: string[] = [];

function distUrl(relPath: string): string {
  return pathToFileURL(resolve(nanoCoreDist, relPath)).href;
}

function makeSecretProposal(
  entryId: string,
  versionHeader = '2026-01',
  readActionId = 'list_tickets'
) {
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
          id: readActionId,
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

function makeNoSecretProposal(
  entryId: string,
  versionHeader = '2026-01',
  readActionId = 'list_tickets'
) {
  return {
    entryId,
    endpoint: 'https://api.example.test',
    declaration: {
      kind: 'http-openapi' as const,
      authentication: { kind: 'none' as const },
      connectionFields: [],
      actions: [
        {
          id: readActionId,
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

async function waitForUrl(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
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

interface Administrator {
  email: string;
  password: string;
}

async function startInProcessCoreAndWeb(owner?: Administrator): Promise<InProcessStack> {
  const mode = owner ? 'server' : 'local';
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'openkit-outside-e2e-'));
  const dataRoot = join(fixtureRoot, 'data-root');
  await chmod(fixtureRoot, 0o700);
  const masterKey = randomBytes(32);

  const [corePort, webPort] = await Promise.all([reserveHostPort(), reserveHostPort()]);
  const coreUrl = `http://127.0.0.1:${corePort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;

  const [
    { createApp },
    { ensureLocalUserOffMain },
    { createBetterAuth },
    { ensureServerBootstrapTokenForStartup },
    { prepareListeners },
    { loadBootPolicyKernel },
    { computeBootReadinessSnapshot, computeCurrentReadiness, createBootId },
    { composeCore },
    { createRuntimeConfigManager, loadStartupBootAndConfig },
    { readBootReleaseIdentity },
    { FileStorageAdmission },
    { recordBootPolicySelfCheckDecisions },
    { prepareDatabases },
    { hydrateRuntimeConfigFromS2Storage },
    { shutdownCoreStorageClient },
    { admitDataRootForBoot },
    { DEFAULT_FILE_RESERVE_BYTES },
    { shutdownFileWorker },
    { ensureLayout, ensureUserLayout, readDataRootLayoutMarker },
    { createVaultUnlockState },
  ] = await Promise.all([
    import(distUrl('app.js')),
    import(distUrl('auth/identity-storage.js')),
    import(distUrl('auth/better-auth.js')),
    import(distUrl('auth/bootstrap-ensure.js')),
    import(distUrl('bootstrap/listeners.js')),
    import(distUrl('bootstrap/policy.js')),
    import(distUrl('bootstrap/readiness.js')),
    import(distUrl('composition/compose.js')),
    import(distUrl('config/runtime-config.js')),
    import(distUrl('diagnostics/release-identity.js')),
    import(distUrl('files/file-admission.js')),
    import(distUrl('policy/permission-decisions.js')),
    import(distUrl('storage/boot-preparation.js')),
    import(distUrl('config/config-operation-implementations.js')),
    import(distUrl('storage/core-write-entry.js')),
    import(distUrl('storage/db.js')),
    import(distUrl('storage/file-reserve.js')),
    import(distUrl('storage/file-worker-client.js')),
    import(distUrl('storage/fs-layout.js')),
    import(distUrl('vault/vault-unlock-state.js')),
  ]);

  let coreClient = createCoreClient({ baseUrl: coreUrl });
  const ownerUserId = allocateEntityId('usr');
  interface LiveCoreHandle {
    readonly localUserId: string;
    readonly stopCore: () => Promise<void>;
  }

  async function bootInProcessCore(): Promise<LiveCoreHandle> {
    const bootId = createBootId();
    const stopping = new AbortController();
    const freshInitialization = await admitDataRootForBoot(dataRoot);
    const bootReleaseIdentity = readBootReleaseIdentity();
    ensureLayout(dataRoot, { releaseWorkerImage: bootReleaseIdentity.workerImage });
    if (owner) {
      await writeFile(
        join(dataRoot, 'config', 'boot.jsonc'),
        JSON.stringify({
          schemaVersion: 1,
          mode,
          server: {
            bind: { host: '127.0.0.1', port: corePort },
          },
        })
      );
    }
    await prepareDatabases(dataRoot, {
      freshInitialization,
      releaseWorkerImage: bootReleaseIdentity.workerImage,
    });
    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: {
        OPENKIT_CORE_MODE: mode,
        ...(owner ? { BETTER_AUTH_SECRET: '0'.repeat(32) } : {}),
      },
    });
    const initialSnapshot = startup.initialSnapshot;
    if (freshInitialization) {
      ensureLayout(dataRoot, { releaseWorkerImage: bootReleaseIdentity.workerImage });
    }
    const listeners = await prepareListeners(
      { ...process.env, HOST: '127.0.0.1', PORT: String(corePort) },
      mode,
      initialSnapshot.openKitConfig
    );
    const vault = createVaultUnlockState({ dataRoot });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
      checkListenerTlsChange: listeners.checkTlsChange,
      verifyVaultKeyFile: (path: string) => vault.verifyKeyFile(path),
    });
    await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    const layout = readDataRootLayoutMarker(dataRoot);
    await recordBootPolicySelfCheckDecisions({
      bootId,
      coreDb: { dataRoot },
      kernel: loadBootPolicyKernel(),
    });
    await vault.unlock({ masterKey });
    const localUserId = owner
      ? undefined
      : await ensureLocalUserOffMain(dataRoot, { freshInitialization });
    if (localUserId) ensureUserLayout(dataRoot, localUserId);

    const bootReadiness = computeBootReadinessSnapshot({ bootId });
    const facts: Record<string, unknown> = {};
    const composition = composeCore(
      {
        dataRoot,
        deploymentId: layout.deploymentId,
        mode,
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
          if (request.method === 'POST') {
            recordedWriteBodies.push(await request.text());
            if (request.url.endsWith('/dispatch/accepted')) {
              return new Response(null, { status: 202 });
            }
            if (request.url.endsWith('/dispatch/finished')) {
              return new Response(null, { status: 204 });
            }
            return Response.json({ id: 'tk_created_1' }, { status: 201 });
          }
          return Response.json({ items: ['tk_101', 'tk_202'] }, { status: 200 });
        },
      },
      facts
    );
    for (const mod of composition.modules) {
      await mod.recover?.();
    }
    const preparePersonalWorkspace = async (id: string) => {
      await composition.services.admission.readers.personalWorkspace?.(id);
    };
    if (localUserId) await preparePersonalWorkspace(localUserId);
    const bootstrap = owner && (await ensureServerBootstrapTokenForStartup({ dataRoot }));
    const betterAuth =
      owner &&
      createBetterAuth(
        { dataRoot },
        {
          mode,
          openKitConfig: initialSnapshot.openKitConfig,
          env: { BETTER_AUTH_SECRET: randomBytes(32).toString('hex') },
          onActiveUserSession: preparePersonalWorkspace,
        }
      );
    const app = createApp({ composition, localUserId, betterAuth });
    await listeners.open(app);
    for (const mod of composition.modules) {
      await mod.start?.();
    }
    await waitForUrl(`${coreUrl}/api/health`);

    if (owner && bootstrap) {
      const issued = await coreClient.operations['bootstrap.consume']({
        ...owner,
        ownerUserId,
        displayName: 'Review owner',
        token: bootstrap.token,
        tokenExpiresAt: new Date(Date.now() + 3600000).toISOString(),
      });
      coreClient = createCoreClient({
        baseUrl: coreUrl,
        headers: { authorization: `Bearer ${issued.token}` },
      });
      await preparePersonalWorkspace(ownerUserId);
      const runtimeKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'server.runtime' as const,
        instanceId: 'default',
      };
      const runtimeHead = await coreClient.operations['config.read']({ key: runtimeKey });
      await coreClient.operations['config.apply']({
        key: runtimeKey,
        expectedRevisionId: runtimeHead.currentRevisionId,
        targetGeneration: runtimeHead.targetGeneration,
        text: JSON.stringify({
          schemaVersion: 1,
          auth: { signup: { enabled: true } },
          server: {
            cors: { origins: [webUrl] },
            publicBaseUrl: coreUrl,
          },
        }),
        remove: false,
        reason: 'Enable signup and the Web origin for outside systems.',
        requestId: randomUUID(),
      });
    }
    return {
      localUserId: localUserId ?? ownerUserId,
      stopCore: async () => {
        stopping.abort();
        listeners.disconnect();
        await listeners.closeApp().catch(() => {});
        for (const mod of [...composition.modules].reverse()) {
          await mod.stop?.().catch(() => {});
        }
        vault.lock();
        await shutdownFileWorker().catch(() => {});
        await shutdownCoreStorageClient(dataRoot).catch(() => {});
      },
    };
  }

  let liveCore = await bootInProcessCore();
  const localUserId = liveCore.localUserId;

  let primaryWorkspaceId: string;
  let otherWorkspaceId: string;
  let web: Awaited<ReturnType<typeof startIsolatedWebDevServer>>;
  try {
    // Ensure two distinct Workspaces exist so scoping is proven live.
    const listed = await coreClient.operations['workspace.list']({});
    primaryWorkspaceId = listed.items[0]!.workspace.id;
    const createdOther = await coreClient.operations['workspace.create']({
      name: 'Separate Team',
      requestId: randomUUID(),
    });
    otherWorkspaceId = createdOther.id;
    web = await startIsolatedWebDevServer({
      coreUrl,
      fixtureRoot,
      webPorts: [webPort],
    });
  } catch (error) {
    await liveCore.stopCore();
    releaseHostPorts();
    await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  return {
    coreUrl,
    client: coreClient,
    webUrl,
    primaryWorkspaceId,
    otherWorkspaceId,
    localUserId,
    installActionProhibitionAndRestartCore: async ({
      statementId,
      workspaceId,
      entryId,
      actionId,
    }) => {
      await liveCore.stopCore();
      const person = { kind: 'human' as const, id: localUserId };
      const anchor = {
        kind: 'workspace' as const,
        owner: { kind: 'workspace' as const, workspaceId },
        id: workspaceId,
      };
      const document = {
        schemaVersion: 1 as const,
        statements: [
          {
            id: statementId,
            kind: 'permission' as const,
            grant: { kind: 'ordinary' as const },
            state: 'active' as const,
            effect: 'prohibit' as const,
            author: person,
            authority: { kind: 'human' as const, userId: localUserId },
            authoredAt: '2026-12-27T14:00:00.000Z',
            scope: {
              subjects: [person],
              actions: ['action.read', 'action.execute'],
              resources: [
                {
                  kind: 'action',
                  workspaceId,
                  sourceId: entryId,
                  sourceKind: 'connector',
                  sourceScope: 'server',
                  memberName: actionId,
                },
              ],
            },
            lifetime: { anchor },
          },
        ],
      };
      const [
        { preparePolicyConfiguration },
        { readActiveServerPolicyOffMain },
        { createConfigurationRevisionRegistry, createConfigurationRevisionService },
        { policyRevisionKind },
        { resolveSessionDeploymentAdminTokenIdOffMain },
      ] = await Promise.all([
        import(distUrl('policy/configuration.js')),
        import(distUrl('policy/policy-storage.js')),
        import(distUrl('config/index.js')),
        import(distUrl('policy/policy-revision-kind.js')),
        import(distUrl('auth/identity-storage.js')),
      ]);
      const active = await readActiveServerPolicyOffMain(dataRoot, {
        kind: 'core',
      });
      const actor = {
        kind: 'session' as const,
        userId: localUserId,
        isDeploymentAdministrator: true,
      };
      const prepared = await preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: active.headRevisionId,
          changes: {
            proposed: document,
            rationale: 'Restrict the listed Action for the outside systems hold.',
          },
        },
        actor,
        mode: 'server',
        coreDb: { dataRoot },
      });
      const revisions = createConfigurationRevisionService(
        createConfigurationRevisionRegistry([policyRevisionKind])
      );
      const tokenId = await resolveSessionDeploymentAdminTokenIdOffMain(dataRoot, localUserId);
      if (!tokenId) throw new Error('Policy setup requires a current administrator credential.');
      const edit = {
        expectedHeadRevisionId: active.headRevisionId,
        proposed: prepared.policyProposal.proposed,
        rationale: prepared.policyProposal.rationale,
        proposer: prepared.policyProposal.proposer,
        serverMode: true,
      };
      const preview = await revisions.preview(dataRoot, 'policy', { kind: 'server' }, edit, {
        kind: 'core',
      });
      await revisions.publish(
        dataRoot,
        'policy',
        { kind: 'server' },
        {
          ...edit,
          requestId: randomUUID(),
          actor: { kind: 'token', userId: localUserId, tokenId, tokenScope: 'server-admin' },
          reviewContextDigest: preview.reviewContextDigest,
        },
        { kind: 'core' }
      );
      await shutdownCoreStorageClient(dataRoot);
      liveCore = await bootInProcessCore();
    },
    stop: async () => {
      try {
        await web.stop();
      } finally {
        await liveCore.stopCore();
        releaseHostPorts();
        await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

async function runCliJson<T>(
  args: string[],
  stdinPayload: unknown,
  check?: { material: readonly string[]; exit: number }
): Promise<T> {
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
      if (check?.material.some((value) => stdout.includes(value) || stderr.includes(value))) {
        rejectPromise(new Error('CLI disclosed submitted material.'));
        return;
      }
      if (code !== (check?.exit ?? 0)) {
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

test.afterEach(async () => {
  await stack?.stop();
  stack = null;
});

test('proves zero-contact check, Vault secret activation, lost replies before and after commit, live Web/CLI reads, stale 409, and real Core Policy hold', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  recordedCalls.length = 0;
  stack = await startInProcessCoreAndWeb();
  const page = await openOutsideSystems(browser, false);

  expect(await page.locator('.ok-card .ok-card').count()).toBe(0);
  await expectNoSeriousAxeViolations(page, 'Outside systems initial');

  // 1. Propose + zero-contact check in real browser (secret-bearing HTTPS connector).
  const entryId = 'tracker-e2e';
  const proposal = makeSecretProposal(entryId);
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(proposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();

  await expect(page.getByText(`What ${entryId} can read and change`)).toBeVisible();
  expect(recordedCalls).toHaveLength(0);

  const actionsRegion = page.getByRole('region', { name: 'Actions' });
  const effectBadges = await actionsRegion.locator('.ok-badge').allTextContents();
  expect(effectBadges).toEqual(['Write', 'Read']);
  await expect(
    actionsRegion.getByText('Author text (not verified by OpenKit)').first()
  ).toBeVisible();
  await expect(
    actionsRegion.getByText('Author text claiming no side effects.', { exact: true })
  ).toBeVisible();
  await expect(page.getByRole('switch', { name: 'People and their agents' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'Workers' })).not.toBeChecked();

  // Digests, revisions, and exact schemas stay closed in Technical details until opened.
  await expect(page.getByText('Input schema (create_ticket)')).toHaveCount(0);
  await page.getByRole('button', { name: 'Technical details' }).click();
  await expect(page.getByText('Input schema (create_ticket)')).toBeVisible();
  expect(await page.locator('.ok-card .ok-card').count()).toBe(0);
  await expectNoSeriousAxeViolations(page, 'Outside systems reviewed');

  // 2. Real step-by-step activation with Server Vault secret + M2 connectorTarget grant,
  //    AND lost reply AFTER commit on step 4 (select): Core commits, reply dropped before browser.
  const deliveries = await interrupt(page, writes[3]);

  const canarySecret = ['tok', 'e2e', 'vault', randomUUID().slice(0, 8)].join('_');
  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('team-e2e');
  await page.getByLabel('Connection field: tenant (required)', { exact: true }).fill('north');
  await page.getByLabel('Secret value', { exact: true }).fill(canarySecret);
  await page.getByRole('button', { name: 'Turn on outside system' }).click();

  // Lost reply AFTER commit: steps 1-3 Saved, step 4 Outcome unknown, inputs & recheck locked, secret cleared.
  await expect(page.getByText('Reply lost — check current state first')).toBeVisible();
  const steps = page.getByRole('region', { name: 'Activation steps' });
  await expect(steps.getByText('Saved', { exact: true })).toHaveCount(3);
  await expect(steps.getByText('Outcome unknown')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check proposal' })).toBeDisabled();
  expect(await page.getByLabel('Secret value', { exact: true }).inputValue()).toBe('');
  expect(await page.locator('body').textContent()).not.toContain(canarySecret);
  expect(deliveries.map((d) => d.name)).toEqual(writes);
  expect(recordedCalls).toHaveLength(0);
  const beforeReplay = await readEffects(entryId);
  await checkNow(page);
  expect(deliveries.map((d) => d.name)).toEqual(writes);
  expect(recordedCalls).toHaveLength(0);
  await expect(steps.getByText('Outcome unknown')).toBeVisible();
  await expect(steps.getByText('Saved', { exact: true })).toHaveCount(3);
  await expect(page.getByText('Outside system turned on')).toHaveCount(0);
  await page.getByRole('button', { name: 'Send the same request again' }).click();
  await expect(page.getByText('Outside system turned on')).toBeVisible();
  await expect(steps.getByText('Saved', { exact: true })).toHaveCount(4);
  expect(deliveries.map((d) => d.name)).toEqual([...writes, writes[3]]);
  expect(deliveries[4]).toEqual(deliveries[3]);
  expect(await readEffects(entryId)).toEqual(beforeReplay);
  expect(recordedCalls).toHaveLength(0);

  // 3. Live person read in Web: hits injected connectorExchange with real Vault secret.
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
  const cliList = await runCliJson<{
    data: { revision: number; entries: { id: string }[] };
  }>(['ops', 'call', 'administration.connector-list', '--input', '-'], {});
  expect(cliList.data.entries.some((entry) => entry.id === entryId)).toBe(true);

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

  // 5. Lost reply BEFORE commit (unsent) on step 1 (stage) for a second proposal.
  await page.unroute('**/api/app/operations/administration.connector-stage');
  await page.unroute('**/api/app/operations/vault.server-mcp-secret-create');
  await page.unroute('**/api/app/operations/vault.server-mcp-grant-create');
  await page.unroute('**/api/app/operations/administration.connector-select');
  let unsentStageRequests = 0;
  const stageInputs: unknown[] = [];
  let unsentStageFirstRequestId: string | null = null;
  let unsentStageSecondRequestId: string | null = null;
  await page.route('**/api/app/operations/administration.connector-stage', async (route) => {
    unsentStageRequests += 1;
    stageInputs.push(route.request().postDataJSON());
    const reqId = route.request().headers()['x-openkit-request-id'] ?? null;
    if (unsentStageRequests === 1) {
      unsentStageFirstRequestId = reqId;
      await route.abort('failed');
      return;
    }
    unsentStageSecondRequestId = reqId;
    await route.continue();
  });

  const unsentProposal = makeNoSecretProposal('unsent-tracker');
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(unsentProposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText('What unsent-tracker can read and change')).toBeVisible();

  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('unsent-acct');
  await page.getByRole('button', { name: 'Turn on outside system' }).click();

  await expect(page.getByText('Reply lost — check current state first')).toBeVisible();
  expect(unsentStageRequests).toBe(1);
  expect(unsentStageFirstRequestId).toBeTruthy();

  await checkNow(page);
  expect(unsentStageRequests).toBe(1);
  await expect(steps.getByText('Outcome unknown')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
  await page.getByRole('button', { name: 'Send the same request again' }).click();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeEnabled();
  expect(stageInputs).toEqual([stageInputs[0], stageInputs[0]]);
  expect(
    (
      await stack!.client.operations['administration.connector-inspect']({
        catalogScope: { kind: 'server' },
        entryId: 'unsent-tracker',
      })
    ).entry.binding
  ).toBeNull();
  expect(recordedCalls).toHaveLength(2);
  await page.getByRole('button', { name: 'Turn on outside system' }).click();
  await expect(page.getByText('Outside system turned on')).toBeVisible();
  expect(unsentStageRequests).toBe(2);
  expect(unsentStageSecondRequestId).toBe(unsentStageFirstRequestId);

  // 6. Real Core HTTP 409 stale revision refusal.
  await page.unroute('**/api/app/operations/administration.connector-stage');
  const staleProposal = makeNoSecretProposal('stale-tracker');
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(staleProposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText('What stale-tracker can read and change')).toBeVisible();

  const coreClient = createCoreClient({ baseUrl: stack!.coreUrl });
  const currentList = await coreClient.operations['administration.connector-list']({});
  const concurrentProposal = makeNoSecretProposal('concurrent-other');
  const concurrentCheck = await coreClient.operations['action.connector-check']({
    workspaceId: stack!.primaryWorkspaceId,
    ...concurrentProposal,
  });
  await coreClient.operations['administration.connector-stage']({
    catalogScope: { kind: 'server' },
    entryId: 'concurrent-other',
    expectedRevision: currentList.revision,
    expectedProposalDigest: concurrentCheck.proposalDigest,
    proposedEndpoint: concurrentProposal.endpoint,
    expectedPolicyWrites: concurrentCheck.policyWrites ?? 0,
    requestId: randomUUID(),
    declaration: concurrentProposal.declaration,
  });

  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('stale-acct');
  await page.getByRole('button', { name: 'Turn on outside system' }).click();
  await expect(page.getByText('Review is out of date')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

  // 7. REAL Core Policy hold refusal (ZERO route mocks):
  //    Prohibit `list_tickets` on `unsent-tracker` in Server Policy, restart Core on same dataRoot,
  //    then propose renaming `list_tickets` -> `list_tickets_v2`. Core refuses in check AND select!
  await stack!.installActionProhibitionAndRestartCore({
    statementId: 'restricted-list-tickets',
    workspaceId: stack!.primaryWorkspaceId,
    entryId: 'unsent-tracker',
    actionId: 'list_tickets',
  });

  const renamedProposal = makeNoSecretProposal('unsent-tracker', '2026-01', 'list_tickets_v2');
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(renamedProposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByRole('button', { name: 'Check proposal' })).toBeEnabled();
  await expect(page.getByText('Held by Policy restrictions').first()).toBeVisible();
  await expect(page.getByText(/restricted-list-tickets/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Server configuration' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

  // Prove real Core itself refuses activating the held version directly with HTTP 403!
  const heldCheck = await coreClient.operations['action.connector-check']({
    workspaceId: stack!.primaryWorkspaceId,
    ...renamedProposal,
  });
  expect(heldCheck.selectionHeld).toBe(true);
  const heldStaged = await coreClient.operations['administration.connector-stage']({
    catalogScope: { kind: 'server' },
    entryId: 'unsent-tracker',
    expectedRevision: heldCheck.catalogRevision!,
    expectedProposalDigest: heldCheck.proposalDigest,
    proposedEndpoint: renamedProposal.endpoint,
    expectedPolicyWrites: heldCheck.policyWrites!,
    requestId: randomUUID(),
    declaration: renamedProposal.declaration,
  });
  const heldSelectRes = await fetch(
    `${stack!.coreUrl}/api/app/operations/administration.connector-select`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': randomUUID(),
      },
      body: JSON.stringify({
        catalogScope: { kind: 'server' },
        entryId: 'unsent-tracker',
        expectedRevision: heldStaged.revision,
        expectedProposalDigest: heldCheck.proposalDigest,
        expectedPolicyWrites: heldCheck.policyWrites!,
        confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
        versionDigest: heldStaged.versionDigest,
        connection: {
          kind: 'http-openapi',
          connectionId: 'unsent-tracker-main',
          endpoint: renamedProposal.endpoint,
          accountId: 'unsent-acct',
          connectionValues: {},
          workspaceIds: [stack!.primaryWorkspaceId],
          audiences: { people: true, workers: false },
          grants: {},
        },
      }),
    }
  );
  expect(heldSelectRes.status).toBe(403);
  expect(await heldSelectRes.text()).toMatch(/restriction/i);
  expect(recordedCalls).toHaveLength(2);

  await page.context().close();

  // 8. Phone 390px: zero horizontal overflow and axe clean.
  const phonePage = await openOutsideSystems(browser, true);
  const overflow = await phonePage.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await expectNoSeriousAxeViolations(phonePage, 'Outside systems phone');
  await phonePage.context().close();
});

// A-VLT-12, A-VLT-32, A-MED-8. A replacement retains only the accounts reviewed for this version.
test('replacing a Server secret by command keeps confirmed accounts and unrelated grants', async () => {
  test.setTimeout(120_000);
  recordedCalls.length = 0;
  stack = await startInProcessCoreAndWeb();
  const {
    client: { operations: ops },
    primaryWorkspaceId: workspaceId,
  } = stack;
  const original = randomUUID();
  const replacement = randomUUID();
  const stale = randomUUID();
  const separate = randomUUID();
  const material = [original, replacement, stale, separate];
  const command = <T>(operation: string, input: unknown, exit = 0) =>
    runCliJson<T>(['ops', 'call', operation, '--input', '-'], input, { material, exit });
  const { data: initial } = await command<{
    data: { referenceId: string; currentVersion: number };
  }>('vault.server-mcp-secret-create', { material: original });
  expect(initial.currentVersion).toBe(1);
  const { referenceId } = initial;
  const unrelated = await ops['vault.secret-create'](
    {
      workspaceId,
      secretKind: 'api-key',
      material: separate,
    },
    { requestId: randomUUID() }
  );
  const workspaceInventory = () => ops['vault.reference-list']({ workspaceId });
  const before = await workspaceInventory();
  expect(before.items).toContainEqual(
    expect.objectContaining({ referenceId: unrelated.referenceId, currentVersion: 1 })
  );
  const gateway = await ops['vault.server-mcp-grant-create']({
    requestId: randomUUID(),
    referenceId,
    destination: 'https://tool.example.test',
  });
  async function grant(entryId: string, accountId: string) {
    const proposal = makeSecretProposal(entryId);
    const checked = await ops['action.connector-check']({ workspaceId, ...proposal });
    const staged = await ops['administration.connector-stage']({
      entryId,
      catalogScope: { kind: 'server' },
      expectedRevision: checked.catalogRevision!,
      expectedProposalDigest: checked.proposalDigest,
      expectedPolicyWrites: checked.policyWrites!,
      proposedEndpoint: proposal.endpoint,
      declaration: proposal.declaration,
      requestId: randomUUID(),
    });
    const connectorTarget = {
      entryId,
      versionDigest: staged.versionDigest,
      slot: 'secret',
      audience: 'people',
      authentication: proposal.declaration.authentication,
      connection: {
        kind: 'http-openapi',
        connectionId: `${entryId}-main`,
        accountId,
        endpoint: proposal.endpoint,
        connectionValues: { tenant: 'north' },
        workspaceIds: [workspaceId],
      },
    };
    const result = await command<{ data: { grantId: string } }>('vault.server-mcp-grant-create', {
      referenceId,
      connectorTarget: { ...connectorTarget, expectedVersion: initial.currentVersion },
    });
    return { grantId: result.data.grantId, connectorTarget };
  }
  const keep = await grant('confirmed-tracker', 'team');
  const end = await grant('other-tracker', 'accounts');
  const grants = () => ops['vault.server-mcp-grant-list']({});
  const active = await grants();
  expect(
    active.items
      .filter((g) => g.status === 'active')
      .map((g) => g.grantId)
      .sort()
  ).toEqual([keep.grantId, end.grantId, gateway.grantId].sort());
  const rotate = 'vault.server-mcp-secret-rotate';
  const result = await command(rotate, {
    referenceId,
    material: replacement,
    expectedVersion: 1,
    confirmedAccounts: [keep],
  });
  expect(result).toMatchObject({
    ok: true,
    data: { referenceId: '[redacted]', currentVersion: 2, endedConnectorGrantIds: [end.grantId] },
  });
  const rotated = await ops['vault.server-mcp-reference-list']({});
  expect(rotated.items).toMatchObject([{ referenceId, currentVersion: 2, status: 'active' }]);
  const after = await grants();
  expect(after.items.find((g) => g.grantId === end.grantId)?.status).toBe('revoked');
  for (const id of [keep.grantId, gateway.grantId]) {
    expect(after.items.find((g) => g.grantId === id)).toEqual(
      active.items.find((g) => g.grantId === id)
    );
  }
  const conflict = await command(rotate, { referenceId, material: stale, expectedVersion: 1 }, 4);
  expect(conflict).toMatchObject({
    ok: false,
    error: {
      code: 'vault_version_conflict',
      details: { currentVersion: 2, endedConnectorGrantIds: [] },
    },
  });
  const current = await ops['vault.server-mcp-reference-list']({});
  expect(current.items).toMatchObject([{ referenceId, currentVersion: 2, status: 'active' }]);
  expect(await grants()).toEqual(after);
  const stillSeparate = await workspaceInventory();
  expect(stillSeparate).toEqual(before);
  const visible = JSON.stringify([
    unrelated,
    before,
    active,
    result,
    rotated,
    after,
    conflict,
    current,
    stillSeparate,
  ]);
  expect(material.some((value) => visible.includes(value))).toBe(false);
  expect(recordedCalls).toHaveLength(0);
});

// A-PRT-101–106. Only the result of the original command identifies its effect.
const writes = [
  'administration.connector-stage',
  'vault.server-mcp-secret-create',
  'vault.server-mcp-grant-create',
  'administration.connector-select',
] as const;
type ActivationWrite = (typeof writes)[number];

async function beginReview(
  page: Page,
  proposal: ReturnType<typeof makeNoSecretProposal> | ReturnType<typeof makeSecretProposal>
) {
  await openLoadedView(page, `${stack!.webUrl}/settings/outside-systems`);
  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(proposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText(`What ${proposal.entryId} can read and change`)).toBeVisible();
}

const confirmations = [
  /compared https:\/\/api\.example\.test/i,
  /confirmed each Action marked read/i,
  /I confirm each declared version header/i,
];

async function confirmReview(page: Page) {
  for (const name of confirmations) {
    await page.getByText(name).click();
    await expect(page.getByRole('switch', { name })).toBeChecked();
  }
  await page.getByLabel('Account label', { exact: true }).fill('team');
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeEnabled();
}

async function expectNewReview(page: Page) {
  for (const name of confirmations)
    await expect(page.getByRole('switch', { name })).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
}

async function checkNow(page: Page) {
  await page.getByRole('button', { name: 'Check current state' }).click();
  await expect(page.getByRole('button', { name: 'Check current state' })).toBeEnabled();
}

async function interrupt(page: Page, step?: ActivationWrite) {
  const deliveries: { name: ActivationWrite; id: string; input: unknown }[] = [];
  for (const name of writes) {
    await page.route(`**/api/app/operations/${name}`, async (route) => {
      const request = route.request();
      const first = !deliveries.some((item) => item.name === name);
      const id = request.headers()['x-openkit-request-id'];
      expect(id).toBeTruthy();
      deliveries.push({ name, id: id!, input: name === writes[1] ? null : request.postDataJSON() });
      if (name !== step || !first) return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('failed');
    });
  }
  return deliveries;
}

// Use the two independent browser and request fixtures. Each carries only its own session.
function sessionClient(session: APIRequestContext) {
  const { coreUrl, webUrl } = stack!;
  return createCoreClient({
    baseUrl: coreUrl,
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const response = await session.fetch(request.url, {
        method: request.method,
        headers: { ...Object.fromEntries(request.headers), origin: webUrl },
        ...(request.body ? { data: await request.text() } : {}),
      });
      return new Response(await response.body(), {
        status: response.status(),
        headers: response.headers(),
      });
    },
  });
}

async function readEffects(entryId: string) {
  const ops = stack!.client.operations;
  const [catalog, references, grants] = await Promise.all([
    ops['administration.connector-inspect']({ entryId, catalogScope: { kind: 'server' } }),
    ops['vault.server-mcp-reference-list']({}),
    ops['vault.server-mcp-grant-list']({}),
  ]);
  return {
    revision: catalog.revision,
    versions: catalog.versions.map((v) => v.digest),
    current: catalog.entry.currentDigest,
    binding: catalog.entry.binding?.revision,
    enabled: catalog.entry.binding?.enabled,
    references: references.items.map(({ referenceId, status, currentVersion }) => ({
      referenceId,
      status,
      currentVersion,
    })),
    grants: grants.items.map(({ grantId, vaultReferenceId, status }) => ({
      grantId,
      vaultReferenceId,
      status,
    })),
  };
}

async function withdrawFromVault(page: Page, entryId: string, hasGrant: boolean) {
  await openLoadedView(page, `${stack!.webUrl}/settings/vault-admin`);
  for (const name of hasGrant ? ['Revoke grant', 'Revoke credential'] : ['Revoke credential']) {
    await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
    await expect
      .poll(async () => {
        const state = await readEffects(entryId);
        return name === 'Revoke grant' ? state.grants[0]?.status : state.references[0]?.status;
      })
      .toBe('revoked');
  }
}
test.describe('Review and current state', () => {
  test.beforeEach(async ({ page, request }) => {
    recordedCalls.length = 0;
    page.setDefaultTimeout(10000);
    const owner = { email: `${randomUUID()}@example.test`, password: randomUUID() };
    stack = await startInProcessCoreAndWeb(owner);
    const admin = sessionClient(page.request);
    await admin.auth.email.signIn(owner);
    const observer = sessionClient(request);
    const second = await observer.auth.email.signUp({
      name: 'Second administrator',
      email: `${randomUUID()}@example.test`,
      password: randomUUID(),
    });
    expect(second.user.id).not.toBe(stack.localUserId);
    await admin.operations['token.create']({
      scope: 'server-admin',
      ownerUserId: second.user.id,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    stack = { ...stack, client: observer };
  });

  async function activateForPeople(page: Page, entryId: string) {
    const proposal = makeSecretProposal(entryId);
    const deliveries = await interrupt(page);
    await beginReview(page, proposal);
    await page.getByLabel('Connection field: tenant (required)').fill('north');
    await page.getByLabel('Secret value', { exact: true }).fill(randomUUID());
    await confirmReview(page);
    await page.getByRole('button', { name: 'Turn on outside system' }).click();
    await expect(page.getByText('Outside system turned on')).toBeVisible();
    expect(deliveries.map(({ name }) => name)).toEqual(writes);
    expect(recordedCalls).toHaveLength(0);
    return { proposal, deliveries };
  }

  async function runProjectRead(page: Page) {
    await page.getByLabel('Read arguments (JSON)').fill(JSON.stringify({ projectId: 'proj-live' }));
    await page.getByRole('button', { name: 'Run read' }).click();
    await expect(page.getByText(/tk_101/)).toBeVisible();
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]?.url).toBe('https://api.example.test/projects/proj-live/tickets');
  }

  // A-PRT-103–106. The present version cannot settle the outcome of a missing reply.
  for (const lost of [false, true]) {
    test(
      lost
        ? 'replacing a Server secret keeps a lost reply unknown after refresh'
        : 'replacing a Server secret refuses the second administrator without overwriting',
      async ({ page }) => {
        const entryId = 'rotation-tracker';
        await activateForPeople(page, entryId);
        const first = await readEffects(entryId);
        expect(first.references).toHaveLength(1);
        expect(first.grants).toHaveLength(1);
        const { referenceId, currentVersion } = first.references[0]!;
        const { grantId } = first.grants[0]!;
        const winner = randomUUID();
        const pending = randomUUID();
        const name = 'vault.server-mcp-secret-rotate';
        const endpoint = `**/api/app/operations/${name}`;
        const attempts: string[] = [];
        const visible: string[] = [];
        await openLoadedView(page, `${stack!.webUrl}/settings/vault-admin`);
        await page.getByRole('button', { name: 'Rotate', exact: true }).click();
        const account = page.getByRole('switch', {
          name: /account team for rotation-tracker \(people\)/i,
        });
        await expect(account).not.toBeChecked();
        const field = page.getByLabel('Shared MCP secret value');
        await field.fill(pending);
        await page.getByRole('button', { name: 'Save replacement' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        expect((await dialog.textContent())?.includes(pending)).toBe(false);
        if (!lost) {
          const input = {
            referenceId,
            expectedVersion: currentVersion,
            requestId: randomUUID(),
            material: winner,
          };
          const saved = await stack!.client.operations[name](input);
          visible.push(JSON.stringify(saved));
          expect(saved).toMatchObject({
            referenceId,
            currentVersion: currentVersion + 1,
            endedConnectorGrantIds: [grantId],
          });
        }
        await page.route(endpoint, async (route) => {
          const request = route.request();
          const id = request.headers()['x-openkit-request-id'];
          expect(id).toBeTruthy();
          attempts.push(id!);
          expect(request.postDataJSON().expectedVersion).toBe(currentVersion);
          const response = await route.fetch();
          expect(response.status()).toBe(lost ? 200 : 409);
          const body = await response.json();
          visible.push(JSON.stringify(body));
          if (lost) {
            expect(body).toMatchObject({
              referenceId,
              currentVersion: currentVersion + 1,
              endedConnectorGrantIds: [grantId],
            });
            return route.abort('failed');
          }
          expect(body).toMatchObject({
            code: 'vault_version_conflict',
            details: { currentVersion: currentVersion + 1, endedConnectorGrantIds: [] },
          });
          return route.fulfill({ response });
        });
        await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
        if (lost) {
          await expect(
            page.getByText(/outcome unknown|outcome is (?:not known|unknown)/i)
          ).toBeVisible();
          await expect(page.locator('body')).toContainText(attempts[0]!);
          await page.getByRole('button', { name: 'Refresh shared MCP secrets' }).click();
        } else {
          await expect(page.getByText(/Someone else replaced this secret\./)).toBeVisible();
        }
        await expect(page.getByText(/version 2.*active/i).first()).toBeVisible();
        if (lost) {
          await expect(page.locator('body')).toContainText(attempts[0]!);
          await expect(
            page.getByText(/outcome unknown|outcome is (?:not known|unknown)/i)
          ).toBeVisible();
        }
        await expect(page.locator('body')).not.toContainText(
          /no permissions (?:were )?ended|nothing ended|permissions ended:\s*(?:none|0)/i
        );
        await expect(field).toHaveValue('');
        expect(attempts).toHaveLength(1);
        const ops = stack!.client.operations;
        const references = await ops['vault.server-mcp-reference-list']({});
        const grants = await ops['vault.server-mcp-grant-list']({});
        visible.push(JSON.stringify([references, grants]), await page.content());
        expect(visible.some((text) => text.includes(winner) || text.includes(pending))).toBe(false);
        expect(references.items).toMatchObject([
          { referenceId, currentVersion: currentVersion + 1, status: 'active' },
        ]);
        expect(grants.items).toMatchObject([{ grantId, status: 'revoked' }]);
        expect(recordedCalls).toHaveLength(0);
      }
    );
  }

  test('reuses an active permission and selects its replacement before the next read', async ({
    page,
  }) => {
    const entryId = 'permission-tracker';
    const { deliveries } = await activateForPeople(page, entryId);
    const check = page.getByRole('button', { name: 'Check proposal' });
    await check.click();
    const steps = page.getByRole('region', { name: 'Activation steps' });
    await expect(steps.getByText('Already present', { exact: true })).toHaveCount(4);
    expect(deliveries.map(({ name }) => name)).toEqual(writes);
    const initial = await readEffects(entryId);
    expect(initial.grants).toHaveLength(1);
    const grantId = initial.grants[0]!.grantId;
    await stack!.client.operations['vault.server-mcp-grant-revoke']({
      grantId,
      requestId: randomUUID(),
    });
    await check.click();
    await expect(check).toBeEnabled();
    await confirmReview(page);
    await page.getByRole('button', { name: 'Turn on outside system' }).click();
    await expect(steps.getByText('Saved', { exact: true }).first()).toBeVisible();
    await expect(check).toBeEnabled();
    const updated = await readEffects(entryId);
    expect(updated.grants).toHaveLength(2);
    const replacement = updated.grants.find((item) => item.status === 'active');
    expect(replacement?.vaultReferenceId).toBe(initial.references[0]!.referenceId);
    expect(replacement?.grantId).not.toBe(grantId);
    const live = await stack!.client.operations['administration.connector-inspect']({
      catalogScope: { kind: 'server' },
      entryId,
    });
    expect(live.entry.binding).toMatchObject({
      enabled: true,
      connection: { grants: { people: { secret: replacement!.grantId } } },
    });
    expect(deliveries.map(({ name }) => name)).toEqual([...writes, writes[2], writes[3]]);
    await page.getByRole('button', { name: 'Find read Actions' }).click();
    await runProjectRead(page);
  });

  test('shows the destination of the live read when the proposal names another address', async ({
    page,
  }) => {
    const { proposal, deliveries } = await activateForPeople(page, 'address-tracker');
    const alternative = 'https://other.example.test';
    await page
      .getByLabel('Proposal JSON', { exact: true })
      .fill(JSON.stringify({ ...proposal, endpoint: alternative }));
    await page.getByRole('button', { name: 'Check proposal' }).click();
    await expect(
      page.getByRole('switch', { name: /compared https:\/\/other\.example\.test/i })
    ).toBeVisible();
    await page.getByRole('button', { name: 'Find read Actions' }).click();
    await expect(page.getByRole('button', { name: 'Run read' })).toBeVisible();
    const notice = page.getByText(/Running this read contacts/);
    expect.soft(await notice.textContent()).toContain(proposal.endpoint);
    expect.soft(await notice.textContent()).not.toContain(alternative);
    expect(deliveries.map(({ name }) => name)).toEqual(writes);
    expect(recordedCalls).toHaveLength(0);
    await runProjectRead(page);
    await expect(notice).not.toContainText('for the first time');
  });

  for (const ownSave of [false, true]) {
    test(`another administrator selects a different version after ${ownSave ? 'a save with a lost reply' : 'saving the reviewed version'}`, async ({
      page,
    }) => {
      const other = stack!.client.operations;
      const entryId = 'review-tracker';
      const proposal = makeNoSecretProposal(entryId);
      const alternate = makeNoSecretProposal(entryId, '2026-02');
      const target = { entryId, catalogScope: { kind: 'server' as const } };
      const workspaceId = (await other['workspace.list']({})).items[0]!.workspace.id;
      const stage = async (candidate: typeof proposal) => {
        const check = await other['action.connector-check']({ workspaceId, ...candidate });
        return other['administration.connector-stage']({
          ...target,
          expectedRevision: check.catalogRevision!,
          expectedProposalDigest: check.proposalDigest,
          expectedPolicyWrites: check.policyWrites!,
          proposedEndpoint: candidate.endpoint,
          declaration: candidate.declaration,
          requestId: randomUUID(),
        });
      };
      const different = await stage(alternate);
      const deliveries = await interrupt(page, ownSave ? writes[0] : undefined);
      await beginReview(page, proposal);
      await confirmReview(page);
      if (ownSave) {
        await page.getByRole('button', { name: 'Turn on outside system' }).click();
        await expect(page.getByText('Reply lost — check current state first')).toBeVisible();
      } else await stage(proposal);
      const check = await other['action.connector-check']({ workspaceId, ...alternate });
      const selected = await other['administration.connector-select']({
        ...target,
        expectedRevision: check.catalogRevision!,
        expectedProposalDigest: check.proposalDigest,
        expectedPolicyWrites: check.policyWrites!,
        versionDigest: different.versionDigest,
        confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-02' }],
        connection: {
          kind: 'http-openapi',
          connectionId: 'review-tracker-main',
          endpoint: alternate.endpoint,
          accountId: 'team',
          connectionValues: {},
          workspaceIds: [workspaceId],
          audiences: { people: true, workers: false },
          grants: {},
        },
        requestId: randomUUID(),
      });
      const current = await other['administration.connector-inspect'](target);
      expect(current.entry.currentDigest).toBe(different.versionDigest);
      expect(current.versions).toHaveLength(2);
      await checkNow(page);
      expect(deliveries.map((d) => d.name)).toEqual(ownSave ? [writes[0]] : []);
      expect(recordedCalls).toHaveLength(0);
      await expect(page.getByText('Review is out of date')).toBeVisible();
      await expectNewReview(page);
      if (ownSave) {
        await expect(page.getByText('Outcome unknown', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Send the same request again' }).click();
        await expect(page.getByText('Outcome unknown', { exact: true })).toHaveCount(0);
        expect(deliveries).toEqual([deliveries[0], deliveries[0]]);
        await expect(page.getByText('Review is out of date')).toBeVisible();
        await expectNewReview(page);
      }
      expect((await other['administration.connector-inspect'](target)).revision).toBe(
        selected.revision
      );
      expect(recordedCalls).toHaveLength(0);
    });
  }
  for (const [index, step] of writes.entries()) {
    for (const close of [false, true]) {
      test(`${close ? 'reopening after' : 'checking the original request for'} ${step}`, async ({
        page,
        context,
      }) => {
        const entryId = 'support-tracker';
        const proposal = makeSecretProposal(entryId);
        const deliveries = await interrupt(page, step);
        await beginReview(page, proposal);
        await page.getByLabel('Connection field: tenant (required)').fill('north');
        const material = randomUUID();
        await page.getByLabel('Secret value', { exact: true }).fill(material);
        await confirmReview(page);
        await page.getByRole('button', { name: 'Turn on outside system' }).click();
        await expect(page.getByText('Reply lost — check current state first')).toBeVisible();
        const prefix = writes.slice(0, index + 1);
        expect(deliveries.map((d) => d.name)).toEqual(prefix);
        const original = deliveries[index]!;
        const committed = await readEffects(entryId);
        expect(committed.versions).toHaveLength(1);
        expect(committed.references).toHaveLength(index >= 1 ? 1 : 0);
        expect(committed.grants).toHaveLength(index >= 2 ? 1 : 0);
        if (index >= 1)
          expect(committed.references[0]).toMatchObject({ status: 'active', currentVersion: 1 });
        if (index >= 2)
          expect(committed.grants[0]).toMatchObject({
            status: 'active',
            vaultReferenceId: committed.references[0]!.referenceId,
          });
        if (index === 3)
          expect(committed).toMatchObject({
            current: committed.versions[0],
            binding: 1,
            enabled: true,
          });
        else expect(committed.current).toBeNull();
        expect(recordedCalls).toHaveLength(0);
        if (close) {
          await page.close();
          const reopened = await context.newPage();
          reopened.setDefaultTimeout(10000);
          const afterClose = await interrupt(reopened);
          await beginReview(reopened, proposal);
          await expectNewReview(reopened);
          const steps = reopened.getByRole('region', { name: 'Activation steps' });
          await reopened.getByRole('button', { name: 'Technical details' }).click();
          await expect(
            reopened.getByText('Currently serving version', { exact: true })
          ).toHaveCount(index === 3 ? 1 : 0);
          await expect.soft(steps.getByText('Saved', { exact: true })).toHaveCount(0);
          await expect(steps.getByText('Outcome unknown', { exact: true })).toHaveCount(0);
          await expect(reopened.getByText(original.id, { exact: false })).toHaveCount(0);
          await expect(reopened.getByLabel('Secret value', { exact: true })).toHaveValue('');
          expect(afterClose).toEqual([]);
          expect(await readEffects(entryId)).toEqual(committed);
          await expect
            .soft(steps.getByText('Already present', { exact: true }).first())
            .toBeVisible();
          if (index >= 1) await withdrawFromVault(reopened, entryId, index >= 2);
        } else {
          await checkNow(page);
          expect(deliveries.map((d) => d.name)).toEqual(prefix);
          const steps = page.getByRole('region', { name: 'Activation steps' });
          await expect(steps.getByText('Outcome unknown', { exact: true })).toBeVisible();
          await expect(steps.getByText('Saved', { exact: true })).toHaveCount(index);
          await expect(page.getByText(original.id, { exact: false }).first()).toBeVisible();
          await expect(page.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
          await expect(page.getByRole('button', { name: 'Check proposal' })).toBeDisabled();
          const retry = page.getByRole('button', { name: 'Send the same request again' });
          if (step === writes[1]) {
            // Secret creation has no replay contract on this version.
            await expect(retry).toHaveCount(0);
            await expect(page.getByLabel('Secret value', { exact: true })).toHaveValue('');
            await page.getByRole('button', { name: 'Stop with outcome unknown' }).click();
            await expect(page.getByRole('button', { name: 'Check proposal' })).toBeEnabled();
            expect(deliveries.map((d) => d.name)).toEqual(prefix);
          } else {
            await retry.click();
            await expect(steps.getByText('Saved', { exact: true })).toHaveCount(index + 1);
            await expect(steps.getByText('Outcome unknown', { exact: true })).toHaveCount(0);
            expect(deliveries.map((d) => d.name)).toEqual([...prefix, step]);
            expect(deliveries.at(-1)).toEqual(original);
          }
          expect(await readEffects(entryId)).toEqual(committed);
        }
        expect(recordedCalls).toHaveLength(0);
      });
    }
  }
});

// A-SUP-4, A-PRT-58/60/103, A-POL-102/105. Steps 2-4 browser + CLI deciding journey.
test('proves explicit Worker supply grants, Base Agent confirmation, phone write approval with exact values, single POST replay/conflict, and lost read reply unknown', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  recordedCalls.length = 0;
  recordedWriteBodies.length = 0;
  stack = await startInProcessCoreAndWeb();
  const page = await openOutsideSystems(browser, false);

  // 1. Activate a secret-bearing connector for BOTH people and Workers explicitly:
  //    proves two separate Server Vault grants with two distinct request IDs.
  const entryId = 'ops-tracker-e2e';
  const proposal = makeSecretProposal(entryId);
  const grantRequestIds: string[] = [];
  await page.route('**/api/app/operations/vault.server-mcp-grant-create', async (route) => {
    const id = route.request().headers()['x-openkit-request-id'];
    if (id) grantRequestIds.push(id);
    await route.continue();
  });

  await page.getByLabel('Proposal JSON', { exact: true }).fill(JSON.stringify(proposal));
  await page.getByRole('button', { name: 'Check proposal' }).click();
  await expect(page.getByText(`What ${entryId} can read and change`)).toBeVisible();
  await expect(page.getByRole('switch', { name: 'People and their agents' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'Workers' })).not.toBeChecked();

  await page.getByText('Workers', { exact: true }).click();
  await expect(page.getByRole('switch', { name: 'Workers' })).toBeChecked();

  const canarySecret = ['tok', 'workers', 'e2e', randomUUID().slice(0, 8)].join('_');
  await page.getByText(/compared https:\/\/api\.example\.test/i).click();
  await page.getByText(/confirmed each Action marked read/i).click();
  await page.getByText(/I confirm each declared version header/i).click();
  await page.getByLabel('Account label', { exact: true }).fill('team-workers');
  await page.getByLabel('Connection field: tenant (required)', { exact: true }).fill('west');
  await page.getByLabel('Secret value', { exact: true }).fill(canarySecret);
  await page.getByRole('button', { name: 'Turn on outside system' }).click();

  await expect(page.getByText('Outside system turned on')).toBeVisible();
  expect(grantRequestIds).toHaveLength(2);
  expect(new Set(grantRequestIds).size).toBe(2);
  expect(recordedCalls).toHaveLength(0);

  const inspected = await stack.client.operations['administration.connector-inspect']({
    catalogScope: { kind: 'server' },
    entryId,
  });
  expect(inspected.entry.binding?.connection).toMatchObject({
    audiences: { people: true, workers: true },
  });
  const peopleGrantId = (
    inspected.entry.binding?.connection.grants as
      | Record<string, { secret?: string } | undefined>
      | undefined
  )?.people?.secret;
  const workersGrantId = (
    inspected.entry.binding?.connection.grants as
      | Record<string, { secret?: string } | undefined>
      | undefined
  )?.workers?.secret;
  expect(peopleGrantId).toBeTruthy();
  expect(workersGrantId).toBeTruthy();
  expect(workersGrantId).not.toBe(peopleGrantId);

  // Also turn on a people-only connector so live Worker check distinguishes usable vs unusable.
  const peopleOnlyEntryId = 'people-only-e2e';
  const peopleOnlyProposal = makeNoSecretProposal(peopleOnlyEntryId);
  const peopleOnlyConnection = {
    kind: 'http-openapi' as const,
    connectionId: `${peopleOnlyEntryId}-conn`,
    endpoint: peopleOnlyProposal.endpoint,
    accountId: 'people-only-account',
    connectionValues: {},
    workspaceIds: [stack.primaryWorkspaceId],
    audiences: { people: true, workers: false },
    grants: {},
  };
  const poCheck1 = await stack.client.operations['action.connector-check']({
    workspaceId: stack.primaryWorkspaceId,
    ...peopleOnlyProposal,
    connection: peopleOnlyConnection,
  });
  const poStage = await stack.client.operations['administration.connector-stage']({
    catalogScope: { kind: 'server' },
    entryId: peopleOnlyEntryId,
    requestId: randomUUID(),
    expectedRevision: poCheck1.catalogRevision ?? 0,
    expectedPolicyWrites: poCheck1.policyWrites ?? undefined,
    expectedProposalDigest: poCheck1.proposalDigest,
    proposedEndpoint: peopleOnlyProposal.endpoint,
    declaration: peopleOnlyProposal.declaration,
  });
  const poCheck2 = await stack.client.operations['action.connector-check']({
    workspaceId: stack.primaryWorkspaceId,
    ...peopleOnlyProposal,
    connection: peopleOnlyConnection,
  });
  await stack.client.operations['administration.connector-select']({
    catalogScope: { kind: 'server' },
    entryId: peopleOnlyEntryId,
    requestId: randomUUID(),
    expectedRevision: poCheck2.catalogRevision ?? poStage.revision,
    expectedPolicyWrites: poCheck2.policyWrites ?? undefined,
    expectedProposalDigest: poCheck2.proposalDigest,
    versionDigest: poStage.versionDigest,
    connection: peopleOnlyConnection,
    confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
  });

  // 2. Base Agent explicit confirmation in Configuration preserves JSONC comments, adds feature flag,
  //    and runs live administration.connector-worker-check after applying configuration.
  const agentFiles = (await stack.client.operations['runtime.file-list']({})).files.filter(
    (file) => file.kind === 'agent'
  );
  expect(agentFiles.length).toBeGreaterThan(0);
  const targetAgentFile = agentFiles[0]!;
  await openLoadedView(page, `${stack.webUrl}/settings/configuration`);
  await expect(page.getByRole('heading', { level: 1, name: 'Configuration' })).toBeVisible();
  const agentFileName = targetAgentFile.path.split('/').pop()!;
  await page.getByRole('row', { name: agentFileName }).click();
  await expect(page.getByText(/Outside systems for /i)).toBeVisible();
  // Before confirming and applying, live connector-worker-check must not fabricate Worker availability.
  await expect(page.getByText('Available to Workers')).toHaveCount(0);
  await page.getByText(entryId, { exact: true }).click();
  await expect(page.getByRole('switch', { name: entryId })).toBeChecked();
  await page.getByText(peopleOnlyEntryId, { exact: true }).click();
  await expect(page.getByRole('switch', { name: peopleOnlyEntryId })).toBeChecked();
  await page.getByRole('button', { name: 'Confirm these systems' }).click();
  await page.getByRole('button', { name: 'Save file' }).click();
  await expect
    .poll(async () => {
      const read = await stack!.client.operations['runtime.file-read']({
        id: targetAgentFile.id,
      });
      return read.content;
    })
    .toContain('"openkit.agent-connectors.v1"');
  const savedAgentContent = (
    await stack.client.operations['runtime.file-read']({
      id: targetAgentFile.id,
    })
  ).content;
  expect(savedAgentContent).toContain(`"${entryId}"`);
  expect(savedAgentContent).toContain(`"${peopleOnlyEntryId}"`);
  const targetAgentId = savedAgentContent.match(/"id"\s*:\s*"([^"]+)"/)?.[1];
  expect(targetAgentId).toBeTruthy();

  await page.getByRole('button', { name: 'Apply saved configuration' }).click();
  await expect(page.getByText('Configuration applied')).toBeVisible();
  await expect(page.getByText('Available to Workers', { exact: true })).toBeVisible();
  await expect(page.getByText('Unavailable to Workers', { exact: true })).toBeVisible();
  await expect(
    page.getByText(new RegExp(`${peopleOnlyEntryId} is unavailable to Workers in`, 'i'))
  ).toBeVisible();

  // Command-line parity for live administration.connector-worker-check across both Workspaces.
  const cliWorkerCheckPrimary = await runCliJson<{
    ok: true;
    data: {
      workspaceId: string;
      agentId: string;
      selections: { entryId: string; usable: boolean }[];
    };
  }>(['ops', 'call', 'administration.connector-worker-check', '--input', '-'], {
    workspaceId: stack.primaryWorkspaceId,
    agentId: targetAgentId,
  });
  expect(cliWorkerCheckPrimary.data).toEqual({
    workspaceId: stack.primaryWorkspaceId,
    agentId: targetAgentId,
    selections: [
      { entryId, usable: true },
      { entryId: peopleOnlyEntryId, usable: false },
    ],
  });
  const cliWorkerCheckOther = await runCliJson<{
    ok: true;
    data: { selections: { entryId: string; usable: boolean }[] };
  }>(['ops', 'call', 'administration.connector-worker-check', '--input', '-'], {
    workspaceId: stack.otherWorkspaceId,
    agentId: targetAgentId,
  });
  expect(cliWorkerCheckOther.data.selections).toEqual([
    { entryId, usable: false },
    { entryId: peopleOnlyEntryId, usable: false },
  ]);
  expect(recordedCalls).toHaveLength(0);

  // 3. Two identical outside writes via CLI with distinct request IDs:
  //    both wait for approval with 0 contacts and preserve their exact Action requestId.
  const search = await runCliJson<{
    data: {
      items: {
        key: { origin: string; scope?: { kind: string }; entryId?: string; actionId?: string };
        version: string;
        bindingRevision: number;
      }[];
    };
  }>(['ops', 'call', 'action.search', '--input', '-'], {
    workspaceId: stack.primaryWorkspaceId,
    query: entryId,
    limit: 20,
  });
  const writePin = search.data.items.find(
    (item) =>
      item.key.origin === 'connector' &&
      item.key.entryId === entryId &&
      item.key.actionId === 'create_ticket'
  );
  expect(writePin).toBeTruthy();

  const described = await runCliJson<{
    data: { authority?: { decision: string }; requiresApproval?: boolean };
  }>(['ops', 'call', 'action.describe', '--input', '-'], {
    workspaceId: stack.primaryWorkspaceId,
    key: writePin!.key,
    version: writePin!.version,
    bindingRevision: writePin!.bindingRevision,
  });
  expect(described.data.authority?.decision).toBe('ask');
  expect(recordedCalls).toHaveLength(0);

  const writeId1 = randomUUID();
  const writeId2 = randomUUID();
  const writeArgs = { projectId: 'proj-1', title: 'Quarterly notice' };
  const firstAsk = await runCliJson<{
    ok: false;
    requestId: string;
    error: {
      code: string;
      details: {
        workspaceId: string;
        threadId: string;
        turnId: string;
        approvalRequestId: string;
      };
    };
  }>(
    ['ops', 'call', 'action.call', '--input', '-'],
    {
      workspaceId: stack.primaryWorkspaceId,
      key: writePin!.key,
      version: writePin!.version,
      bindingRevision: writePin!.bindingRevision,
      arguments: writeArgs,
      requestId: writeId1,
    },
    { material: [canarySecret], exit: 4 }
  );
  expect(firstAsk.ok).toBe(false);
  expect(firstAsk.requestId).toBe(writeId1);
  expect(firstAsk.error.code).toBe('approval_required');

  const secondAsk = await runCliJson<{
    ok: false;
    requestId: string;
    error: {
      code: string;
      details: {
        workspaceId: string;
        threadId: string;
        turnId: string;
        approvalRequestId: string;
      };
    };
  }>(
    ['ops', 'call', 'action.call', '--input', '-'],
    {
      workspaceId: stack.primaryWorkspaceId,
      key: writePin!.key,
      version: writePin!.version,
      bindingRevision: writePin!.bindingRevision,
      arguments: writeArgs,
      requestId: writeId2,
    },
    { material: [canarySecret], exit: 4 }
  );
  expect(secondAsk.ok).toBe(false);
  expect(secondAsk.requestId).toBe(writeId2);
  expect(secondAsk.error.code).toBe('approval_required');
  expect(secondAsk.error.details.approvalRequestId).not.toBe(
    firstAsk.error.details.approvalRequestId
  );
  expect(recordedCalls).toHaveLength(0);

  // 4. Inspect and approve the first write on a 390px phone viewport; deny the second.
  const phoneContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const phonePage = await phoneContext.newPage();
  const { workspaceId: ws1, threadId: th1 } = firstAsk.error.details;
  await openLoadedView(phonePage, `${stack.webUrl}/w/${ws1}/t/${th1}`);
  const phoneBar = phonePage.locator('[data-phone-bar]');
  const reviewButton = phonePage.getByRole('button', { name: /^Review:/ });
  await expect(
    phonePage
      .getByRole('button', { name: 'Approve', exact: true })
      .or(phoneBar)
      .or(reviewButton)
      .first()
  ).toBeVisible({ timeout: 20_000 });
  if (!(await phonePage.getByRole('button', { name: 'Approve', exact: true }).isVisible())) {
    if (await reviewButton.isVisible()) {
      await reviewButton.click();
    } else if (await phoneBar.isVisible()) {
      await phoneBar.click();
    }
  }
  await expect(phonePage.getByText('OpenKit can’t undo this change.')).toBeVisible({
    timeout: 20_000,
  });
  await expect(phonePage.getByText('team-workers')).toBeVisible();
  await expect(
    phonePage.getByText('POST https://api.example.test/projects/proj-1/tickets')
  ).toBeVisible();
  await expect(phonePage.getByText('Fixed constants')).toBeVisible();
  await expect(phonePage.getByText('Quarterly notice').first()).toBeVisible();
  const phoneOverflow = await phonePage.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(phoneOverflow).toBeLessThanOrEqual(1);

  await phonePage.getByRole('button', { name: 'Approve', exact: true }).click();
  await phonePage.getByRole('button', { name: 'Confirm approval' }).click();
  await expect.poll(() => recordedCalls.length).toBe(1);
  expect(recordedCalls[0]).toEqual({
    method: 'POST',
    url: 'https://api.example.test/projects/proj-1/tickets',
    authorization: `Bearer ${canarySecret}`,
    apiVersion: '2026-01',
    tenant: 'west',
  });
  expect(JSON.parse(recordedWriteBodies[0]!)).toEqual({
    mode: 'send',
    title: 'Quarterly notice',
  });
  await phoneContext.close();

  // Deny the second identical write: zero contacts.
  await stack.client.operations['approval.respond']({
    workspaceId: secondAsk.error.details.workspaceId,
    threadId: secondAsk.error.details.threadId,
    turnId: secondAsk.error.details.turnId,
    approvalRequestId: secondAsk.error.details.approvalRequestId,
    decision: 'denied',
    requestId: randomUUID(),
  });
  expect(recordedCalls).toHaveLength(1);

  // Replay approved writeId1 with identical input -> stored result, still 1 POST.
  const replay = await runCliJson<{
    ok: true;
    requestId: string;
    data: { result: { id: string } };
  }>(
    ['ops', 'call', 'action.call', '--input', '-'],
    {
      workspaceId: stack.primaryWorkspaceId,
      key: writePin!.key,
      version: writePin!.version,
      bindingRevision: writePin!.bindingRevision,
      arguments: writeArgs,
      requestId: writeId1,
    },
    { material: [canarySecret], exit: 0 }
  );
  expect(replay.ok).toBe(true);
  expect(replay.requestId).toBe(writeId1);
  expect(replay.data.result).toEqual({ id: 'tk_created_1' });
  expect(recordedCalls).toHaveLength(1);

  // Changed input on proved completed writeId1 -> idempotency_key_conflict, still 1 POST.
  const conflict = await runCliJson<{ ok: false; requestId: string; error: { code: string } }>(
    ['ops', 'call', 'action.call', '--input', '-'],
    {
      workspaceId: stack.primaryWorkspaceId,
      key: writePin!.key,
      version: writePin!.version,
      bindingRevision: writePin!.bindingRevision,
      arguments: { projectId: 'proj-1', title: 'Changed notice' },
      requestId: writeId1,
    },
    { material: [canarySecret], exit: 4 }
  );
  expect(conflict.ok).toBe(false);
  expect(conflict.requestId).toBe(writeId1);
  expect(conflict.error.code).toBe('idempotency_key_conflict');
  expect(recordedCalls).toHaveLength(1);

  // 4b. Live-Core Workspace Audit actionLinks via CLI and real browser Usage & audit page.
  const cliAudit = await runCliJson<{
    ok: true;
    data: {
      workspaceId: string;
      actionLinks: {
        eventId: string;
        requestId: string;
        operation: 'action.read' | 'action.call';
        representedPerson: string;
        pin?: {
          key: { origin: string; entryId: string; actionId: string };
          bindingRevision: number;
        };
        targetKeys?: string[];
        gate?: {
          resolution: string | null;
          disposition: string | null;
          answer?: { actor: { kind: string; id: string } };
        };
        call?: { status: string; destinationObservation?: string };
      }[];
    };
  }>(
    ['ops', 'call', 'audit.workspace-list', '--input', '-'],
    { workspaceId: stack.primaryWorkspaceId, limit: 100 },
    { material: [canarySecret, 'Quarterly notice', 'https://api.example.test'], exit: 0 }
  );
  const writeLinks = cliAudit.data.actionLinks.filter((link) => link.requestId === writeId1);
  expect(writeLinks.length).toBeGreaterThan(0);
  expect(writeLinks[0]).toMatchObject({
    requestId: writeId1,
    operation: 'action.call',
    representedPerson: stack.localUserId,
    pin: {
      key: { origin: 'connector', entryId, actionId: 'create_ticket' },
      bindingRevision: 1,
    },
    targetKeys: ['projectId', 'title'],
    gate: {
      resolution: 'granted',
      disposition: 'approved-executed',
      answer: { actor: { kind: 'user', id: stack.localUserId } },
    },
    call: { status: 'succeeded' },
  });

  await openLoadedView(page, `${stack.webUrl}/workspace/usage`);
  await expect(page.getByRole('heading', { level: 1, name: 'Usage & audit' })).toBeVisible();
  await page.getByRole('button', { name: /^Records$/i }).click();
  await expect(
    page
      .getByText(`Action: ${entryId} · create_ticket (version ${writePin!.version}, revision 1)`)
      .first()
  ).toBeVisible();
  await expect(page.getByText('Target fields: projectId, title').first()).toBeVisible();
  await expect(page.getByText(`Action request: ${writeId1}`).first()).toBeVisible();
  await expect(
    page.getByText(`Decision: Approved by user · ${stack.localUserId}.`).first()
  ).toBeVisible();
  await expect(
    page.getByText('Outcome: Finished in OpenKit. Outside completion isn’t confirmed.').first()
  ).toBeVisible();
  await expect(page.getByText('Outcome: Completed.')).toHaveCount(0);
  const auditBodyText = await page.locator('main').textContent();
  expect(auditBodyText).not.toContain(canarySecret);
  expect(auditBodyText).not.toContain('Quarterly notice');

  // 5. Distinct read request IDs and lost read reply in Web stay Outcome unknown with no retry,
  // and View activity reaches the original Workspace's audit record even when another Workspace is active.
  const primaryWorkspace = (await stack.client.operations['workspace.list']({})).items.find(
    (item) => item.workspace.id === stack!.primaryWorkspaceId
  )?.workspace;
  expect(primaryWorkspace?.name).toBeTruthy();
  // Make Separate Team (otherWorkspaceId) the active current Workspace before running a read in primaryWorkspaceId.
  await openLoadedView(
    page,
    `${stack.webUrl}/workspace/usage?workspaceId=${stack.otherWorkspaceId}`
  );
  await expect(page.getByText('Separate Team').first()).toBeVisible();

  await openLoadedView(page, `${stack.webUrl}/settings/outside-systems`);
  const readSection = page
    .getByRole('heading', { name: 'Test one read Action' })
    .locator(
      'xpath=ancestor::div[contains(@class,"flex-col")][.//button[normalize-space()="Find read Actions"]][1]'
    );
  await readSection.getByRole('button', { name: /Workspace/i }).click();
  await page.getByRole('option', { name: primaryWorkspace!.name }).click();
  const seenReadIds: string[] = [];
  let dropNextRead = false;
  await page.route('**/api/app/operations/action.read', async (route) => {
    const id = route.request().headers()['x-openkit-request-id'];
    if (id) seenReadIds.push(id);
    if (!dropNextRead) return route.continue();
    dropNextRead = false;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort('failed');
  });
  await page.getByRole('button', { name: 'Find read Actions' }).click();
  await page
    .getByLabel('Read arguments (JSON)', { exact: true })
    .fill(JSON.stringify({ projectId: 'proj-1' }));
  await page.getByRole('button', { name: 'Run read' }).click();
  await expect(page.getByText(/tk_101/)).toBeVisible();
  await page.getByRole('button', { name: 'Run read' }).click();
  await expect.poll(() => seenReadIds.length).toBe(2);
  await expect.poll(() => recordedCalls.length).toBe(3);
  await expect(page.getByRole('button', { name: 'Run read' })).toBeEnabled();
  expect(seenReadIds[0]).not.toBe(seenReadIds[1]);

  dropNextRead = true;
  await page.getByRole('button', { name: 'Run read' }).click();
  await expect(page.getByText('Outcome unknown')).toBeVisible();
  expect(seenReadIds).toHaveLength(3);
  await expect(page.locator('body')).toContainText(seenReadIds[2]!);
  expect(recordedCalls).toHaveLength(4);

  // Follow View activity with Separate Team still current; must open primary Workspace's activity with zero extra read.
  await page.getByRole('link', { name: 'View activity' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Usage & audit' })).toBeVisible();
  await expect(page.locator('main')).toContainText(primaryWorkspace!.name);
  await expect(page.getByText(`Action request: ${seenReadIds[2]!}`).first()).toBeVisible();
  expect(recordedCalls).toHaveLength(4);

  await page.context().close();
});

test('proves live-Core empty-body HTTP 202 accepted against HTTP 204 finished through action.call and Workspace Audit', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  recordedCalls.length = 0;
  recordedWriteBodies.length = 0;
  stack = await startInProcessCoreAndWeb();

  const entryId = 'dispatch-e2e';
  const declaration = {
    kind: 'http-openapi' as const,
    authentication: { kind: 'none' as const },
    connectionFields: [],
    actions: [
      {
        id: 'dispatch_notice',
        purpose: 'Dispatch one operational notice and receive empty 202 or 204.',
        effect: 'write' as const,
        objectType: 'notice',
        targets: ['projectId', 'mode'],
        dataClass: 'workspace' as const,
        openapi: {
          method: 'POST' as const,
          path: '/projects/{projectId}/dispatch/{mode}',
          parameters: [
            {
              name: 'projectId',
              in: 'path' as const,
              required: true,
              schema: { type: 'string' as const, maxLength: 64 },
            },
            {
              name: 'mode',
              in: 'path' as const,
              required: true,
              schema: { type: 'string' as const, enum: ['accepted', 'finished'], maxLength: 16 },
            },
          ],
          response: {
            successStatus: [202, 204],
            emptyBody: true as const,
          },
        },
      },
    ],
  };
  const connection = {
    kind: 'http-openapi' as const,
    connectionId: `${entryId}-conn`,
    endpoint: 'https://api.example.test',
    accountId: 'dispatch-account',
    connectionValues: {},
    workspaceIds: [stack.primaryWorkspaceId],
    audiences: { people: true, workers: false },
    grants: {},
  };

  const check1 = await stack.client.operations['action.connector-check']({
    workspaceId: stack.primaryWorkspaceId,
    entryId,
    endpoint: connection.endpoint,
    declaration,
    connection,
  });
  const staged = await stack.client.operations['administration.connector-stage']({
    catalogScope: { kind: 'server' },
    entryId,
    requestId: randomUUID(),
    expectedRevision: check1.catalogRevision ?? 0,
    expectedPolicyWrites: check1.policyWrites ?? undefined,
    expectedProposalDigest: check1.proposalDigest,
    proposedEndpoint: connection.endpoint,
    declaration,
  });
  const check2 = await stack.client.operations['action.connector-check']({
    workspaceId: stack.primaryWorkspaceId,
    entryId,
    endpoint: connection.endpoint,
    declaration,
    connection,
  });
  await stack.client.operations['administration.connector-select']({
    catalogScope: { kind: 'server' },
    entryId,
    requestId: randomUUID(),
    expectedRevision: check2.catalogRevision ?? staged.revision,
    expectedPolicyWrites: check2.policyWrites ?? undefined,
    expectedProposalDigest: check2.proposalDigest,
    versionDigest: staged.versionDigest,
    connection,
    confirmedVersionHeaders: [],
  });

  const search = await runCliJson<{
    ok: true;
    data: {
      items: {
        key: { origin: string; scope?: { kind: string }; entryId?: string; actionId?: string };
        version: string;
        bindingRevision: number;
      }[];
    };
  }>(['ops', 'call', 'action.search', '--input', '-'], {
    workspaceId: stack.primaryWorkspaceId,
    query: entryId,
    limit: 20,
  });
  const pin = search.data.items.find(
    (item) =>
      item.key.origin === 'connector' &&
      item.key.entryId === entryId &&
      item.key.actionId === 'dispatch_notice'
  );
  expect(pin).toBeTruthy();

  const runApprovedWrite = async (mode: 'accepted' | 'finished') => {
    const requestId = randomUUID();
    const args = { projectId: 'proj-9', mode };
    const ask = await runCliJson<{
      ok: false;
      requestId: string;
      error: {
        code: string;
        details: {
          workspaceId: string;
          threadId: string;
          turnId: string;
          approvalRequestId: string;
        };
      };
    }>(
      ['ops', 'call', 'action.call', '--input', '-'],
      {
        workspaceId: stack!.primaryWorkspaceId,
        key: pin!.key,
        version: pin!.version,
        bindingRevision: pin!.bindingRevision,
        arguments: args,
        requestId,
      },
      { material: [], exit: 4 }
    );
    expect(ask.error.code).toBe('approval_required');
    await stack!.client.operations['approval.respond']({
      workspaceId: ask.error.details.workspaceId,
      threadId: ask.error.details.threadId,
      turnId: ask.error.details.turnId,
      approvalRequestId: ask.error.details.approvalRequestId,
      decision: 'granted',
      requestId: randomUUID(),
    });
    const replay = await runCliJson<{
      ok: true;
      requestId: string;
      notice?: string;
      data: {
        result: unknown;
        externallyInfluenced?: boolean;
        destinationObservation?: string;
      };
    }>(['ops', 'call', 'action.call', '--input', '-'], {
      workspaceId: stack!.primaryWorkspaceId,
      key: pin!.key,
      version: pin!.version,
      bindingRevision: pin!.bindingRevision,
      arguments: args,
      requestId,
    });
    return { requestId, replay };
  };

  const acceptedWrite = await runApprovedWrite('accepted');
  const finishedWrite = await runApprovedWrite('finished');

  expect(recordedCalls.map((call) => `${call.method} ${call.url}`)).toEqual([
    'POST https://api.example.test/projects/proj-9/dispatch/accepted',
    'POST https://api.example.test/projects/proj-9/dispatch/finished',
  ]);
  // Live Core on 80f0aa566398 withholds optional destinationObservation pending origin cutover:
  // neither empty-body 202 nor 204 fabricates a completion payload or unverified observation.
  expect(acceptedWrite.replay.data).toEqual({ result: null, externallyInfluenced: true });
  expect(acceptedWrite.replay.data.destinationObservation).toBeUndefined();
  expect(finishedWrite.replay.data).toEqual({ result: null, externallyInfluenced: true });
  expect(finishedWrite.replay.data.destinationObservation).toBeUndefined();

  const audit = await runCliJson<{
    ok: true;
    data: {
      actionLinks: {
        requestId: string;
        operation: string;
        gate?: { resolution: string | null; disposition: string | null };
        call?: { status: string; destinationObservation?: string };
      }[];
    };
  }>(['ops', 'call', 'audit.workspace-list', '--input', '-'], {
    workspaceId: stack.primaryWorkspaceId,
    limit: 100,
  });
  const link202 = audit.data.actionLinks.find((link) => link.requestId === acceptedWrite.requestId);
  const link204 = audit.data.actionLinks.find((link) => link.requestId === finishedWrite.requestId);
  expect(link202).toMatchObject({
    requestId: acceptedWrite.requestId,
    operation: 'action.call',
    gate: { resolution: 'granted', disposition: 'approved-executed' },
    call: { status: 'succeeded' },
  });
  expect(link202?.call?.destinationObservation).toBeUndefined();
  expect(link204).toMatchObject({
    requestId: finishedWrite.requestId,
    operation: 'action.call',
    gate: { resolution: 'granted', disposition: 'approved-executed' },
    call: { status: 'succeeded' },
  });
  expect(link204?.call?.destinationObservation).toBeUndefined();

  // Verify both empty-reply writes in Web Workspace Audit by their own request IDs, showing
  // both version and binding revision and qualifying outside completion as unconfirmed.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await openLoadedView(
    page,
    `${stack.webUrl}/workspace/usage?workspaceId=${stack.primaryWorkspaceId}`
  );
  await expect(page.getByRole('heading', { level: 1, name: 'Usage & audit' })).toBeVisible();
  await page.getByRole('button', { name: /^Records$/i }).click();
  await expect(page.getByText('Outcome: Completed.')).toHaveCount(0);

  for (const requestId of [acceptedWrite.requestId, finishedWrite.requestId]) {
    const finishSummary = page
      .locator('section[aria-labelledby="workspace-audit-events"] div.border-s')
      .filter({ hasText: `Action request: ${requestId}` })
      .filter({ hasText: 'Outcome:' })
      .first();
    await expect(finishSummary).toBeVisible();
    await expect(finishSummary).toContainText(
      `Action: ${entryId} · dispatch_notice (version ${pin!.version}, revision 1)`
    );
    await expect(finishSummary).toContainText(`Action request: ${requestId}`);
    await expect(finishSummary).toContainText(`Decision: Approved by user · ${stack.localUserId}.`);
    await expect(finishSummary).toContainText(
      'Outcome: Finished in OpenKit. Outside completion isn’t confirmed.'
    );
    await expect(finishSummary).not.toContainText('Outcome: Completed.');
  }
  expect(recordedCalls).toHaveLength(2);
  await context.close();
});

test('saves a Workspace secret and creates its grant in Web Vault administration against real Core', async ({
  page,
}) => {
  test.setTimeout(120_000);
  recordedCalls.length = 0;
  page.setDefaultTimeout(10_000);
  const owner = { email: `${randomUUID()}@example.test`, password: randomUUID() };
  stack = await startInProcessCoreAndWeb(owner);
  const admin = sessionClient(page.request);
  await admin.auth.email.signIn(owner);

  const observed: {
    readonly op: 'vault.secret-create' | 'vault.grant-create';
    readonly requestId: string | null;
    readonly hasBodyRequestId: boolean;
    readonly status: number;
  }[] = [];
  for (const op of ['vault.secret-create', 'vault.grant-create'] as const) {
    await page.route(`**/api/app/operations/${op}`, async (route) => {
      const request = route.request();
      const body = request.postDataJSON() as Record<string, unknown>;
      const response = await route.fetch();
      observed.push({
        op,
        requestId: request.headers()['x-openkit-request-id'] ?? null,
        hasBodyRequestId: 'requestId' in body,
        status: response.status(),
      });
      await route.fulfill({ response });
    });
  }

  await openLoadedView(page, `${stack.webUrl}/settings/vault-admin`);

  const workspaceVaultCard = page
    .locator('.ok-card')
    .filter({
      has: page.getByRole('heading', { level: 2, name: 'Workspace secrets', exact: true }),
    })
    .first();
  await expect(workspaceVaultCard).toBeVisible();

  const secretValue = `ws-vault-${randomUUID()}`;
  await workspaceVaultCard.getByLabel('Secret kind', { exact: true }).fill('api-key');
  await workspaceVaultCard.getByLabel('Secret value', { exact: true }).fill(secretValue);
  await workspaceVaultCard.getByRole('button', { name: 'Add secret', exact: true }).click();
  const addDialog = page.getByRole('dialog');
  await expect(addDialog).toBeVisible();
  expect((await addDialog.textContent())?.includes(secretValue)).toBe(false);
  await addDialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect.poll(() => observed.length).toBe(1);
  expect(observed[0]).toMatchObject({
    op: 'vault.secret-create',
    status: 200,
    hasBodyRequestId: false,
  });

  await expect(workspaceVaultCard.getByText('api-key · version 1 · active')).toBeVisible();
  await expect(workspaceVaultCard.getByText('0 active grants')).toBeVisible();

  // 1. Preselected Gateway-only delivery without destination shows Core's exact 400 refusal.
  const destinationField = workspaceVaultCard.getByLabel(
    'Grant destination (scheme://host[:port])',
    { exact: true }
  );
  await expect(destinationField).toBeVisible();
  await workspaceVaultCard.getByRole('button', { name: 'Create grant', exact: true }).click();
  const blankDialog = page.getByRole('dialog');
  await expect(blankDialog).toBeVisible();
  await blankDialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect.poll(() => observed.length).toBe(2);
  expect(observed[1]).toMatchObject({
    op: 'vault.grant-create',
    status: 400,
    hasBodyRequestId: false,
  });
  await expect(
    workspaceVaultCard.getByText(
      'Tool-server grants require one exact destination origin (scheme://host[:port]).'
    )
  ).toBeVisible();

  // 2. Malformed destination with a path shows Core's exact 400 refusal while staying editable.
  const targetOrigin = 'https://tools.example.test:8443';
  await destinationField.fill(`${targetOrigin}/mcp`);
  await workspaceVaultCard.getByRole('button', { name: 'Create grant', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect.poll(() => observed.length).toBe(3);
  expect(observed[2]).toMatchObject({
    op: 'vault.grant-create',
    status: 400,
    hasBodyRequestId: false,
  });
  await expect(workspaceVaultCard.getByText('Invalid grant destination.')).toBeVisible();

  // 3. Exact origin succeeds on preselected Gateway-only delivery and persists the destination.
  await destinationField.fill(targetOrigin);
  await workspaceVaultCard.getByRole('button', { name: 'Create grant', exact: true }).click();
  const gatewayDialog = page.getByRole('dialog');
  await expect(gatewayDialog).toContainText(`Destination: ${targetOrigin}`);
  await gatewayDialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect.poll(() => observed.length).toBe(4);
  expect(observed[3]).toMatchObject({
    op: 'vault.grant-create',
    status: 200,
    hasBodyRequestId: false,
  });

  await expect(workspaceVaultCard.getByText('1 active grant')).toBeVisible();
  await expect(workspaceVaultCard.getByText(targetOrigin)).toBeVisible();
  expect((await page.locator('body').textContent())?.includes(secretValue)).toBe(false);

  // 4. Worker file delivery hides destination and still creates a runtime-file grant cleanly.
  await workspaceVaultCard.getByRole('button', { name: /New grant delivery/i }).click();
  await page.getByRole('option', { name: 'Worker file', exact: true }).click();
  await expect(destinationField).toHaveCount(0);
  await workspaceVaultCard.getByRole('button', { name: 'Create grant', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect.poll(() => observed.length).toBe(5);
  expect(observed[4]).toMatchObject({
    op: 'vault.grant-create',
    status: 200,
    hasBodyRequestId: false,
  });
  await expect(workspaceVaultCard.getByText('2 active grants')).toBeVisible();
  expect((await page.locator('body').textContent())?.includes(secretValue)).toBe(false);

  expect(observed).toHaveLength(5);
  const seenRequestIds = new Set<string>();
  for (const item of observed) {
    expect(item.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    seenRequestIds.add(item.requestId!);
  }
  expect(seenRequestIds.size).toBe(5);

  const [references, grants] = await Promise.all([
    stack.client.operations['vault.reference-list']({ workspaceId: stack.primaryWorkspaceId }),
    stack.client.operations['vault.grant-list']({ workspaceId: stack.primaryWorkspaceId }),
  ]);
  expect(references.items).toHaveLength(1);
  expect(references.items[0]).toMatchObject({
    secretKind: 'api-key',
    currentVersion: 1,
    status: 'active',
  });
  expect(grants.items).toHaveLength(2);
  const gatewayGrant = grants.items.find((item) =>
    item.allowedInjectionPaths.includes('gateway-only')
  );
  const fileGrant = grants.items.find((item) =>
    item.allowedInjectionPaths.includes('runtime-file')
  );
  expect(gatewayGrant).toMatchObject({
    vaultReferenceId: references.items[0]!.referenceId,
    status: 'active',
    destination: targetOrigin,
  });
  expect(fileGrant).toMatchObject({
    vaultReferenceId: references.items[0]!.referenceId,
    status: 'active',
    destination: null,
  });
});
