import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthoredAgentConfigSchema } from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import { canonicalNativeEnvironment } from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
  prepareNanoHostHarnessOperation,
} from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  admitWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
} from '../runtime/worker-image-settlements-records.js';
import {
  activateWorkerStorageAttachment,
  getWorkerStorageBinding,
  type WorkerStorageBinding,
  type WorkerStoragePlacementRecord,
} from '../runtime/worker-storage-binding-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  openNanoHostTestOwner,
  reserveTestNanoHostSandbox,
} from '../test-support/nanohost-owner.js';
import { operationRequest } from '../test-support/operation-request.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { createAgentNativeEnvironmentService } from './agent-native-environment.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';

const roots: string[] = [];
const dbs: CoreDb[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  vi.restoreAllMocks();
  dbs.splice(0).forEach((db) => {
    db.sqlite.close();
  });
  roots.splice(0).forEach((root) => {
    rmSync(root, { recursive: true, force: true });
  });
});
const actor = { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' };
const imageDigest = `sha256:${'d'.repeat(64)}`;
const values = { DEFAULT: 'image', EMPTY: '', HOME: '/managed/image-home' };
const defaultsDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment(values)).digest('hex')}`;

/** Promotes a reserved original so Harness admission sees a ready Sandbox. */
function admittingSandboxActivation(
  original: WorkerStoragePlacementRecord,
  binding: WorkerStorageBinding,
  connectionGeneration: number,
  sandboxBindingRef: string,
  now: string
) {
  const targets = binding.targets
    .filter(({ active }) => active)
    .map((storageTarget) => ({ ...storageTarget, initialized: true }));
  return {
    attachmentGeneration: binding.attachmentGeneration,
    expectedRevision: binding.revision,
    storageRef: binding.storageRef,
    sandboxBindingRef,
    targets,
    now,
    createSuccess: {
      original,
      connectionGeneration,
      result: {
        sandboxId: original.providerAddress,
        state: original.providerAddress,
        providerNativeId: `native:${original.sandboxRuntimeId}`,
        storage: {
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
          layoutDigest: binding.layoutDigest,
          scopeDigest: binding.scopeDigest,
          targets: targets.map(({ target, volumeRef, initialized }) => ({
            target,
            volumeRef,
            initialized,
          })),
        },
      },
    },
  };
}

/** Real Core admission, file revision/CAS and safe reload; no native or image effect. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-native-admin-'));
  roots.push(root);
  const db = openCoreDb(root);
  dbs.push(db);
  applyMigrations(db);
  ensureLocalUser(db);
  const manifest = AuthoredAgentConfigSchema.parse({
    schemaVersion: 1,
    id: 'agent_native',
    displayName: 'Native',
    models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: ['reasoning'] },
    runtime: {
      adapter: 'pi',
      kind: 'pi',
      image: { kind: 'reference', pullPolicy: 'never', ref: imageDigest },
      binaries: [{ id: 'shim', path: '/usr/local/bin/openkit-worker-shim' }],
    },
    sandbox: { network: [] },
  });
  const fileId = 'agents/agent_native.agent.jsonc';
  mkdirSync(join(root, 'config/agents'), { recursive: true });
  const path = join(root, 'config', fileId);
  writeFileSync(path, `// preserved comment\n${JSON.stringify(manifest)}`);
  const manager = createRuntimeConfigManager({
    dataRoot: null,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      dataRoot: null,
      agentManifests: [manifest],
    }),
  });
  const files = new RuntimeConfigFileService({
    dataRoot: root,
    workspaceIds: [],
    userId: actor.userId,
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const store = await createDemoStore({ dataRoot: root });
  const native = openNanoHostTestOwner();
  const service = createAgentNativeEnvironmentService({
    coreDb: db,
    readNanoHost: native.storage.owner.read,
    store,
    manager,
    filesForActor: () => files,
  });
  const candidate = {
    authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: `sha256:${'a'.repeat(64)}`,
    inputDigest: `sha256:${'b'.repeat(64)}`,
  };
  native.setup((sqlite) =>
    insertWorkerImageSettlementInTransaction(
      { sqlite },
      {
        ...candidate,
        requestId: '1'.repeat(64),
        operation: 'image.acquire',
        outcome: { kind: 'success', imageDigest },
      }
    )
  );
  return {
    root,
    db,
    native,
    path,
    fileId,
    manager,
    files,
    store,
    service,
    admit: () =>
      native.setup((sqlite) =>
        admitWorkerImageEnvironment({ sqlite }, candidate, { imageDigest, defaultsDigest, values })
      ),
  };
}

describe('Agent public native environment administration', () => {
  it('refuses unadmitted defaults and actors without current administrator authority', async () => {
    const f = await fixture();
    expect(() => f.service.view(actor, f.fileId)).toThrow(
      expect.objectContaining({
        code: 'worker_environment_preparation_required',
        status: 409,
        message:
          'Agent "agent_native" requires Worker environment preparation and activation before starting work; verified image defaults are unavailable.',
      })
    );
    await f.admit();
    expect(() =>
      f.service.view({ kind: 'session', userId: testEntityId('usr', 'foreign') }, f.fileId)
    ).toThrow();
    expect(f.service.view(actor, f.fileId)).toMatchObject({
      defaults: values,
      desired: { values: { DEFAULT: 'image', EMPTY: '' } },
      managedNames: ['HOME'],
      applied: [],
      reload: { matchesDesired: true },
    });
  });
  it('rejects stale identities and protected/null edits before existing file CAS or reload', async () => {
    const f = await fixture();
    await f.admit();
    const update = vi.spyOn(f.files, 'updateFile');
    const reload = vi.spyOn(f.manager, 'reload');
    const baseline = readFileSync(f.path, 'utf8');
    const request = {
      fileId: f.fileId,
      expectedRevision: f.files.readFile(f.fileId).file.revision!,
      imageDigest,
      defaultsDigest,
      environment: { DEFAULT: null },
    };
    for (const invalid of [
      { ...request, expectedRevision: 'stale' },
      { ...request, imageDigest: `sha256:${'e'.repeat(64)}` },
      { ...request, defaultsDigest: `sha256:${'f'.repeat(64)}` },
      { ...request, environment: { HOME: null } },
    ])
      await expect(f.service.update(actor, invalid)).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(readFileSync(f.path, 'utf8')).toBe(baseline);
  });
  it('reads pending/acknowledged/unknown projections from bindings and hides private sibling Threads', async () => {
    const f = await fixture();
    await f.admit();
    recordWorkspaceOwnerMembership({
      coreDb: f.db,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ownerUserId: actor.userId,
    });
    const thread = await f.store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Visible',
      'th_00000000-0000-7000-8000-000000000002'
    );
    const hidden = await f.store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Private sibling',
      'th_00000000-0000-7000-8000-000000000003',
      'conversation',
      { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000002' }
    );
    const now = '2026-10-01T00:00:00.000Z';
    const identity = {
      deploymentId: 'deployment-native',
      identityId: 'identity-native',
      targetId: 'target-native',
      observedAt: now,
    };
    const allocated = await f.native.transition({ kind: 'allocate', ...identity });
    const physicalEpoch = testEntityId('hepoch', 'epoch-a');
    await f.native.transition({
      kind: 'ready',
      ...identity,
      connectionGeneration: allocated.connectionGeneration,
      physicalEpoch,
      predecessorFenced: true,
      freshEmpty: true,
      ready: true,
    });
    const sandboxBindingRef = 'sandbox-binding-native';
    const sandboxCompatibilityKey = `sha256:${'b'.repeat(64)}`;
    f.native.setup((sqlite) => {
      const owner = { sqlite };
      const admitted = getNanoHostRuntimeTarget(owner, 'target-native');
      if (!admitted?.physicalEpoch)
        throw new Error('Native environment fixture has no admitted RuntimeTarget.');
      const placement = reserveTestNanoHostSandbox(sqlite, {
        target: admitted,
        attemptId: testEntityId('attempt', 'native-environment'),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        agentSessionId: testEntityId('as', 'native-environment'),
        now,
        projection: {
          sandboxBindingRef,
          sandboxIntegrationBindingRef: 'integration-native',
          sandboxCompatibilityKey,
          imageDigest,
          environmentClass: 'fixture',
          maxOpenSessions: 2,
          maxHarnesses: 2,
          maxActiveTurns: 1,
        },
      });
      const stored = getWorkerStorageBinding(owner, { storageRef: placement.storageRef });
      if (!stored)
        throw new Error('Native environment fixture reservation has no storage binding.');
      activateWorkerStorageAttachment(
        owner,
        admittingSandboxActivation(
          placement,
          stored,
          admitted.connectionGeneration,
          sandboxBindingRef,
          now
        )
      );
      createNanoHostHarnessRuntime(owner, {
        adapterId: 'pi',
        adapterVersion: 'test',
        harnessInstanceId: 'harness-native',
        harnessBindingRef: 'harness-binding-native',
        harnessCompatibilityKey: 'a'.repeat(64),
        sandboxRuntimeId: placement.sandboxRuntimeId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: 'integration-native',
        sandboxCompatibilityKey,
        originPhysicalEpoch: physicalEpoch,
        imageDigest,
        runtimeTargetId: 'target-native',
        timestamp: now,
      });
    });
    const environment = f.service.view(actor, f.fileId).desired;
    expect(() =>
      f.native.setup((sqlite) =>
        openNanoHostAgentSessionBinding(
          { sqlite },
          {
            agentSessionId: 'as_00000000-0000-7000-8000-000000000004',
            agentSessionRuntimeBindingId: 'binding-wrong-image',
            agentSessionCompatibilityKey: 'c'.repeat(64),
            effectiveSetupGeneration: 1,
            harnessInstanceId: 'harness-native',
            workspaceId: workspaceIdForOwner(thread.owner),
            threadId: thread.id,
            nativeEnvironment: {
              agentId: 'agent_native',
              ...environment,
              imageDigest: `sha256:${'e'.repeat(64)}`,
            },
            timestamp: now,
          }
        )
      )
    ).toThrow('measured Sandbox');
    for (const row of [thread, hidden])
      f.native.setup((sqlite) =>
        openNanoHostAgentSessionBinding(
          { sqlite },
          {
            agentSessionId: testEntityId('as', `as_${row.id.slice(3)}`),
            agentSessionRuntimeBindingId: `binding-${row.id}`,
            agentSessionCompatibilityKey: 'c'.repeat(64),
            effectiveSetupGeneration: 1,
            harnessInstanceId: 'harness-native',
            workspaceId: workspaceIdForOwner(row.owner),
            threadId: row.id,
            nativeEnvironment: { agentId: 'agent_native', ...environment },
            timestamp: now,
          }
        )
      );
    expect(f.service.view(actor, f.fileId).applied).toEqual([
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        state: 'pending',
        environment: null,
        matchesDesired: false,
      },
    ]);
    const body = {
      adapterId: 'pi',
      agentSessionCompatibilityKey: 'c'.repeat(64),
      agentSessionId: testEntityId('as', `as_${thread.id.slice(3)}`),
      agentSessionRuntimeBindingId: `binding-${thread.id}`,
      effectiveSetupGeneration: 1,
      resume: null,
      threadId: thread.id,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    for (const nativeEnvironment of [undefined, { DEFAULT: 'wrong', EMPTY: '' }])
      expect(() =>
        prepareNanoHostHarnessOperation(
          f.db,
          {
            harnessInstanceId: 'harness-native',
            operation: 'session.open',
            body: { ...body, ...(nativeEnvironment ? { nativeEnvironment } : {}) },
            timestamp: now,
          },
          { sqlite: f.native.sqlite }
        )
      ).toThrow('exact binding');
    f.native.setup((sqlite) =>
      sqlite
        .prepare(
          "UPDATE agent_session_runtime_bindings SET native_environment_applied = 1, lifecycle_state = 'open'"
        )
        .run()
    );
    expect(f.service.view(actor, f.fileId).applied).toEqual([
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        state: 'acknowledged',
        environment,
        matchesDesired: true,
      },
    ]);
    f.native.setup((sqlite) =>
      sqlite.prepare("UPDATE sandbox_runtime_records SET lifecycle_state = 'closed'").run()
    );
    expect(f.service.view(actor, f.fileId).applied[0]).toMatchObject({
      state: 'unknown',
      environment: null,
      matchesDesired: false,
    });
    f.native.setup((sqlite) =>
      sqlite.prepare("UPDATE sandbox_runtime_records SET lifecycle_state = 'open'").run()
    );
    f.native.setup((sqlite) =>
      sqlite.prepare('UPDATE nanohost_runtime_targets SET ready = 0').run()
    );
    expect(f.service.view(actor, f.fileId).applied[0]).toMatchObject({
      state: 'unknown',
      environment: null,
      matchesDesired: false,
    });
    f.native.setup((sqlite) =>
      sqlite
        .prepare('UPDATE nanohost_runtime_targets SET ready = 1, physical_epoch = ?')
        .run('b'.repeat(64))
    );
    expect(f.service.view(actor, f.fileId).applied[0]).toMatchObject({
      state: 'unknown',
      environment: null,
      matchesDesired: false,
    });
    f.native.setup((sqlite) =>
      sqlite.prepare('UPDATE nanohost_runtime_targets SET physical_epoch = ?').run(physicalEpoch)
    );
    f.native.setup((sqlite) =>
      sqlite.prepare("UPDATE agent_session_runtime_bindings SET cleanup_state = 'unknown'").run()
    );
    expect(f.service.view(actor, f.fileId).applied).toEqual([
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        state: 'unknown',
        environment: null,
        matchesDesired: false,
      },
    ]);
    f.native.setup((sqlite) =>
      sqlite
        .prepare(
          "UPDATE agent_session_runtime_bindings SET schema_version = 2, native_environment_json = '{' WHERE thread_id = ?"
        )
        .run(thread.id)
    );
    const retained = f.native.sqlite.serialize();
    expect(() => f.service.view(actor, f.fileId)).toThrow('Unsupported retained record format.');
    expect(f.native.sqlite.serialize().equals(retained)).toBe(true);
  });

  it('publishes typed private runtime environment operations and refuses non-administrators before reading values', async () => {
    const f = await fixture();
    await f.admit();
    let viewer = actor as import('../auth/identity.js').Actor;
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', async (c, next) => {
      c.set('actor', viewer);
      await next();
    });
    registerOperationJsonRoutes({
      app,
      coreDb: f.db,
      requestStore: () => f.store,
      runtimeConfigOperations: {
        nativeEnvironment: f.service,
        manager: f.manager,
        filesForActor: () => f.files,
      },
    });
    expect(
      (
        await app.request(
          ...operationRequest('runtime.agent-environment-read', { fileId: f.fileId })
        )
      ).status
    ).toBe(200);
    const response = await app.request(
      ...operationRequest(
        'runtime.agent-environment-update',
        {},
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            fileId: f.fileId,
            expectedRevision: f.files.readFile(f.fileId).file.revision,
            imageDigest,
            defaultsDigest,
            environment: { EMPTY: '' },
            note: 'inert request metadata',
          }),
        }
      )
    );
    expect(response.status).toBe(200);
    expect((await response.json()).overrides).toEqual({ EMPTY: '' });
    expect(readFileSync(f.path, 'utf8')).not.toContain('inert request metadata');
    viewer = { kind: 'session', userId: testEntityId('usr', 'foreign') };
    expect(
      (
        await app.request(
          ...operationRequest('runtime.agent-environment-read', { fileId: f.fileId })
        )
      ).status
    ).toBe(403);
  });

  it('persists literal overrides/removals through real CAS without claiming a failed reload or native application', async () => {
    const f = await fixture();
    await f.admit();
    const previous = f.files.readFile(f.fileId).file.revision!;
    const result = await f.service.update(actor, {
      fileId: f.fileId,
      expectedRevision: previous,
      imageDigest,
      defaultsDigest,
      environment: { DEFAULT: null, EMPTY: '', LITERAL: '$HOME\nx=y' },
    });
    expect(result.persistedRevision).not.toBe(previous);
    expect(result.desired.values).toEqual({ EMPTY: '', LITERAL: '$HOME\nx=y' });
    expect(result.reload.matchesDesired).toBe(false);
    expect(result.applied).toEqual([]);
    expect(f.manager.current().agentManifests[0]!.runtime.environment).toBeUndefined();
    expect(readFileSync(f.path, 'utf8')).toContain('// preserved comment');
    await expect(
      f.files.updateFile({ id: f.fileId, kind: 'agent', expectedRevision: previous, content: '{}' })
    ).rejects.toThrow();
    const restored = await f.service.update(actor, {
      fileId: f.fileId,
      expectedRevision: result.persistedRevision,
      imageDigest,
      defaultsDigest,
      environment: {},
    });
    expect(restored.desired.values).toEqual({ DEFAULT: 'image', EMPTY: '' });
    expect(restored.reload.matchesDesired).toBe(true);
  });
});
