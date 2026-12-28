import type { ProgramChannel as Channel, Connection, InboxItem, Manage } from '@openkit/channels';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { grantChannelToken } from '../auth/channel-token-storage.js';
import { createInboxReader } from '../composition/channel-inbox.js';
import { channelBinding } from '../composition/channel-principal.js';
import type { CoreServices } from '../composition/core-module.js';
import { createHistoryModule } from '../composition/history.js';
import { createAttentionOperations } from '../entry/attention.js';
import * as gates from '../history/gate.js';
import { createGate } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { createOperationEngine } from '../operation-invocation.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { readActiveCompiledPolicyInTx } from '../policy/policy-revision-kind.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import {
  managedBoundaryDocument,
  publishFixtureWorkspacePolicy,
} from './test-support/workspace-restore-policy.js';
import { workspaceTarget } from './workspace-target.js';

const owner = 'usr_00000000-0000-7000-8000-000000000001';
const peer = 'usr_00000000-0000-7000-8000-000000000002';
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([owner, peer]);
  fixture.core
    .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
    .run(owner, 'Owner', 'owner@example.test');
  fixture.core
    .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
    .run(peer, 'Peer', 'peer@example.test');
  initializeFixturePolicy(fixture);
});
afterEach(() => {
  vi.restoreAllMocks();
  return fixture.close();
});

function threadRestriction(requestId: string) {
  const { workspaceId, workspace } = fixture;
  const threadId = workspace
    .prepare('SELECT thread_id FROM pending_requests WHERE request_id = ?')
    .pluck()
    .get(requestId);
  if (typeof threadId !== 'string') throw new Error('Expected the waiting Thread.');
  const document = managedBoundaryDocument(workspaceId, owner, peer, threadId);
  const scope = { kind: 'workspace', workspaceId } as const;
  const current = () =>
    controlStoreFor(workspace).read((tx) => readActiveCompiledPolicyInTx(tx, scope));
  const initial = current();
  return {
    publish: () => publishFixtureWorkspacePolicy(workspace, workspaceId, owner, document),
    checkSelected() {
      const active = current();
      expect(active.headRevisionId).not.toBe(initial.headRevisionId);
      expect(active.revision.document).toEqual(document);
    },
  };
}

async function setup(selected = false, shared = false) {
  const { workspaceId, dataRoot } = fixture;
  const connection: Connection = {
    id: 'bridge',
    program: 'own',
    settings: {},
    by: owner,
    name: 'Bridge',
    owner: shared ? { kind: 'workspace', id: workspaceId } : { kind: 'user', id: owner },
    ...(shared
      ? {
          membership: fixture.workspace
            .prepare('SELECT membership_id FROM workspace_members WHERE user_id=?')
            .pluck()
            .get(owner) as string,
        }
      : {}),
    account: null,
    enabled: true,
    held: null,
  };
  const channel: Channel = {
    id: 'inbox',
    owner,
    binding: 'first',
    ends: [
      {
        kind: 'program',
        connection: connection.id,
        outside: { place: 'destination', sender: 'recipient' },
      },
      { kind: 'inbox', workspaces: selected ? [workspaceId] : null },
    ],
    state: 'open',
    since: new Date().toISOString(),
  };
  const current = structuredClone(channel);
  const manage = vi.fn(async () => ({
    channels: [current],
    connections: [{ ...connection, keyId: 'issued' }],
  }));
  const compiledServerPolicy = compileServerPolicy(null);
  const runtimeConfig = {
    current: () =>
      ({
        openKitConfig: {},
        workspaceConfigs: [{ workspaceId, config: { workspace: {} } }],
        compiledServerPolicy,
      }) as never,
    refusesChannels: vi.fn(() => false),
  };
  const admission = { dataRoot, runtimeConfig, readers: {} };
  const signal = new AbortController().signal;
  const services = {
    dataRoot,
    admission,
    runtimeConfig,
    shutdown: signal,
    commandIntentChecks: {},
  } as unknown as CoreServices;
  const history = createHistoryModule(
    services,
    vi.fn(),
    vi.fn(),
    {} as never,
    () => [],
    () => null,
    async () => null
  );
  const read = vi.fn(createAttentionOperations(dataRoot, [history.attention])['attention.list']);
  const details = vi.fn(async (): Promise<never> => {
    throw new Error('Unexpected Workspace detail read');
  });
  const invoke = createOperationEngine(
    { 'attention.list': read, 'workspace.read': details },
    admission
  );
  const inbox = createInboxReader(
    { ...services, invoke: invoke as CoreServices['invoke'] },
    manage as unknown as Manage,
    async () => true
  );
  const issued = await grantChannelToken(dataRoot, {
    actor: { kind: 'session', userId: owner },
    operation: 'channel.confirm',
    channel: channelBinding(channel, connection),
    scope: selected ? 'workspace-readonly' : 'user',
    workspaceIds: selected ? [workspaceId] : [],
    serverPolicy: null,
  });
  if (!issued) throw Error('Expected an inbox Token');
  return {
    workspaceId,
    current,
    manage,
    read,
    details,
    invoke,
    runtimeConfig,
    candidates: () => inbox.workspaces(channel, signal),
    attention: (id = workspaceId) => inbox.attention(channel, id, signal),
    release: (item: InboxItem) => inbox.release(channel, item, signal),
  };
}

it.each([false, true])(
  'admits attention independently for each inbox Workspace (selected: %s)',
  async (selected) => {
    const { workspaceId, candidates, attention, read, manage } = await setup(selected);
    expect(await candidates()).toEqual([workspaceId]);
    if (selected) expect(manage).not.toHaveBeenCalled();
    expect(await attention()).toEqual([]);
    expect(read).toHaveBeenCalledOnce();
  }
);

async function askForApproval(question = false, expectedTurnRevision = 2) {
  const { dataRoot, workspaceId } = fixture;
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const target = { kind: 'workspace' as const, workspaceId };
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const requestId = allocateEntityId('ar');
  const now = new Date().toISOString();
  await createThread(history, {
    id: threadId,
    owner: target,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: now,
    updatedAt: now,
  } as never);
  await createTurn(history, {
    turn: {
      id: turnId,
      owner: target,
      threadId,
      triggerActor: { kind: 'user', id: owner },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Work',
    start: true,
  });
  await createGate(dataRoot, await workspaceTarget(dataRoot, workspaceId), {
    requestId,
    workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: question ? 'user-input' : 'approval',
    requesterKind: 'worker',
    responsibleUserId: owner,
    expectedGeneration: 1,
    expectedTurnRevision,
    policyVersionId: 'pol_v1',
    ...(question
      ? {
          questions: [
            {
              id: 'q1',
              header: 'Choice',
              question: 'Private question',
              isOther: true,
              isSecret: true,
              options: [],
            },
          ],
        }
      : {
          approval: { kind: 'permission', title: 'Private title', description: 'Private contents' },
        }),
  });
  return requestId;
}

it('wakes on a committed pending Gate only, without carrying request data or changing the write result', async () => {
  const counts: number[] = [];
  const wake = vi.fn(() => {
    counts.push(
      fixture.workspace
        .prepare("SELECT count(*) FROM pending_requests WHERE state='pending'")
        .pluck()
        .get() as number
    );
    throw new Error('Listener unavailable');
  });
  const unsubscribe = getCoreStorageClient(fixture.dataRoot).onPendingRequest(wake);
  await askForApproval();
  expect(counts).toEqual([1]);
  expect(wake.mock.calls).toEqual([[]]);
  await expect(askForApproval(false, 17)).rejects.toThrow();
  expect(counts).toEqual([1]);
  unsubscribe();
  await askForApproval(true);
  expect(counts).toEqual([1]);
});

it.each([true, false])(
  'finds only the identity of a waiting approval through the bound Token (selected: %s)',
  async (selected) => {
    const { workspaceId, attention } = await setup(selected);
    const requestId = await askForApproval();
    expect(await attention()).toEqual([
      { workspace: workspaceId, generation: 1, id: `approval:${requestId}` },
    ]);
  }
);

it.each([true, false])(
  'checks a pending approval in its current generation after admission (selected: %s)',
  async (selected) => {
    const { release, attention, read } = await setup(selected);
    await askForApproval();
    const [waiting] = await attention();
    const witness = vi.spyOn(gates, 'readInboxWitness');
    expect(await release(waiting!)).toEqual({ link: null });
    expect(read).toHaveBeenCalledTimes(2);
    expect(witness).toHaveBeenCalledOnce();
    expect(await release({ ...waiting!, generation: 2 })).toBeNull();
    expect(witness).toHaveBeenCalledOnce();
  }
);

it.each(['token', 'person', 'member', 'thread', 'request', 'holder'] as const)(
  'withholds when the %s changes after the last attention read',
  async (fact) => {
    const { release, attention } = await setup(true, fact === 'holder');
    const requestId = await askForApproval();
    const [item] = await attention();
    const original = gates.readInboxWitness;
    const check = vi.spyOn(gates, 'readInboxWitness').mockImplementationOnce((...args) => {
      switch (fact) {
        case 'token':
          fixture.core
            .prepare('DELETE FROM openkit_access_tokens WHERE owner_user_id=?')
            .run(owner);
          break;
        case 'person':
          fixture.core.prepare("UPDATE users SET status='disabled' WHERE id=?").run(owner);
          break;
        case 'member':
          fixture.workspace
            .prepare("UPDATE workspace_members SET status='removed', removed_at=? WHERE user_id=?")
            .run(new Date().toISOString(), owner);
          break;
        case 'holder':
          fixture.workspace
            .prepare("UPDATE workspace_members SET membership_id='next' WHERE user_id=?")
            .run(owner);
          break;
        case 'thread':
          fixture.workspace
            .prepare(
              "UPDATE control_threads SET record_json=json_set(record_json,'$.visibility','private','$.privateOwnerUserId',?)"
            )
            .run(allocateEntityId('usr'));
          break;
        case 'request':
          fixture.workspace
            .prepare('DELETE FROM pending_requests WHERE request_id=?')
            .run(requestId);
          break;
      }
      return original(...args);
    });
    expect(await release(item!)).toBeNull();
    expect(check).toHaveBeenCalledOnce();
  }
);

it.each([true, false])(
  'returns only the App link to the waiting request on a shared connection (question: %s)',
  async (question) => {
    const { workspaceId, runtimeConfig, release, attention } = await setup(true, true);
    const request = await askForApproval(question);
    runtimeConfig.current = () =>
      ({
        openKitConfig: { server: { publicBaseUrl: 'https://app.example.test' } },
        workspaceConfigs: [{ workspaceId, config: { workspace: {} } }],
        compiledServerPolicy: compileServerPolicy(null),
      }) as never;
    const [item] = await attention();
    const thread = fixture.workspace
      .prepare('SELECT thread_id FROM pending_requests WHERE request_id=?')
      .pluck()
      .get(request);
    expect(await release(item!)).toEqual({
      link: `https://app.example.test/w/${workspaceId}/t/${thread}?${question ? 'userInputRequest' : 'approvalRequest'}=${request}`,
    });
  }
);

it.each(['refusal', 'policy'] as const)(
  'checks a change of %s on return from storage without another read',
  async (change) => {
    const { release, attention, runtimeConfig } = await setup(true);
    const requestId = await askForApproval();
    const restriction = change === 'policy' ? threadRestriction(requestId) : undefined;
    const [item] = await attention();
    const original = gates.readInboxWitness;
    const check = vi.spyOn(gates, 'readInboxWitness').mockImplementationOnce(async (...args) => {
      const witness = await original(...args);
      expect(witness).not.toBeNull();
      if (change === 'refusal') runtimeConfig.refusesChannels.mockReturnValue(true);
      else restriction?.publish();
      return witness;
    });
    const result = await release(item!);
    expect(check).toHaveBeenCalledOnce();
    restriction?.checkSelected();
    expect(result).toBeNull();
  }
);

it('does not turn the admitted Token into a caller of other Workspace reads', async () => {
  const { attention, read, workspaceId, invoke, details } = await setup();
  await attention();
  const context = read.mock.calls[0]![1];
  if (context.kind !== 'public') throw new Error('Expected the bound principal');
  await expect(
    invoke('workspace.read', { workspaceId }, { kind: 'public', actor: context.actor })
  ).rejects.toMatchObject({ status: 403 });
  expect(details).not.toHaveBeenCalled();
});

it('drops a request when its Thread is not visible to the inbox owner', async () => {
  const { attention } = await setup(true);
  const requestId = await askForApproval();
  expect(await attention()).toHaveLength(1);
  const restriction = threadRestriction(requestId);
  restriction.publish();
  restriction.checkSelected();
  expect(await attention()).toEqual([]);
});

it('does not turn a refused Workspace into an empty inbox', async () => {
  const { attention, read, runtimeConfig } = await setup(true);
  runtimeConfig.refusesChannels.mockReturnValue(true);
  await expect(attention()).rejects.toMatchObject({ status: 403 });
  expect(read).not.toHaveBeenCalled();
});

it('loses the answer when the binding changes during the read', async () => {
  const { attention, read, current } = await setup();
  read.mockImplementationOnce(async () => {
    current.binding = 'second';
    return { items: [] };
  });
  await expect(attention()).rejects.toMatchObject({ status: 403 });
  expect(read).toHaveBeenCalledOnce();
});
