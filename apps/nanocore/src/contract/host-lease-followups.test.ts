// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  eventually,
  openWorkers,
  preparationOfTheImage,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('hostloss-lease-followups-1216', () => {
  it('Q2: stopping a real Core with SIGTERM while a Host is connected exits 0 without shutdown.failed', async () => {
    // A-FLT-39, Q2 clean shutdown with connected Host
    const { administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    // Keep Host connected while sending SIGTERM to Core.
    const exitCode = await core.stop();
    await host.disconnect();

    expect(exitCode).toBe(0);
    expect(core.output()).not.toContain('Shutdown step Hosts.stop failed');

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    const { auditEvents } = ok(
      await restarted.call('audit.server-list', { limit: 100 }, administrator.session)
    );
    const shutdownEvent = (
      auditEvents as ReadonlyArray<{
        readonly action: string;
        readonly outcome: string;
        readonly summary: string;
      }>
    ).find((event) => event.action === 'boot.shutdown');
    expect(shutdownEvent).toBeDefined();
    expect(shutdownEvent?.outcome).toBe('succeeded');
    expect(shutdownEvent?.summary).not.toContain('shutdown.failed');
  }, 120_000);

  it('N2: resumed image preparation whose origin Epoch was replaced by a Ready successor settles recovery-required', async () => {
    // A-FLT-57, A-FLT-58, N2
    const { administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { session } = administrator;
    host.answersImages = false;
    const input = await preparationOfTheImage(core, administrator);
    const accepted = ok(await core.call('worker-environment.prepare', input, session));
    await eventually('image object observed on Epoch 1', async () =>
      host.openImages >= 1 ? true : undefined
    );
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    // Connect a successor Host process (new Epoch E2) so E2 is Ready when resumePendingInWorkspaces enters waitForImageObject.
    await host.restart();

    const turn = {
      workspaceId: accepted.workspaceId,
      threadId: input.administrationThreadId,
      turnId: accepted.turnId,
    };
    await expect
      .poll(async () => ok(await next.call('turn.read', turn, session)).preparation?.state, {
        timeout: 15_000,
      })
      .toBe('recovery-required');
  }, 120_000);

  it('N2 control: an already-settled image result still wins even when a successor Epoch is Ready', async () => {
    // A-FLT-57, N2 durable settlement precedence
    const { administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { session } = administrator;
    const input = await preparationOfTheImage(core, administrator);
    const accepted = ok(await core.call('worker-environment.prepare', input, session));
    const turn = {
      workspaceId: accepted.workspaceId,
      threadId: input.administrationThreadId,
      turnId: accepted.turnId,
    };
    const settled = await eventually(
      'initial preparation settles before Epoch advances',
      async () => {
        const { preparation } = ok(await core.call('turn.read', turn, session));
        return preparation && preparation.state !== 'pending' ? preparation : undefined;
      },
      host
    );
    expect(settled.state).toBe('resolved');
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.restart();
    expect(ok(await next.call('turn.read', turn, session)).preparation).toMatchObject({
      state: 'resolved',
      result: settled.result,
    });
  }, 120_000);
});
