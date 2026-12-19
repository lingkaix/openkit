import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  completeTestWorker,
  createTestTaskThread,
  openTestTaskApp,
  prepareTestWorkerEnvironment,
  runTestSandboxTurn,
  settledTestTurn,
  TEST_WORKER_IMAGE,
} from './native-turn.js';
import { invoke } from './operation-request.js';

// Contract: docs/core/lifecycle-contract.json (a Task Turn reaches its terminal outcome only through its admitted
// Sandbox, Harness and Worker final status; the Sandbox ends through the Host's desired object). These cases
// validate the Turn seam fixture (TA-9).
describe('Turn seam', () => {
  it('refuses a Task before the agent Worker environment is prepared and activated', async () => {
    const fixture = await openTestTaskApp();
    const ids = await createTestTaskThread(fixture, 'Turn seam');
    const accepted = await invoke(fixture.app, 'task.start', {
      ...ids,
      requestId: randomUUID(),
      input: 'Unprepared Task',
    });
    const turn = await settledTestTurn(fixture, { ...ids, turnId: accepted.turn!.id });
    expect(turn).toMatchObject({ status: 'failed', error: { code: 'worker_preparation_failed' } });
    expect(fixture.host.received.some((object) => object.kind === 'sandbox')).toBe(false);
  });

  it('completes a Task only through the outside Host and Worker, and deletes its Sandbox through the desired object', async () => {
    const fixture = await openTestTaskApp();
    await prepareTestWorkerEnvironment(fixture, TEST_WORKER_IMAGE);
    const ids = await createTestTaskThread(fixture, 'Turn seam');
    const requestId = randomUUID();
    const accepted = invoke(fixture.app, 'task.start', {
      ...ids,
      requestId,
      input: 'Complete through the Host',
    });
    const turn = await runTestSandboxTurn(fixture.host, { image: TEST_WORKER_IMAGE });
    const started = await accepted;
    expect(started.turn?.id).toBe(turn.lineage.turnId);
    expect(turn.lineage).toMatchObject({ ...ids, requestId });
    const settled = await settledTestTurn(fixture, { ...ids, turnId: started.turn!.id });
    expect(settled.status).toBe('completed');
    const sandboxes = fixture.host.received.filter((object) => object.kind === 'sandbox');
    expect(sandboxes.map((object) => object.want)).toEqual(['run', 'absent', 'forget']);
    const packageConfig = [...turn.imports].filter(([key]) => key.startsWith('package-config/'));
    expect(packageConfig).toHaveLength(1);
    expect(JSON.parse(packageConfig[0]![1].toString('utf8'))).toEqual(turn.aep);
  });

  it('keeps the Task running until the Worker reports its final status', async () => {
    const fixture = await openTestTaskApp();
    await prepareTestWorkerEnvironment(fixture, TEST_WORKER_IMAGE);
    const ids = await createTestTaskThread(fixture, 'Turn seam');
    const accepted = invoke(fixture.app, 'task.start', {
      ...ids,
      requestId: randomUUID(),
      input: 'Withheld final',
    });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sandbox = runTestSandboxTurn(fixture.host, {
      image: TEST_WORKER_IMAGE,
      worker: async (turn) => {
        held.resolve();
        await release.promise;
        await completeTestWorker(turn);
      },
    });
    await held.promise;
    const turnId = (await accepted).turn!.id;
    expect((await invoke(fixture.app, 'turn.read', { ...ids, turnId })).status).toBe('running');
    expect(fixture.host.received.some((o) => o.kind === 'sandbox' && o.want === 'absent')).toBe(
      false
    );
    release.resolve();
    await sandbox;
    expect((await settledTestTurn(fixture, { ...ids, turnId })).status).toBe('completed');
  });
});
