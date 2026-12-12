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
import {
  admitWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
} from '../runtime/worker-image-settlements-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { joinSandboxParticipantInTransaction } from '../storage/sandbox-participant-native.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { operationRequest } from '../test-support/operation-request.js';
import { prepareTestReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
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
    f.native.setup((sqlite) =>
      sqlite
        .prepare(
          `INSERT INTO nanohost_runtime_targets (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state) VALUES ('target-native', 'identity-native', 'deployment-native', 1, 1, 1, 1, ?, ?, 1, 'Online')`
        )
        .run('hepoch_019af584-0000-7abc-8123-456789abcdef', now)
    );
    const runtime = {
      maxActiveTurns: 2,
      adapterId: 'pi',
      adapterVersion: 'test',
      harnessInstanceId: 'harness-native',
      harnessBindingRef: 'harness-binding-native',
      harnessCompatibilityKey: 'a'.repeat(64),
      sandboxRuntimeId: testEntityId('sbxi', 'sandbox-native'),
      sandboxBindingRef: 'sandbox-binding-native',
      sandboxIntegrationBindingRef: 'integration-native',
      sandboxCompatibilityKey: 'b'.repeat(64),
      originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      imageDigest,
      runtimeTargetId: 'target-native',
      timestamp: now,
    } as const;
    f.native.setup((sqlite) => {
      prepareTestReadySandbox(sqlite, runtime);
      createNanoHostHarnessRuntime({ sqlite }, runtime);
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
      f.native.setup((sqlite) => {
        const handle = {
          agentSessionId: testEntityId('as', `as_${row.id.slice(3)}`),
          agentSessionRuntimeBindingId: `binding-${row.id}`,
          agentSessionCompatibilityKey: 'c'.repeat(64),
          effectiveSetupGeneration: 1,
          harnessInstanceId: 'harness-native',
          workspaceId: workspaceIdForOwner(row.owner),
          threadId: row.id,
          nativeEnvironment: { agentId: 'agent_native', ...environment },
          timestamp: now,
        };
        openNanoHostAgentSessionBinding({ sqlite }, handle);
        joinSandboxParticipantInTransaction(sqlite, {
          ...handle,
          sandboxRuntimeId: runtime.sandboxRuntimeId,
          participantId: testEntityId('sp', row.id),
          dbGeneration: 1,
          agentId: 'agent_native',
          turnId: testEntityId('tu', row.id),
          runOccurrenceId: `run-${row.id}`,
          principalId: actor.userId,
          role: 'worker',
          sharingGroup: row.id,
          exposureDigest: 'digest',
          exposureVersion: '1',
          physicalGroupId: row.id,
          originalLaunchRef: `launch-${row.id}`,
          launchSpecDigest: 'spec',
          originalPlacementRef: `placement-${row.id}`,
          attemptId: testEntityId('attempt', row.id),
          harnessSequence: 1,
        });
      });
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
      sqlite.prepare('UPDATE harness_handles SET native_environment_applied = 1').run()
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
      sqlite.prepare("UPDATE sandbox_runtime_records SET lifecycle_state = 'stopped'").run()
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
      sqlite
        .prepare('UPDATE nanohost_runtime_targets SET physical_epoch = ?')
        .run('hepoch_019af584-0000-7abc-8123-456789abcdef')
    );
    f.native.setup((sqlite) =>
      sqlite.prepare("UPDATE harness_handles SET cleanup_state = 'unknown'").run()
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
          "UPDATE harness_handles SET schema_version = 2, native_environment_json = '{' WHERE thread_id = ?"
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
