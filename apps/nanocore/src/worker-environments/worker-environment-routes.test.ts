import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IdleStopWorkerEnvironmentResponse } from '@openkit/app-api-schemas';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import type { WorkerStorageBinding } from '../runtime/worker-storage-bindings.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createTestSessionActor } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createWorkerEnvironmentIdleStopOperation,
  type WorkerEnvironmentIdleStopOwner,
  type WorkerEnvironmentIdleStopPreview,
  WorkerEnvironmentOperationError,
  type WorkerEnvironmentOperations,
} from './worker-environment-operations.js';

const fixtures: Array<{ coreDb: CoreDb; dataRoot: string }> = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const { coreDb, dataRoot } of fixtures.splice(0)) {
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
/** Uses real admission and explicit membership for the isolated family owner. */
async function registerFamilyFixture(input: {
  app: Hono<{ Variables: AuthVariables }>;
  operations: WorkerEnvironmentOperations | null;
  prepare?: NonNullable<
    Parameters<typeof registerOperationJsonRoutes>[0]['workerEnvironmentServices']
  >['prepare'];
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-b10-routes-'));
  const coreDb = openCoreDb(dataRoot);
  fixtures.push({ coreDb, dataRoot });
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  registerOperationJsonRoutes({
    app: input.app,
    coreDb,
    store,
    requestStore: () => store,
    workerEnvironmentServices: {
      operations: input.operations,
      prepare: input.prepare,
    },
  });
  return { coreDb, store };
}

const STORAGE_REF = 'wst_00000000-0000-7b39-9ec2-cb19893c9f63';
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

/** Creates an isolated route surface with one authenticated local actor. */
async function fixture() {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (context, next) => {
    context.set('actor', { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' });
    await next();
  });
  const operations: WorkerEnvironmentOperations = {
    list: vi.fn(() => ({ items: [], nextCursor: null })),
    select: vi.fn(() => {
      throw new Error('Not exercised.');
    }),
    status: vi.fn(async () => {
      throw new Error('Not exercised.');
    }),
    purge: vi.fn(async (_context, input) => ({
      environment: null,
      outcome: 'purged',
      requestId: input.requestId,
      storageRef: input.storageRef,
    })),
  };
  await registerFamilyFixture({ app, operations });
  return { app, operations };
}

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const MEMBER_ID = testEntityId('usr', 'idle-stop-member');
const AFFECTED_THREAD_ID = testEntityId('th', 'idle-stop-affected');
const IDLE_STOP_REQUEST = { requestId: REQUEST_ID, storageRef: STORAGE_REF, expectedRevision: 4 };

/** Supplies admitted shared-source evidence only in the fake owner, never by publishing private rows. */
async function idleStopFixture() {
  const app = new Hono<{ Variables: AuthVariables }>();
  let actor: Actor;
  let authorized = true;
  let current = true;
  let result: IdleStopWorkerEnvironmentResponse | null = null;
  const binding: WorkerStorageBinding = {
    storageRef: STORAGE_REF,
    workspaceId: WORKSPACE_ID,
    revision: 4,
    attachmentGeneration: 2,
    state: 'attached',
    currentSandboxBindingRef: 'resident-original',
    currentAgentSessionId: testEntityId('as', 'original'),
    currentThreadId: AFFECTED_THREAD_ID,
    currentWorkSlotRef: 'original-slot',
    deploymentId: 'deployment-original',
    runtimeTargetId: 'target-original',
    scopeDigest: `sha256:${'a'.repeat(64)}`,
    layoutDigest: `sha256:${'b'.repeat(64)}`,
    layout: {
      family: null,
      version: null,
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    targets: [{ target: '/workspace', volumeRef: 'original-volume' }],
    contributors: [
      {
        attachmentGeneration: 2,
        contributorRef: 'original-contributor',
        createdAt: '2026-09-10T00:00:00.000Z',
        goalId: null,
        purpose: 'work',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        storageRef: STORAGE_REF,
        taskId: null,
        threadId: AFFECTED_THREAD_ID,
        workspaceId: WORKSPACE_ID,
        workSlotRef: 'original-slot',
      },
    ],
    createdAt: '2026-09-10T00:00:00.000Z',
    updatedAt: '2026-09-10T00:00:00.000Z',
    purgedAt: null,
  };
  const preview: WorkerEnvironmentIdleStopPreview = {
    request: IDLE_STOP_REQUEST,
    binding,
    affectedThreadIds: [AFFECTED_THREAD_ID],
    get result() {
      return result;
    },
    authorizeAffectedWork: () => authorized,
    isCurrent: () => current,
  };
  const effect = vi.fn(() => ({
    ...IDLE_STOP_REQUEST,
    affectedThreadIds: [AFFECTED_THREAD_ID],
    outcome: 'stopped' as const,
  }));
  const owner: WorkerEnvironmentIdleStopOwner = {
    inspect: vi.fn(async () => preview),
    retire: vi.fn(async ({ authorize }) => {
      if (!authorize())
        throw new WorkerEnvironmentOperationError('not_found', 'Worker environment was not found.');
      result ??= effect();
      return result;
    }),
  };
  const { coreDb } = await registerFamilyFixture({ app, operations: null });
  const now = '2026-09-10T00:00:00.000Z';
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (id, kind, email, display_name, status, created_at, updated_at) VALUES (?, 'human', 'idle-stop@example.test', 'Idle stop member', 'active', ?, ?)`
    )
    .run(MEMBER_ID, now, now);
  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
    )
    .run(WORKSPACE_ID, MEMBER_ID, now, now, now);
  actor = createTestSessionActor(coreDb, MEMBER_ID);
  const operation = createWorkerEnvironmentIdleStopOperation({ coreDb, retirementOwner: owner });
  return {
    owner,
    preview,
    binding,
    effect,
    coreDb,
    setAuthorized(value: boolean) {
      authorized = value;
    },
    setCurrent(value: boolean) {
      current = value;
    },
    revoke() {
      coreDb.sqlite
        .prepare(
          `UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE workspace_id = ? AND user_id = ?`
        )
        .run(now, WORKSPACE_ID, MEMBER_ID);
    },
    call(request = IDLE_STOP_REQUEST) {
      return operation({ actor, workspaceId: WORKSPACE_ID }, request);
    },
  };
}

describe('Worker environment idle-stop admission', () => {
  it('delivers the exact non-creator member request and full preview to one fake retirement owner', async () => {
    const fixture = await idleStopFixture();
    await expect(fixture.call()).resolves.toEqual({
      ...IDLE_STOP_REQUEST,
      affectedThreadIds: [AFFECTED_THREAD_ID],
      outcome: 'stopped',
    });
    expect(fixture.owner.retire).toHaveBeenCalledExactlyOnceWith({
      context: { actor: expect.objectContaining({ userId: MEMBER_ID }), workspaceId: WORKSPACE_ID },
      request: IDLE_STOP_REQUEST,
      preview: fixture.preview,
      authorize: expect.any(Function),
    });
    expect(fixture.effect).toHaveBeenCalledTimes(1);
  });

  it.each(['association', 'revision', 'attachment'] as const)(
    'refuses a stale %s before retirement',
    async (kind) => {
      const fixture = await idleStopFixture();
      if (kind === 'association')
        Object.assign(fixture.binding, { storageRef: testEntityId('wst', 'other') });
      if (kind === 'revision') Object.assign(fixture.binding, { revision: 5 });
      if (kind === 'attachment') fixture.setCurrent(false);
      await expect(fixture.call()).rejects.toMatchObject({ code: 'revision_conflict' });
      expect(fixture.owner.retire).not.toHaveBeenCalled();
    }
  );

  it('withholds private or unadmitted affected-work details and performs no retirement', async () => {
    const fixture = await idleStopFixture();
    fixture.setAuthorized(false);
    const error = await refusal(fixture.call());
    expect(error).toMatchObject({ code: 'not_found' });
    expect(error.message).not.toContain(AFFECTED_THREAD_ID);
    expect(fixture.owner.retire).not.toHaveBeenCalled();
  });

  it('rechecks membership after preview and before delivering retirement', async () => {
    const fixture = await idleStopFixture();
    vi.mocked(fixture.owner.inspect).mockImplementationOnce(async () => {
      await Promise.resolve();
      fixture.revoke();
      return fixture.preview;
    });
    await expect(fixture.call()).rejects.toMatchObject({ code: 'workspace_access_denied' });
    expect(fixture.owner.retire).not.toHaveBeenCalled();
    expect(fixture.effect).not.toHaveBeenCalled();
  });

  it('supplies a live effect guard rather than caching preview authority', async () => {
    const fixture = await idleStopFixture();
    vi.mocked(fixture.owner.retire).mockImplementationOnce(async ({ authorize }) => {
      fixture.revoke();
      expect(authorize()).toBe(false);
      throw new WorkerEnvironmentOperationError(
        'workspace_access_denied',
        'Workspace access denied.'
      );
    });
    await expect(fixture.call()).rejects.toMatchObject({ code: 'workspace_access_denied' });
    expect(fixture.effect).not.toHaveBeenCalled();
  });

  it('replays only the original result after a successor and rejects same-key target changes', async () => {
    const fixture = await idleStopFixture();
    const original = await fixture.call();
    fixture.setCurrent(false);
    await expect(fixture.call()).resolves.toEqual(original);
    await expect(
      fixture.call({
        ...IDLE_STOP_REQUEST,
        storageRef: testEntityId('wst', 'successor'),
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    expect(fixture.owner.retire).toHaveBeenCalledTimes(1);
    expect(fixture.effect).toHaveBeenCalledTimes(1);
    fixture.setAuthorized(false);
    await expect(fixture.call()).rejects.toMatchObject({ code: 'not_found' });
    expect(fixture.owner.retire).toHaveBeenCalledTimes(1);
  });

  it('rechecks affected-work authority before disclosing a completed result', async () => {
    const fixture = await idleStopFixture();
    vi.mocked(fixture.owner.retire).mockImplementationOnce(async () => {
      fixture.setAuthorized(false);
      return { ...IDLE_STOP_REQUEST, affectedThreadIds: [AFFECTED_THREAD_ID], outcome: 'stopped' };
    });
    const error = await refusal(fixture.call());
    expect(error).toMatchObject({ code: 'not_found' });
    expect(error.message).not.toContain(AFFECTED_THREAD_ID);
  });

  it('does not redispatch a same-key duplicate while its original result is pending', async () => {
    const fixture = await idleStopFixture();
    let delivered!: () => void;
    const delivery = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(fixture.owner.retire).mockImplementationOnce(async ({ authorize }) => {
      expect(authorize()).toBe(true);
      delivered();
      await barrier;
      return { ...IDLE_STOP_REQUEST, affectedThreadIds: [AFFECTED_THREAD_ID], outcome: 'stopped' };
    });
    const original = fixture.call();
    try {
      await delivery;
      vi.mocked(fixture.owner.inspect).mockResolvedValueOnce({
        ...fixture.preview,
        result: {
          ...IDLE_STOP_REQUEST,
          affectedThreadIds: [AFFECTED_THREAD_ID],
          outcome: 'recovery_required',
        },
      });
      await expect(fixture.call()).resolves.toMatchObject({
        ...IDLE_STOP_REQUEST,
        outcome: 'recovery_required',
      });
      expect(fixture.owner.retire).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await expect(original).resolves.toMatchObject({ outcome: 'stopped' });
    }
  });

  it.each([1000, 1001])(
    'checks the full %i-Thread preview bound before retirement',
    async (count) => {
      const fixture = await idleStopFixture();
      const affectedThreadIds = Array.from({ length: count }, (_, index) =>
        testEntityId('th', `idle-stop-bound-${index}`)
      );
      vi.mocked(fixture.owner.inspect).mockResolvedValueOnce({
        ...fixture.preview,
        affectedThreadIds,
      });
      fixture.effect.mockReturnValue({
        ...IDLE_STOP_REQUEST,
        affectedThreadIds,
        outcome: 'stopped',
      });
      if (count === 1000) {
        await expect(fixture.call()).resolves.toMatchObject({ affectedThreadIds });
        expect(fixture.owner.retire).toHaveBeenCalledTimes(1);
        expect(fixture.effect).toHaveBeenCalledTimes(1);
      } else {
        await expect(fixture.call()).rejects.toMatchObject({ code: 'unavailable' });
        expect(fixture.owner.retire).not.toHaveBeenCalled();
        expect(fixture.effect).not.toHaveBeenCalled();
      }
    }
  );

  it('replays the original group order after preview reordering but refuses changed membership', async () => {
    const fixture = await idleStopFixture();
    const sibling = testEntityId('th', 'idle-stop-sibling');
    const affectedThreadIds = [AFFECTED_THREAD_ID, sibling];
    vi.mocked(fixture.owner.inspect).mockResolvedValueOnce({
      ...fixture.preview,
      affectedThreadIds,
    });
    fixture.effect.mockReturnValue({ ...IDLE_STOP_REQUEST, affectedThreadIds, outcome: 'stopped' });
    const original = await fixture.call();
    fixture.setCurrent(false);
    vi.mocked(fixture.owner.inspect).mockResolvedValueOnce({
      ...fixture.preview,
      affectedThreadIds: [sibling, AFFECTED_THREAD_ID],
    });
    await expect(fixture.call()).resolves.toEqual(original);
    for (const changed of [
      [sibling, testEntityId('th', 'idle-stop-replacement')],
      [sibling, sibling],
    ]) {
      vi.mocked(fixture.owner.inspect).mockResolvedValueOnce({
        ...fixture.preview,
        affectedThreadIds: changed,
      });
      await expect(fixture.call()).rejects.toMatchObject({ code: 'unavailable' });
    }
    expect(fixture.owner.retire).toHaveBeenCalledTimes(1);
    expect(fixture.effect).toHaveBeenCalledTimes(1);
  });

  it('refuses an owner result with different original lineage before disclosure', async () => {
    const fixture = await idleStopFixture();
    vi.mocked(fixture.owner.retire).mockResolvedValueOnce({
      ...IDLE_STOP_REQUEST,
      storageRef: testEntityId('wst', 'wrong-result'),
      affectedThreadIds: [AFFECTED_THREAD_ID],
      outcome: 'stopped',
    });
    await expect(fixture.call()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

/** Returns the rejection from one seam call. A resolved call is a failed witness. */
async function refusal(pending: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await pending;
  } catch (error) {
    if (error instanceof Error) return error as Error & { code?: string };
  }
  throw new Error('Idle-stop call resolved.');
}

describe('Worker environment routes', () => {
  it('keeps list registered when its backing owner is unavailable', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', async (context, next) => {
      context.set('actor', { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' });
      await next();
    });
    await registerFamilyFixture({ app, operations: null });

    const response = await app.request(
      ...operationRequest('worker-environment.list', { workspaceId: WORKSPACE_ID })
    );
    expect(response.status, await response.clone().text()).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'worker_environment_unavailable',
    });
  });

  it('parses bounded list pagination before invoking the shared operation', async () => {
    const { app, operations } = await fixture();
    const response = await app.request(
      ...operationRequest('worker-environment.list', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        limit: 12,
      })
    );

    expect(response.status).toBe(200);
    expect(operations.list).toHaveBeenCalledWith(
      {
        actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      },
      { limit: 12 }
    );
  });

  it('rejects a purge confirmation/logical reference mismatch before any destructive operation', async () => {
    const { app, operations } = await fixture();
    const otherRef = 'wst_00000000-0000-70f5-ad2b-7e500cbfa6ba';
    const response = await app.request(
      ...operationRequest(
        'worker-environment.purge',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', storageRef: STORAGE_REF },
        {
          body: JSON.stringify({
            confirmation: `purge-worker-environment:${otherRef}:4`,
            expectedRevision: 4,
            requestId: REQUEST_ID,
            storageRef: otherRef,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );

    expect(response.status).toBe(400);
    expect(operations.purge).not.toHaveBeenCalled();
  });

  it('rejects an invalid status reference before invoking the shared operation', async () => {
    const { app, operations } = await fixture();
    const response = await app.request(
      ...operationRequest('worker-environment.status', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        storageRef: 'not-a-storage-ref',
      })
    );

    expect(response.status).toBe(400);
    expect(operations.status).not.toHaveBeenCalled();
  });

  it('keeps preparation and activation visibly unavailable until their owners are composed', async () => {
    const { app } = await fixture();
    const response = await app.request(
      ...operationRequest(
        'worker-environment.recover',
        {},
        {
          body: JSON.stringify({
            administrationThreadId: testEntityId('th', 'thread_admin'),
            requestId: REQUEST_ID,
            recoverFrom: {
              artifactId: testEntityId('ar', 'artifact_candidate'),
              artifactVersion: 1,
              contentDigest: `sha256:${'b'.repeat(64)}`,
            },
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'worker_environment_unavailable',
    });
  });
  it('dispatches exact global recovery input with the current actor and preserves recovery refusal', async () => {
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', async (context, next) => {
      context.set('actor', { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' });
      await next();
    });
    const prepare = vi.fn(async () => {
      throw new WorkerEnvironmentOperationError(
        'recovery_required',
        'Image result is unavailable.'
      );
    });
    await registerFamilyFixture({ app, operations: null, prepare });
    const input = {
      administrationThreadId: testEntityId('th', 'thread_admin'),
      requestId: REQUEST_ID,
      recoverFrom: {
        artifactId: testEntityId('ar', 'artifact_candidate'),
        artifactVersion: 1,
        contentDigest: `sha256:${'b'.repeat(64)}`,
      },
    };
    const response = await app.request(
      ...operationRequest(
        'worker-environment.recover',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        }
      )
    );
    expect(response.status).toBe(409);
    expect(prepare).toHaveBeenCalledWith(
      { actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } },
      { ...input, mode: 'recover' }
    );
    await expect(response.json()).resolves.toMatchObject({ code: 'recovery_required' });
  });
});
