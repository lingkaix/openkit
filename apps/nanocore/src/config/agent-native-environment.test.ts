// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, readStandingConfig } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  IMAGE_ENVIRONMENT,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

const AGENT_FILE = `agents/${WORKER_AGENT}.agent.jsonc`;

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

describe('the environment of an Agent', () => {
  it('is shown to an administrator, who changes it for later Turns and only from the present state', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, administrator, owner } = seed.team;
    const read = (person = administrator) =>
      core.call('runtime.agent-environment-read', { fileId: AGENT_FILE }, person.session);
    const shown = ok(await read());
    expect(shown).toMatchObject({ defaults: IMAGE_ENVIRONMENT, overrides: {} });
    expect(shown.desired.values).toEqual(IMAGE_ENVIRONMENT);
    expect((await read(owner)).status).toBe(403);

    const change = {
      fileId: AGENT_FILE,
      expectedRevision: shown.persistedRevision,
      imageDigest: shown.desired.imageDigest,
      defaultsDigest: shown.desired.defaultsDigest,
      environment: { TEAM_STAGE: 'review' },
    };
    const update = (input: Record<string, unknown>) =>
      core.call('runtime.agent-environment-update', input, administrator.session);
    const changed = ok(await update(change));
    expect(changed.desired.values).toEqual({ ...IMAGE_ENVIRONMENT, TEAM_STAGE: 'review' });
    expect(changed.reload.matchesDesired).toBe(true);
    expect((await update({ ...change, environment: { TEAM_STAGE: 'other' } })).status).toBe(409);

    const turn = await workerTurn(host, await startTask(core, workspaceId, owner));
    expect(turn.place.session.nativeEnvironment).toEqual(changed.desired.values);
  });

  it('shows the running Worker before and after a change, and keeps that Worker on its own values', async () => {
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const { workspaceId, administrator, owner } = seed.team;
    const read = () =>
      core.call('runtime.agent-environment-read', { fileId: AGENT_FILE }, administrator.session);
    const shown = ok(await read());
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    expect((await readTask(core, task, administrator)).completedAt).toBeNull();
    expect(turn.place.session.nativeEnvironment).toEqual(shown.desired.values);

    const before = ok(await read());
    expect(before.applied).toEqual([
      {
        workspaceId,
        threadId: task.threadId,
        state: 'acknowledged',
        environment: shown.desired,
        matchesDesired: true,
      },
    ]);

    const changed = ok(
      await core.call(
        'runtime.agent-environment-update',
        {
          fileId: AGENT_FILE,
          expectedRevision: shown.persistedRevision,
          imageDigest: shown.desired.imageDigest,
          defaultsDigest: shown.desired.defaultsDigest,
          environment: { TEAM_STAGE: 'review' },
        },
        administrator.session
      )
    );
    expect(changed.desired.values).toEqual({ ...IMAGE_ENVIRONMENT, TEAM_STAGE: 'review' });
    expect(changed.reload.matchesDesired).toBe(true);
    expect(changed.applied).toEqual([
      {
        workspaceId,
        threadId: task.threadId,
        state: 'acknowledged',
        environment: shown.desired,
        matchesDesired: false,
      },
    ]);
    expect(turn.place.session.nativeEnvironment).toEqual(shown.desired.values);
    expect((await readTask(core, task, administrator)).completedAt).toBeNull();

    turn.say('Held the Turn.');
    await turn.finish();
    await endOfTask(core, host, task, administrator);
    await eventually(
      'the ended Worker leaves the environment list',
      async () => {
        const listed = ok(await read());
        return listed.applied.length === 0 ? listed : undefined;
      },
      host
    );
  });

  it('refuses a protected name and a credential in plain text, and names the reason', async () => {
    const { core } = await openWorkers(seed);
    const { administrator } = seed.team;
    const shown = ok(
      await core.call(
        'runtime.agent-environment-read',
        { fileId: AGENT_FILE },
        administrator.session
      )
    );
    const update = (environment: Record<string, string>) =>
      core.call(
        'runtime.agent-environment-update',
        {
          fileId: AGENT_FILE,
          expectedRevision: shown.persistedRevision,
          imageDigest: shown.desired.imageDigest,
          defaultsDigest: shown.desired.defaultsDigest,
          environment,
        },
        administrator.session
      );

    const managed = await update({ HOME: '/tmp/elsewhere' });
    expect(managed.status).toBeGreaterThanOrEqual(400);
    expect(managed.status).toBeLessThan(500);
    expect(JSON.stringify(managed.body)).toMatch(/HOME|managed|OpenKit/i);

    const held = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const credential = await update({ TEAM_TOKEN: held });
    expect(credential.status).toBeGreaterThanOrEqual(400);
    expect(credential.status).toBeLessThan(500);
    expect(JSON.stringify(credential.body)).not.toContain(held);
    expect(JSON.stringify(credential.body)).toMatch(/credential|plain text/i);

    const after = ok(
      await core.call(
        'runtime.agent-environment-read',
        { fileId: AGENT_FILE },
        administrator.session
      )
    );
    expect(after.overrides).toEqual({});
    expect(existsSync(join(core.dataRoot, 'config', AGENT_FILE))).toBe(false);
    const stored = await readStandingConfig(core, administrator.session, {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    });
    const authored = stored.document as { runtime?: { environment?: unknown } } | null;
    expect(authored?.runtime?.environment).toBeUndefined();
  });

  it('answers that a missing Agent file was not found, and refuses a person who is not a deployment administrator', async () => {
    const { core } = await openWorkers(seed);
    const { administrator, owner } = seed.team;
    const missing = await core.call(
      'runtime.agent-environment-read',
      { fileId: 'agents/default.agent.jsonc' },
      administrator.session
    );
    expect(missing.status, missing.raw).toBe(404);
    expect(missing.body.code).toBe('config_file_not_found');
    expect(
      (await core.call('runtime.agent-environment-read', { fileId: AGENT_FILE }, owner.session))
        .status
    ).toBe(403);
  });
});
