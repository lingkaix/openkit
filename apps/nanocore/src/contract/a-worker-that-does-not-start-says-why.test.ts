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
import { openWorkersWithSecrets } from '../test-support/worker-secret.js';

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

/*
 * A Harness can refuse to start its Worker because the repository could not be fetched. The person
 * then learns what Git saw and what to do, also after Core started again, and no part of the answer
 * says more than the Worker knows (legacy:docs/specs/20260531-worker_turn_reliability_envelope.md,
 * Durable Git Fetch Failure Explanation).
 */
describe('a Worker that could not fetch its repository', () => {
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
      const { status, error } = await endOfTask(core, host, task, owner);
      expect(status).toBe('failed');
      expect(error).toMatchObject({ code, explanation, presentation: { class: 'needs-you' } });
      expect(error.presentation.actions).not.toEqual([]);
      expect(error.message).toContain('HTTP 403');
      expect(error.message).toContain('Who refused is not known');
      await host.disconnect();
      await core.kill();

      const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const { threadId, turnId } = task;
      const read = ok(
        await later.call('turn.read', { workspaceId, threadId, turnId }, owner.session)
      );
      expect(read).toMatchObject({ status, error });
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

/*
 * Codex does not work with a configuration of the person that it finds invalid, or whose required MCP
 * entry does not connect. Only the person can correct that, so the answer names the entry and the
 * problem. A new Task would fail in the same way, also when the Thread has an earlier conversation.
 */
describe('a Worker that cannot use the Codex configuration of the person', () => {
  it.each([
    [
      'session.open',
      'harness_session_open_failed',
      { entry: 'mine', problem: 'command_and_url' },
      'the MCP entry "mine" in the Codex configuration of this Worker environment has both a command and a url',
    ],
    [
      'turn.start',
      'harness_turn_start_failed',
      { entry: 'mine', problem: 'required_not_connected' },
      'the MCP entry "mine" in the Codex configuration of this Worker environment is required, but it did not connect',
    ],
    [
      'turn.start',
      'harness_turn_start_failed',
      { entry: null, problem: 'required_not_connected' },
      'an MCP entry in the Codex configuration of this Worker environment is required, but it did not connect',
    ],
  ])(
    'says what to correct when %s is refused (%s, %j), in a new and in an earlier conversation',
    async (operation, code, nativeConfiguration, words) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const expected = {
        code,
        message: `The Worker could not start, because ${words}. Correct this entry, and then send the request again.`,
      };
      const refuse: typeof host.answer = (command) =>
        command.operation === operation
          ? {
              body: {
                reasonCode: 'dependency_failed',
                nativeConfiguration,
              },
              disposition: 'refused',
            }
          : undefined;
      host.answer = refuse;
      const first = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, first, owner)).error).toMatchObject(expected);

      host.answer = () => undefined;
      const good = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, good, owner)).status).toBe('completed');
      host.answer = refuse;
      const next = await startTask(core, workspaceId, owner, good.threadId);
      expect((await endOfTask(core, host, next, owner)).error).toMatchObject(expected);
      const opened = host.commands.filter((command) => command.operation === 'session.open').at(-1);
      expect(opened?.body.resume).not.toBeNull();
    },
    120_000
  );
});

/*
 * A Worker must not start when a supplied Skill cannot be placed or loaded, and the person reads
 * which Skill is missing or damaged — both in a new Thread and when continuing an earlier one.
 */
describe('a Worker whose Skill cannot be placed or loaded', () => {
  it.each([
    [
      'session.open',
      'harness_session_open_failed',
      { entry: null, problem: 'invalid_supply_list' },
      'The Worker could not start, because its Skill supply list is not valid. Remove or correct the Skills on the Agent, and then send the request again.',
    ],
    [
      'session.open',
      'harness_session_open_failed',
      { entry: 'house-rules', problem: 'unsupported_entry' },
      'The Worker could not start, because the Skill "house-rules" cannot be placed by this Worker. Remove this Skill from the Agent or correct it, and then send the request again.',
    ],
    [
      'session.open',
      'harness_session_open_failed',
      { entry: 'house-rules', problem: 'missing_skill_file' },
      'The Worker could not start, because the Skill "house-rules" is missing its SKILL.md file. Remove this Skill from the Agent or correct it, and then send the request again.',
    ],
    [
      'session.open',
      'harness_session_open_failed',
      { entry: 'house-rules', problem: 'digest_mismatch' },
      'The Worker could not start, because the Skill "house-rules" did not match its verified digest. Remove this Skill from the Agent or correct it, and then send the request again.',
    ],
    [
      'turn.start',
      'harness_turn_start_failed',
      { entry: 'house-rules', problem: 'runtime_load_failed' },
      'The Worker could not start, because the Worker runtime could not load the Skill "house-rules". Remove this Skill from the Agent or correct it, and then send the request again.',
    ],
  ])(
    'names the Skill when %s is refused (%s, %j), in a new and in an earlier conversation',
    async (operation, code, skillSupply, message) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const expected = { code, message };
      const refuse: typeof host.answer = (command) =>
        command.operation === operation
          ? {
              body: {
                reasonCode: 'dependency_failed',
                skillSupply,
              },
              disposition: 'refused',
            }
          : undefined;
      host.answer = refuse;
      const first = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, first, owner)).error).toMatchObject(expected);

      host.answer = () => undefined;
      const good = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, good, owner)).status).toBe('completed');
      host.answer = refuse;
      const next = await startTask(core, workspaceId, owner, good.threadId);
      expect((await endOfTask(core, host, next, owner)).error).toMatchObject(expected);
      const opened = host.commands.filter((command) => command.operation === 'session.open').at(-1);
      expect(opened?.body.resume).not.toBeNull();
    },
    120_000
  );
});

/*
 * An Agent can declare a secret that the Sandbox puts into the requests of its Worker, so that the
 * Worker sees only a placeholder (legacy:docs/specs/20260703-vault_secret_injection.md). This version
 * does not offer that delivery, and the Worker never gets the secret in another way instead.
 */
describe('a Worker whose secret has to come through a provider of the Sandbox', () => {
  it('does not start, and the person reads that this version does not offer the delivery', async () => {
    const material = 'a-key-for-the-api-of-the-team';
    const { core, host } = await openWorkersWithSecrets(seed, [
      {
        id: 'team-api',
        material,
        way: {
          visibility: 'sandbox-provider',
          provider: {
            ...{ instanceId: 'team-api', type: 'generic' },
            ...{ credentialKey: 'TEAM_API_KEY', profileId: 'team-api' },
          },
        },
      },
    ]);
    const { workspaceId, owner } = seed.team;
    const task = await startTask(core, workspaceId, owner);
    const { status, error } = await endOfTask(core, host, task, owner);
    expect(status).toBe('failed');
    expect(error.message).toContain('team-api');
    expect(error.message).toContain('sandbox-provider');
    expect(error.message).toContain('This version of OpenKit does not offer that delivery');
    expect(host.turns).toEqual([]);
    expect(host.given).toEqual([]);
    expect(core.output()).not.toContain(material);
  });
});
