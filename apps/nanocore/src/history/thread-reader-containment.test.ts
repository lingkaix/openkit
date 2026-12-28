import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  applyResourcePolicyRequest,
  raiseResourcePolicyRequest,
  readWorkspacePolicyHeadForResourceRequest,
} from '../policy/resource-policy-requests.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type ClosedThreads,
  CORE_CALLER,
  isOpenToEveryMember,
  mayPassOn,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { agentDeliveryOperations } from '../turns/agent-delivery-operations.js';
import { respondGate } from './gate.js';
import { mayUseThreadForDestination, readOpenSources } from './source-lineage-read.js';
import { closedThreadsOf, policyAuthorFacts, type ThreadAccessOwner } from './thread-access.js';
import { openThread } from './thread-commands.js';
import { getThread, listThreads, workspaceHistory } from './work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from './work-history-writes.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000301';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000302';
const TIME = '2026-12-27T19:00:00.000Z';

const EMPTY_CLOSED: ClosedThreads = {
  threadIds: [],
  restrictedThreadIds: [],
  workspaceIds: [],
};

function managedBoundaryStatements(
  workspaceId: string,
  threadId: string,
  readers: readonly string[]
) {
  const owner = { kind: 'workspace' as const, workspaceId };
  const resource = {
    kind: 'container' as const,
    container: { owner, kind: 'thread' as const, id: threadId },
  };
  const base = {
    author: { kind: 'human' as const, id: OWNER },
    authority: { kind: 'human' as const, userId: OWNER },
    authoredAt: TIME,
    state: 'active' as const,
    lifetime: { anchor: { owner, kind: 'workspace' as const, id: workspaceId } },
  };
  return [
    {
      ...base,
      id: `boundary-${threadId}`,
      kind: 'managed-boundary' as const,
      scope: { subjects: [], actions: [], resources: [resource] },
    },
    ...readers.map((userId) => ({
      ...base,
      id: `allow-${threadId}-${userId}`,
      kind: 'permission' as const,
      effect: 'allow' as const,
      grant: { kind: 'ordinary' as const },
      scope: {
        subjects: [{ kind: 'human' as const, id: userId }],
        actions: ['thread.read' as const, 'turn.run' as const],
        resources: [resource],
      },
    })),
  ];
}

function accessOwnerFor(dataRoot: string): ThreadAccessOwner {
  const snapshot = {
    openKitConfig: {},
    workspaceConfigs: [],
    agentManifests: [],
  } as unknown as ReturnType<RuntimeConfigManager['current']>;
  return {
    dataRoot,
    runtimeConfig: { current: () => snapshot },
  };
}

describe('Point 32 Item 1: reader containment, always-loaded closed lists, and fail-closed Core', () => {
  let fixture: WorkspaceFixture;

  beforeEach(async () => {
    fixture = await createWorkspaceFixture([OWNER, MEMBER]);
  });

  afterEach(async () => {
    await fixture.close();
  });

  const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);

  async function childThread(parentThreadId: string, name: string): Promise<string> {
    const { id } = await createThread(core(), {
      id: allocateEntityId('th'),
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name,
      preview: name,
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      parentThreadId,
      createdAt: TIME,
      updatedAt: TIME,
    } as never);
    return id;
  }

  async function loadClosed(
    accessOwner: ThreadAccessOwner,
    userId: string
  ): Promise<ClosedThreads | undefined> {
    const authors = policyAuthorFacts(accessOwner, fixture.workspaceId);
    return withWorkerWorkspaceMembership(
      accessOwner,
      {
        mode: 'workspace',
        workspaceId: fixture.workspaceId,
        ...authors,
        extraUserIds: [...new Set([userId, ...(authors.extraUserIds ?? [])])],
      },
      () =>
        closedThreadsOf(accessOwner, { kind: 'public', actor: { kind: 'local', userId } }, [
          fixture.workspaceId,
        ])
    );
  }

  async function publishThreadBoundary(
    deskThreadId: string,
    targetThreadId: string,
    readers: readonly string[]
  ): Promise<void> {
    const { dataRoot, workspaceId } = fixture;
    const actor = { kind: 'session' as const, userId: OWNER };
    const deps = {
      dataRoot,
      mode: 'server' as const,
      manager: accessOwnerFor(dataRoot).runtimeConfig as RuntimeConfigManager,
      files: {} as never,
    };
    const head = await readWorkspacePolicyHeadForResourceRequest(deps, workspaceId);
    const turnId = allocateEntityId('tu');
    const itemId = allocateEntityId('it');
    await createTurn(core(), {
      turn: {
        id: turnId,
        threadId: deskThreadId,
        owner: { kind: 'workspace', workspaceId },
        triggerActor: { kind: 'user', id: OWNER },
        triggerSource: { kind: 'user-input', summary: 'Restrict thread' },
        agentId: null,
        agentProfileId: null,
        error: null,
        configVersion: null,
        startedAt: TIME,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Restrict thread',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    const gate = await raiseResourcePolicyRequest(
      { dataRoot, current: head.document },
      {
        requestId: randomUUID(),
        workspaceId,
        threadId: deskThreadId,
        raisingTurnId: turnId,
        requestItemId: itemId,
        requesterKind: 'person',
        responsibleUserId: OWNER,
        now: TIME,
      },
      {
        resource: { family: 'thread', id: targetThreadId },
        replacement: {
          schemaVersion: 1,
          statements: managedBoundaryStatements(workspaceId, targetThreadId, readers),
        },
        expectedRevision: head.headRevisionId,
      },
      { kind: 'public', actor }
    );
    await endTurn(core(), turnId, { outcome: 'completed' });
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    await respondGate(dataRoot, target, {
      approvalRequestId: gate.requestId,
      workspaceId,
      threadId: deskThreadId,
      turnId,
      decision: 'granted',
      actorId: OWNER,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: head.headRevisionId,
      },
      decidingCredential: actor,
      requestId: randomUUID(),
      expectedUpdatedAt: gate.updatedAt,
      expectedGeneration: target.generation,
      expectedTurnRevision: 1,
      now: TIME,
    });
    await applyResourcePolicyRequest(deps, {
      requestId: gate.requestId,
      workspaceId,
      threadId: deskThreadId,
      actor,
      confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    });
  }

  it('always loads a ClosedThreads object even without managed boundaries and refuses unloaded user callers and CORE_CALLER', async () => {
    const { dataRoot, workspaceId } = fixture;
    const accessOwner = accessOwnerFor(dataRoot);
    const closed = await loadClosed(accessOwner, OWNER);
    expect(closed).toBeDefined();
    expect(closed?.threadIds).toEqual([]);
    expect(closed?.restrictedThreadIds).toEqual([]);
    expect(closed?.workspaceIds).toEqual([]);

    const openId = (
      await openThread(
        workspaceHistory(dataRoot, workspaceId, {
          kind: 'user',
          userId: OWNER,
          isDeploymentAdministrator: false,
          closed: closed!,
        }),
        {
          actor: { kind: 'user', id: OWNER },
          authentication: null,
          userId: OWNER,
          visibility: 'workspace',
          name: 'Open',
          requestId: randomUUID(),
        }
      )
    ).id;
    const threadObj = {
      id: openId,
      owner: { kind: 'workspace' as const, workspaceId },
      visibility: 'workspace' as const,
      parentThreadId: null,
    };

    // An unloaded user caller (closed === undefined) never passes any reader check.
    const unloadedUser: StorageCaller = {
      kind: 'user',
      userId: OWNER,
      isDeploymentAdministrator: false,
    };
    expect(mayReadThreadRecord(threadObj, unloadedUser)).toBe(false);
    expect(isOpenToEveryMember(threadObj, unloadedUser)).toBe(false);
    expect(mayPassOn(threadObj, threadObj, unloadedUser)).toBe(false);
    expect(mayUseThreadForDestination(threadObj, unloadedUser, { output: threadObj })).toBe(false);
    expect(await listThreads(workspaceHistory(dataRoot, workspaceId, unloadedUser))).toEqual([]);
    await expect(
      getThread(workspaceHistory(dataRoot, workspaceId, unloadedUser), openId)
    ).rejects.toThrow('Thread not found');

    // CORE_CALLER acting for nobody never passes audience-transfer predicates.
    expect(isOpenToEveryMember(threadObj, CORE_CALLER)).toBe(false);
    expect(mayPassOn(threadObj, threadObj, CORE_CALLER)).toBe(false);
    expect(mayUseThreadForDestination(threadObj, CORE_CALLER, { output: threadObj })).toBe(false);
    expect(mayUseThreadForDestination(threadObj, CORE_CALLER, { isForEveryMember: true })).toBe(
      false
    );
  });

  it('allows child-to-sibling, child-to-Goal, and Goal-to-grandchild inside one restricted Goal while refusing narrower children and open destinations', async () => {
    const { dataRoot, workspaceId } = fixture;
    const open = (
      await openThread(
        workspaceHistory(dataRoot, workspaceId, {
          kind: 'user',
          userId: OWNER,
          isDeploymentAdministrator: false,
          closed: EMPTY_CLOSED,
        }),
        {
          actor: { kind: 'user', id: OWNER },
          authentication: null,
          userId: OWNER,
          visibility: 'workspace',
          name: 'Open Thread',
          requestId: randomUUID(),
        }
      )
    ).id;
    const goal = (
      await openThread(
        workspaceHistory(dataRoot, workspaceId, {
          kind: 'user',
          userId: OWNER,
          isDeploymentAdministrator: false,
          closed: EMPTY_CLOSED,
        }),
        {
          actor: { kind: 'user', id: OWNER },
          authentication: null,
          userId: OWNER,
          visibility: 'workspace',
          name: 'Restricted Goal',
          requestId: randomUUID(),
        }
      )
    ).id;
    const linked = await childThread(goal, 'Linked conversation');
    const worker1 = await childThread(goal, 'Worker 1');
    const worker2 = await childThread(goal, 'Worker 2');
    const grandchild = await childThread(worker1, 'Grandchild');
    const narrower = await childThread(goal, 'Narrower child');
    const narrowerGrandchild = await childThread(narrower, 'Narrower grandchild');

    // Goal G is restricted to [OWNER, MEMBER]; child N below G is further restricted to [OWNER] only.
    await publishThreadBoundary(open, goal, [OWNER, MEMBER]);
    await publishThreadBoundary(open, narrower, [OWNER]);
    const accessOwner = accessOwnerFor(dataRoot);
    const ownerClosed = await loadClosed(accessOwner, OWNER);
    expect(ownerClosed).toBeDefined();
    const ownerScope = workspaceHistory(dataRoot, workspaceId, {
      kind: 'user',
      userId: OWNER,
      isDeploymentAdministrator: false,
      closed: ownerClosed!,
    });

    const canReach = async (sourceId: string, outputThreadId: string): Promise<boolean> => {
      const res = await readOpenSources(ownerScope, outputThreadId, {
        threadIds: [sourceId],
        turnIds: [],
        itemIds: [],
      });
      return res.threadIds.includes(sourceId);
    };

    // Same managed boundary (G): all directions among G, children, siblings, and grandchildren pass.
    expect(await canReach(goal, linked)).toBe(true);
    expect(await canReach(linked, worker1)).toBe(true);
    expect(await canReach(worker1, worker2)).toBe(true);
    expect(await canReach(worker1, goal)).toBe(true);
    expect(await canReach(linked, goal)).toBe(true);
    expect(await canReach(goal, grandchild)).toBe(true);
    expect(await canReach(grandchild, goal)).toBe(true);
    expect(await canReach(grandchild, worker2)).toBe(true);

    // Goal -> narrower child passes (readers of N are a subset of readers of G).
    expect(await canReach(goal, narrower)).toBe(true);
    expect(await canReach(worker1, narrower)).toBe(true);

    // Narrower child (and its grandchild) -> Goal or sibling MUST BE REFUSED.
    expect(await canReach(narrower, goal)).toBe(false);
    expect(await canReach(narrower, worker1)).toBe(false);
    expect(await canReach(narrower, linked)).toBe(false);
    expect(await canReach(narrowerGrandchild, goal)).toBe(false);
    expect(await canReach(narrowerGrandchild, worker1)).toBe(false);

    // Restricted Goal or child -> open Workspace Thread MUST BE REFUSED.
    expect(await canReach(goal, open)).toBe(false);
    expect(await canReach(linked, open)).toBe(false);
    expect(await canReach(grandchild, open)).toBe(false);

    // Open Workspace Thread -> restricted Goal or child passes.
    expect(await canReach(open, goal)).toBe(true);
    expect(await canReach(open, worker1)).toBe(true);

    // Queued Worker delivery release uses the person's rights (never CORE_CALLER):
    // sibling C -> W1 passes for OWNER; narrower N -> W1 is refused; CORE_CALLER is refused for all.
    const ownerObj = { kind: 'workspace' as const, workspaceId };
    const makeSourceItem = async (threadId: string) => {
      const turnId = allocateEntityId('tu');
      const itemId = allocateEntityId('it');
      await createTurn(core(), {
        turn: {
          id: turnId,
          threadId,
          owner: ownerObj,
          triggerActor: { kind: 'user', id: OWNER },
          triggerSource: { kind: 'user-input', summary: 'Note' },
          agentId: null,
          agentProfileId: null,
          error: null,
          configVersion: null,
          startedAt: TIME,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Note',
        start: true,
        captureCoverage: { scope: 'server', value: 'off' },
      });
      await recordTurn(core(), turnId, {
        items: [
          {
            id: itemId,
            owner: ownerObj,
            threadId,
            turnId,
            type: 'user-message',
            actor: { kind: 'user', id: OWNER },
            status: 'completed',
            text: 'Coordination note',
            createdAt: TIME,
            completedAt: TIME,
          },
        ],
      });
      await endTurn(core(), turnId, { outcome: 'completed' });
      return itemId;
    };

    const siblingItemId = await makeSourceItem(linked);
    const narrowerItemId = await makeSourceItem(narrower);
    const recipientTurnId = allocateEntityId('tu');
    await createTurn(core(), {
      turn: {
        id: recipientTurnId,
        threadId: worker1,
        owner: ownerObj,
        triggerActor: { kind: 'user', id: OWNER },
        triggerSource: { kind: 'handoff', summary: 'Worker' },
        agentId: 'agent_codex_host',
        agentProfileId: null,
        error: null,
        configVersion: null,
        startedAt: TIME,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Worker',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });

    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const client = getCoreStorageClient(dataRoot);
    const enqueueDelivery = async (occurrenceId: string, itemId: string) => {
      await client.write(target, agentDeliveryOperations.ops.record, {
        workspaceId,
        caller: CORE_CALLER,
        state: 'queued',
        request: {
          occurrenceId,
          workspaceId,
          recipientAgentId: 'agent_codex_host',
          recipientThreadId: worker1,
          source: {
            kind: 'mention',
            sourceRef: `item:${itemId}`,
            actor: { kind: 'user', id: OWNER },
          },
          authorizationRef: { ownerKind: 'work-item', targetId: itemId },
          contentRef: `item:${itemId}`,
          contentDigest: `sha256:${'a'.repeat(64)}`,
          contentText: 'Please check this.',
          untrustedContext: false,
          expectedGeneration: 1,
        },
      });
    };
    await enqueueDelivery('occ-sibling', siblingItemId);
    await enqueueDelivery('occ-narrower', narrowerItemId);

    // CORE_CALLER must get zero queued deliveries (never passes audience transfer).
    const coreQueued = await client.read(target, agentDeliveryOperations.ops.listQueued, {
      workspaceId,
      caller: CORE_CALLER,
      recipientThreadId: worker1,
      recipientTurnId,
    });
    expect(coreQueued).toEqual([]);

    // OWNER's loaded caller admits the sibling delivery and refuses the narrower-child delivery.
    const ownerQueued = await client.read(target, agentDeliveryOperations.ops.listQueued, {
      workspaceId,
      caller: ownerScope.caller,
      recipientThreadId: worker1,
      recipientTurnId,
    });
    expect(ownerQueued.map((entry) => entry.occurrenceId)).toEqual(['occ-sibling']);
  });
});
