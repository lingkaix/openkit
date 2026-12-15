import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type ServerHttp2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getNanoHostTransportSessionAuthority } from './app.js';
import transportRevision from './auth/nanohost-transport-revision.json' with { type: 'json' };
import { createNanoHostTransportTokenRecord } from './auth/nanohost-transport-token-store.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { runtimeConfigCandidateRequiresRestart } from './config/runtime-config-files.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { ProviderRegistry } from './providers/registry.js';
import { getNanoHostRuntimeTarget } from './runtime/nanohost-runtime-target.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from './storage/db.js';
import { readDataRootLayoutMarker } from './storage/fs-layout.js';
import { applyMigrations } from './storage/migrate.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority as createApp } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { seedWritableGitRepository } from './test-support/git-repository.js';
import { ensureLocalUser } from './test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  transitionTestNativeRuntimeTargetFields,
} from './test-support/native-environment.js';
import { operationRequest } from './test-support/operation-request.js';
import { initializeTestCore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

/**
 * Creates a temporary NanoCore data root with one runtime config.
 *
 * @param model Provider model id.
 * @returns Temporary data root path.
 */
function createConfiguredDataRoot(model: string): string {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-runtime-reload-api-'));
  initializeTestCore(dataRoot);

  writeServerConfig(dataRoot, model);

  return dataRoot;
}

/**
 * Writes the canonical server config used by reload API tests.
 *
 * @param dataRoot Data root that owns the config file.
 * @param model Provider model id.
 */
function writeServerConfig(dataRoot: string, model: string): void {
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config', 'server.jsonc'),
    `{
      "schemaVersion": 1,
      "defaults": {
        "defaultAgentId": "agent_codex_host"
      }
    }`
  );
  const providersRoot = join(dataRoot, 'config', 'providers');
  mkdirSync(providersRoot, { recursive: true });
  writeFileSync(
    join(providersRoot, 'agent-openrouter.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'agent-openrouter',
      vendor: 'openrouter',
      kind: 'gateway',
      displayName: `Agent OpenRouter ${model}`,
      models: ['openai/gpt-5.1'],
    })
  );
  const gatewayPath = join(dataRoot, 'config', 'gateway.jsonc');
  if (!existsSync(gatewayPath))
    writeFileSync(
      gatewayPath,
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'reasoning',
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              { id: 'primary', providerProfileId: 'agent-openrouter', providerModel: model },
            ],
          },
        ],
        requiredFeatures: [],
      })
    );
}

/** Reads the RuntimeTarget from the admitted NanoHost owner of the fixture root. */
function readAdmittedTarget(coreDb: CoreDb, targetId: string) {
  return readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getNanoHostRuntimeTarget({ sqlite }, targetId)
  );
}

describe('NanoHost restart-required reload fencing', () => {
  for (const mode of ['safe', 'strict', 'dry-run', 'read-failed'] as const) {
    it(`keeps native connection authority consistent after ${mode} reload`, async () => {
      const dataRoot = createConfiguredDataRoot('openai/gpt-5.1');
      const coreDb = openCoreDb(dataRoot);
      const clients: ReturnType<typeof connect>[] = [];
      const sessions: ServerHttp2Session[] = [];
      let server: ReturnType<typeof createServer> | undefined;
      const authorities: ReturnType<typeof getNanoHostTransportSessionAuthority>[] = [];
      try {
        applyMigrations(coreDb);
        const localUserId = ensureLocalUser(coreDb);
        const store = await createDemoStore({ dataRoot });
        const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
        const host = {
          bind: { host: '127.0.0.1', port: 3101 },
          credentialRef: 'fixture-host',
          credentialSlots: {
            A: { companionPath: '/fixture/a-companion', secretPath: '/fixture/a-secret' },
            B: { companionPath: '/fixture/b-companion', secretPath: '/fixture/b-secret' },
          },
          deploymentId,
          identityId: 'fixture-reload-host',
          rendezvousUrl: 'http://127.0.0.1:3101',
        };
        const transportRestart = expect.objectContaining({
          path: 'nanohost.transport',
          action: 'requires-restart',
          summary: 'NanoHost transport admission is fenced until NanoCore restarts.',
        });
        const configPath = join(dataRoot, 'config', 'server.jsonc');
        const originalConfig = JSON.parse(readFileSync(configPath, 'utf8'));
        const writeHost = (value: typeof host) =>
          writeFileSync(configPath, JSON.stringify({ ...originalConfig, nanohost: value }));
        writeHost(host);
        const manager = createRuntimeConfigManager({ dataRoot });
        const initial = manager.current();
        // NanoHost transport and readiness records live in the admitted NanoHost owner of this root.
        const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
        let app = createApp({
          coreDb,
          dataRoot,
          nanoHostStorage,
          runtimeConfigManager: manager,
          store,
        });
        const authority = getNanoHostTransportSessionAuthority(app);
        authorities.push(authority);
        await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at) VALUES (?, ?, ?, ?)'
            )
            .run(host.identityId, deploymentId, 'active', new Date().toISOString())
        );
        const token = await createNanoHostTransportTokenRecord(nanoHostStorage.value, {
          deploymentId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          ownerNanoHostIdentityId: host.identityId,
          responsibleServerAdminActorId: localUserId,
        });
        server = createServer(async (request, response) => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const result = await app.fetch(
            new Request('http://fixture/api/nanohost/transport/session/admit', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token.secret}`,
                'content-type': 'application/json',
                'x-openkit-nanohost-transport-revision': String(transportRevision),
              },
              body: Buffer.concat(chunks),
            }),
            { incoming: request }
          );
          response
            .writeHead(result.status, Object.fromEntries(result.headers))
            .end(await result.text());
        });
        server.on('session', (session) => sessions.push(session));
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing reload fixture address.');
        const admit = async () => {
          const client = connect(`http://127.0.0.1:${address.port}`);
          clients.push(client);
          const request = client.request({ ':method': 'POST', ':path': '/' });
          let status: unknown;
          request.on('response', (headers) => {
            status = headers[':status'];
          });
          const chunks: Buffer[] = [];
          request.on('data', (chunk: Buffer) => chunks.push(chunk));
          request.end('{}');
          await once(request, 'end');
          return { status, body: JSON.parse(Buffer.concat(chunks).toString()) };
        };
        const first = await admit();
        expect(first.status).toBe(200);
        expect(first.body.role).toBe('authoritative');
        const target = readAdmittedTarget(coreDb, host.identityId)!;
        await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
          ...target,
          freshEmpty: true,
          observedAt: new Date().toISOString(),
          physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
          predecessorFenced: true,
          ready: true,
        });
        expect(readAdmittedTarget(coreDb, host.identityId)).toMatchObject({
          ready: true,
          physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        });
        if (mode === 'strict' || mode === 'read-failed') {
          const candidate = await admit();
          expect(candidate.status).toBe(200);
          expect(candidate.body.role).toBe('candidate');
          expect(authority.mayCarryWork(sessions[1]!)).toBe(false);
        }
        writeHost({ ...host, credentialRef: 'fixture-successor' });

        // Direct callers and public operations must cross the same reload fence.
        if (mode === 'read-failed') {
          const targetBeforeReload = readAdmittedTarget(coreDb, host.identityId);
          // W6: force the actual read worker to reject only this target's snapshot as stale.
          const post = Worker.prototype.postMessage;
          let injected = false;
          const readFailure = vi
            .spyOn(Worker.prototype, 'postMessage')
            .mockImplementation(function (this: Worker, frame, transferList) {
              const request = frame?.request;
              if (
                frame?.kind === 'read-snapshot' &&
                request?.queryName === 'nanohost.runtime-target' &&
                request.params.targetId === host.identityId
              ) {
                injected = true;
                return post.call(
                  this,
                  {
                    ...frame,
                    request: {
                      ...request,
                      expectedOpeningGeneration: request.expectedOpeningGeneration + 1,
                    },
                  },
                  transferList
                );
              }
              return post.call(this, frame, transferList);
            });
          try {
            await expect(manager.reload({ mode: 'safe' })).rejects.toThrow(
              'NanoHost transport storage is unavailable.'
            );
            expect(injected).toBe(true);
            expect(authority.mayCarryWork(sessions[0]!)).toBe(false);
            expect(authority.mayCarryWork(sessions[1]!)).toBe(false);
            expect(authority.authoritativeGeneration(host.identityId)).toBeNull();
            expect(manager.status().pendingRestart).toContainEqual(transportRestart);
            expect((await manager.reload({ mode: 'safe' })).plan.requiresRestart).toContainEqual(
              transportRestart
            );
          } finally {
            readFailure.mockRestore();
          }
          // Failed durable observation stays unchanged; process fencing does not claim a committed readiness update.
          expect(readAdmittedTarget(coreDb, host.identityId)).toEqual(targetBeforeReload);
        } else if (mode === 'safe') {
          const result = await manager.reload({ mode: 'safe' });
          expect(result.status).toBe('applied');
          expect(result.plan.requiresRestart).toContainEqual(transportRestart);
        } else {
          const response = await app.request(
            ...operationRequest(
              'runtime.reload',
              {},
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ mode: 'strict', dryRun: mode === 'dry-run' }),
              }
            )
          );
          expect(response.status).toBe(200);
          const result = await response.json();
          expect(result.status).toBe('rejected');
          if (mode === 'strict')
            expect(result.plan.requiresRestart).toContainEqual(transportRestart);
          else expect(result.plan.requiresRestart).not.toContainEqual(transportRestart);
        }
        expect(manager.current().openKitConfig.nanohost).toEqual(host);
        if (mode === 'strict' || mode === 'dry-run') expect(manager.current()).toBe(initial);
        if (mode === 'dry-run') {
          expect(authority.mayCarryWork(sessions[0]!)).toBe(true);
          expect(readAdmittedTarget(coreDb, host.identityId)).toMatchObject({
            ready: true,
            physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
          });
          return;
        }
        expect(authority.mayCarryWork(sessions[0]!)).toBe(false);
        expect(authority.authoritativeGeneration(host.identityId)).toBeNull();
        expect(readAdmittedTarget(coreDb, host.identityId)).toMatchObject({
          ready: false,
          freshEmpty: false,
          physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        });
        if (mode === 'strict' || mode === 'read-failed') {
          await authority.closePhysicalConnection(sessions[0]!);
          expect(authority.mayCarryWork(sessions[1]!)).toBe(false);
          expect(authority.authoritativeGeneration(host.identityId)).toBeNull();
        }
        expect((await admit()).status).toBe(409);

        writeHost(host);
        const preview = await manager.reload({ dryRun: true, mode: 'safe' });
        expect(preview.status).toBe('dry-run');
        expect(preview.plan.requiresRestart).toEqual([transportRestart]);
        expect(runtimeConfigCandidateRequiresRestart(preview.plan)).toBe(false);
        const restored = await manager.reload({ mode: 'safe' });
        expect(restored.status).toBe('applied');
        expect(restored.plan.requiresRestart).toEqual([transportRestart]);
        expect(manager.status().pendingRestart).toEqual([transportRestart]);

        writeFileSync(configPath, '{');
        const failed = await manager.reload({ mode: 'safe' });
        expect(failed.status).toBe('failed');
        expect(failed.plan.requiresRestart).toEqual([transportRestart]);

        // A current fence must not turn a supported live change into a strict reload rejection.
        writeFileSync(
          configPath,
          JSON.stringify({ ...originalConfig, nanohost: host, security: { pauseAgentWork: true } })
        );
        const live = await manager.reload({ mode: 'strict' });
        expect(live.status).toBe('applied');
        expect(live.runtimeConfig.pendingRestart).toEqual([transportRestart]);
        expect(manager.current().openKitConfig.security?.pauseAgentWork).toBe(true);

        const validation = await app.request(
          ...operationRequest(
            'runtime.validate',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                files: [{ id: 'server.jsonc', content: readFileSync(configPath, 'utf8') }],
              }),
            }
          )
        );
        expect(validation.status).toBe(200);
        expect(await validation.json()).toMatchObject({
          valid: true,
          plan: { requiresRestart: [transportRestart] },
          runtimeConfig: { pendingRestart: [transportRestart] },
        });
        expect((await admit()).status).toBe(409);
        expect(authority.authoritativeGeneration(host.identityId)).toBeNull();

        // A new App lifetime reads the restored startup file and admits a fresh generation.
        writeHost(host);
        const restartedManager = createRuntimeConfigManager({ dataRoot });
        app = createApp({
          coreDb,
          dataRoot,
          nanoHostStorage,
          runtimeConfigManager: restartedManager,
          store,
        });
        expect(restartedManager.status().pendingRestart).toEqual([]);
        authorities.push(getNanoHostTransportSessionAuthority(app));
        expect((await admit()).status).toBe(200);
      } finally {
        for (const authority of authorities) await authority.closeAllPhysicalConnections();
        for (const client of clients) client.destroy();
        for (const session of sessions) session.destroy();
        if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    });
  }
});

describe('runtime config reload API', () => {
  it('hydrates the joined Workspace name after an accepted config reload', async () => {
    const dataRoot = createConfiguredDataRoot('openai/gpt-5.1');
    const store = await createDemoStore({ dataRoot });
    const workspaceConfigPath = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'config',
      'workspace.jsonc'
    );
    const app = createApp({ dataRoot, store });

    writeFileSync(
      workspaceConfigPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: { name: 'Reloaded Workspace', defaultAgentId: null },
      })
    );
    const response = await app.request(
      ...operationRequest(
        'runtime.reload',
        {},
        {
          method: 'POST',
          body: JSON.stringify({ mode: 'safe' }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );

    expect(response.status).toBe(200);
    expect(store.getWorkspace('ws_00000000-0000-7000-8000-000000000001').name).toBe(
      'Reloaded Workspace'
    );
  });

  it('applies ordinary Provider changes and exposes the installed registry', async () => {
    const dataRoot = createConfiguredDataRoot('openai/gpt-5.1');
    const coreDb = openCoreDb(dataRoot);
    onTestFinished(() => {
      coreDb.sqlite.close();
    });
    const app = createApp({
      dataRoot,
      runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    writeServerConfig(dataRoot, 'openai/gpt-5.2');
    const reloadRes = await app.request(
      ...operationRequest(
        'runtime.reload',
        {},
        {
          method: 'POST',
          body: JSON.stringify({ mode: 'safe' }),
          headers: { 'content-type': 'application/json' },
        }
      )
    );

    expect(reloadRes.status).toBe(200);
    const reload = (await reloadRes.json()) as {
      runtimeConfig: { currentVersion: number; pendingRestart: Array<{ path: string }> };
      plan: { applied: Array<{ path: string }>; requiresRestart: Array<{ path: string }> };
    };

    expect(reload.runtimeConfig.currentVersion).toBe(2);
    expect(reload.plan.applied).toEqual([expect.objectContaining({ path: 'providers' })]);
    expect(reload.plan.requiresRestart).toEqual([]);
    expect(reload.runtimeConfig.pendingRestart).toEqual([]);

    const diagnosticsRes = await app.request(...operationRequest('diagnostics.app', {}));
    const diagnostics = (await diagnosticsRes.json()) as {
      runtimeConfig: { currentVersion: number };
      providers: { registry: Array<{ id: string; displayName: string; models: string[] }> };
    };

    expect(diagnostics.runtimeConfig.currentVersion).toBe(2);
    expect(diagnostics.providers.registry[0]).toMatchObject({
      displayName: 'Agent OpenRouter openai/gpt-5.2',
      models: ['openai/gpt-5.1'],
    });
  });

  it('keeps the completed Turn and original launch across a live Provider reload', async () => {
    // The simulated executor records its final through the packaged self-check owner.
    vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    const dataRoot = createConfiguredDataRoot('openai/gpt-5.1');
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const target = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      identityId: 'identity_reload_fixture',
      observedAt: new Date().toISOString(),
      targetId: 'target_reload_fixture',
    });
    await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
      ...target,
      freshEmpty: true,
      observedAt: new Date().toISOString(),
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      predecessorFenced: true,
      ready: true,
    });
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const agentSetup = createTestAgentSetup({
      logicalModelId: 'reasoning',
      privateRoute: {
        providerProfileId: 'agent-openrouter',
        providerModel: 'openai/gpt-5.1',
      },
    });
    // Turn start needs this manifest's verified Worker image defaults in the admitted NanoHost file;
    // the App joins that same owner.
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
    const completion = Promise.withResolvers<void>();
    void completion.promise.catch(() => undefined);
    let running: Promise<void> | undefined;
    const executor = new SimulatedTurnExecutor({ coreDb });
    vi.spyOn(executor, 'startTurn').mockImplementation((...args) => {
      const run = SimulatedTurnExecutor.prototype.startTurn.call(executor, ...args);
      running = run;
      completion.resolve(run);
      return run;
    });
    const provider = {
      defaultModel: 'openai/gpt-5.1',
      displayName: 'Agent OpenRouter',
      id: 'agent-openrouter',
      kind: 'llm-gateway' as const,
      models: ['openai/gpt-5.1'],
      vendor: 'openrouter',
      secretRef: 'env:OPENKIT_RELOAD_FIXTURE_KEY',
    };
    const app = createApp({
      agentManifests: [agentSetup.manifest],
      coreDb,
      dataRoot,
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'reasoning',
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'agent-openrouter',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
        requiredFeatures: [],
      },
      nanoHostStorage,
      providerRegistry: new ProviderRegistry([provider]),
      // This lifecycle fixture needs configured non-Vault supply, without a Provider call.
      providerCredentialResolver: (secretRef) =>
        secretRef === 'env:OPENKIT_RELOAD_FIXTURE_KEY' ? 'test-only-reload-key' : null,
      store,
      turnExecutor: executor,
    });
    const repositoryPath = mkdtempSync(join(tmpdir(), 'openkit-runtime-reload-repository-'));

    try {
      seedWritableGitRepository(repositoryPath);

      const turnRes = await app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
              requestId: '0190f4c8-0000-7000-8000-000000000301',
              input: 'Run with version one',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const turn = (await turnRes.json()) as { id: string; configVersion: number };

      expect(turnRes.status, JSON.stringify(turn)).toBe(202);
      expect(turn.configVersion, JSON.stringify(turn)).toBe(1);
      expect(turn).not.toHaveProperty('launchId');
      await completion.promise;
      await vi.waitFor(() => {
        expect(store.getTurnById(turn.id).status).toBe('completed');
        expect(
          coreDb.sqlite
            .prepare('SELECT phase FROM scheduler_execution_attempts WHERE turn_id = ?')
            .get(turn.id)
        ).toEqual({ phase: 'closed' });
      });
      const beforeReload = store.getTurnById(turn.id);
      const launch = store.getTurnLineage(beforeReload)?.launchId;
      expect(launch).toBeTruthy();
      expect(beforeReload.configVersion).toBe(1);

      writeFileSync(
        join(dataRoot, 'config', 'providers', 'agent-openrouter.provider.jsonc'),
        JSON.stringify({ schemaVersion: 1, ...provider, displayName: 'Updated Agent OpenRouter' })
      );
      const reloadRes = await app.request(
        ...operationRequest(
          'runtime.reload',
          {},
          {
            method: 'POST',
            body: JSON.stringify({ mode: 'safe' }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );

      expect(reloadRes.status).toBe(200);
      const reload = (await reloadRes.json()) as {
        runtimeConfig: { pendingRestart: Array<{ path: string }> };
        plan: { applied: Array<{ path: string }>; requiresRestart: Array<{ path: string }> };
      };
      expect(reload.plan.applied).toContainEqual(expect.objectContaining({ path: 'providers' }));
      expect(reload.plan.requiresRestart).toEqual([]);
      expect(reload.runtimeConfig.pendingRestart).toEqual([]);

      const dashboardRes = await app.request('/api/app/operations/thread.dashboard', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
        }),
      });
      const dashboard = await dashboardRes.json();
      const afterReload = store.getTurnById(turn.id);

      expect(dashboardRes.status, JSON.stringify(dashboard)).toBe(200);
      expect(JSON.stringify(dashboard)).not.toMatch(/agentSession|launchId/i);
      expect(afterReload).toEqual(beforeReload);
      expect(store.getTurnLineage(afterReload)?.launchId).toBe(launch);
      expect(
        store
          .listThreadTurns(
            'ws_00000000-0000-7000-8000-000000000001',
            'th_00000000-0000-7000-8000-000000000001'
          )
          .some((item) => item.status === 'interrupted')
      ).toBe(false);
    } finally {
      await running?.catch(() => undefined);
      coreDb.sqlite.close();
    }
  });
});

// This fixture supplies confirmed image evidence; the production resolver and subject checks still run.
vi.mock('./runtime/agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime/agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    './test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
