import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { listArtifacts } from '../artifacts.js';
import { type ClosedThreads, CORE_CALLER } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { openThread } from './thread-commands.js';
import {
  getThread,
  listThreadFamilyAudiences,
  listThreads,
  workspaceHistory,
} from './work-history.js';
import { createThread } from './work-history-writes.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const TIME = '2026-12-22T00:00:00.000Z';

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([USER]);
});
afterEach(() => fixture.close());

const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const as = (isDeploymentAdministrator: boolean, closed?: ClosedThreads) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId: USER,
    isDeploymentAdministrator,
    closed,
  });

async function shared(name: string): Promise<string> {
  const sender = { actor: { kind: 'user' as const, id: USER }, authentication: null };
  const thread = { userId: USER, visibility: 'workspace' as const, name };
  return (await openThread(as(false), { ...sender, ...thread, requestId: randomUUID() })).id;
}

async function below(parentThreadId: string): Promise<string> {
  const { id } = await createThread(core(), {
    id: allocateEntityId('th'),
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Below',
    preview: 'Below',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    parentThreadId,
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  return id;
}

it.each([false, true])(
  'leaves closed Threads out, also for an administrator: %s',
  async (admin) => {
    const open = await shared('Open');
    const closed = await shared('Closed');
    const child = await below(closed);
    const reader = as(admin, { threadIds: [closed], workspaceIds: [] });
    expect((await listThreads(reader)).map(({ id }) => id)).toEqual([open]);
    for (const id of [closed, child])
      await expect(getThread(reader, id)).rejects.toThrow('Thread not found');
  }
);

it('leaves every Thread out while the Policy of the Workspace cannot be read', async () => {
  const id = await shared('Open');
  const reader = as(true, { threadIds: [], workspaceIds: [fixture.workspaceId] });
  expect(await listThreads(reader)).toEqual([]);
  expect(await listArtifacts(reader)).toEqual([]);
  await expect(getThread(reader, id)).rejects.toThrow('Thread not found');
});

it('finds every Thread below a named one, with its ancestors', async () => {
  const root = await shared('Root');
  await shared('Other');
  const child = await below(root);
  const grandchild = await below(child);
  const family = await listThreadFamilyAudiences(core(), [root]);
  expect(
    Object.fromEntries(
      family.map(({ thread, ancestorThreadIds }) => [thread.id, ancestorThreadIds])
    )
  ).toEqual({ [root]: [], [child]: [root], [grandchild]: [child, root] });
});
