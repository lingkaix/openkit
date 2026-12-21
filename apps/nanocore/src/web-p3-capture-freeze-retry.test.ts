import { resolve } from 'node:path';
import { WorkspaceFreezeRefusalSchema } from '@openkit/app-api-schemas';
import { afterAll, describe, expect, it } from 'vitest';
import { captureRetryContext } from './auth/capture-retry-context.js';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { workspaceDbPath } from './storage/fs-layout.js';
import { getRegisteredWorkspaceProductReader } from './storage/main-read-handles.js';
import { operationRequest } from './test-support/operation-request.js';
import { createCaptureFreezeHttpFixture } from './test-support/web-p3-capture-freeze-fixture.js';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function expectRetryableCaptureFreeze(
  response: Response,
  workspaceId: string,
  expectedRetryContext: string
): Promise<void> {
  const body = (await response.json()) as { code?: string; details?: unknown };
  expect(response.status).toBe(409);
  expect(body.code).toBe('workspace_frozen');
  const parsed = WorkspaceFreezeRefusalSchema.safeParse(body.details);
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    expect(parsed.data).toMatchObject({
      workspaceId,
      operation: 'capture',
      retryable: true,
    });
  }
  expect({
    retryAfter: response.headers.get('Retry-After'),
    retryContext: response.headers.get('x-openkit-retry-context'),
  }).toEqual({
    retryAfter: '1',
    retryContext: expectedRetryContext,
  });
}

async function expectNonRetryableFreeze(response: Response): Promise<void> {
  const body = (await response.json()) as { code?: string };
  expect(response.status).toBe(409);
  expect(body.code).toBe('workspace_frozen');
  expect({
    retryAfter: response.headers.get('Retry-After'),
    retryContext: response.headers.get('x-openkit-retry-context'),
  }).toEqual({
    retryAfter: null,
    retryContext: null,
  });
}

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
});

// Owner: packages/core-client/README.md (capture retry headers on active capture refusal), plan row web-p3-steer-notify-1216 (row 77 / freeze).
describe('WEB-P3 witness (row 77: capture-freeze retry headers during tryFreezeWorkspace acquisition)', () => {
  it('advertises Retry-After and x-openkit-retry-context while tryFreezeWorkspace awaits readBlockers', async () => {
    const fixture = await createCaptureFreezeHttpFixture();
    try {
      const expectedContext = captureRetryContext(fixture.localActor);
      expect(expectedContext).toMatch(/^[a-f0-9]{64}$/);

      const client = getControlStoreWorkerClient();
      const enteredBlockers = deferred();
      const releaseBlockers = deferred();

      const freezePromise = client.tryFreezeWorkspace(
        fixture.dataRoot,
        fixture.workspaceId,
        async () => {
          enteredBlockers.resolve();
          await releaseBlockers.promise;
          return [];
        }
      );

      let response: Response;
      try {
        await enteredBlockers.promise;
        response = await fixture.postThreadCreate();
      } finally {
        releaseBlockers.resolve();
      }

      const freeze = await freezePromise;
      expect(freeze.status).toBe('frozen');
      if (freeze.status === 'frozen') freeze.release();

      await expectRetryableCaptureFreeze(response, fixture.workspaceId, expectedContext!);

      const retried = await fixture.postThreadCreate({
        'x-openkit-retry-context': expectedContext!,
      });
      expect(retried.status).toBe(200);
    } finally {
      await fixture.dispose();
    }
  });

  it('advertises Retry-After and x-openkit-retry-context during tryFreezeWorkspaceAfterDrain preparation and blocker inspection', async () => {
    const fixture = await createCaptureFreezeHttpFixture();
    try {
      const expectedContext = captureRetryContext(fixture.localActor);
      expect(expectedContext).toMatch(/^[a-f0-9]{64}$/);

      const client = getControlStoreWorkerClient();
      const enteredPrepare = deferred();
      const releasePrepare = deferred();
      const enteredBlockers = deferred();
      const releaseBlockers = deferred();

      const freezePromise = client.tryFreezeWorkspaceAfterDrain(
        fixture.dataRoot,
        fixture.workspaceId,
        async () => {
          enteredPrepare.resolve();
          await releasePrepare.promise;
          return [];
        },
        async () => {
          enteredBlockers.resolve();
          await releaseBlockers.promise;
          return [];
        }
      );

      let duringPrepare: Response;
      let duringBlockers: Response;
      try {
        await enteredPrepare.promise;
        duringPrepare = await fixture.postThreadCreate();
        releasePrepare.resolve();

        await enteredBlockers.promise;
        duringBlockers = await fixture.postThreadCreate();
      } finally {
        releasePrepare.resolve();
        releaseBlockers.resolve();
      }

      const freeze = await freezePromise;
      expect(freeze.status).toBe('frozen');
      if (freeze.status === 'frozen') freeze.release();

      await expectRetryableCaptureFreeze(duringPrepare, fixture.workspaceId, expectedContext!);
      await expectRetryableCaptureFreeze(duringBlockers, fixture.workspaceId, expectedContext!);
    } finally {
      await fixture.dispose();
    }
  });

  it('control: advertises retry headers on an owned capture freeze and omits them on retained recovery or failed-prepare closures', async () => {
    const fixture = await createCaptureFreezeHttpFixture();
    try {
      const expectedContext = captureRetryContext(fixture.localActor);
      expect(expectedContext).toMatch(/^[a-f0-9]{64}$/);

      const client = getControlStoreWorkerClient();

      // Control 1: owned capture freeze (after #ownFreeze sets closure.owner) advertises retry headers.
      const owned = await client.tryFreezeWorkspace(
        fixture.dataRoot,
        fixture.workspaceId,
        async () => []
      );
      expect(owned.status).toBe('frozen');
      if (owned.status !== 'frozen') throw new Error('Expected owned capture freeze.');
      try {
        const duringOwned = await fixture.postThreadCreate();
        await expectRetryableCaptureFreeze(duringOwned, fixture.workspaceId, expectedContext!);
      } finally {
        owned.release();
      }

      // Control 2: failed prepare() leaves an ownerless closed gate that must NOT advertise Retry-After.
      const failedPrepare = await client.tryFreezeWorkspaceAfterDrain(
        fixture.dataRoot,
        fixture.workspaceId,
        async () => {
          throw new Error('simulated unknown physical stop');
        },
        async () => []
      );
      expect(failedPrepare.status).toBe('blocked');
      const afterFailedPrepare = await fixture.postThreadCreate();
      await expectNonRetryableFreeze(afterFailedPrepare);

      // Control 3: retained recovery closure (owner: null, origin set) must NOT advertise Retry-After.
      const fixture2 = await createCaptureFreezeHttpFixture();
      try {
        client.restoreWorkspaceRecoveryClosed(fixture2.dataRoot, fixture2.workspaceId, {
          admissionId: 'adm_control_recovery',
          scope: 'workspace',
          targetWorkspaceId: fixture2.workspaceId,
        });
        const duringRecovery = await fixture2.postThreadCreate();
        await expectNonRetryableFreeze(duringRecovery);
      } finally {
        await fixture2.dispose();
      }
    } finally {
      await fixture.dispose();
    }
  });
});

describe('automation.list during a held capture', () => {
  it('does not open a Main Workspace reader for a cold fenced list', async () => {
    const fixture = await createCaptureFreezeHttpFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
      const threadResponse = await fixture.postThreadCreate();
      expect(threadResponse.status, await threadResponse.clone().text()).toBe(200);
      const threadId = ((await threadResponse.json()) as { id: string }).id;
      const created = await fixture.app.request(
        ...operationRequest('automation.create', {
          workspaceId: fixture.workspaceId,
          name: 'Held schedule',
          intervalSeconds: 60,
          threadId,
          prompt: 'Work',
        })
      );
      expect(created.status, await created.clone().text()).toBe(201);
      const automationId = ((await created.json()) as { id: string }).id;
      const list = () => fixture.app.request(...operationRequest('automation.list', {}));
      const before = await list();
      expect(before.status, await before.clone().text()).toBe(200);
      const beforeBody = await before.json();
      expect(beforeBody).toMatchObject({ items: [{ id: automationId }] });

      const client = getControlStoreWorkerClient();
      const workspaceFile = workspaceDbPath(fixture.dataRoot, fixture.workspaceId);
      await client.close(`workspace:${workspaceFile}`);
      const mainReader = () => getRegisteredWorkspaceProductReader(resolve(workspaceFile));
      expect(mainReader()).toBeUndefined();

      let resolveBlockers = () => {};
      const blockers = new Promise<void>((resolveBlockersPromise) => {
        resolveBlockers = resolveBlockersPromise;
      });
      const freezePromise = client.tryFreezeWorkspace(
        fixture.dataRoot,
        fixture.workspaceId,
        async () => {
          await blockers;
          return [];
        }
      );
      try {
        expect(client.isWorkspaceMutationClosed(fixture.dataRoot, fixture.workspaceId)).toBe(true);
        const during = await list();
        expect(during.status, await during.clone().text()).toBe(503);
        await expect(during.json()).resolves.toMatchObject({
          code: 'unavailable',
          message: 'Workspace schedules are temporarily unavailable.',
        });
        expect(mainReader()).toBeUndefined();
        expect(client.isWorkspaceMutationClosed(fixture.dataRoot, fixture.workspaceId)).toBe(true);
      } finally {
        resolveBlockers();
        const freeze = await freezePromise;
        if (freeze.status === 'frozen') freeze.release();
      }

      const after = await list();
      expect(after.status, await after.clone().text()).toBe(200);
      expect(await after.json()).toEqual(beforeBody);
    } finally {
      await fixture.dispose();
    }
  });
});
