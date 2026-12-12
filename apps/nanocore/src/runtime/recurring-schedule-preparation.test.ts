import { expect, it } from 'vitest';
import { findSchedulerAdmissionForStart } from '../scheduler-records.js';
import {
  createScheduleFixture,
  queueTestOccurrence,
  scheduleDependencies,
} from '../test-support/scheduling.js';
import { publishOccurrence } from './recurring-schedule-service.js';

async function selected() {
  const f = await createScheduleFixture();
  const s = await f.schedules.createAutomation(f.userId, {
    ...f.definition,
    profileId: 'default',
    modelId: 'openai/gpt-5.2',
  });
  await f.schedules.updateAutomation(f.userId, s.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: f.now(),
  });
  const [slot] = await f.schedules.collectScanCandidates(f.now());
  return { ...f, slot: slot! };
}

it('stages the authored selection without any Core queue or Turn until ordinary admission', async () => {
  const f = await selected();
  expect(f.slot.snapshot).toMatchObject({
    agentId: f.definition.agentId,
    profileId: 'default',
    modelId: 'openai/gpt-5.2',
  });
  expect(f.store.listThreadTurns(f.workspaceId, f.threadId)).toEqual([]);
  expect(findSchedulerAdmissionForStart(f.coreDb, f.slot)).toBeNull();
  const entry = await queueTestOccurrence(f.schedules, f.store, f.slot);
  expect(entry).toMatchObject({
    requestedAgentId: f.definition.agentId,
    profileRef: 'default',
    modelId: 'openai/gpt-5.2',
    status: 'queued',
  });
  expect(f.store.getTurnById(entry.turnId).status).toBe('pending');
});

it.each(['agent', 'model'] as const)(
  'refuses unavailable %s supply without substituting a different selection',
  async (missing) => {
    const f = await selected();
    const deps = scheduleDependencies(
      f.schedules,
      f.store,
      missing === 'agent' ? 'other' : f.definition.agentId
    );
    const snapshot =
      missing === 'agent'
        ? deps.snapshot
        : {
            ...deps.snapshot,
            gatewayConfig: { ...deps.snapshot.gatewayConfig, logicalModels: [] },
          };
    const refused = await publishOccurrence({ ...deps, snapshot }, f.slot, f.now);
    expect(refused.outcome).toMatchObject({ kind: 'refused' });
    expect(findSchedulerAdmissionForStart(f.coreDb, f.slot)).toBeNull();
    expect(f.store.listThreadTurns(f.workspaceId, f.threadId)).toEqual([]);
    expect(await f.schedules.collectScanCandidates(f.now())).toEqual([]);
  }
);
