import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getTurn, getTurnKnowledge, workspaceHistory } from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import { startPrivateTurn } from '../test-support/running-turn.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

/* A Turn names what it was given of Knowledge. What nobody knows never reads as nothing given. */

const OWNER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};

let fixture: StorageFixture;
let turnId: string;
const as = (caller: typeof OWNER | typeof CORE_CALLER) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);
const name = (knowledgeTrace: ReturnType<typeof trace>) =>
  recordTurn(as(CORE_CALLER), turnId, { knowledgeTrace });
const named = async () => (await getTurnKnowledge(as(OWNER), turnId)).traces;
const trace = (digit = 'a') => ({
  id: allocateEntityId('krt'),
  contentDigest: `sha256:${digit.repeat(64)}`,
});

beforeEach(async () => {
  fixture = createStorageFixture([OWNER.userId]);
  turnId = (await startPrivateTurn(as(OWNER), OWNER.userId)).id;
});
afterEach(() => fixture.close());

it('starts with none, loses none of many at once, and tells nobody outside', async () => {
  expect(await named()).toEqual([]);
  const many = Array.from({ length: 24 }, () => trace());
  await Promise.all(many.map(name));
  expect(await named()).toHaveLength(many.length);
  expect(await named()).toEqual(expect.arrayContaining(many));
  expect(JSON.stringify(await getTurn(as(OWNER), turnId))).not.toMatch(/knowledge/i);
});

it('takes one name for one content, also again after the Turn ended, and nothing new then', async () => {
  const known = trace();
  await name(known);
  await name(known);
  const conflict = { code: 'conflict' };
  await expect(name({ ...trace('b'), id: known.id })).rejects.toMatchObject(conflict);
  await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' });
  await name(known);
  await expect(name(trace())).rejects.toMatchObject(conflict);
  expect(await named()).toEqual([known]);
});

it('never takes a Turn without the list for a Turn that was given nothing', async () => {
  const change = (member: string) =>
    fixture.workspace
      .prepare('UPDATE control_turns SET record_json = json_remove(record_json, ?) WHERE id = ?')
      .run(member, turnId);
  const known = () => getTurnKnowledge(as(OWNER), turnId);
  expect(await known()).toMatchObject({ isLost: false, traces: [] });
  // The feature that stays says that there was a list.
  change('$.knowledgeTraces');
  expect(await known()).toMatchObject({ isLost: true, traces: null });
  await expect(name(trace())).rejects.toMatchObject({ code: 'conflict' });
  // As a Turn from before the list.
  change('$.requiredFeatures');
  expect(await known()).toMatchObject({ isLost: false, traces: null });
  await expect(name(trace())).rejects.toMatchObject({ code: 'conflict' });
});
