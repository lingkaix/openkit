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
import { sharedWorkers } from '../test-support/worker-tools.js';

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
  const makeExplanation = () => ({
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
  });

  it.each([
    ['session.open', 'harness_session_open_failed'],
    ['turn.start', 'harness_turn_start_failed'],
  ])(
    'keeps what Git saw when %s is refused, and does not say who refused',
    async (operation, code) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const expectedExplanation = makeExplanation();
      host.answer = (command) =>
        command.operation === operation
          ? {
              body: {
                reasonCode: 'dependency_failed',
                startupFailure: {
                  stage: expectedExplanation.stage,
                  reason: expectedExplanation.code,
                  explanation: makeExplanation(),
                },
              },
              disposition: 'refused',
            }
          : undefined;
      const task = await startTask(core, workspaceId, owner);
      const { status, error } = await endOfTask(core, host, task, owner);
      expect(status).toBe('failed');
      expect(error).toMatchObject({
        code,
        explanation: expectedExplanation,
        presentation: { class: 'needs-you' },
      });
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
        data: {
          turn: {
            id: turnId,
            error: { code, message: error.message, explanation: expectedExplanation },
          },
        },
      });
      await later.stop();
    },
    120_000
  );
});

describe('start refusals on a running Host', () => {
  const { opened } = sharedWorkers(() => seed);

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
        /both a command and a url/i,
        /correct/i,
      ],
      [
        'turn.start',
        'harness_turn_start_failed',
        { entry: 'mine', problem: 'required_not_connected' },
        /required.*did not connect/i,
        /correct/i,
      ],
      [
        'turn.start',
        'harness_turn_start_failed',
        { entry: null, problem: 'required_not_connected' },
        /required.*did not connect/i,
        /correct/i,
      ],
    ] as const)(
      'says what to correct when %s is refused (%s, %j), in a new and in an earlier conversation',
      async (operation, code, nativeConfiguration, problemPattern, actionPattern) => {
        const { workspaceId, owner } = seed.team;
        const { core, host } = opened();
        const checkError = (error: { code?: string; message?: string }) => {
          expect(error.code).toBe(code);
          expect(error.message).toMatch(problemPattern);
          expect(error.message).toMatch(actionPattern);
          if (nativeConfiguration.entry !== null) {
            expect(error.message).toContain(`"${nativeConfiguration.entry}"`);
          } else {
            expect(error.message).not.toMatch(/"[^"]+"/);
          }
        };
        const refuse: typeof host.answer = (command) =>
          command.operation === operation
            ? {
                body: {
                  reasonCode: 'dependency_failed',
                  nativeConfiguration: { ...nativeConfiguration },
                },
                disposition: 'refused',
              }
            : undefined;
        host.answer = refuse;
        const first = await startTask(core, workspaceId, owner);
        checkError((await endOfTask(core, host, first, owner)).error);

        host.answer = () => undefined;
        const good = await startTask(core, workspaceId, owner);
        expect((await endOfTask(core, host, good, owner)).status).toBe('completed');
        const commandsBeforeResume = host.commands.length;
        host.answer = refuse;
        const next = await startTask(core, workspaceId, owner, good.threadId);
        checkError((await endOfTask(core, host, next, owner)).error);
        const openedResume = host.commands
          .slice(commandsBeforeResume)
          .find((command) => command.operation === 'session.open');
        expect(openedResume).toBeDefined();
        expect(openedResume?.body.resume).toMatchObject({
          digest: expect.any(String),
          locator: expect.any(String),
        });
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
        /supply list is not valid/i,
        /correct|remove/i,
      ],
      [
        'session.open',
        'harness_session_open_failed',
        { entry: 'house-rules', problem: 'unsupported_entry' },
        /cannot be placed/i,
        /correct|remove/i,
      ],
      [
        'session.open',
        'harness_session_open_failed',
        { entry: 'house-rules', problem: 'missing_skill_file' },
        /missing.*SKILL\.md/i,
        /correct|remove/i,
      ],
      [
        'session.open',
        'harness_session_open_failed',
        { entry: 'house-rules', problem: 'digest_mismatch' },
        /verified digest/i,
        /correct|remove/i,
      ],
      [
        'turn.start',
        'harness_turn_start_failed',
        { entry: 'house-rules', problem: 'runtime_load_failed' },
        /could not load/i,
        /correct|remove/i,
      ],
    ] as const)(
      'names the Skill when %s is refused (%s, %j), in a new and in an earlier conversation',
      async (operation, code, skillSupply, problemPattern, actionPattern) => {
        const { workspaceId, owner } = seed.team;
        const { core, host } = opened();
        const checkError = (error: { code?: string; message?: string }) => {
          expect(error.code).toBe(code);
          expect(error.message).toMatch(problemPattern);
          expect(error.message).toMatch(actionPattern);
          if (skillSupply.entry !== null) {
            expect(error.message).toContain(`"${skillSupply.entry}"`);
          } else {
            expect(error.message).not.toMatch(/"[^"]+"/);
          }
        };
        const refuse: typeof host.answer = (command) =>
          command.operation === operation
            ? {
                body: {
                  reasonCode: 'dependency_failed',
                  skillSupply: { ...skillSupply },
                },
                disposition: 'refused',
              }
            : undefined;
        host.answer = refuse;
        const first = await startTask(core, workspaceId, owner);
        checkError((await endOfTask(core, host, first, owner)).error);

        host.answer = () => undefined;
        const good = await startTask(core, workspaceId, owner);
        expect((await endOfTask(core, host, good, owner)).status).toBe('completed');
        const commandsBeforeResume = host.commands.length;
        host.answer = refuse;
        const next = await startTask(core, workspaceId, owner, good.threadId);
        checkError((await endOfTask(core, host, next, owner)).error);
        const openedResume = host.commands
          .slice(commandsBeforeResume)
          .find((command) => command.operation === 'session.open');
        expect(openedResume).toBeDefined();
        expect(openedResume?.body.resume).toMatchObject({
          digest: expect.any(String),
          locator: expect.any(String),
        });
      },
      120_000
    );
  });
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
    expect(error.code).toBe('worker-secret-unavailable');
    expect(error.message).toContain('team-api');
    expect(error.message).toContain('sandbox-provider');
    expect(error.message).toMatch(/does not offer that delivery/i);
    expect(host.turns).toEqual([]);
    expect(host.given).toEqual([]);
    expect(core.output().includes(material)).toBe(false);
  });
});
