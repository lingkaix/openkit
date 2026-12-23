import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAppSearchOperation } from '../app-search.js';
import type { Actor } from '../auth/identity.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';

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
         (token_id, token_hash, owner_user_id, scope, workspace_ids_json, status, issued_at, expires_at)
       VALUES (?, 'hash', ?, 'server-admin', '[]', 'active', ?, '2099-01-01T00:00:00.000Z')`
    )
    .run(adminTokenId, MEMBER, TIME);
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
          return [{ kind: 'workspace', id: workspaceId, title: 'Written afterwards' }];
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
