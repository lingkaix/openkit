import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import type { Actor } from './auth/identity.js';
import type { AuthVariables } from './auth/middleware.js';
import { AutomationStore } from './lib/automation-store.js';
import { registerOperationJsonRoutes } from './operation-json-routes.js';
import {
  createSchedulerAdmissionEntry,
  denySchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from './scheduler-records.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { nativeProductScope } from './storage/workspace-file-records.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

/** Current credentials and minimum child selectors at the native operation seam. */
describe('execution operation authority', () => {
  it.each(['session', 'token'] as const)(
    'uses current %s Workspace authority and preserves private child and revoked credential boundaries',
    async (kind) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-b9-authority-'));
      const coreDb = openCoreDb(dataRoot);
      try {
        applyMigrations(coreDb);
        const localUserId = ensureLocalUser(coreDb);
        const store = await createDemoStore({ dataRoot });
        recordWorkspaceOwnerMembership({
          coreDb,
          workspaceId: DEMO_WORKSPACE_ID,
          ownerUserId: localUserId,
        });
        const automationStore = new AutomationStore(coreDb);
        const automation = await automationStore.createAutomation(
          testEntityId('usr', 'user_other'),
          {
            workspaceId: DEMO_WORKSPACE_ID,
            name: 'Other owner',
            intervalSeconds: 60,
            threadId: DEMO_THREAD_ID,
            prompt: 'Work',
          }
        );
        const thread = await store.createThread(
          DEMO_WORKSPACE_ID,
          'Private queue',
          undefined,
          'conversation',
          {
            visibility: 'private',
            privateOwnerUserId: testEntityId('usr', 'user_other'),
          }
        );
        createSchedulerAdmissionEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: 'queue_admin',
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: thread.id,
          turnId: testEntityId('tu', 'turn_admin'),
          triggerActor: { kind: 'user', id: testEntityId('usr', 'user_other') },
          inputRef: schedulerFixtureInput(
            DEMO_WORKSPACE_ID,
            testEntityId('tu', 'turn_admin'),
            'Work'
          ),
          requestedAgentId: 'agent_codex_host',
        });
        denySchedulerAdmissionEntry(coreDb, {
          queueEntryId: 'queue_admin',
          denialReason: 'authority-denied',
        });
        let actor: Actor = { kind: 'session', userId: localUserId };
        const app = new Hono<{ Variables: AuthVariables }>();
        app.use('*', async (c, next) => {
          c.set('actor', actor);
          await next();
        });
        registerOperationJsonRoutes({
          app,
          coreDb,
          automationStore,
          requestStore: () => store,
          inflightCommands: new WeakMap(),
          repositoryWorkspaceDb: (id) => {
            const db = openWorkspaceDb(dataRoot, id);
            applyScopedMigrations(db);
            return db;
          },
        });
        const readAudit = () => {
          const db = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
          try {
            return listWorkspaceAuditEvents(db, DEMO_WORKSPACE_ID);
          } finally {
            db.sqlite.close();
          }
        };
        const memberEdit = await app.request(
          ...operationRequest('automation.update', {
            automationId: automation.id,
            expectedRevision: 1,
            name: 'Edited by Workspace owner',
          })
        );
        expect(memberEdit.status, await memberEdit.clone().text()).toBe(200);
        const edited = await automationStore.getAutomation(automation.id);
        expect(edited).toMatchObject({
          name: 'Edited by Workspace owner',
          revision: 2,
          responsibleUserId: testEntityId('usr', 'user_other'),
          actor: automation.actor,
        });
        expect(
          readAudit().find((event) => event.action === 'recurring.schedule.edit')?.actor
        ).toEqual({ kind: 'user', id: localUserId });
        const queueBefore = requireSchedulerAdmissionEntry(coreDb, 'queue_admin');
        const privateDenied = await app.request(
          ...operationRequest('scheduler.retry', {
            workspaceId: DEMO_WORKSPACE_ID,
            queueEntryId: 'queue_admin',
          })
        );
        expect(privateDenied.status).toBe(404);
        expect(requireSchedulerAdmissionEntry(coreDb, 'queue_admin')).toEqual(queueBefore);
        expect(await automationStore.getAutomation(automation.id)).toEqual(edited);
        const token = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: localUserId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        actor =
          kind === 'session'
            ? { kind, userId: localUserId, adminTokenId: token.record.tokenId }
            : {
                kind,
                userId: localUserId,
                tokenId: token.record.tokenId,
                tokenScope: 'server-admin',
                tokenWorkspaceIds: [],
              };
        const listed = await app.request(...operationRequest('automation.list', {}));
        const { authorization, ...projection } = edited;
        expect(authorization).toBeNull();
        await expect(listed.json()).resolves.toEqual({ items: [projection] });
        const queueList = await app.request(
          ...operationRequest('scheduler.list', { workspaceId: DEMO_WORKSPACE_ID })
        );
        expect(
          (await queueList.json()).items.map((row: { queueEntryId: string }) => row.queueEntryId)
        ).toEqual(['queue_admin']);
        const update = await app.request(
          ...operationRequest('automation.update', {
            automationId: automation.id,
            expectedRevision: 2,
            status: 'active',
            scheduledAt: '2999-01-01T00:00:00.000Z',
          })
        );
        expect(update.status).toBe(200);
        const retried = await app.request(
          ...operationRequest('scheduler.retry', {
            workspaceId: DEMO_WORKSPACE_ID,
            queueEntryId: 'queue_admin',
          })
        );
        expect(retried.status).toBe(200);
        const updated = await automationStore.getAutomation(automation.id);
        const retriedRow = requireSchedulerAdmissionEntry(coreDb, 'queue_admin');
        revokeOpenKitAccessTokenRecord(coreDb, token.record.tokenId);
        const deletion = await app.request(
          ...operationRequest('automation.delete', { automationId: automation.id })
        );
        expect(deletion.status).toBe(kind === 'token' ? 403 : 204);
        if (kind === 'session') {
          expect(await automationStore.getAutomation(automation.id)).toMatchObject({
            status: 'deleted',
            responsibleUserId: testEntityId('usr', 'user_other'),
            actor: automation.actor,
          });
          expect(
            readAudit().find((event) => event.action === 'recurring.schedule.delete')?.actor
          ).toEqual({ kind: 'user', id: localUserId });
        } else {
          expect(await automationStore.getAutomation(automation.id)).toEqual(updated);
        }
        const cancelled = await app.request(
          ...operationRequest('scheduler.cancel', {
            workspaceId: DEMO_WORKSPACE_ID,
            queueEntryId: 'queue_admin',
          })
        );
        expect(cancelled.status).toBe(kind === 'token' ? 403 : 404);
        expect(requireSchedulerAdmissionEntry(coreDb, 'queue_admin')).toEqual(retriedRow);
      } finally {
        await disposeTestStore(dataRoot, coreDb);
      }
    }
  );

  it.each(['session', 'token'] as const)(
    'reports automation.list unavailable while capture holds the Workspace for a %s actor',
    async (kind) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-automation-list-capture-'));
      const coreDb = openCoreDb(dataRoot);
      const client = getControlStoreWorkerClient();
      const openWorkspace = vi.spyOn(client, 'open');
      const readWorkspace = vi.spyOn(client, 'automationScanner');
      try {
        applyMigrations(coreDb);
        const localUserId = ensureLocalUser(coreDb);
        const store = await createDemoStore({ dataRoot });
        recordWorkspaceOwnerMembership({
          coreDb,
          workspaceId: DEMO_WORKSPACE_ID,
          ownerUserId: localUserId,
        });
        const automationStore = new AutomationStore(coreDb);
        const automation = await automationStore.createAutomation(localUserId, {
          workspaceId: DEMO_WORKSPACE_ID,
          name: 'Held schedule',
          intervalSeconds: 60,
          threadId: DEMO_THREAD_ID,
          prompt: 'Work',
        });
        const token = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: localUserId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        const actor: Actor =
          kind === 'session'
            ? { kind, userId: localUserId, adminTokenId: token.record.tokenId }
            : {
                kind,
                userId: localUserId,
                tokenId: token.record.tokenId,
                tokenScope: 'server-admin',
                tokenWorkspaceIds: [],
              };
        const app = new Hono<{ Variables: AuthVariables }>();
        app.use('*', async (c, next) => {
          c.set('actor', actor);
          await next();
        });
        registerOperationJsonRoutes({
          app,
          coreDb,
          automationStore,
          requestStore: () => store,
          inflightCommands: new WeakMap(),
          repositoryWorkspaceDb: (id) => {
            const db = openWorkspaceDb(dataRoot, id);
            applyScopedMigrations(db);
            return db;
          },
        });
        const workspaceFile = nativeProductScope(dataRoot, {
          kind: 'workspace',
          workspaceId: DEMO_WORKSPACE_ID,
        }).path;
        const list = () => app.request(...operationRequest('automation.list', {}));
        const expectSameItem = async () => {
          const response = await list();
          expect(response.status, await response.clone().text()).toBe(200);
          await expect(response.json()).resolves.toMatchObject({
            items: [{ id: automation.id }],
          });
        };
        const hold = async () => {
          let resolveBlockers = () => {};
          const blockers = new Promise<void>((resolve) => {
            resolveBlockers = resolve;
          });
          let entered = () => {};
          const enteredBlockers = new Promise<void>((resolve) => {
            entered = resolve;
          });
          const freezePromise = client.tryFreezeWorkspace(dataRoot, DEMO_WORKSPACE_ID, async () => {
            entered();
            await blockers;
            return [];
          });
          try {
            const reached = await Promise.race([
              enteredBlockers.then(() => 'entered' as const),
              freezePromise.then(() => 'finished' as const),
            ]);
            expect(reached).toBe('entered');
            const opens = openWorkspace.mock.calls.length;
            const reads = readWorkspace.mock.calls.length;
            expect(client.isWorkspaceMutationClosed(dataRoot, DEMO_WORKSPACE_ID)).toBe(true);
            const during = await list();
            const created = await app.request(
              ...operationRequest('automation.create', {
                workspaceId: DEMO_WORKSPACE_ID,
                name: 'During capture',
                intervalSeconds: 60,
                threadId: DEMO_THREAD_ID,
                prompt: 'Work',
              })
            );
            const updated = await app.request(
              ...operationRequest('automation.update', {
                automationId: automation.id,
                expectedRevision: 1,
                name: 'During capture',
              })
            );
            const deleted = await app.request(
              ...operationRequest('automation.delete', { automationId: automation.id })
            );
            expect(during.status, await during.clone().text()).toBe(503);
            await expect(during.json()).resolves.toMatchObject({
              code: 'unavailable',
              message: 'Workspace schedules are temporarily unavailable.',
            });
            expect(created.status, await created.clone().text()).toBe(409);
            await expect(created.json()).resolves.toMatchObject({ code: 'workspace_frozen' });
            expect(updated.status, await updated.clone().text()).toBe(503);
            await expect(updated.json()).resolves.toMatchObject({
              code: 'operation_storage_unavailable',
            });
            expect(deleted.status, await deleted.clone().text()).toBe(503);
            await expect(deleted.json()).resolves.toMatchObject({
              code: 'operation_storage_unavailable',
            });
            expect(openWorkspace.mock.calls.length).toBe(opens);
            expect(readWorkspace.mock.calls.length).toBe(reads);
          } finally {
            resolveBlockers();
            const freeze = await freezePromise;
            if (freeze.status === 'frozen') freeze.release();
          }
          expect(client.isWorkspaceMutationClosed(dataRoot, DEMO_WORKSPACE_ID)).toBe(false);
        };
        await expectSameItem();
        await hold();
        await expectSameItem();
        await client.close(`workspace:${workspaceFile}`);
        await hold();
        await expectSameItem();
      } finally {
        vi.restoreAllMocks();
        await disposeTestStore(dataRoot, coreDb);
      }
    }
  );

  it.each(['session', 'token'] as const)(
    'reports automation.history unavailable when capture starts during the second lineage lookup for a %s actor',
    async (kind) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-automation-history-capture-'));
      const coreDb = openCoreDb(dataRoot);
      const client = getControlStoreWorkerClient();
      try {
        applyMigrations(coreDb);
        const localUserId = ensureLocalUser(coreDb);
        const store = await createDemoStore({ dataRoot });
        recordWorkspaceOwnerMembership({
          coreDb,
          workspaceId: DEMO_WORKSPACE_ID,
          ownerUserId: localUserId,
        });
        const automationStore = new AutomationStore(coreDb);
        const automation = await automationStore.createAutomation(localUserId, {
          workspaceId: DEMO_WORKSPACE_ID,
          name: 'Held schedule',
          intervalSeconds: 60,
          threadId: DEMO_THREAD_ID,
          prompt: 'Work',
        });
        const token = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: localUserId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        const actor: Actor =
          kind === 'session'
            ? { kind, userId: localUserId, adminTokenId: token.record.tokenId }
            : {
                kind,
                userId: localUserId,
                tokenId: token.record.tokenId,
                tokenScope: 'server-admin',
                tokenWorkspaceIds: [],
              };
        const app = new Hono<{ Variables: AuthVariables }>();
        app.use('*', async (c, next) => {
          c.set('actor', actor);
          await next();
        });
        registerOperationJsonRoutes({
          app,
          coreDb,
          automationStore,
          requestStore: () => store,
          inflightCommands: new WeakMap(),
          repositoryWorkspaceDb: (id) => {
            const db = openWorkspaceDb(dataRoot, id);
            applyScopedMigrations(db);
            return db;
          },
        });
        const history = () =>
          app.request(...operationRequest('automation.history', { automationId: automation.id }));
        const before = await history();
        expect(before.status, await before.clone().text()).toBe(200);
        const beforeBody = await before.json();
        const scan = client.automationScanner.bind(client);
        let lineageCalls = 0;
        const posted: string[] = [];
        let freeze: ReturnType<typeof client.tryFreezeWorkspaceAfterDrain> | undefined;
        const scanner = vi
          .spyOn(client, 'automationScanner')
          .mockImplementation(async (database, command) => {
            posted.push(command.action);
            // The second lineage is already admitted. Close new admission before its reply.
            if (command.action === 'lineage' && ++lineageCalls === 2) {
              freeze = client.tryFreezeWorkspaceAfterDrain(
                dataRoot,
                DEMO_WORKSPACE_ID,
                async () => [],
                async () => []
              );
            }
            return scan(database, command);
          });
        try {
          const during = await history();
          expect(during.status, await during.clone().text()).toBe(503);
          await expect(during.json()).resolves.toMatchObject({
            code: 'unavailable',
            message: 'Workspace schedules are temporarily unavailable.',
          });
          expect(lineageCalls).toBe(2);
          expect(posted).toEqual(['lineage', 'lineage']);
          expect(client.isWorkspaceMutationClosed(dataRoot, DEMO_WORKSPACE_ID)).toBe(true);
        } finally {
          scanner.mockRestore();
          const admission = freeze ? await freeze : undefined;
          if (admission?.status === 'frozen') admission.release();
        }
        expect(client.isWorkspaceMutationClosed(dataRoot, DEMO_WORKSPACE_ID)).toBe(false);
        const after = await history();
        expect(after.status, await after.clone().text()).toBe(200);
        expect(await after.json()).toEqual(beforeBody);
      } finally {
        vi.restoreAllMocks();
        await disposeTestStore(dataRoot, coreDb);
      }
    }
  );
});
