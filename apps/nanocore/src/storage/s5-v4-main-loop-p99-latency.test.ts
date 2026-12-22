/** S5-V4-L2-F8-P99 uncontended Task Main-loop p99 measurement, registered in nanoCoreLatencyFiles. */
import { expect, it, vi } from 'vitest';
import { ProviderRegistry } from '../providers/registry.js';
import { DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { observeMainLoop } from '../test-support/load-observe.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createS5LiveCoreFixture } from '../test-support/native-task-admission.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

// The required latency job (node scripts/ci-l0-l2.mjs --latency) runs the
// nanoCoreLatencyFiles serially in one invocation with one worker, no file
// parallelism and no coverage, so the measurement is uncontended there by
// construction. The lane admits exactly one passing case per file.
// Unpartitioned local Vitest also discovers this file and may run it with
// competing workers.
it('keeps uncontended normal Task Main-loop p99 at or below 20 ms [S5-V4-L2-F8-P99]', async () => {
  const cleanups: Array<() => Promise<void>> = [];
  try {
    const live = await createS5LiveCoreFixture(
      (cleanup) => cleanups.push(cleanup),
      'v4-l2-main-loop-p99',
      {
        registerMembership: (coreDb) =>
          recordWorkspaceOwnerMembership({
            coreDb,
            ownerUserId: FIXTURE_LOCAL_USER_ID,
            workspaceId: DEMO_WORKSPACE_ID,
          }),
        providerRegistry: new ProviderRegistry([
          {
            defaultModel: 'openai/gpt-5.2',
            displayName: 'S5 v4 L2 witness provider',
            id: 'agent-openrouter',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }
    );
    const observation = observeMainLoop();
    if (!observation) throw new Error('The Main-loop observer is required.');
    const turnId = await live.startTask(
      '019af588-0201-7000-8000-000000000005',
      'S5 v4 L2 uncontended normal Task p99 witness'
    );
    await live.native.executionFor(turnId).launched.promise;
    const result = observation.finish();
    process.stdout.write(`S5-V4-L2-F8-P99 ${JSON.stringify(result)}\n`);
    expect(result.samples).toBeGreaterThan(0);
    expect(result.p99Ms).toBeLessThanOrEqual(20);
    expect(result.p999Ms).toBeLessThanOrEqual(50);
    const response = await live.interruptTurn('019af588-0201-7000-8000-000000000006', turnId);
    expect(response.status).toBe(200);
    await live.native.executionFor(turnId).completion.promise;
    await live.native.executionFor(turnId).execution;
    await vi.waitFor(() => expect(live.readOpenAttempts()).toEqual([]), { timeout: 10_000 });
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 60_000);
