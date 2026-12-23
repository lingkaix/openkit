// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * A Harness can refuse to start its Worker because the repository could not be fetched. The person
 * then learns what Git saw and what to do, also after Core started again, and no part of the answer
 * says more than the Worker knows (legacy:docs/specs/20260531-worker_turn_reliability_envelope.md,
 * Durable Git Fetch Failure Explanation).
 */
describe('a Worker that could not fetch its repository', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;
  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  });
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  const explanation = {
    code: 'git_fetch_http_refused',
    stage: 'workspace_materialization',
    operation: 'git.fetch',
    dependency: 'git_remote',
    producer: 'worker-shim',
    observedAt: '2026-12-23T12:00:00.000Z',
    basis: 'direct_observation',
    subprocess: 'exit',
    httpStatus: 403,
    enforcement: 'unavailable',
    evidence: { availability: 'partial', outputTruncated: false },
  };

  it.each([
    ['session.open', 'harness_session_open_failed'],
    ['turn.start', 'harness_turn_start_failed'],
  ])(
    'keeps what Git saw when %s is refused, and does not say who refused',
    async (operation, code) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      host.answer = (command) =>
        command.operation === operation
          ? {
              body: {
                reasonCode: 'dependency_failed',
                startupFailure: { stage: explanation.stage, reason: explanation.code, explanation },
              },
              disposition: 'refused',
            }
          : undefined;
      const task = await startTask(core, workspaceId, owner);
      const { error } = await endOfTask(core, host, task, owner);
      expect(error).toMatchObject({ code, explanation, presentation: { class: 'needs-you' } });
      expect(error.message).toContain('HTTP 403');
      expect(error.message).toContain('Who refused is not known');
      await host.disconnect();
      await core.kill();

      const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const { threadId, turnId } = task;
      const read = ok(
        await later.call('turn.read', { workspaceId, threadId, turnId }, owner.session)
      );
      expect(read.error).toEqual(error);
      // Whoever watched the Turn learns the same from its last event.
      const events = await later.send(
        `/api/workspaces/${workspaceId}/threads/${threadId}/events?turnId=${turnId}&since=0`,
        { method: 'GET' },
        owner.session
      );
      const last = (await events.text()).trim().split('\n').at(-1) ?? '';
      expect(JSON.parse(last.replace(/^data: /, ''))).toMatchObject({
        event: 'turn.completed',
        data: { turn: { id: turnId, error: { code, message: error.message, explanation } } },
      });
      await later.stop();
    },
    120_000
  );
});
