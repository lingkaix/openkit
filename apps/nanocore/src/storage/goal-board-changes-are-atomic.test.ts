import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { GoalEntryCommandSchema } from '@openkit/protocol';
import type { GoalBoardChangeOp, GoalCard } from '@openkit/protocol/retained';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { z } from 'zod';
import { goalOperations } from '../goals/goal-commands.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { readProjectedGoalGraph } from '../goals/index.js';
import { listThreadItems, workspaceHistory } from '../history/work-history.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

// A-FLT-57, A-STO-12: observe only the Goal owner's commands and projections.
const userId = 'usr_00000000-0000-7000-8000-000000000001';
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([userId]);
  seedFixtureUsers(fixture);
});
afterEach(() => fixture.close());

async function board() {
  const { dataRoot, workspaceId } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'session' as const, userId };
  const { value } = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    caller,
    actor,
    operation: 'goal.create',
    requestId: randomUUID(),
    intent: 'Prepare a new edition',
  });
  const { threadId, goalId } = value.goal!;
  const address = { workspaceId, threadId, goalId, caller };
  const read = () => client.read(target, goalOperations.ops.read, address);
  const apply = async (operations: GoalBoardChangeOp[], requestId = randomUUID()) =>
    (
      await client.write(target, goalOperations.ops['goal.change.propose'], {
        ...address,
        actor,
        operation: 'goal.change.propose',
        requestId,
        summary: 'Update this edition',
        applyDirectly: true,
        operations,
      })
    ).value;
  const refuse = async (operations: GoalBoardChangeOp[], code = 'invalid_request') => {
    const before = await read();
    await expect(apply(operations)).rejects.toMatchObject({ code });
    expect(await read()).toEqual(before);
  };
  const graph = (cardId: string) =>
    readProjectedGoalGraph(
      dataRoot,
      { workspaceId, threadId, goalId, cardId },
      { caller, outputThreadId: null, toModel: false }
    );
  const entries = async () =>
    (await listThreadItems(workspaceHistory(dataRoot, workspaceId, caller), threadId)).flatMap(
      (item) =>
        item.type === 'status' && item.goalEntry ? [{ id: item.id, entry: item.goalEntry }] : []
    );
  const post = (entry: z.input<typeof GoalEntryCommandSchema>, requestId = randomUUID()) =>
    client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      actor,
      operation: 'goal.entry.add',
      requestId,
      entry,
    });
  return { read, apply, refuse, graph, entries, post, goalId, address, actor, client, target };
}

const create = (description: string): GoalBoardChangeOp & { op: 'card.create' } => ({
  op: 'card.create',
  tempId: description,
  description,
  disposition: 'selected',
});
const basis = ({ cardId, revision }: GoalCard) => ({ cardId, expectedRevision: revision });
const edit = (card: GoalCard) => ({ op: 'card.edit' as const, ...basis(card) });
const named = (cards: GoalCard[], description: string) => {
  const match = cards.filter((card) => card.description === description);
  expect(match, description).toHaveLength(1);
  return match[0]!;
};

it.each(['expired', 'withdrawn'] as const)(
  'A-POL-91: once a subtree grant is %s it cannot permit a whole-Goal Coordinator move',
  async (loss) => {
    const { apply, read, address, actor, client, target } = await board();
    const { workspaceId, goalId } = address;
    const owner = { kind: 'workspace' as const, workspaceId };
    const initial = await apply([
      create('Maps'),
      create('Notes'),
      { ...create('Coast'), parentCardId: 'Maps' },
    ]);
    const maps = named(initial.cards, 'Maps');
    const coast = named(initial.cards, 'Coast');
    const notes = named(initial.cards, 'Notes');
    expect(coast.parentCardId).toBe(maps.cardId);
    const change = { ...address, actor };
    await client.write(target, goalOperations.ops['goal.settings.update'], {
      ...change,
      operation: 'goal.settings.update',
      requestId: randomUUID(),
      expectedRevision: initial.goal!.changeRevision,
      settings: {
        ...initial.goal!.settings,
        approvalPolicy: { boardChanges: 'coordinator-direct' },
      },
    });
    const grant = (rootCardId: string | null, notAfter?: string) => ({
      rootCardId,
      scope: {
        subjects: [{ kind: 'agent' as const, id: 'agent_codex_host' }],
        actions: ['turn.run' as const],
        resources: [
          {
            kind: 'container' as const,
            container: { kind: 'workspace' as const, id: workspaceId, owner },
          },
        ],
      },
      ...(notAfter ? { notAfter } : {}),
    });
    const revise = async (delegation: ReturnType<typeof grant> | null) => {
      const { goal } = await read();
      await client.write(target, goalOperations.ops['goal.intent.revise'], {
        ...change,
        operation: 'goal.intent.revise',
        requestId: randomUUID(),
        intent: goal!.intent,
        expectedRevision: goal!.intentRevision,
        delegation,
      });
    };
    const deadline = Date.now() + 3000;
    await revise(
      grant(maps.cardId, loss === 'expired' ? new Date(deadline).toISOString() : undefined)
    );
    const { value: coordinatorTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot: contentMount(fixture.dataRoot, owner).root,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    if (!coordinatorTurnId) throw new Error('Expected a running Coordinator for the move.');
    const directEdit = (
      card: GoalCard,
      description: string,
      parentCardId: string | null = card.parentCardId
    ) =>
      client.write(target, goalOperations.ops['goal.card.edit'], {
        ...change,
        ...basis(card),
        description,
        parentCardId,
        operation: 'goal.card.edit',
        requestId: randomUUID(),
        coordinatorTurnId,
      });
    const forbidden = { code: 'forbidden' };
    // While the Maps subtree grant is active, an in-subtree edit succeeds while a move outside Maps is refused.
    const { value: editedInSubtree } = await directEdit(coast, 'Coast surveyed', maps.cardId);
    const coastInSubtree = named(editedInSubtree.cards, 'Coast surveyed');
    expect(coastInSubtree).toMatchObject({
      parentCardId: maps.cardId,
      revision: coast.revision + 1,
    });
    const move = {
      ...basis(coastInSubtree),
      description: coastInSubtree.description,
      parentCardId: notes.cardId,
    };
    const direct = () => directEdit(coastInSubtree, coastInSubtree.description, notes.cardId);
    await expect(direct()).rejects.toMatchObject(forbidden);
    if (loss === 'expired') {
      expect(Date.now()).toBeLessThan(deadline);
      await setTimeout(Math.max(0, deadline - Date.now()) + 20);
      expect(Date.now()).toBeGreaterThanOrEqual(deadline);
    } else await revise(null);
    const before = await read();
    await expect(directEdit(coastInSubtree, 'Coast after loss', maps.cardId)).rejects.toMatchObject(
      forbidden
    );
    await expect(direct()).rejects.toMatchObject(forbidden);
    expect(await read()).toEqual(before);
    const { value: proposed } = await client.write(
      target,
      goalOperations.ops['goal.change.propose'],
      {
        ...change,
        operation: 'goal.change.propose',
        requestId: randomUUID(),
        coordinatorTurnId,
        summary: 'Move the coast to Notes',
        applyDirectly: true,
        operations: [{ op: 'card.edit', ...move }],
      }
    );
    expect(proposed.cards).toEqual(before.cards);
    expect(proposed.requests).toMatchObject([
      { state: 'pending', exactIntent: { operations: [{ op: 'card.edit', ...move }] } },
    ]);
    await revise(grant(null));
    const { value: moved } = await direct();
    expect(named(moved.cards, 'Coast surveyed')).toMatchObject({
      parentCardId: notes.cardId,
      revision: coastInSubtree.revision + 1,
    });
  },
  30_000
);

it('orders summaries by the work they describe, not by a caller number or a later comment', async () => {
  const { apply, post, entries, goalId } = await board();
  const { cards } = await apply([create('map'), create('index')]);
  const map = named(cards, 'map');
  const index = named(cards, 'index');
  const basis = { goalId, cardId: map.cardId, cardRevision: map.revision };
  const first = {
    ...basis,
    kind: 'summary' as const,
    body: 'Survey complete',
    requirementRevision: map.requirementRevision,
    taskSequence: 90,
    nodeOrder: 90,
    supersedesItemId: null,
  };
  await post(first);
  const [original] = await entries();
  expect(original?.entry).toMatchObject({
    kind: 'summary',
    body: first.body,
    nodeOrder: 1,
    taskSequence: 0,
  });
  const newer = { ...first, nodeOrder: 1, body: 'Legend complete' };
  const requestId = randomUUID();
  await post(newer, requestId);
  await post(newer, requestId);
  await post({ ...basis, kind: 'note', body: 'See the index', referencedCardIds: [index.cardId] });
  const visible = await entries();
  expect(visible).toMatchObject([
    original!,
    {
      entry: {
        kind: 'summary',
        body: newer.body,
        nodeOrder: 2,
        taskSequence: 0,
        supersedesItemId: original!.id,
      },
    },
    { entry: { kind: 'note', referencedCardIds: [index.cardId] } },
  ]);
  const updated = await apply([{ ...edit(map), description: 'Revised map' }]);
  const revised = named(updated.cards, 'Revised map');
  expect(revised.requirementRevision).toBeGreaterThan(map.requirementRevision);
  expect(revised.dependsOn).toEqual([]);
  await expect(post({ ...first, body: 'Late summary' })).rejects.toMatchObject({
    code: 'revision_conflict',
  });
  expect(await entries()).toEqual(visible);
});

it('a split must reassign both dependents and the child before either successor appears', async () => {
  const { apply, read, refuse, graph } = await board();
  const { cards } = await apply([
    create('map'),
    { ...create('legend'), parentCardId: 'map' },
    { ...create('cover'), dependsOn: ['map'] },
    { ...create('index'), dependsOn: ['map'] },
  ]);
  const source = named(cards, 'map');
  const cover = named(cards, 'cover');
  const index = named(cards, 'index');
  const legend = named(cards, 'legend');
  const successors = ['east', 'west'];
  const split: GoalBoardChangeOp[] = [
    ...successors.map(create),
    { op: 'card.replace', sources: [basis(source)], replacementCardIds: successors },
  ];
  const reparent = { ...edit(legend), parentCardId: 'east' };
  const rewire = (card: GoalCard) => ({ ...edit(card), dependsOn: successors });
  await refuse([...split, reparent]);
  await refuse([...split, reparent, rewire(cover)]);
  await refuse([...split, rewire(cover), rewire(index)]);
  const operations = [...split, reparent, rewire(cover), rewire(index)];
  const id = randomUUID();
  await apply(operations, id);
  const after = await read();
  expect(after.cards).toHaveLength(6);
  const ids = successors.map((name) => named(after.cards, name).cardId);
  expect(named(after.cards, 'map')).toMatchObject({ cardId: source.cardId, replacedBy: ids });
  expect((await graph(source.cardId)).replacedChain).toEqual(expect.arrayContaining(ids));
  expect(named(after.cards, 'legend').parentCardId).toBe(ids[0]);
  for (const card of [cover, index]) {
    expect(named(after.cards, card.description)).toMatchObject({
      cardId: card.cardId,
      dependsOn: ids,
    });
    expect(after.board?.cardStates[card.cardId]?.status).toBe('blocked');
  }
  for (const name of successors) expect(named(after.cards, name).acceptedDelivery).toBeNull();
  expect(after.tasks).toEqual([]);
  await apply(operations, id);
  expect(await read()).toEqual(after);
});

it.each(['parent', 'dependency', 'replacement'] as const)(
  'the second current change cannot close a %s cycle',
  async (relation) => {
    const { apply, refuse, read } = await board();
    const link = (from: GoalCard, to: GoalCard): GoalBoardChangeOp => {
      if (relation === 'parent') return { ...edit(from), parentCardId: to.cardId };
      if (relation === 'dependency') return { ...edit(from), dependsOn: [to.cardId] };
      return { op: 'card.replace', sources: [basis(from)], replacementCardIds: [to.cardId] };
    };
    const { cards } = await apply([create('east'), create('west')]);
    await apply([link(named(cards, 'east'), named(cards, 'west'))]);
    const current = (await read()).cards;
    await refuse([create('must-not-appear'), link(named(current, 'west'), named(current, 'east'))]);
  }
);

it('parenthood imposes no prerequisite and a parent can depend on its own child', async () => {
  const { apply, read, refuse } = await board();
  await apply([create('guide'), { ...create('map'), parentCardId: 'guide' }]);
  const first = await read();
  const parent = named(first.cards, 'guide');
  const child = named(first.cards, 'map');
  expect(child.dependsOn).toEqual([]);
  expect(parent.dependsOn).toEqual([]);
  await refuse([{ op: 'card.archive', ...basis(parent) }], 'revision_conflict');
  await apply([{ ...edit(parent), dependsOn: [child.cardId] }]);
  const current = await read();
  expect(named(current.cards, 'map').parentCardId).toBe(parent.cardId);
  expect(named(current.cards, 'guide').dependsOn).toEqual([child.cardId]);
  expect(current.board?.cardStates[parent.cardId]?.status).toBe('blocked');
});

it('moving, archiving and restoring preserve order, labels, identity and the reason for parking', async () => {
  const { apply, read } = await board();
  const { cards } = await apply([create('guide'), create('index'), create('map')]);
  const map = named(cards, 'map');
  const parentCardId = named(cards, 'guide').cardId;
  const fields = {
    boardOrder: 1,
    labels: ['coast'],
    disposition: 'parked' as const,
    dispositionReason: 'Await survey',
  };
  await apply([
    { ...edit(map), ...fields },
    { ...edit(named(cards, 'index')), boardOrder: 2, labels: ['coast'] },
  ]);
  const reordered = named((await read()).cards, 'map');
  await apply([{ ...edit(reordered), parentCardId }]);
  const moved = named((await read()).cards, 'map');
  expect(moved).toMatchObject({ ...fields, cardId: map.cardId, parentCardId });
  await apply([{ op: 'card.archive', ...basis(moved), reason: 'Previous edition' }]);
  const archived = named((await read()).cards, 'map');
  expect(archived).toMatchObject({
    archived: { reason: 'Previous edition' },
  });
  await apply([{ op: 'card.restore', ...basis(archived) }]);
  const restored = await read();
  expect(named(restored.cards, 'map')).toMatchObject({
    ...fields,
    cardId: map.cardId,
    parentCardId,
    archived: null,
  });
  expect(
    restored.cards.filter((card) => card.labels.includes('coast')).map((card) => card.description)
  ).toEqual(['map', 'index']);
  expect(restored.tasks).toEqual([]);
});
