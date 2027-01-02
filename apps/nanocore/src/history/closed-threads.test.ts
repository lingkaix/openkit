import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { knowledgeWorkOperations } from '../knowledge/knowledge-work-operations.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type ClosedThreads,
  CORE_CALLER,
  EMPTY_CLOSED_THREADS,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { openThread } from './thread-commands.js';
import {
  getThread,
  listThreadFamilyAudiences,
  listThreads,
  workspaceHistory,
} from './work-history.js';
import { createThread, createTurn, endTurn } from './work-history-writes.js';
import { listArtifacts, outputArtifact } from './workspace-artifacts.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const TIME = '2026-12-22T00:00:00.000Z';

let fixture: WorkspaceFixture;
beforeEach(async () => {
  fixture = await createWorkspaceFixture([USER]);
});
afterEach(() => fixture.close());

const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const as = (isDeploymentAdministrator: boolean, closed: ClosedThreads = EMPTY_CLOSED_THREADS) =>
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
    const reader = as(admin, {
      threadIds: [closed],
      restrictedThreadIds: [closed],
      workspaceIds: [],
    });
    expect((await listThreads(reader)).map(({ id }) => id)).toEqual([open]);
    for (const id of [closed, child])
      await expect(getThread(reader, id)).rejects.toThrow('Thread not found');
  }
);

it('leaves every Thread out while the Policy of the Workspace cannot be read', async () => {
  const id = await shared('Open');
  const turnId = allocateEntityId('tu');
  await createTurn(core(), {
    turn: {
      id: turnId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId: id,
      triggerActor: { kind: 'user', id: USER },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Open output',
    start: true,
  });
  const artifact = await outputArtifact(core(), {
    turnId,
    requestId: randomUUID(),
    artifactId: allocateEntityId('ar'),
    kind: 'summary',
    title: 'Open plan',
    content: { format: 'json', body: JSON.stringify({ note: 'Open plan' }) },
  });
  await endTurn(core(), turnId, { outcome: 'completed' });
  const reader = as(true, {
    threadIds: [],
    restrictedThreadIds: [],
    workspaceIds: [fixture.workspaceId],
  });
  expect((await listArtifacts(as(false))).map(({ id: itemId }) => itemId)).toEqual([artifact.id]);
  expect(await listThreads(reader)).toEqual([]);
  expect(await listArtifacts(reader)).toEqual([]);
  await expect(getThread(reader, id)).rejects.toThrow('Thread not found');
});

it('keeps what a Thread for some members only asks and tells away from the other members', async () => {
  // A-POL-54: the member who asks may read the Thread, and that is not enough.
  const everybody = await shared('Everybody');
  const restricted = await shared('Some members');
  const { caller, owner, dataRoot } = as(false, {
    threadIds: [],
    restrictedThreadIds: [restricted],
    workspaceIds: [],
  });
  const target = await workspaceTarget(dataRoot, fixture.workspaceId, { access: 'write' });
  const client = getCoreStorageClient(dataRoot);
  const ask = async (threadId: string) => {
    const ids = { threadId: allocateEntityId('th'), turnId: allocateEntityId('tu') };
    await client.write(target, knowledgeWorkOperations.ops.start, {
      ...work(threadId),
      ...ids,
      givesFiles: false,
    });
    return (await getThread(core(), ids.threadId)).visibility;
  };
  const tell = (threadId: string) =>
    client.write(target, knowledgeWorkOperations.ops.maintain, {
      ...work(threadId),
      command: 'knowledge.tell',
      requestId: randomUUID(),
      conditions: { content: 'A heron.' },
      notebookRevision: 'a'.repeat(40),
    });
  const work = (threadId: string) => ({
    owner,
    caller,
    contentRoot: contentMount(dataRoot, owner).root,
    actor: { kind: 'user' as const, id: USER },
    name: 'Knowledge',
    request: 'A heron.',
    asking: { threadId },
    captureCoverage: { scope: 'server' as const, value: 'off' as const },
  });
  expect(await ask(everybody)).toBe('workspace');
  expect(await ask(restricted)).toBe('private');
  await expect(tell(restricted)).rejects.toMatchObject({ code: 'shared_conversation_required' });
  await expect(tell(everybody)).resolves.toMatchObject({ replayed: false });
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
