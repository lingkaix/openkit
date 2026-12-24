// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  holdAnswer,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;

/** The stand-in Hosts of the case that runs, closed before its Cores stop. */
const hosts: OutsideHost[] = [];

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.disconnect()));
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Opens one copy of the seed with its Host connected, and closes both in the case cleanup. */
async function openConnected() {
  const opened = await openWorkers(seed);
  hosts.push(opened.host);
  return opened;
}

/** Every server audit event one admitted read returns. */
async function serverAudit(core: Core, session: string) {
  const events: { readonly action: string; readonly resource: string | null }[] = [];
  let cursor: string | undefined;
  do {
    const { auditEvents, nextCursor } = ok(
      await core.call(
        'audit.server-list',
        { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
        session
      )
    );
    events.push(...auditEvents);
    cursor = nextCursor ?? undefined;
  } while (cursor);
  return events;
}

describe('the credentials of a person include their work', () => {
  it('a running Worker appears in the credential list of its person', async () => {
    const { workspaceId, member } = seed.team;
    const { core, host } = await openConnected();
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, member);
    const worker = await workerTurn(host, task);
    expect(worker.lineage.turnId).toBe(task.turnId);

    const items = ok(await core.call('credential.list', {}, member.session)).items;
    const run = items.find((item: { readonly kind: string }) => item.kind === 'worker-run');
    expect(run).toMatchObject({
      kind: 'worker-run',
      workspaceId,
      threadId: task.threadId,
      turnId: task.turnId,
      status: 'open',
    });
  });

  it('revoking the credential of a running Worker ends its Turn', async () => {
    const { workspaceId, member } = seed.team;
    const { core, host } = await openConnected();
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, member);
    await workerTurn(host, task);

    const reply = ok(
      await core.call('credential.revoke', { kind: 'worker-run', id: task.turnId }, member.session)
    );
    expect(reply.status).toBe('ending');

    const end = await endOfTask(core, host, task, member);
    expect(end.status).toBe('interrupted');

    const items = ok(await core.call('credential.list', {}, member.session)).items;
    expect(
      items.find(
        (item: { readonly kind: string; readonly turnId?: string }) =>
          item.kind === 'worker-run' && item.turnId === task.turnId
      )
    ).toBeUndefined();
  });

  it('a cancelled Worker run is closing, and revoking it asks nothing more of it', async () => {
    const { workspaceId, member } = seed.team;
    const { core, host } = await openConnected();
    const held = holdAnswer(host, 'session.open');
    try {
      const task = await startTask(core, workspaceId, member);
      await held.asked;

      ok(await core.call('turn.interrupt', { ...task }, member.session));
      expect((await readTask(core, task, member)).status).toBe('cancelled');

      const items = ok(await core.call('credential.list', {}, member.session)).items;
      const run = items.find(
        (item: { readonly kind: string; readonly turnId?: string }) =>
          item.kind === 'worker-run' && item.turnId === task.turnId
      );
      expect(run).toMatchObject({ kind: 'worker-run', turnId: task.turnId, status: 'closing' });

      const interruptsBefore = host.commands.filter(
        ({ operation }) => operation === 'turn.interrupt'
      ).length;
      const reply = ok(
        await core.call(
          'credential.revoke',
          { kind: 'worker-run', id: task.turnId },
          member.session
        )
      );
      expect(reply.status).toBe('ending');
      expect(host.commands.filter(({ operation }) => operation === 'turn.interrupt')).toHaveLength(
        interruptsBefore
      );
    } finally {
      held.letGo();
    }
  });

  it('the credential list of an administrator names the NanoHost transport Tokens', async () => {
    const { administrator, member } = seed.team;
    const { core } = await openBeforeTheHost(seed);

    const items = ok(await core.call('credential.list', {}, administrator.session)).items;
    const token = items.find(
      (item: { readonly kind: string }) => item.kind === 'nanohost-transport'
    );
    expect(token).toMatchObject({ kind: 'nanohost-transport' });
    expect(token.record).toMatchObject({
      status: 'active',
      ownerNanoHostIdentityId: 'stand-in-host',
    });

    const memberItems = ok(await core.call('credential.list', {}, member.session)).items;
    expect(
      memberItems.find((item: { readonly kind: string }) => item.kind === 'nanohost-transport')
    ).toBeUndefined();
  });

  it('a revoked NanoHost transport Token ends the readiness of its Host when the operation answers', async () => {
    // docs/specs/20260704-remote_auth_credential_bootstrap.md line 159: a revoked Token admits no
    // new session, and its live ones close; the lifecycle Audit event is written before the answer.
    const { administrator } = seed.team;
    const { core } = await openConnected();

    const target = ok(await core.call('nanohost.runtime-target', {}, administrator.session));
    expect(target.ready).toBe(true);

    const before = ok(await core.call('credential.list', {}, administrator.session)).items;
    const token = before.find(
      (item: { readonly kind: string }) => item.kind === 'nanohost-transport'
    );
    expect(token).toBeDefined();

    const reply = ok(
      await core.call(
        'credential.revoke',
        { kind: 'nanohost-transport', id: token.id },
        administrator.session
      )
    );
    expect(reply.status).toBe('revoked');

    const closed = ok(await core.call('nanohost.runtime-target', {}, administrator.session));
    expect(closed.ready).toBe(false);
    expect(closed.connectionGeneration).toBe(target.connectionGeneration);

    const events = await serverAudit(core, administrator.session);
    expect(
      events.find(
        (event) =>
          event.action === 'nanohost.transport.revoke' &&
          event.resource === `nanohost-transport-token:${token.id}`
      )
    ).toBeDefined();

    const after = ok(await core.call('credential.list', {}, administrator.session)).items;
    const revoked = after.find(
      (item: { readonly kind: string; readonly id?: string }) =>
        item.kind === 'nanohost-transport' && item.id === token.id
    );
    expect(revoked?.record).toMatchObject({ status: 'revoked' });
  });
});
