// openkit-test-platform: posix
import { setTimeout as delay } from 'node:timers/promises';
import { HarnessCommandBodySchemas } from '@openkit/worker-protocol';
import { expect, it, vi } from 'vitest';
import { ProviderRegistry } from '../providers/registry.js';
import { DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createS5LiveCoreFixture } from '../test-support/native-task-admission.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

// docs/core/fault-tolerance.md:26,286. The queue has already spent part of the parent's
// allowance by the time the live Worker receives the open, even on the very first delivery.
it('charges queued session.open time before delivering the remaining allowance', async () => {
  const cleanups: Array<() => Promise<void>> = [];
  let queuedAt: number | undefined;
  let delivered: { allowance: unknown; startedAt: number; operationId: string } | undefined;
  try {
    const live = await createS5LiveCoreFixture(
      (cleanup) => cleanups.push(cleanup),
      'open-budget',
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
            displayName: 'Open allowance fixture',
            id: 'agent-openrouter',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      },
      {
        async afterHarnessQueue(command) {
          if (command.operation !== 'session.open') return;
          queuedAt = Date.now();
          await delay(100);
        },
      }
    );
    // Observe the real producer at the fixture's Worker boundary. Count only time spent
    // before entering the delivery call so the bound excludes no legitimate send time.
    const intents = vi.spyOn(live.store, 'writeWorkspaceExecutionJournalIntent');
    const runtime = live.native.runtime;
    const accept = runtime.acceptNanoHostHarnessCommand.bind(runtime);
    const observation = vi
      .spyOn(runtime, 'acceptNanoHostHarnessCommand')
      .mockImplementation(async (...args) => {
        const start = Date.now();
        const wire = await accept(...args);
        if (wire?.operation === 'session.open' && queuedAt !== undefined) {
          const body: Record<string, unknown> = HarnessCommandBodySchemas['session.open'].parse(
            wire.body
          );
          delivered = {
            allowance: body.openAllowanceMs,
            startedAt: start,
            operationId: wire.operationId,
          };
        }
        return wire;
      });
    cleanups.push(async () => {
      observation.mockRestore();
      intents.mockRestore();
    });
    const turnId = await live.startTask(
      '019af588-0000-7000-8000-000000000622',
      'Open a fresh worker session'
    );
    const handle = live.native.executionFor(turnId);
    await handle.launched.promise;
    handle.completion.resolve();
    await handle.executionSettled;
    if (!delivered || queuedAt === undefined || delivered.startedAt <= queuedAt)
      throw new Error('Expected a delayed live session.open delivery.');
    const { operationId, startedAt, allowance } = delivered;
    const deadline = intents.mock.calls.find(
      ([, intent]) => intent.control.operationId === operationId
    )?.[1].control.deadlineUnixNano;
    if (!deadline) throw new Error('Expected the original journal deadline for this session.open.');
    const remainingMs = Number(deadline / 1_000_000n) - startedAt;
    expect(remainingMs).toBeGreaterThan(0);
    expect(allowance, 'session.open must carry its remaining allowance').toBeTypeOf('number');
    expect(allowance).toBeGreaterThan(0);
    expect(allowance).toBeLessThanOrEqual(remainingMs);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 60_000);
