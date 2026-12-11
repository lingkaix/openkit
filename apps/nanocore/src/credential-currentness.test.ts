import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdministratorCleanupOperationImplementations } from './administrator-cleanup-operations.js';
import { createBetterAuth } from './auth/better-auth.js';
import type { Actor } from './auth/identity.js';
import type { AuthVariables } from './auth/middleware.js';
import * as authorizer from './auth/operation-authorizer.js';
import { type FsStore, quickChatWorkspaceIdForUser } from './lib/store.js';
import { createOperationEngine } from './operation-invocation.js';
import { registerRetainedOperationRoutes } from './operation-json-routes.js';
import * as retrievalKnowledge from './retrieval-knowledge-adapter.js';
import type { CoreDb } from './storage/db.js';
import { ensureLocalUser } from './test-support/local-user.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  deleteTestAuthSession,
  disposeTestStore,
} from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { createWorkspaceOperationImplementations } from './workspace-operation-implementations.js';

interface CredentialFixture {
  readonly actor: Actor;
  readonly coreDb: CoreDb;
  readonly dataRoot: string;
  readonly store: FsStore;
  readonly workspaces: Array<{ readonly id: string }>;
  deleteSession(): void;
}

async function createCredentialFixture(workspaceCount = 2): Promise<CredentialFixture> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'credential-currentness-'));
  const coreDb = createTestCoreDb(dataRoot);
  const ownerUserId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot });
  const workspaces = [];
  for (let index = 0; index < workspaceCount; index += 1) {
    const workspace = await store.createWorkspace(`Credential currentness ${index}`);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
    workspaces.push(workspace);
  }
  const auth = createBetterAuth(coreDb, { env: {} });
  const session = await (await auth.$context).internalAdapter.createSession(ownerUserId);
  return {
    actor: {
      kind: 'session',
      userId: ownerUserId,
      sessionId: session!.id,
    },
    coreDb,
    dataRoot,
    store,
    workspaces,
    deleteSession() {
      deleteTestAuthSession(coreDb, session!.id);
    },
  };
}

function workspaceOperations(fixture: CredentialFixture) {
  return createWorkspaceOperationImplementations({
    coreDb: fixture.coreDb,
    store: fixture.store,
    inflightCommands: new WeakMap(),
  });
}

function entry(actor: Actor) {
  return { kind: 'public' as const, actor };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('credential-current operation denial classification', () => {
  it.each(['first batch', 'second batch'] as const)(
    'returns 401 when AuthSession deletion precedes a workspace.list notebook %s',
    async (batch) => {
      const fixture = await createCredentialFixture(5);
      try {
        const operations = workspaceOperations(fixture);
        const invoke = createOperationEngine(
          { 'workspace.list': operations['workspace.list'] },
          { coreDb: fixture.coreDb, store: fixture.store, dataRoot: fixture.dataRoot }
        );
        const original = retrievalKnowledge.prepareAuthorizedWorkspaceNotebookRead;
        let calls = 0;
        vi.spyOn(retrievalKnowledge, 'prepareAuthorizedWorkspaceNotebookRead').mockImplementation(
          async (input) => {
            calls += 1;
            if (batch === 'first batch' ? calls === 1 : calls === 5) fixture.deleteSession();
            return original(input);
          }
        );

        await expect(invoke('workspace.list', {}, entry(fixture.actor))).rejects.toMatchObject({
          code: 'core.auth.unauthenticated',
          message: 'Authentication required.',
          status: 401,
        });
      } finally {
        await disposeTestStore(fixture.dataRoot, fixture.coreDb);
      }
    }
  );

  it('returns 401 when AuthSession deletion follows workspace.list repeated admission', async () => {
    const fixture = await createCredentialFixture(2);
    try {
      const operations = workspaceOperations(fixture);
      const invoke = createOperationEngine(
        {
          'workspace.list': (input, context) =>
            operations['workspace.list'](input, {
              ...context,
              recheckAdmission: async () => {
                await context.recheckAdmission?.();
                fixture.deleteSession();
              },
            }),
        },
        { coreDb: fixture.coreDb, store: fixture.store, dataRoot: fixture.dataRoot }
      );

      await expect(invoke('workspace.list', {}, entry(fixture.actor))).rejects.toMatchObject({
        code: 'core.auth.unauthenticated',
        message: 'Authentication required.',
        status: 401,
      });
    } finally {
      await disposeTestStore(fixture.dataRoot, fixture.coreDb);
    }
  });

  it('returns 401 when AuthSession deletion reaches single-Workspace authorization after exposure admission', async () => {
    const fixture = await createCredentialFixture(1);
    try {
      const operations = workspaceOperations(fixture);
      const invoke = createOperationEngine(
        { 'workspace.read': operations['workspace.read'] },
        { coreDb: fixture.coreDb, store: fixture.store, dataRoot: fixture.dataRoot }
      );
      const original = authorizer.authorizeWorkspace;
      vi.spyOn(authorizer, 'authorizeWorkspace').mockImplementation((...args) => {
        fixture.deleteSession();
        return original(...args);
      });

      await expect(
        invoke('workspace.read', { workspaceId: fixture.workspaces[0]!.id }, entry(fixture.actor))
      ).rejects.toMatchObject({
        code: 'core.auth.unauthenticated',
        message: 'Authentication required.',
        status: 401,
      });
    } finally {
      await disposeTestStore(fixture.dataRoot, fixture.coreDb);
    }
  });

  it('keeps a deployment-administrator refusal at 403 while the presented AuthSession remains usable', async () => {
    const fixture = await createCredentialFixture(1);
    try {
      const operations = createAdministratorCleanupOperationImplementations({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
      });
      const invoke = createOperationEngine(
        { 'administration.cleanup-read': operations['administration.cleanup-read'] },
        { coreDb: fixture.coreDb, dataRoot: fixture.dataRoot }
      );

      await expect(
        invoke('administration.cleanup-read', {}, entry(fixture.actor))
      ).rejects.toMatchObject({
        code: 'deployment_admin_required',
        status: 403,
      });
    } finally {
      await disposeTestStore(fixture.dataRoot, fixture.coreDb);
    }
  });

  it('returns 503 when classifier storage fails after a server-scoped 403', async () => {
    const fixture = await createCredentialFixture(1);
    try {
      const operations = createAdministratorCleanupOperationImplementations({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
      });
      const invoke = createOperationEngine(
        { 'administration.cleanup-read': operations['administration.cleanup-read'] },
        { coreDb: fixture.coreDb, dataRoot: fixture.dataRoot }
      );
      const original = authorizer.classifyUnusableCredentialDenial;
      vi.spyOn(authorizer, 'classifyUnusableCredentialDenial').mockImplementation(
        (coreDb, actor, error) => {
          expect(error).toMatchObject({ code: 'deployment_admin_required', status: 403 });
          closeTestCoreDb(coreDb!);
          return original(coreDb, actor, error);
        }
      );

      await expect(
        invoke('administration.cleanup-read', {}, entry(fixture.actor))
      ).rejects.toMatchObject({
        code: 'operation_storage_unavailable',
        message: 'Operation authority storage is unavailable.',
        status: 503,
      });
    } finally {
      await disposeTestStore(fixture.dataRoot, fixture.coreDb);
    }
  });

  it('preserves 503 for a server-scoped session operation when Core storage is closed', async () => {
    const fixture = await createCredentialFixture(1);
    try {
      const operations = createAdministratorCleanupOperationImplementations({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
      });
      const invoke = createOperationEngine(
        { 'administration.cleanup-read': operations['administration.cleanup-read'] },
        { coreDb: fixture.coreDb, dataRoot: fixture.dataRoot }
      );
      closeTestCoreDb(fixture.coreDb);

      await expect(
        invoke('administration.cleanup-read', {}, entry(fixture.actor))
      ).rejects.toMatchObject({
        code: 'operation_storage_unavailable',
        message: 'Operation authority storage is unavailable.',
        status: 503,
      });
    } finally {
      await disposeTestStore(fixture.dataRoot, fixture.coreDb);
    }
  });

  it('returns 401 for a retained route after AuthSession deletion', async () => {
    const fixture = await createCredentialFixture(1);
    try {
      const workspaceId = fixture.workspaces[0]!.id;
      const thread = await fixture.store.createThread(workspaceId, 'Retained route credential');
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use('*', async (context, next) => {
        context.set('actor', fixture.actor);
        fixture.deleteSession();
        await next();
      });
      registerRetainedOperationRoutes({
        app,
        coreDb: fixture.coreDb,
        quickChatWorkspaceIdForUser,
        store: fixture.store,
      });

      const response = await app.request(
        `/api/workspaces/${workspaceId}/threads/${thread.id}/events`
      );
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({
        code: 'core.auth.unauthenticated',
        message: 'Authentication required.',
      });
    } finally {
      await disposeTestStore(fixture.dataRoot, fixture.coreDb);
    }
  });
});
