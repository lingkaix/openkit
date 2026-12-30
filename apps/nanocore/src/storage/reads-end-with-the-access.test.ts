import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import { createMcpOffMain, updateMcpBindingOffMain } from '../catalog/supply-storage.js';
import { createAppSearchOperation } from '../entry/app-search.js';
import { createActionCalls } from '../generative-kernel/action-calls.js';
import { createActionOperations } from '../generative-kernel/action-operations.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readActiveServerPolicyOffMain } from '../policy/policy-storage.js';
import { admitPolicy } from '../test-support/conversation-policy.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { controlStoreFor } from './control-store.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  readFixtureSupplySet,
  type StorageFixture,
} from './test-support/storage-fixture.js';

/**
 * What happens after Core decided about a read of Actions, and before it reads the first App. Core also
 * decides before it opens an App. The change here comes after the last of these decisions.
 */
const beforeApps = vi.hoisted(() => ({ run: async () => {} }));
const beforeCatalog = vi.hoisted(() => ({ run: async () => {} }));
vi.mock('../generative-kernel/commands.js', async (load) => {
  const real = await load<typeof import('../generative-kernel/commands.js')>();
  return {
    ...real,
    async *currentLightAppActions(
      ...[access, appId]: Parameters<typeof real.currentLightAppActions>
    ) {
      await beforeApps.run();
      yield* real.currentLightAppActions({ ...access, recheckAdmission: undefined }, appId);
    },
  };
});
vi.mock('../catalog/supply-storage.js', async (load) => {
  const real = await load<typeof import('../catalog/supply-storage.js')>();
  return {
    ...real,
    async readWorkspaceCatalogOffMain(
      ...args: Parameters<typeof real.readWorkspaceCatalogOffMain>
    ) {
      await beforeCatalog.run();
      return await real.readWorkspaceCatalogOffMain(...args);
    },
  };
});

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const TIME = '2026-12-22T00:00:00.000Z';

let fixture: StorageFixture;
let adminTokenId: string;

beforeEach(() => {
  fixture = createStorageFixture([OWNER, MEMBER]);
  const user = fixture.core.prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)');
  for (const id of [OWNER, MEMBER]) user.run(id, 'Person', `${id}@example.test`);
  adminTokenId = allocateEntityId('tok');
  fixture.core
    .prepare(
      `INSERT INTO openkit_access_tokens
         (token_id, token_hash, owner_user_id, scope, status, issued_at, expires_at)
       VALUES (?, 'hash', ?, 'server-admin', 'active', ?, '2099-01-01T00:00:00.000Z')`
    )
    .run(adminTokenId, MEMBER, TIME);
  controlStoreFor(fixture.core).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
  );
  controlStoreFor(fixture.workspace).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
  );
});
afterEach(() => fixture.close());

const leave = () =>
  fixture.workspace
    .prepare("UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE user_id = ?")
    .run(TIME, MEMBER);
const loseAdministration = () =>
  fixture.core
    .prepare("UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ?")
    .run(TIME);

/** Two reads whose data is collected in the moment in which `end` ends a right of the reader. */
function readWhile(end: () => unknown) {
  const { workspaceId, dataRoot } = fixture;
  let found = 0;
  const invoke = createOperationEngine(
    {
      ...createAppSearchOperation([
        async () => {
          end();
          found += 1;
          return { items: [{ kind: 'workspace', id: workspaceId, title: 'Written afterwards' }] };
        },
      ]),
      'thread.list': () => {
        end();
        return { items: [] };
      },
    },
    {
      dataRoot,
      runtimeConfig: {
        current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never,
      },
      readers: {},
    }
  );
  const as = (actor: Partial<Actor>): OperationInvocationContext => ({
    kind: 'public',
    actor: { kind: 'session', userId: MEMBER, ...actor },
  });
  return {
    found: () => found,
    search: (actor: Partial<Actor> = {}) => invoke('app.search', { query: 'w' }, as(actor)),
    list: (actor: Partial<Actor> = {}) => invoke('thread.list', { workspaceId }, as(actor)),
  };
}

describe('a read during which the access of its reader ends', () => {
  it('tells what it found while the access stays', async () => {
    const { search, list } = readWhile(() => undefined);
    expect((await search()).items).toHaveLength(1);
    expect(await list()).toEqual({ items: [] });
  });

  it('tells nothing about the Workspace that the person left', async () => {
    // A-IDN-24, A-IDN-28
    const { search, list, found } = readWhile(leave);
    expect([await search(), found()]).toEqual([{ items: [] }, 1]);
    fixture.workspace
      .prepare("UPDATE workspace_members SET status = 'active', removed_at = NULL")
      .run();
    await expect(list()).rejects.toMatchObject({ code: 'workspace_access_denied' });
  });

  it('is asked for again when it read with the rights of an administrator that the person lost', async () => {
    const { search, list } = readWhile(loseAdministration);
    await expect(list({ adminTokenId })).rejects.toMatchObject({ code: 'access_changed' });
    fixture.core
      .prepare("UPDATE openkit_access_tokens SET status = 'active', revoked_at = NULL")
      .run();
    await expect(search({ adminTokenId })).rejects.toMatchObject({ code: 'access_changed' });
  });
});

describe('a read of Actions during which the right to call them ends', () => {
  /** A member reads the Actions of a Workspace whose owner publishes Apps. `prohibit` ends only the right to call. */
  async function arrange() {
    const { workspaceId, dataRoot } = fixture;
    fixture.core
      .prepare(
        `INSERT INTO openkit_access_tokens
         (token_id, token_hash, owner_user_id, scope, status, issued_at, expires_at)
       VALUES (?, 'owner-hash', ?, 'server-admin', 'active', ?, '2099-01-01T00:00:00.000Z')`
      )
      .run(allocateEntityId('tok'), OWNER, TIME);
    const sessionIds = { [OWNER]: allocateEntityId('auth'), [MEMBER]: allocateEntityId('auth') };
    const now = Date.now();
    const session = fixture.core.prepare(
      `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const [userId, sessionId] of Object.entries(sessionIds)) {
      session.run(sessionId, userId, randomUUID(), now + 86_400_000, now, now);
    }
    await ensurePersonalWorkspace(dataRoot, OWNER);
    const initial = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    expect(initial.document?.statements).toEqual([]);
    const place = {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace' as const,
      id: workspaceId,
    };
    // Publish only after the operation has admitted the reader.
    const prohibit = async () => {
      const document = await admitPolicy(
        dataRoot,
        OWNER,
        [
          {
            id: 'action-rule-0',
            effect: 'prohibit',
            scope: {
              subjects: [{ kind: 'human', id: MEMBER }],
              actions: ['action.execute'],
              resources: [{ kind: 'container', container: place }],
            },
            lifetime: { anchor: place },
          },
        ],
        TIME
      );
      const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
      expect(active.headRevisionId).not.toBe(initial.headRevisionId);
      expect(active.document).toEqual(document);
    };
    const admissionOwner = {
      dataRoot,
      runtimeConfig: { current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never },
      readers: {},
    };
    const invoke = createOperationEngine(
      {
        ...createKernelOperations(dataRoot, () => false),
        ...createActionOperations(dataRoot, createActionCalls(admissionOwner)),
      },
      admissionOwner
    );
    const as = (userId: keyof typeof sessionIds): OperationInvocationContext => ({
      kind: 'public',
      actor: { kind: 'session', userId, sessionId: sessionIds[userId] },
    });
    const search = async () => {
      const { items } = await invoke(
        'action.search',
        { workspaceId, query: '', limit: 50 },
        as(MEMBER)
      );
      return items;
    };
    return {
      search,
      describe: (action: Awaited<ReturnType<typeof search>>[number]) => {
        const { key, version, bindingRevision } = action;
        return invoke(
          'action.describe',
          { workspaceId, key, version, bindingRevision },
          as(MEMBER)
        );
      },
      prohibit,
      publishExternalMcp: async () => {
        const caller = {
          kind: 'user' as const,
          userId: OWNER,
          isDeploymentAdministrator: false,
        };
        const sender = {
          actor: { kind: 'user' as const, id: OWNER },
        };
        await createMcpOffMain(dataRoot, {
          caller,
          sender,
          command: {
            workspaceId,
            requestId: randomUUID(),
            id: 'notes',
            displayName: 'Notes',
            allowedTools: [],
            declaration: {
              kind: 'http',
              endpoint: 'https://mcp.example.test/v1',
            },
            expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
          },
        });
        await updateMcpBindingOffMain(dataRoot, {
          reviewPolicy: readSupplyPolicy,
          caller,
          sender,
          command: {
            workspaceId,
            requestId: randomUUID(),
            mcpId: 'notes',
            expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
            bindingRevision: 0,
            allowedTools: ['read_note', 'write_note'],
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
            credentialBindings: [],
            personActions: {
              tools: [
                {
                  name: 'read_note',
                  effect: 'read',
                  definition: {
                    name: 'read_note',
                    description: 'External read note.',
                    inputSchema: { type: 'object', properties: {} },
                  },
                },
                {
                  name: 'write_note',
                  effect: 'write',
                  definition: {
                    name: 'write_note',
                    description: 'External write note.',
                    inputSchema: { type: 'object', properties: {} },
                  },
                },
              ],
              credentialBindings: [],
            },
          },
        });
      },
      publish: (purpose: string) =>
        invoke(
          'kernel.apps.create',
          {
            workspaceId,
            requestId: randomUUID(),
            format: 'openkit.light-app',
            schemaVersion: 1,
            title: 'Birds',
            purpose: 'Count birds.',
            references: [],
            collections: [
              {
                name: 'birds',
                type: 'base',
                description: 'Birds.',
                fields: [{ name: 'kind', type: 'text', required: true, description: 'Kind.' }],
                indexes: [],
              },
            ],
            exports: [
              {
                id: 'count_birds',
                purpose,
                objectType: 'sighting',
                command: 'kernel.records.create',
                collection: 'birds',
                fields: [{ field: 'kind', dataClass: 'workspace' }],
              },
            ],
          },
          as(OWNER)
        ),
    };
  }
  afterEach(() => {
    beforeApps.run = async () => {};
    beforeCatalog.run = async () => {};
  });

  it.each([
    { right: 'stays', told: ['Published meanwhile.', 'Published before.'] },
    { right: 'ends', told: [] },
  ])('tells $told while the right $right', async ({ right, told }) => {
    // A-POL-23
    const { search, publish, prohibit } = await arrange();
    await publish('Published before.');
    expect((await search()).map(({ purpose }) => purpose)).toEqual(['Published before.']);
    beforeApps.run = async () => {
      if (right === 'ends') await prohibit();
      await publish('Published meanwhile.');
    };
    const found = await search();
    expect(new Set(found.map(({ purpose }) => purpose))).toEqual(new Set(told));
  });

  it('describes no Action whose right to call ended meanwhile', async () => {
    const { search, describe, publish, prohibit } = await arrange();
    await publish('Published before.');
    const [known] = await search();
    expect(await describe(known!)).toMatchObject({ purpose: 'Published before.' });
    beforeApps.run = prohibit;
    await expect(describe(known!)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('hides an external MCP write Action from search when the right to call ends mid-read while keeping readable external Actions', async () => {
    // A-POL-23
    const { search, publishExternalMcp, prohibit } = await arrange();
    await publishExternalMcp();
    const initial = await search();
    expect(new Set(initial.map(({ purpose }) => purpose))).toEqual(
      new Set(['External read note.', 'External write note.'])
    );

    // Ending action.execute mid-read drops the external MCP write Action from search while keeping the read Action.
    beforeCatalog.run = prohibit;
    const afterProhibit = await search();
    expect(afterProhibit.map(({ purpose }) => purpose)).toEqual(['External read note.']);
  });

  it('describes no external MCP write Action whose right to call ended meanwhile', async () => {
    // A-POL-23
    const { search, describe, publishExternalMcp, prohibit } = await arrange();
    await publishExternalMcp();
    const writeAction = (await search()).find(
      (item) => item.key.origin === 'mcp' && item.key.toolName === 'write_note'
    )!;
    expect(await describe(writeAction)).toMatchObject({
      purpose: 'External write note.',
      requiresApproval: true,
    });

    beforeCatalog.run = prohibit;
    await expect(describe(writeAction)).rejects.toMatchObject({ code: 'not_found' });
  });
});
