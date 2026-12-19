import { createHash, randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ActivateWorkerEnvironmentResponse,
  PrepareWorkerEnvironmentResponse,
} from '@openkit/app-api-schemas';
import {
  AuthoredAgentConfigSchema,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
} from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import type { BetterAuthServer } from '../auth/middleware.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { recoverWorkspaceAssistantTurns } from '../mode-entry-routes.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  listSchedulerExecutionAttemptsForTurn,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import { kernelSchedulerScopeIsHeld } from '../runtime/execution-journal.js';
import { readGoalTaskPolicyContext } from '../runtime/goal-task-policy-context.js';
import {
  readImageEnvironment,
  resolvePublicNativeEnvironment,
} from '../runtime/native-environment.js';
import * as schedulerDispatch from '../runtime/scheduler-dispatch-loop.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { listSchedulerAdmissionEntriesForWorkspace } from '../scheduler-records.js';
import { getCommandRequestRecordFromDb } from '../storage/command-request-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceReadDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { readNanoHostDesiredObject } from '../storage/nanohost-desired-objects-native.js';
import { readAdmittedNanoHostNamed } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  admitTestNativeEnvironmentForRoot,
  openTestNativeImagePeer,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import {
  type FixtureEffect,
  openPreparationHost,
  preparationHostInventory,
  preparationImagePeer,
} from '../test-support/preparation-image-peer.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { remoteMcpInvocation } from '../test-support/remote-mcp-invocation.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { ensureUserQuickChatWorkspace } from '../workspace-membership.js';
import * as preparationOwner from './worker-environment-preparation.js';

const AGENT_ID = 'agent_codex_host';
const CONFIGURATION_FILE_ID = 'agents/codex.agent.jsonc';
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const DECLARATION = {
  kind: 'reference' as const,
  pullPolicy: 'if-not-present' as const,
  ref: 'registry.example.com/openkit/worker-codex:browser',
};
const IMAGE_INSPECTION = {
  digest: IMAGE_DIGEST,
  platform: { architecture: 'arm64', os: 'linux' },
  storageLayout: {
    family: 'openkit-worker',
    gid: 1000,
    targets: [{ target: '/sandbox' }, { target: '/workspace' }],
    uid: 1000,
    version: '1',
    workingDirectory: '/tmp/openkit-bootstrap',
  },
} as const;
/** Returns an auth server that leaves bearer-token authentication to NanoCore. */
function noSessionAuth(): BetterAuthServer {
  return {
    api: { getSession: async () => null },
    handler: async () => new Response(null, { status: 404 }),
  };
}

/** Creates the active canonical human through the ordinary signup owner. */
async function createCanonicalSession(coreDb: CoreDb) {
  const auth = createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: {},
  });
  const { response, headers } = await auth.api.signUpEmail({
    returnHeaders: true,
    body: { name: 'Owner', email: randomUUID() + '@example.invalid', password: randomUUID() },
  });
  const cookie = headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  return { auth, headers: { cookie }, userId: response.user.id };
}

async function createCanonicalUser(coreDb: CoreDb) {
  return (await createCanonicalSession(coreDb)).userId;
}

/** Computes the runtime configuration service's exact content revision. */
function contentRevision(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/** Persists the same credential-free model catalog used before and after safe config reload. */
function writeReloadableModelCatalog(dataRoot: string): void {
  writeFileSync(
    join(dataRoot, 'config', 'providers', 'worker-environment-fixture.provider.jsonc'),
    `${JSON.stringify(
      {
        displayName: 'Worker environment fixture provider',
        id: 'worker-environment-fixture',
        kind: 'local',
        models: ['openai/gpt-5.2'],
        schemaVersion: 1,
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(dataRoot, 'config', 'gateway.jsonc'),
    `${JSON.stringify(
      {
        defaultLogicalModelId: 'smart',
        enabled: true,
        logicalModels: [
          {
            contextManagement: [{ compactThreshold: 8_000, type: 'compaction' }],
            displayName: 'Smart',
            id: 'smart',
            routes: [
              {
                id: 'worker-environment-fixture',
                providerModel: 'openai/gpt-5.2',
                providerProfileId: 'worker-environment-fixture',
              },
            ],
          },
        ],
        requiredFeatures: [],
        schemaVersion: 1,
      },
      null,
      2
    )}\n`
  );
}

describe('Worker environment App composition', () => {
  it.each(['acquire', 'build', 'shutdown'] as const)(
    'cold Core restart waits for the first Sync or shutdown before resuming the original want (%s)',
    async (scenario) => {
      const operation = scenario === 'build' ? 'build' : 'acquire';
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-prepare-reopen-'));
      let coreDb = openCoreDb(dataRoot);
      let host: Awaited<ReturnType<typeof openPreparationHost>> | undefined;
      const retainedHost = preparationHostInventory();
      const stop = new AbortController();
      try {
        applyMigrations(coreDb);
        const userId = await createCanonicalUser(coreDb);
        let store = new FsStore({ dataRoot });
        await ensureUserQuickChatWorkspace({ coreDb, store, userId });
        const { id: workspaceId } = await store.ensureQuickChatWorkspace(userId);
        const { id: threadId } = await store.createThread(
          workspaceId,
          'Administration',
          testEntityId('th', 'cold-prepare'),
          'administration',
          { privateOwnerUserId: userId, visibility: 'private' }
        );
        const { secret } = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerUserId: userId,
          scope: 'server-admin',
          workspaceIds: [],
        });
        const requestId = randomUUID();
        const id = commandInputHash({
          command: 'worker_environment.prepare',
          workspaceId,
          requestId,
        }).slice('sha256:'.length);
        const dockerfile = 'FROM scratch\n';
        const dockerfileDigest = contentRevision(dockerfile);
        const request = {
          administrationThreadId: threadId,
          requestId,
          target: { agentId: AGENT_ID, kind: 'agent' },
          configuration: {
            expectedRevision: contentRevision(
              readFileSync(join(dataRoot, 'config', CONFIGURATION_FILE_ID), 'utf8')
            ),
            fileId: CONFIGURATION_FILE_ID,
          },
          declaration:
            operation === 'acquire'
              ? DECLARATION
              : {
                  arguments: {},
                  contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
                  contextRef: EMPTY_BUILD_CONTEXT_REF,
                  egress: [{ host: 'registry.example.com', port: 443 }],
                  input: { content: dockerfile, digest: dockerfileDigest, kind: 'dockerfile' },
                  kind: 'build',
                  layerLimit: 8,
                  outputLimitBytes: 1_000_000,
                  timeLimitSeconds: 120,
                },
        };
        const compose = (
          peer: NonNullable<typeof host>,
          shutdownSignal: AbortSignal,
          directAdministrationTurns: {
            workspaceId: string;
            threadId: string;
            turnId: string;
          }[] = []
        ) =>
          createApp({
            coreDb,
            dataRoot,
            store,
            mode: 'server',
            auth: noSessionAuth(),
            shutdownSignal,
            directAdministrationTurns,
            runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            nanoHostStorage: peer.nativeStorage,
            nanoHostSessionDispatch: peer.dispatch,
          });
        host = await openPreparationHost(coreDb, 1, retainedHost);
        await host.ready();
        const first = host.dispatch.objectExchange;
        const admit = first.admitImageObject.bind(first);
        let receiptAtAdmission: string | undefined;
        const admission = vi
          .spyOn(first, 'admitImageObject')
          .mockImplementationOnce(async (input) => {
            receiptAtAdmission = store.getCommandRequest('worker_environment.prepare', requestId, {
              workspaceId,
              threadId,
              actorId: userId,
            })?.response.id;
            await admit(input);
            throw new Error('Lost durable admission acknowledgement.');
          });
        let app = compose(host, stop.signal);
        const invoke = (name: 'worker-environment.prepare' | 'turn.read', body: unknown) =>
          app.request(
            ...operationRequest(
              name,
              {},
              {
                method: 'POST',
                headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
                body: JSON.stringify(body),
              }
            )
          );
        const accepted = await invoke('worker-environment.prepare', request);
        expect(accepted.status).toBe(202);
        const handle = (await accepted.json()) as { workspaceId: string; turnId: string };
        const read = () => host!.dispatch.objectExchange.readImageObjectStatus(id);
        await vi.waitFor(async () =>
          expect(await read()).toMatchObject({ objectId: id, want: 'run', spec: { operation } })
        );
        const startedAtMs = Date.now();
        await host.poll();
        await host.sync({
          id,
          kind: 'image',
          phase: 'attempting',
          attempt: 1,
          step: operation === 'acquire' ? 'image.acquire' : 'image.build',
          startedAtMs,
          deadlineMs: startedAtMs + (operation === 'acquire' ? 900000 : 1800000),
        });
        const pending = await read();
        expect(admission).toHaveBeenCalledTimes(1);
        expect(receiptAtAdmission).toEqual(expect.any(String));
        expect(pending?.settlementMeta?.authoredArtifactId).toBe(receiptAtAdmission);
        expect(pending?.lastStatus).toMatchObject({ phase: 'attempting', attempt: 1 });
        if (operation === 'acquire')
          expect(pending?.settlementMeta?.originalExecutionRef).toBeDefined();
        stop.abort();
        await host.close();
        host = undefined;
        await shutdownTestStoreWorker();
        coreDb.sqlite.close();

        coreDb = openCoreDb(dataRoot);
        host = await openPreparationHost(coreDb, 2, retainedHost);
        store = new FsStore({ dataRoot });
        const recovered: { workspaceId: string; threadId: string; turnId: string }[] = [];
        await recoverWorkspaceAssistantTurns(store, (turn) => recovered.push(turn));
        expect(recovered).toEqual([{ ...handle, threadId }]);
        const objects = host.dispatch.objectExchange;
        const readmission = vi.spyOn(objects, 'admitImageObject');
        const waiting = vi.spyOn(objects, 'waitForSessionReady');
        const recoveryReads: string[] = [];
        let resumed: Promise<void> | undefined;
        const createPreparation = preparationOwner.createWorkerEnvironmentPreparation;
        const preparationSpy = vi
          .spyOn(preparationOwner, 'createWorkerEnvironmentPreparation')
          .mockImplementation((input) => {
            if (!input.imageObjects) throw new Error('Missing recovery image owner.');
            const readImage = input.imageObjects.read.bind(input.imageObjects);
            vi.spyOn(input.imageObjects, 'read').mockImplementation((objectId) => {
              recoveryReads.push(objectId);
              return readImage(objectId);
            });
            const service = createPreparation(input);
            const resume = service.resume.bind(service);
            return {
              ...service,
              resume: (admission) => {
                resumed = resume(admission);
                return resumed;
              },
            };
          });
        const restart = new AbortController();
        try {
          app = compose(host, restart.signal, recovered);
        } finally {
          preparationSpy.mockRestore();
        }
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(1));
        await host.ready();
        expect(await read()).toEqual(pending);
        if (scenario === 'shutdown') {
          const signal = waiting.mock.calls[0]?.[0];
          if (!signal || !resumed) throw new Error('No pending preparation resume.');
          expect(getEventListeners(signal, 'abort').length).toBeGreaterThan(0);
          const wait = waiting.mock.results[0]!.value;
          restart.abort();
          await expect(wait).rejects.toBe(signal.reason);
          await expect(resumed).resolves.toBeUndefined();
          expect(signal.aborted).toBe(true);
          expect(getEventListeners(signal, 'abort')).toHaveLength(0);
          // A stale ready callback would try to detach its abort listener on this Sync.
          const detach = vi.spyOn(signal, 'removeEventListener');
          try {
            await host.sync({
              id,
              kind: 'image',
              phase: 'attempting',
              attempt: 1,
              step: 'image.acquire',
              startedAtMs,
              deadlineMs: startedAtMs + 900000,
            });
            expect(detach).not.toHaveBeenCalledWith('abort', expect.any(Function));
          } finally {
            detach.mockRestore();
          }
          expect(recoveryReads).toEqual([]);
          expect(readmission).not.toHaveBeenCalled();
          expect(await read()).toEqual(pending);
          return;
        }
        if (operation === 'build') {
          let delivered: Buffer | undefined;
          await objects.fetchBuildInput(
            host.physicalConnection,
            new Request('http://local/api/nanohost/transport/objects/bytes/build-input', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ objectId: id, dockerfileDigest }),
            }),
            () => {},
            async (file, commit) =>
              commit(() => {
                delivered = file.body;
              })
          );
          expect(delivered).toEqual(Buffer.from(dockerfile));
        }
        const beforeFirstSync = recoveryReads.slice();
        await host.sync({
          id,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: { digest: IMAGE_DIGEST },
        });
        expect(await read()).toMatchObject({ want: 'forget', settledAt: expect.any(String) });
        const inspection = async () =>
          (await objects.readDesiredSet('prepare-host')).objects.find(
            (o) => o.kind === 'image' && o.spec.operation === 'inspect'
          );
        await vi.waitFor(async () => expect(await inspection()).toBeDefined());
        await host.poll();
        await host.sync({
          id: (await inspection())!.id,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: { ...IMAGE_INSPECTION, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY },
        });
        await resumed;
        expect(store.getTurn(workspaceId, threadId, handle.turnId).status).toBe('completed');
        expect(await (await invoke('turn.read', { ...handle, threadId })).json()).toMatchObject({
          preparation: { state: 'resolved', result: { requestId } },
        });
        expect(await (await invoke('worker-environment.prepare', request)).json()).toEqual(handle);
        expect(readmission).not.toHaveBeenCalled();
        expect(recoveryReads).toContain(id);
        expect(beforeFirstSync).toEqual([]);
        expect(store.listArtifacts(workspaceId)).toHaveLength(2);
      } finally {
        stop.abort();
        await host?.close();
        await shutdownTestStoreWorker();
        if (coreDb.sqlite.open) coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([
    'live',
    'lost receipt ACK',
    'lost B ACK',
    'restart build',
    'restart after B',
    'revoked before dispatch',
    'missing receipt',
    'restart',
    'revoked',
    'before dispatch',
    'indeterminate',
    'failed',
  ] as const)(
    'accepts before the image reply, recovers a lost HTTP ACK and rechecks access on turn.read (%s)',
    async (scenario) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-prepare-accepted-'));
      const coreDb = openCoreDb(dataRoot);
      const release = Promise.withResolvers<void>();
      let first: Promise<Response> | undefined;
      const stopping = new AbortController();
      const beforeDispatch = [
        'before dispatch',
        'revoked before dispatch',
        'missing receipt',
      ].includes(scenario);
      const revoked = scenario.startsWith('revoked');
      const operation = scenario === 'restart build' ? 'image.build' : 'image.acquire';
      const dockerfile = 'FROM scratch\n';
      const owner = vi.spyOn(preparationOwner, 'createWorkerEnvironmentPreparation');
      try {
        applyMigrations(coreDb);
        const userId = await createCanonicalUser(coreDb);
        const store = new FsStore({ dataRoot });
        await ensureUserQuickChatWorkspace({ coreDb, store, userId });
        const { id: workspaceId } = await store.ensureQuickChatWorkspace(userId);
        const { id: threadId } = await store.createThread(
          workspaceId,
          'Administration',
          testEntityId('th', 'prepare-observe'),
          'administration',
          { privateOwnerUserId: userId, visibility: 'private' }
        );
        const token = (admin: boolean) =>
          createOpenKitAccessTokenRecord(coreDb, {
            expiresAt: '2999-01-01T00:00:00.000Z',
            ownerUserId: userId,
            scope: admin ? 'server-admin' : 'workspace',
            workspaceIds: admin ? [] : [workspaceId],
          });
        const { secret: administrator, tokenId } = token(true);
        const member = token(false).secret;
        const agentPath = join(dataRoot, 'config', CONFIGURATION_FILE_ID);
        const content = readFileSync(agentPath, 'utf8');
        const request = {
          administrationThreadId: threadId,
          configuration: {
            expectedRevision: contentRevision(content),
            fileId: CONFIGURATION_FILE_ID,
          },
          declaration:
            scenario === 'restart build'
              ? {
                  arguments: {},
                  contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
                  contextRef: EMPTY_BUILD_CONTEXT_REF,
                  egress: [{ host: 'registry.example.com', port: 443 }],
                  input: {
                    content: dockerfile,
                    digest: contentRevision(dockerfile),
                    kind: 'dockerfile',
                  },
                  kind: 'build',
                  layerLimit: 8,
                  outputLimitBytes: 1_000_000,
                  timeLimitSeconds: 120,
                }
              : DECLARATION,
          requestId: randomUUID(),
          target: { agentId: AGENT_ID, kind: 'agent' },
        };
        const effects = vi.fn(async (req: FixtureEffect) => {
          if (req.kind === operation) {
            await release.promise;
            if (scenario === 'indeterminate' || (stopping.signal.aborted && !beforeDispatch))
              throw new Error('Lost image transport.');
            return { digest: IMAGE_DIGEST };
          }
          if (req.kind === 'image.inspect')
            return {
              ...IMAGE_INSPECTION,
              releaseIdentity:
                scenario === 'failed'
                  ? { ...TEST_WORKER_RELEASE_IDENTITY, releaseTag: 'different-release' }
                  : TEST_WORKER_RELEASE_IDENTITY,
            };
          throw new Error(`Unexpected effect: ${req.kind}`);
        });
        const nanoHostStorage = await openTestNativeImagePeer(coreDb);
        const original = vi.fn(async () => ({ digest: IMAGE_DIGEST }));
        const inventory = preparationHostInventory();
        const compose = async (store: FsStore, shutdownSignal: AbortSignal) => {
          const peer = preparationImagePeer(coreDb, effects, original, inventory);
          const app = createApp({
            shutdownSignal,
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
            auth: noSessionAuth(),
            coreDb,
            dataRoot,
            mode: 'server',
            nanoHostStorage,
            nanoHostSessionDispatch: peer,
            store,
          });
          await peer.syncInventory();
          return app;
        };
        if (scenario === 'lost receipt ACK') {
          const publish = store.publishCommandReceipt.bind(store);
          vi.spyOn(store, 'publishCommandReceipt').mockImplementationOnce(async (receipt) => {
            await publish(receipt);
            throw Object.assign(new Error('Lost acceptance reply'), { commit: 'unknown' });
          });
        }
        if (scenario === 'lost B ACK') {
          const create = store.createArtifact.bind(store);
          const publish = vi.spyOn(store, 'createArtifact').mockImplementation(async (...args) => {
            const result = await create(...args);
            if (publish.mock.calls.length === 2)
              throw Object.assign(new Error('Lost B reply'), { commit: 'unknown' });
            return result;
          });
        }
        if (beforeDispatch) {
          const publish = store.publishCommandReceipt.bind(store);
          vi.spyOn(store, 'publishCommandReceipt').mockImplementationOnce(async (receipt) => {
            await publish(receipt);
            stopping.abort();
          });
        }
        let app = await compose(store, stopping.signal);
        const invoke = (
          name: 'worker-environment.prepare' | 'turn.read',
          body: unknown,
          secret = administrator
        ) =>
          app.request(
            ...operationRequest(
              name,
              {},
              {
                method: 'POST',
                headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
                body: JSON.stringify(body),
              }
            )
          );
        let ack: Response | undefined;
        first = Promise.resolve(invoke('worker-environment.prepare', request)).then((response) => {
          ack = response;
          return response;
        });
        await vi.waitFor(() => expect(ack?.status).toBe(202), { timeout: 5000 });
        const [turn] = store.listThreadTurns(workspaceId, threadId);
        const handle = { workspaceId, turnId: turn!.id };
        const scope = { actorId: userId, workspaceId, threadId };
        const receipt = store.getCommandRequest(
          'worker_environment.prepare',
          request.requestId,
          scope
        );
        expect(receipt?.response.credentialRef).toEqual({ kind: 'token', id: tokenId });
        const objectId = commandInputHash({
          command: 'worker_environment.prepare',
          workspaceId,
          requestId: request.requestId,
        }).slice('sha256:'.length);
        const desired = () => readNanoHostDesiredObject(coreDb.sqlite, 'target_local', objectId);
        const atExpiry = () => {
          const db = openWorkspaceReadDb(dataRoot, workspaceId);
          try {
            return getCommandRequestRecordFromDb(db, receipt!.key, receipt!.expiresAt!);
          } finally {
            db.sqlite.close();
          }
        };
        expect(atExpiry()?.response.id).toBe(receipt!.response.id);
        // Drop the first body; only the original request is available to the caller.
        const replay = await invoke('worker-environment.prepare', request);
        expect(replay.status).toBe(202);
        expect(await replay.json()).toEqual(handle);
        const read = () => invoke('turn.read', { ...handle, threadId });
        expect(await (await read()).json()).toMatchObject({ preparation: { state: 'pending' } });
        expect(
          (
            await invoke('worker-environment.prepare', {
              ...request,
              declaration: { kind: 'reference', ref: 'other:v1', pullPolicy: 'if-not-present' },
            })
          ).status
        ).toBe(409);
        const closeout = scenario === 'restart after B';
        if (closeout) {
          vi.spyOn(store, 'updateTurn').mockImplementationOnce(async () => {
            stopping.abort();
            throw new Error('Core stopped after durable B');
          });
        }
        if (
          closeout ||
          scenario === 'restart' ||
          scenario === 'restart build' ||
          revoked ||
          beforeDispatch
        ) {
          if (beforeDispatch) {
            expect(effects).not.toHaveBeenCalled();
          } else if (closeout) {
            release.resolve();
            await vi.waitFor(() => expect(stopping.signal.aborted).toBe(true), { timeout: 5000 });
            expect(store.listArtifacts(workspaceId)).toHaveLength(2);
          } else {
            await vi.waitFor(() => expect(effects).toHaveBeenCalledTimes(1));
            expect(desired()).toMatchObject({
              objectId,
              want: 'run',
              settlementMeta: { operation, authoredArtifactId: receipt!.response.id },
              lastStatus: { id: objectId, phase: 'attempting', attempt: 1 },
              settledAt: null,
            });
            stopping.abort();
          }
          release.resolve();
          if (revoked) revokeOpenKitAccessTokenRecord(coreDb, tokenId);
          const fresh = new FsStore({ dataRoot });
          if (scenario === 'missing receipt')
            vi.spyOn(fresh, 'getCommandRequest').mockReturnValueOnce(null);
          app = await compose(fresh, new AbortController().signal);

          const service = owner.mock.results.at(-1)!
            .value as preparationOwner.WorkerEnvironmentPreparation;
          await service.resume({ ...handle, threadId });
          if (beforeDispatch || closeout) expect(original).not.toHaveBeenCalled();
          else
            expect(original).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({
                candidate: expect.objectContaining({ artifactId: receipt!.response.id }),
                operation,
              })
            );
          if (revoked || scenario === 'missing receipt') {
            expect(effects).toHaveBeenCalledTimes(beforeDispatch ? 0 : 1);
            expect(fresh.getTurn(workspaceId, threadId, handle.turnId).status).toBe('failed');
            expect(fresh.listArtifacts(workspaceId)).toHaveLength(1);
            return;
          }
        } else release.resolve();
        if (scenario === 'failed') {
          await vi.waitFor(
            async () =>
              expect(await (await read()).json()).toMatchObject({
                status: 'failed',
                preparation: { state: 'failed' },
                error: { code: 'worker_release_incompatible' },
              }),
            { timeout: 5000 }
          );
          expect(store.listArtifacts(workspaceId)).toHaveLength(1);
          return;
        }
        if (scenario === 'indeterminate') {
          await vi.waitFor(
            async () =>
              expect(await (await read()).json()).toMatchObject({
                status: 'failed',
                preparation: {
                  state: 'recovery-required',
                  authoredCandidate: { artifactId: receipt!.response.id },
                },
              }),
            { timeout: 5000 }
          );
          expect(effects).toHaveBeenCalledTimes(1);
          return;
        }
        await vi.waitFor(
          async () =>
            expect(await (await read()).json()).toMatchObject({
              status: 'completed',
              preparation: {
                state: 'resolved',
                result: {
                  requestId: request.requestId,
                  activationConfirmation: expect.any(String),
                  resolvedCandidate: { artifactVersion: 1 },
                },
              },
            }),
          { timeout: 5000 }
        );
        expect(atExpiry()).toBeNull();
        expect(desired()).toMatchObject({
          objectId,
          want: 'forget',
          settledAt: expect.any(String),
          lastStatus: {
            id: objectId,
            phase: 'succeeded',
            attempt: 1,
            result: { digest: IMAGE_DIGEST },
          },
        });
        const denied = await invoke('turn.read', { ...handle, threadId }, member);
        expect(denied.status).toBe(403);
        expect(await denied.text()).not.toContain('activationConfirmation');
        expect(await (await invoke('worker-environment.prepare', request)).json()).toEqual(handle);
        expect(store.listThreadTurns(workspaceId, threadId)).toHaveLength(1);
        expect(effects.mock.calls.map(([effect]) => effect.kind)).toEqual([
          operation,
          'image.inspect',
        ]);
        expect(readFileSync(agentPath, 'utf8')).toBe(content);
      } finally {
        release.resolve();
        await first;
        owner.mockRestore();
        coreDb.sqlite.close();
      }
    },
    20000
  );

  it.each([false, true])(
    'prepares and activates confirmed defaults with already-pinned=%s, replays, and denies non-admin entry',
    async (alreadyPinned) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-environment-app-'));
      const coreDb = openCoreDb(dataRoot);

      try {
        applyMigrations(coreDb);
        const human = await createCanonicalSession(coreDb);
        const USER_ID = human.userId;
        const store = new FsStore({ dataRoot });
        await ensureUserQuickChatWorkspace({ coreDb, store, userId: USER_ID });
        const privateWorkspace = await store.ensureQuickChatWorkspace(USER_ID);
        const administrationThread = await store.createThread(
          privateWorkspace.id,
          'Administration',
          testEntityId('th', 'thread_worker_environment_app'),
          'administration',
          { privateOwnerUserId: USER_ID, visibility: 'private' }
        );
        const admin = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerUserId: USER_ID,
          scope: 'server-admin',
          workspaceIds: [],
        });
        const workspaceToken = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerUserId: USER_ID,
          scope: 'workspace',
          workspaceIds: [privateWorkspace.id],
        });
        const agentPath = join(dataRoot, 'config', CONFIGURATION_FILE_ID);
        if (alreadyPinned) {
          const manifest = parse(readFileSync(agentPath, 'utf8'));
          manifest.runtime.image = { kind: 'reference', pullPolicy: 'never', ref: IMAGE_DIGEST };
          writeFileSync(agentPath, JSON.stringify(manifest, null, 2));
        }
        const initialAgentContent = readFileSync(agentPath, 'utf8');
        const initialRevision = contentRevision(initialAgentContent);
        const values = { PUBLIC_SETTING: 'confirmed-native-default' };
        const defaultsDigest = `sha256:${createHash('sha256').update(JSON.stringify(values)).digest('hex')}`;
        const nanoHostEffect = vi.fn(async (request: FixtureEffect) => {
          if (request.kind === 'image.acquire') return { digest: IMAGE_DIGEST };
          if (request.kind === 'image.inspect')
            return {
              ...IMAGE_INSPECTION,
              releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
              environmentDefaults: {
                defaultsDigest,
                values,
              },
            };
          throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
        });
        const createResponses = vi.fn(async () => {
          throw new Error('Private administration provider dispatch must remain denied.');
        });
        const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
        const actualReload = runtimeConfigManager.reload.bind(runtimeConfigManager);
        const nativeAtReload: ReturnType<typeof resolvePublicNativeEnvironment>[] = [];
        const reload = vi
          .spyOn(runtimeConfigManager, 'reload')
          .mockImplementation(async (input) => {
            const reloadManifest = AuthoredAgentConfigSchema.parse(
              parse(readFileSync(agentPath, 'utf8'))
            );
            const { defaults: reloadDefaults } = await readImageEnvironment(
              coreDb,
              reloadManifest,
              'defaults'
            );
            nativeAtReload.push(resolvePublicNativeEnvironment(reloadManifest, reloadDefaults));
            return actualReload(input);
          });
        // The injected peer is a connected ready target of the admitted NanoHost owner.
        const nanoHostStorage = await openTestNativeImagePeer(coreDb);
        const app = createApp({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          runtimeConfigManager,
          auth: human.auth,
          coreDb,
          dataRoot,
          llmGatewayDispatcher: { createResponses },
          mode: 'server',
          nanoHostStorage,
          nanoHostSessionDispatch: preparationImagePeer(coreDb, nanoHostEffect),
          store,
        });
        const adminHeaders = {
          authorization: `Bearer ${admin.secret}`,
          'content-type': 'application/json',
        };

        const preparedResponse = await app.request(
          ...operationRequest(
            'worker-environment.prepare',
            {},
            {
              method: 'POST',
              headers: adminHeaders,
              body: JSON.stringify({
                administrationThreadId: administrationThread.id,
                configuration: {
                  expectedRevision: initialRevision,
                  fileId: CONFIGURATION_FILE_ID,
                },
                declaration: DECLARATION,
                replaceNow: null,
                requestId: '11111111-1111-4111-8111-111111111111',
                target: { agentId: AGENT_ID, kind: 'agent' },
              }),
            }
          )
        );
        expect(preparedResponse.status).toBe(202);
        const handle = (await preparedResponse.json()) as { turnId: string; workspaceId: string };
        const readPreparation = async () =>
          (await (
            await app.request(
              ...operationRequest(
                'turn.read',
                {},
                {
                  method: 'POST',
                  headers: adminHeaders,
                  body: JSON.stringify({
                    threadId: administrationThread.id,
                    turnId: handle.turnId,
                    workspaceId: handle.workspaceId,
                  }),
                }
              )
            )
          ).json()) as {
            preparation?: { result?: PrepareWorkerEnvironmentResponse; state: string };
          };
        let prepared!: PrepareWorkerEnvironmentResponse;
        await vi.waitFor(
          async () => {
            const view = await readPreparation();
            expect(view.preparation?.state).toBe('resolved');
            prepared = view.preparation!.result!;
          },
          { timeout: 5000 }
        );
        expect(prepared).toMatchObject({
          affectedStorage: [],
          configuration: {
            expectedRevision: initialRevision,
            fileId: CONFIGURATION_FILE_ID,
          },
          image: {
            ...IMAGE_INSPECTION,
            environmentDefaults: {
              defaultsDigest,
              classification: 'unadmitted',
              names: ['PUBLIC_SETTING'],
            },
          },
          replaceNow: null,
          target: { agentId: AGENT_ID, kind: 'agent' },
        });
        expect(prepared.authoredCandidate.artifactVersion).toBe(1);
        expect(prepared.resolvedCandidate.artifactVersion).toBe(1);
        expect(prepared.authoredCandidate.artifactId).not.toBe(
          prepared.resolvedCandidate.artifactId
        );
        expect(
          store
            .listArtifacts(privateWorkspace.id)
            .map((artifact) => JSON.parse(artifact.content.body) as { kind?: string })
            .map((artifact) => artifact.kind)
        ).toEqual([
          'worker-environment-authored-candidate',
          'worker-environment-resolved-candidate',
        ]);
        expect(nanoHostEffect.mock.calls.map(([request]) => request.kind)).toEqual([
          'image.acquire',
          'image.inspect',
        ]);

        if (alreadyPinned) {
          await expect(
            readImageEnvironment(
              coreDb,
              AuthoredAgentConfigSchema.parse(parse(initialAgentContent)),
              'defaults'
            )
          ).rejects.toMatchObject({
            code: 'worker_environment_preparation_required',
            status: 409,
          });
        }
        const prepareRequestId = '11111111-1111-4111-8111-111111111111';
        const logicalPreparation = {
          administrationThreadId: administrationThread.id,
          requestId: prepareRequestId,
          configuration: prepared.configuration,
          declaration: DECLARATION,
          target: prepared.target,
        };
        const logicalRecovery = {
          administrationThreadId: administrationThread.id,
          requestId: '33333333-3333-4333-8333-333333333333',
          recoverFrom: prepared.authoredCandidate,
        };
        const beforeArtifacts = store.listArtifacts(privateWorkspace.id);
        const beforeTurns = store.listThreadTurns(privateWorkspace.id, administrationThread.id);
        const beforeEffects = nanoHostEffect.mock.calls.length;
        for (const [operation, input] of [
          ['worker-environment.prepare', logicalPreparation],
          ['worker-environment.recover', logicalRecovery],
        ] as const) {
          const response = await app.request(
            ...operationRequest(
              operation,
              {},
              { headers: adminHeaders, body: JSON.stringify(input) }
            )
          );
          const result = await response.json();
          if (operation === 'worker-environment.prepare') {
            expect(response.status).toBe(202);
            expect(result).toEqual(handle);
          } else {
            expect(response.status).toBe(200);
            expect(result).toMatchObject({
              authoredCandidate: prepared.authoredCandidate,
              resolvedCandidate: prepared.resolvedCandidate,
              requestId: input.requestId,
              replaceNow: null,
            });
          }
          const remote = await app.request('/mcp', {
            method: 'POST',
            headers: { ...adminHeaders, accept: 'application/json, text/event-stream' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: remoteMcpInvocation(operation, input),
            }),
          });
          expect(remote.status).toBe(403);
          expect(await remote.json()).toMatchObject({
            error: { code: 'core.auth.scope_forbidden' },
          });
          const conflict = await app.request(`/api/app/operations/${operation}`, {
            method: 'POST',
            headers: {
              ...adminHeaders,
              'x-openkit-request-id': '44444444-4444-4444-8444-444444444444',
            },
            body: JSON.stringify(input),
          });
          expect(conflict.status).toBe(403);
          expect(await conflict.json()).toMatchObject({
            code: 'bound_input_conflict',
            message: 'Request identity conflicts with its header.',
          });
        }
        for (const operation of [
          'worker-environment.prepare',
          'worker-environment.recover',
        ] as const) {
          const input =
            operation === 'worker-environment.prepare'
              ? { ...logicalPreparation, requestId: logicalRecovery.requestId }
              : { ...logicalRecovery, requestId: prepareRequestId };
          const httpConflict = await app.request(
            ...operationRequest(
              operation,
              {},
              { headers: adminHeaders, body: JSON.stringify(input) }
            )
          );
          expect(httpConflict.status).toBe(409);
          expect(await httpConflict.json()).toMatchObject({ code: 'idempotency_key_conflict' });
          const remoteConflict = await app.request('/mcp', {
            method: 'POST',
            headers: { ...adminHeaders, accept: 'application/json, text/event-stream' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: remoteMcpInvocation(operation, input),
            }),
          });
          expect(remoteConflict.status).toBe(403);
          expect(await remoteConflict.json()).toMatchObject({
            error: { code: 'core.auth.scope_forbidden' },
          });
        }
        const foreignUserId = 'usr_00000000-0000-7d99-87e6-45245a236d32';
        coreDb.sqlite
          .prepare(
            `INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at) VALUES (?, 'Foreign Administrator', 'foreign@example.test', false, NULL, ?, ?, 'human', NULL)`
          )
          .run(foreignUserId, Date.now(), Date.now());
        await ensureUserQuickChatWorkspace({ coreDb, store, userId: foreignUserId });
        const foreignHome = await store.ensureQuickChatWorkspace(foreignUserId);
        const foreignThread = await store.createThread(
          foreignHome.id,
          'Foreign administration',
          testEntityId('th', 'thread_foreign_administration'),
          'administration',
          { visibility: 'private', privateOwnerUserId: foreignUserId }
        );
        const foreignAdmin = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: foreignUserId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        for (const [operation, input] of [
          ['worker-environment.prepare', logicalPreparation],
          ['worker-environment.recover', logicalRecovery],
        ] as const) {
          for (const [secret, refusedInput, status, code] of [
            [workspaceToken.secret, input, 403, 'deployment_admin_required'],
            [
              foreignAdmin.secret,
              operation === 'worker-environment.recover'
                ? {
                    ...input,
                    administrationThreadId: foreignThread.id,
                    requestId: '55555555-5555-4555-8555-555555555555',
                  }
                : { ...input, requestId: '66666666-6666-4666-8666-666666666666' },
              404,
              'not_found',
            ],
          ] as const) {
            const refusal = await app.request(
              ...operationRequest(
                operation,
                {},
                {
                  headers: { ...adminHeaders, authorization: `Bearer ${secret}` },
                  body: JSON.stringify(refusedInput),
                }
              )
            );
            expect(refusal.status).toBe(status);
            expect(await refusal.json()).toMatchObject({ code });
            const remote = await app.request('/mcp', {
              method: 'POST',
              headers: {
                ...adminHeaders,
                authorization: `Bearer ${secret}`,
                accept: 'application/json, text/event-stream',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: remoteMcpInvocation(operation, refusedInput),
              }),
            });
            if (secret === foreignAdmin.secret) {
              expect(remote.status).toBe(403);
              expect(await remote.json()).toMatchObject({
                error: { code: 'core.auth.scope_forbidden' },
              });
            } else {
              const remoteBody = await remote.json();
              expect(remoteBody.result.isError).toBe(true);
              expect(JSON.parse(remoteBody.result.content[0].text)).toMatchObject({ status, code });
            }
            expect(store.listThreadTurns(foreignHome.id, foreignThread.id)).toEqual([]);
          }
        }
        expect(nanoHostEffect.mock.calls).toHaveLength(beforeEffects);
        expect(store.listArtifacts(privateWorkspace.id)).toEqual(beforeArtifacts);
        expect(store.listThreadTurns(privateWorkspace.id, administrationThread.id)).toEqual(
          beforeTurns
        );

        const activationInput = {
          affectedStorage: prepared.affectedStorage,
          configuration: prepared.configuration,
          confirmation: prepared.activationConfirmation,
          replaceNow: prepared.replaceNow,
          requestId: '22222222-2222-4222-8222-222222222222',
          resolvedCandidate: prepared.resolvedCandidate,
          target: prepared.target,
        };
        const activate = () =>
          app.request(
            ...operationRequest(
              'worker-environment.activate',
              {},
              {
                method: 'POST',
                headers: human.headers,
                body: JSON.stringify(activationInput),
              }
            )
          );
        const frozen = await getControlStoreWorkerClient().tryFreezeWorkspace(
          dataRoot,
          privateWorkspace.id,
          () => []
        );
        if (frozen.status !== 'frozen')
          throw new Error('Expected the administration capture gate.');
        const imagePublication = vi.spyOn(nanoHostStorage.value.owner, 'workerImage');
        try {
          const response = await activate();
          const refusal = await response.json();
          expect(response.status).toBe(409);
          expect.soft(response.headers.get('retry-after')).toBe('1');
          expect.soft(response.headers.get('x-openkit-retry-context')).toMatch(/^[a-f0-9]{64}$/);
          expect(refusal).toMatchObject({
            code: 'workspace_frozen',
            details: {
              workspaceId: privateWorkspace.id,
              operation: 'capture',
              retryable: true,
              blockers: [
                {
                  kind: 'publication',
                  reason: 'frozen',
                  reference: { workspaceId: privateWorkspace.id },
                  actions: [],
                },
              ],
            },
          });
          expect.soft(nanoHostEffect).toHaveBeenCalledTimes(beforeEffects);
          expect.soft(imagePublication).not.toHaveBeenCalled();
          expect(reload).not.toHaveBeenCalled();
          expect(store.listThreadTurns(privateWorkspace.id, administrationThread.id)).toEqual(
            beforeTurns
          );
          expect(readFileSync(agentPath, 'utf8')).toBe(initialAgentContent);
        } finally {
          frozen.release();
        }

        const activatedResponse = await activate();
        const activated = (await activatedResponse.json()) as ActivateWorkerEnvironmentResponse;
        const activatedAgentContent = readFileSync(agentPath, 'utf8');

        expect(activatedResponse.status, JSON.stringify(activated)).toBe(200);
        expect(activated).toMatchObject({
          affected: [],
          configuration: {
            fileId: CONFIGURATION_FILE_ID,
            revision: contentRevision(activatedAgentContent),
          },
          replaceNow: null,
          requestId: '22222222-2222-4222-8222-222222222222',
          resolvedCandidate: prepared.resolvedCandidate,
          target: prepared.target,
        });
        expect(parse(activatedAgentContent)).toMatchObject({
          id: AGENT_ID,
          runtime: {
            image: { kind: 'reference', pullPolicy: 'never', ref: IMAGE_DIGEST },
          },
        });
        if (alreadyPinned) {
          expect(activatedAgentContent).toBe(initialAgentContent);
          expect(contentRevision(activatedAgentContent)).toBe(initialRevision);
        } else {
          expect(activatedAgentContent).not.toBe(initialAgentContent);
        }
        const activatedManifest = AuthoredAgentConfigSchema.parse(parse(activatedAgentContent));
        const { defaults: activatedDefaults } = await readImageEnvironment(
          coreDb,
          activatedManifest,
          'defaults'
        );
        expect(resolvePublicNativeEnvironment(activatedManifest, activatedDefaults)).toEqual({
          imageDigest: IMAGE_DIGEST,
          defaultsDigest,
          values,
        });
        expect(nativeAtReload).toEqual([{ imageDigest: IMAGE_DIGEST, defaultsDigest, values }]);
        expect(reload).toHaveBeenCalledTimes(1);
        // Reload can await native Policy publication before it reports the applied snapshot.
        expect(await reload.mock.results[0]?.value).toMatchObject({ status: 'applied' });
        const effectsBeforeReplay = nanoHostEffect.mock.calls.length;
        const replay = await activate();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual(activated);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(nanoHostEffect).toHaveBeenCalledTimes(effectsBeforeReplay);
        expect(readFileSync(agentPath, 'utf8')).toBe(activatedAgentContent);
        const resultArtifacts = store
          .listArtifacts(privateWorkspace.id)
          .filter((artifact) => artifact.title === 'Worker environment activation result');
        expect(resultArtifacts).toHaveLength(1);
        expect(JSON.parse(resultArtifacts[0]!.content.body)).toEqual(activated);

        const denied = await app.request(
          ...operationRequest(
            'administration.conversation-submit',
            {},
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${workspaceToken.secret}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                input: 'Prepare another Worker environment.',
                requestId: '33333333-3333-4333-8333-333333333333',
                threadId: administrationThread.id,
              }),
            }
          )
        );

        expect(denied.status).toBe(403);
        await expect(denied.json()).resolves.toMatchObject({ code: 'workspace_access_denied' });
        expect(createResponses).not.toHaveBeenCalled();
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('waits for resident interrupted cleanup before admitting a same-storage successor', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-environment-replacement-app-'));
    const coreDb = openCoreDb(dataRoot);
    const dispatchObservation = vi.spyOn(schedulerDispatch, 'runSchedulerDispatchLoop');
    const collectionEntered = Promise.withResolvers<void>();
    const releaseCollection = Promise.withResolvers<void>();
    const entered: { turnId: string; execution: Promise<void> }[] = [];
    let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
    let restoreCollection: (() => void) | undefined;
    let responseSettled = false;

    try {
      applyMigrations(coreDb);
      const auth = createBetterAuth(coreDb, {
        openKitConfig: { auth: { signup: { enabled: true } } },
        env: {},
      });
      const signup = await auth.api.signUpEmail({
        asResponse: true,
        body: {
          name: 'Owner',
          email: `${randomUUID()}@example.invalid`,
          password: randomUUID(),
        },
      });
      const sessionCookie = signup.headers.get('set-cookie')?.split(';')[0] ?? '';
      const USER_ID = ((await signup.json()) as { user: { id: string } }).user.id;
      const store = await createDemoStore({ dataRoot }, USER_ID);
      await ensureUserQuickChatWorkspace({ coreDb, store, userId: USER_ID });
      const privateWorkspace = await store.ensureQuickChatWorkspace(USER_ID);
      const administrationThread = await store.createThread(
        privateWorkspace.id,
        'Administration',
        testEntityId('th', 'thread_worker_environment_replacement'),
        'administration',
        { privateOwnerUserId: USER_ID, visibility: 'private' }
      );
      const productWorkspace = store
        .listWorkspaces()
        .find((workspace) => workspace.kind === 'code');
      const productThread = productWorkspace
        ? store.listThreads(productWorkspace.id)[0]
        : undefined;
      if (!productWorkspace || !productThread) throw new Error('Demo product Workspace is absent.');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: USER_ID,
        workspaceId: productWorkspace.id,
      });
      createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: USER_ID,
        scope: 'server-admin',
        workspaceIds: [],
      });
      writeReloadableModelCatalog(dataRoot);
      const sessionHeaders = { cookie: sessionCookie };
      const agentPath = join(dataRoot, 'config', CONFIGURATION_FILE_ID);
      const nanoHostEffect = vi.fn(async (request: FixtureEffect) => {
        if (request.kind === 'image.acquire') return { digest: IMAGE_DIGEST };
        if (request.kind === 'image.inspect')
          return {
            ...IMAGE_INSPECTION,
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            platform: { architecture: 'amd64', os: 'linux' },
            storageLayout: {
              ...IMAGE_INSPECTION.storageLayout,
              targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
            },
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
              values: {},
            },
          };
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      });
      const agentSetupOptions = {
        logicalModelId: 'smart',
        privateRoute: {
          providerModel: 'openai/gpt-5.2',
          providerProfileId: 'worker-environment-fixture',
        },
        requiredCapabilities: ['trusted-worker-inference-relay'],
      } satisfies Parameters<typeof createTestAgentSetup>[0];
      const agentSetup = createTestAgentSetup(agentSetupOptions);
      writeFileSync(agentPath, JSON.stringify(agentSetup.manifest, null, 2));
      const initialRevision = contentRevision(readFileSync(agentPath, 'utf8'));
      const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(
        coreDb,
        agentSetup.manifest,
        {},
        IMAGE_DIGEST
      );
      native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig: () => runtimeConfigManager.current(),
      });
      const executor = native.executor;
      const start = executor.startTurn.bind(executor);
      executor.startTurn = (...args) => {
        const execution = start(...args);
        entered.push({ turnId: args[1], execution });
        return execution;
      };
      const backend = executor.executionBackend as WorkerGovernanceBackend;
      const collect = backend.collectTranscript.bind(backend);
      const collection = vi
        .spyOn(backend, 'collectTranscript')
        .mockImplementation(async (...args) => {
          const transcript = await collect(...args);
          collectionEntered.resolve();
          await releaseCollection.promise;
          return transcript;
        });
      restoreCollection = () => collection.mockRestore();
      const app = createApp({
        nanoHostStorage,
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        agentManifests: [agentSetup.manifest],
        auth,
        runtimeConfigManager,
        fileAdmission: native.fileAdmission,
        workerControlGateway: native.workerControlGateway,
        coreDb,
        dataRoot,
        gatewayConfig: createTestGatewayConfig(agentSetupOptions),
        mode: 'server',
        nanoHostSessionDispatch: preparationImagePeer(coreDb, nanoHostEffect),
        openKitConfig: { defaults: { defaultAgentId: AGENT_ID } },
        providerRegistry: new ProviderRegistry([
          {
            defaultModel: 'openai/gpt-5.2',
            displayName: 'Worker environment fixture provider',
            id: 'worker-environment-fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
        store,
        turnExecutor: executor,
      });

      const predecessorResponse = await app.request(
        ...operationRequest(
          'turn.start',
          {},
          {
            method: 'POST',
            headers: { ...sessionHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({
              input: 'Keep the resident Worker active until replacement.',
              requestId: '44444444-4444-4444-8444-444444444444',
              threadId: productThread.id,
              workspaceId: productWorkspace.id,
            }),
          }
        )
      );
      const predecessor = (await predecessorResponse.json()) as {
        id: string;
        status: string;
      };
      expect(predecessorResponse.status, JSON.stringify(predecessor)).toBe(202);
      await native.executionFor(predecessor.id).launched.promise;
      await vi.waitFor(() => {
        const stored = store.getTurnById(predecessor.id);
        expect(stored.status).toBe('running');
        expect(store.getTurnLineage(stored)?.launchId).toEqual(expect.any(String));
      });
      const storedPredecessor = store.getTurnById(predecessor.id);
      expect(storedPredecessor.status).toBe('running');
      if (!store.getTurnLineage(storedPredecessor)?.launchId)
        throw new Error('Predecessor AgentSession is absent.');
      const predecessorLease = listSchedulerExecutionAttemptsForTurn(coreDb, {
        threadId: productThread.id,
        turnId: predecessor.id,
        workspaceId: productWorkspace.id,
      })[0];
      if (!predecessorLease) throw new Error('Predecessor scheduler lease is absent.');
      const attached = await readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-storage', [
        predecessorLease.bindingRef!,
      ]);
      if (!attached) throw new Error('Predecessor native storage is absent.');

      const preparedResponse = await app.request(
        ...operationRequest(
          'worker-environment.prepare',
          {},
          {
            method: 'POST',
            headers: { ...sessionHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({
              administrationThreadId: administrationThread.id,
              configuration: {
                expectedRevision: initialRevision,
                fileId: CONFIGURATION_FILE_ID,
              },
              declaration: DECLARATION,
              replaceNow: {
                prompt: 'Continue with the resolved Worker image.',
                threadId: productThread.id,
                workspaceId: productWorkspace.id,
              },
              requestId: '55555555-5555-4555-8555-555555555555',
              target: { agentId: AGENT_ID, kind: 'agent' },
            }),
          }
        )
      );
      expect(preparedResponse.status, await preparedResponse.clone().text()).toBe(202);
      const handle = (await preparedResponse.json()) as { turnId: string; workspaceId: string };
      let prepared!: PrepareWorkerEnvironmentResponse;
      await vi.waitFor(
        async () => {
          const view = (await (
            await app.request(
              ...operationRequest(
                'turn.read',
                {},
                {
                  method: 'POST',
                  headers: { ...sessionHeaders, 'content-type': 'application/json' },
                  body: JSON.stringify({
                    threadId: administrationThread.id,
                    turnId: handle.turnId,
                    workspaceId: handle.workspaceId,
                  }),
                }
              )
            )
          ).json()) as {
            preparation?: { result?: PrepareWorkerEnvironmentResponse; state: string };
          };
          expect(view.preparation?.state).toBe('resolved');
          prepared = view.preparation!.result!;
        },
        { timeout: 5000 }
      );
      expect(prepared.affectedStorage).toEqual([
        { expectedRevision: attached.revision, storageRef: attached.storageRef },
      ]);

      const activationResponsePromise = app.request(
        ...operationRequest(
          'worker-environment.activate',
          {},
          {
            method: 'POST',
            headers: { ...sessionHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({
              affectedStorage: prepared.affectedStorage,
              configuration: prepared.configuration,
              confirmation: prepared.activationConfirmation,
              replaceNow: prepared.replaceNow,
              requestId: '66666666-6666-4666-8666-666666666666',
              resolvedCandidate: prepared.resolvedCandidate,
              target: prepared.target,
            }),
          }
        )
      );
      void activationResponsePromise.then(() => {
        responseSettled = true;
      });
      // Join the existing collection hold point within this case's original timeout.
      await Promise.race([
        collectionEntered.promise,
        activationResponsePromise.then(() => {
          throw new Error('Activation completed before transcript collection was held.');
        }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const beforeTerminalTurnIds = store
        .listThreadTurns(productWorkspace.id, productThread.id)
        .map((turn) => turn.id);

      expect(responseSettled).toBe(false);
      releaseCollection.resolve();
      // Join the actual HTTP acknowledgment within the existing test timeout.
      const activationResponse = await activationResponsePromise;
      expect(responseSettled).toBe(true);
      const activation = (await activationResponse.json()) as ActivateWorkerEnvironmentResponse;
      const productTurns = store.listThreadTurns(productWorkspace.id, productThread.id);
      const successor = productTurns.find((turn) => turn.id !== predecessor.id);
      if (!successor) throw new Error('Same-storage successor Turn is absent.');
      const entry = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
        statuses: ['queued', 'admitted'],
        workspaceId: productWorkspace.id,
      }).find((candidate) => candidate.turnId === successor.id);
      if (!entry) throw new Error('Same-storage successor admission is absent.');
      const original = await vi.waitFor(() => {
        const index = dispatchObservation.mock.calls.findIndex(
          ([input]) => input.coreDb === coreDb && input.callerQueueEntryId === entry.queueEntryId
        );
        const input = dispatchObservation.mock.calls[index]?.[0];
        const result = dispatchObservation.mock.results[index];
        if (!input || result?.type !== 'return')
          throw new Error('Original successor dispatch has not entered.');
        return { input, execution: result.value };
      });
      let dispatched = await original.execution;
      if (!dispatched.startedTurns.length) {
        expect(dispatched.terminalResult.status).toBe('queued');
        // A closed attempt can still hold the Workspace and Thread until the writer releases them.
        const scopes = [
          `workspace:${productWorkspace.id}`,
          `thread:${productThread.id}`,
          attached.storageRef,
        ];
        await vi.waitFor(() => expect(kernelSchedulerScopeIsHeld(coreDb, scopes)).toBe(false), {
          timeout: 5000,
        });
        dispatched = await schedulerDispatch.runSchedulerDispatchLoop(original.input);
      }
      expect(dispatched.startedTurns.map((start) => start.dispatch.entry.turnId)).toEqual([
        successor.id,
      ]);
      await native.executionFor(successor.id).launched.promise;
      await vi.waitFor(() => expect(executor.launches).toBe(2));

      expect(beforeTerminalTurnIds).toEqual([predecessor.id]);
      expect(activationResponse.status).toBe(200);
      expect(activation).toMatchObject({
        affected: [
          {
            expectedRevision: attached.revision,
            storageRef: attached.storageRef,
          },
        ],
        configuration: { fileId: CONFIGURATION_FILE_ID },
      });
      expect(parse(readFileSync(agentPath, 'utf8'))).toMatchObject({
        runtime: {
          image: { kind: 'reference', pullPolicy: 'never', ref: IMAGE_DIGEST },
        },
      });
      expect(store.getTurnById(predecessor.id).status).toBe('interrupted');
      await vi.waitFor(() =>
        expect(store.getTurnById(successor.id)).toMatchObject({ status: 'running' })
      );
      expect(entered.map((entry) => entry.turnId)).toEqual([predecessor.id, successor.id]);
      // Durable Scheduler Design retains the first cancellation cause and exact terminal outcome.
      expect(requireSchedulerExecutionAttempt(coreDb, predecessorLease.attemptId)).toMatchObject({
        phase: 'closed',
        terminalCause: 'turn-cancelled',
        outcomeRef: `turn:${predecessor.id}:interrupted`,
        fenceRef: expect.any(String),
      });
      const successorAdmission = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
        statuses: ['admitted'],
        workspaceId: productWorkspace.id,
      }).find((entry) => entry.turnId === successor.id);
      expect(store.getTurnById(successor.id).triggerSource?.kind).toBe('user-input');
      expect(successor.id).toBe(
        deriveEntityId('tu', {
          command: 'worker_environment.activate',
          actorId: USER_ID,
          workspaceId: productWorkspace.id,
          threadId: productThread.id,
          requestId: activation.requestId,
        })
      );
      const successorAttempts = listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId: productWorkspace.id,
        threadId: productThread.id,
        turnId: successor.id,
      });
      expect(successorAttempts).toHaveLength(1);
      const successorAttempt = successorAttempts[0]!;
      const policyDb = openWorkspaceReadDb(dataRoot, productWorkspace.id);
      try {
        expect(
          readGoalTaskPolicyContext({
            coreDb,
            store,
            db: policyDb,
            lineage: {
              workspaceId: productWorkspace.id,
              threadId: productThread.id,
              turnId: successor.id,
              launchId: successorAttempt.launchId!,
              packageSnapshotId: successorAttempt.inputRef!,
            },
          })
        ).toBeNull();
      } finally {
        policyDb.sqlite.close();
      }
      // S5-ORDINARY-RELEASE: the public activation retains the requested revision above.
      // Its admitted successor uses the exact one-revision advance from the predecessor's release.
      expect(successorAdmission?.workerStorageChoice).toMatchObject({
        expectedRevision: attached.revision + 1,
        kind: 'selected',
        storageRef: attached.storageRef,
      });
    } finally {
      releaseCollection.resolve();
      for (const entry of entered) native?.executionFor(entry.turnId).completion.resolve();
      await Promise.allSettled(entered.map((entry) => entry.execution));
      restoreCollection?.();
      await native?.restore();
      if (!responseSettled) {
        const observations = await Promise.all(
          dispatchObservation.mock.results.flatMap((result, index) =>
            dispatchObservation.mock.calls[index]?.[0].coreDb === coreDb && result.type === 'return'
              ? [Promise.resolve(result.value)]
              : []
          )
        );
        console.info(
          'worker-environment-replacement-dispatch',
          JSON.stringify(
            observations.map((result) => ({
              startedTurns: result.startedTurns.map((started) => ({
                turnId: started.dispatch.entry.turnId,
                attemptId: started.dispatch.attempt.attemptId,
              })),
              terminalResult: result.terminalResult,
            }))
          )
        );
        console.info(
          'worker-environment-replacement-owners',
          JSON.stringify({
            admissions: coreDb.sqlite
              .prepare(
                'SELECT queue_entry_id, request_id, turn_id, status FROM scheduler_admission_entries'
              )
              .all(),
            attempts: coreDb.sqlite
              .prepare(
                // K8 retired fence_ref from the Core attempt row; this is failure diagnostics only.
                'SELECT attempt_id, turn_id, phase, disposition, operation_id, terminal_cause FROM scheduler_execution_attempts'
              )
              .all(),
          })
        );
      }
      dispatchObservation.mockRestore();
      coreDb.sqlite.close();
    }
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
