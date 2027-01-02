import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCard } from '../goals/goal-cards.js';
import { goalOperations } from '../goals/goal-commands.js';
import { assertValidUpstreamInputsInTx, type GoalUpstreamInput } from '../goals/goal-evidence.js';
import { getGate, respondGate } from '../history/gate.js';
import { readTurnRow } from '../history/history-records.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import type { StorageReadTx } from './core-write-operation-table.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

function readTxOf(db: StorageFixture['workspace']): StorageReadTx {
  return {
    get: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...(params as never[])) as TRow | undefined,
    all: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...(params as never[])) as TRow[],
  };
}

function expectUnavailable(fn: () => void): void {
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ code: 'goal_evidence_unavailable' });
    return;
  }
  expect.unreachable('Expected goal_evidence_unavailable refusal');
}

const USER_ID = 'usr_00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = 'usr_00000000-0000-7000-8000-000000000102';
const AUTHORITY = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};

function removeAllContentFiles(dir: string): number {
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += removeAllContentFiles(full);
    } else if (entry.isFile()) {
      rmSync(full);
      removed += 1;
    }
  }
  return removed;
}

describe('Finding 10: explicit removal of a missing card input', () => {
  let fixture: StorageFixture;

  beforeEach(() => {
    fixture = createStorageFixture([USER_ID, OTHER_USER_ID]);
  });

  afterEach(() => {
    fixture.close();
  });

  it('allows explicit removal of an Item input after its file becomes unavailable while keeping earlier revision', async () => {
    const { dataRoot, workspaceId } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const caller = {
      kind: 'user' as const,
      userId: USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actor = { kind: 'session' as const, userId: USER_ID };
    const owner = { kind: 'workspace' as const, workspaceId };
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    // Create a conversation Thread with a file-backed (>64 KiB) user-message Item.
    const sourceThreadId = allocateEntityId('th');
    const sourceTurnId = allocateEntityId('tu');
    const sourceItemId = allocateEntityId('it');
    const now = new Date().toISOString();
    await createThread(history, {
      id: sourceThreadId,
      owner,
      name: 'Source conversation',
      preview: 'Large input',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });
    const largeItem: Item = {
      id: sourceItemId,
      owner,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      type: 'user-message',
      actor: { kind: 'user', id: USER_ID },
      status: 'completed',
      text: `Large source material: ${'A'.repeat(70_000)}`,
      createdAt: now,
      completedAt: now,
    };
    await createTurn(history, {
      turn: {
        id: sourceTurnId,
        threadId: sourceThreadId,
        owner,
        triggerActor: { kind: 'user', id: USER_ID },
        triggerSource: { kind: 'user-input', summary: 'Large source' },
        agentId: null,
        agentProfileId: null,
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Large source',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    await recordTurn(history, sourceTurnId, { items: [largeItem] });
    await endTurn(history, sourceTurnId, { outcome: 'completed' });

    const gonePin = {
      kind: 'item' as const,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      itemId: sourceItemId,
      digest: `sha256:${sha256CanonicalJson(largeItem)}`,
    };

    const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Allow removal of unavailable input',
    });
    const { goalId, threadId } = created.goal!;
    const address = { workspaceId, threadId, goalId, caller };

    const contentRoot = contentMount(dataRoot, owner).root;
    const { value: withCard } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      actor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      contentRoot,
      description: 'Card with file-backed input',
      disposition: 'selected',
      upstreamInputs: [gonePin],
    });
    const card = withCard.cards[0]!;
    expect(card.revision).toBe(0);
    expect(card.upstreamInputs).toEqual([gonePin]);

    // Propose explicit removal of the input (approval Gate pending).
    const { value: proposed } = await client.write(
      target,
      goalOperations.ops['goal.change.propose'],
      {
        ...address,
        actor,
        operation: 'goal.change.propose',
        requestId: randomUUID(),
        contentRoot,
        summary: 'Remove unavailable input',
        applyDirectly: false,
        operations: [
          {
            op: 'card.edit',
            cardId: card.cardId,
            expectedRevision: card.revision,
            upstreamInputs: [],
          },
        ],
      }
    );
    const pendingGate = proposed.requests.find((r) => r.state === 'pending')!;
    expect(pendingGate).toBeDefined();

    const gate = await getGate(dataRoot, target, pendingGate.requestId, {
      actorId: USER_ID,
      actorAuthority: AUTHORITY,
    });
    expect(gate).not.toBeNull();

    // Remove the file-backed Item's content file on disk so its bytes become unavailable.
    const removedCount = removeAllContentFiles(contentMount(dataRoot, owner).root);
    expect(removedCount).toBeGreaterThan(0);

    const readTxBefore = readTxOf(fixture.workspace);
    const gateTurnRevision = readTurnRow(readTxBefore, owner, pendingGate.turnId)!.revision;

    // Approving the explicit removal must succeed even though the removed Item's file is gone.
    await respondGate(dataRoot, target, {
      approvalRequestId: pendingGate.requestId,
      workspaceId,
      threadId,
      turnId: pendingGate.turnId,
      decision: 'granted',
      actorId: USER_ID,
      actorAuthority: AUTHORITY,
      decidingCredential: { kind: 'session', sessionId: 'ses_1' },
      requestId: randomUUID(),
      expectedUpdatedAt: gate!.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: gateTurnRevision,
      reader: caller,
    });

    const after = await client.read(target, goalOperations.ops.read, address);
    const updatedCard = after.cards.find((c) => c.cardId === card.cardId)!;
    expect(updatedCard.revision).toBe(1);
    expect(updatedCard.upstreamInputs).toEqual([]);

    // Earlier revision 0 remains stored and addressable without error.
    const priorView = await client.read(target, goalOperations.ops.read, {
      ...address,
      inputAt: { cardId: card.cardId, revision: 0 },
    });
    expect(priorView.inputsAtRevision?.revision).toBe(0);
    const readTx = readTxOf(fixture.workspace);
    const storedCard = readCard(readTx, goalId, card.cardId).record;
    expect(storedCard.revision).toBe(1);
    expect(storedCard.upstreamInputs).toEqual([]);
    expect(storedCard.inputRevisions).toEqual([{ throughRevision: 0, upstreamInputs: [gonePin] }]);
  });

  it('still checks every kept or new input and enforces caller read authority on removed inputs', async () => {
    const { dataRoot, workspaceId } = fixture;
    const owner = { kind: 'workspace' as const, workspaceId };
    const caller = {
      kind: 'user' as const,
      userId: USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const otherCaller = {
      kind: 'user' as const,
      userId: OTHER_USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const now = new Date().toISOString();

    const makeItemPin = async (
      text: string,
      visibility: 'workspace' | 'private',
      privateOwnerUserId?: string
    ): Promise<GoalUpstreamInput> => {
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const itemId = allocateEntityId('it');
      await createThread(history, {
        id: threadId,
        owner,
        name: 'Source',
        preview: 'Source',
        status: 'active',
        entryPath: 'conversation',
        visibility,
        ...(privateOwnerUserId ? { privateOwnerUserId } : {}),
        createdAt: now,
        updatedAt: now,
      });
      const item: Item = {
        id: itemId,
        owner,
        threadId,
        turnId,
        type: 'user-message',
        actor: { kind: 'user', id: privateOwnerUserId ?? USER_ID },
        status: 'completed',
        text,
        createdAt: now,
        completedAt: now,
      };
      await createTurn(history, {
        turn: {
          id: turnId,
          threadId,
          owner,
          triggerActor: { kind: 'user', id: privateOwnerUserId ?? USER_ID },
          triggerSource: { kind: 'user-input', summary: 'Source' },
          agentId: null,
          agentProfileId: null,
          error: null,
          configVersion: null,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Source',
        start: true,
        captureCoverage: { scope: 'server', value: 'off' },
      });
      await recordTurn(history, turnId, { items: [item] });
      await endTurn(history, turnId, { outcome: 'completed' });
      return {
        kind: 'item',
        threadId,
        turnId,
        itemId,
        digest: `sha256:${sha256CanonicalJson(item)}`,
      };
    };

    const gonePin = await makeItemPin(`Gone file: ${'B'.repeat(70_000)}`, 'workspace');
    const validPin = await makeItemPin('Small inline replacement', 'workspace');
    const privateGonePin = await makeItemPin(
      `Private gone file: ${'C'.repeat(70_000)}`,
      'private',
      USER_ID
    );
    const badNewPin: GoalUpstreamInput = {
      ...validPin,
      digest: `sha256:${'0'.repeat(64)}`,
    };

    expect(removeAllContentFiles(contentMount(dataRoot, owner).root)).toBeGreaterThanOrEqual(2);

    const readTx = readTxOf(fixture.workspace);
    const contentRoot = contentMount(dataRoot, owner).root;

    // Replacing a gone input with a valid new input succeeds.
    expect(() =>
      assertValidUpstreamInputsInTx(readTx, workspaceId, [validPin], caller, {
        contentRoot,
      })
    ).not.toThrow();

    // Keeping a gone input in next is still refused.
    expectUnavailable(() =>
      assertValidUpstreamInputsInTx(readTx, workspaceId, [gonePin], caller, {
        contentRoot,
      })
    );

    // Removing a gone input while introducing a bad new input is still refused.
    expectUnavailable(() =>
      assertValidUpstreamInputsInTx(readTx, workspaceId, [badNewPin], caller, {
        contentRoot,
      })
    );

    // Under A-POL-53, a private Thread input cannot be kept or added (even by its owner),
    // while explicitly removing an older unavailable/narrower input is allowed so cards can unblock.
    expect(() =>
      assertValidUpstreamInputsInTx(readTx, workspaceId, [privateGonePin], caller, {
        contentRoot,
      })
    ).toThrow(/Goal work is visible to the whole Workspace/);

    expect(() =>
      assertValidUpstreamInputsInTx(readTx, workspaceId, [], otherCaller, {
        contentRoot,
      })
    ).not.toThrow();

    expect(() =>
      assertValidUpstreamInputsInTx(readTx, workspaceId, [], caller, {
        contentRoot,
      })
    ).not.toThrow();

    // Exercise explicit empty upstreamInputs removal through goal-decisions (goal.change.propose).
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const actor = { kind: 'session' as const, userId: USER_ID };
    const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Remove unavailable input through board change batch',
      settings: {
        maxConcurrentTasks: null,
        approvalPolicy: { boardChanges: 'coordinator-direct' },
        maxReturnsBeforeStop: null,
        reviewCadenceSeconds: null,
      },
    });
    const { goalId, threadId } = created.goal!;
    const address = { workspaceId, threadId, goalId, caller };
    const pinToDrop = await makeItemPin(`Removable file: ${'D'.repeat(70_000)}`, 'workspace');
    const { value: withCard } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      actor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      contentRoot,
      description: 'Card whose unavailable input is explicitly removed',
      disposition: 'selected',
      upstreamInputs: [pinToDrop],
    });
    const card = withCard.cards[0]!;
    expect(removeAllContentFiles(contentRoot)).toBeGreaterThan(0);

    // Keeping the gone input in a board change batch fails closed.
    await expect(
      client.write(target, goalOperations.ops['goal.change.propose'], {
        ...address,
        actor,
        operation: 'goal.change.propose',
        requestId: randomUUID(),
        contentRoot,
        summary: 'Keep gone input',
        applyDirectly: true,
        operations: [
          {
            op: 'card.edit',
            cardId: card.cardId,
            expectedRevision: card.revision,
            upstreamInputs: [pinToDrop],
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });

    // Explicitly clearing upstreamInputs to [] through applyBoardChangeBatch succeeds and updates the card.
    const { value: cleared } = await client.write(
      target,
      goalOperations.ops['goal.change.propose'],
      {
        ...address,
        actor,
        operation: 'goal.change.propose',
        requestId: randomUUID(),
        contentRoot,
        summary: 'Clear unavailable input',
        applyDirectly: true,
        operations: [
          {
            op: 'card.edit',
            cardId: card.cardId,
            expectedRevision: card.revision,
            upstreamInputs: [],
          },
        ],
      }
    );
    expect(cleared.cards.find((c) => c.cardId === card.cardId)).toMatchObject({
      revision: card.revision + 1,
      upstreamInputs: [],
    });
  });
});
