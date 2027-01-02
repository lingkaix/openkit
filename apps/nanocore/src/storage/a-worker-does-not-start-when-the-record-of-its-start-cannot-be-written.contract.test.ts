// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, unknownErrorOf } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';

/*
 * A Worker starts only after Core has stored the claim and the place. A disk that refuses either write
 * fails the request or the Turn before the Host is asked to start the Worker. The same request then
 * starts one Worker once the disk accepts the write (A-FLT-1, A-FLT-11).
 *
 * The refusal is a trigger on a Core that has already admitted its databases. A trigger left in a
 * stopped database is a different schema, and the next start refuses that schema instead.
 */
describe('a Worker whose start cannot be recorded', () => {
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

  /** Changes one database that this running Core has already admitted. */
  const affect = (path: string, sql: string) => {
    const database = new Database(path);
    database.pragma('busy_timeout = 5000');
    try {
      database.exec(sql);
    } finally {
      database.close();
    }
  };

  const started = (host: OutsideHost) =>
    host.commands.filter(({ operation }) => operation === 'turn.start');

  /** Sandboxes an operator still has to clean. */
  const openSandboxes = async (core: Core) => {
    const { items } = ok(
      await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
    );
    return items.filter((item: { readonly source?: string }) => item.source === 'sandbox-runtime');
  };

  it('fails the request when the claim cannot be stored, and the same request starts one Worker afterwards', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const corePath = coreDbPath(core.dataRoot);
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Work', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const input = { workspaceId, threadId, input: 'Do the work.' };
    const requestId = randomUUID();
    affect(
      corePath,
      `CREATE TRIGGER fail_scheduler_claim_once
       BEFORE INSERT ON scheduler_admission_entries
       BEGIN
         SELECT RAISE(ABORT, 'injected_core_claim_failure');
       END`
    );
    try {
      await unknownErrorOf(core, () => core.call('task.start', input, owner.session, requestId));
      expect(started(host)).toEqual([]);
      expect(host.turns).toEqual([]);
    } finally {
      affect(corePath, 'DROP TRIGGER IF EXISTS fail_scheduler_claim_once');
    }

    const second = ok(await core.call('task.start', input, owner.session, requestId));
    const task: WorkerTask = { workspaceId, threadId, turnId: second.turn.id };
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    const third = ok(await core.call('task.start', input, owner.session, requestId));
    expect(third.turn.id).toBe(task.turnId);
    const coreRead = new Database(corePath, { readonly: true });
    try {
      const admissionCount = coreRead
        .prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries WHERE thread_id = ?')
        .get(threadId) as { readonly count: number };
      expect(admissionCount.count).toBe(1);
    } finally {
      coreRead.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(host.turns).toHaveLength(1);
    expect(host.failure).toBeUndefined();

    await host.disconnect();
    await core.stop();
  });

  /** One Turn that ends without the Host being asked to start its Worker. */
  const refused = async (core: Core, host: OutsideHost, words: string): Promise<string> => {
    const { workspaceId, owner } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: words, visibility: 'workspace' },
        owner.session
      )
    ).id;
    const { turn } = ok(
      await core.call('task.start', { workspaceId, threadId, input: words }, owner.session)
    );
    const task: WorkerTask = { workspaceId, threadId, turnId: turn.id };
    const ended = await endOfTask(core, host, task, owner);
    expect(ended.status).toBe('failed');
    expect(started(host)).toEqual([]);
    expect(await openSandboxes(core)).toEqual([]);
    return turn.id;
  };

  const sessionHandoffState = (nanohostPath: string, turnId: string) => {
    const database = new Database(nanohostPath, { readonly: true });
    database.pragma('busy_timeout = 5000');
    try {
      return database
        .prepare(
          'SELECT state, workspace_handoff_state AS handoffState FROM worker_backend_sessions WHERE turn_id = ?'
        )
        .get(turnId) as { readonly state: string; readonly handoffState: string } | undefined;
    } finally {
      database.close();
    }
  };

  it('ends the Turn before the Host starts the Worker when the place cannot be recorded', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const nanohost = serverStoragePath(core.dataRoot, 'nanohost');
    // The running Core already has this database open. The trigger has to land there.
    expect(await openSandboxes(core)).toEqual([]);
    affect(
      nanohost,
      `CREATE TRIGGER fail_handoff_update
       BEFORE UPDATE OF workspace_handoff_state ON worker_backend_sessions
       WHEN NEW.workspace_handoff_state = 'complete'
       BEGIN
         SELECT RAISE(ABORT, 'injected_handoff_failure');
       END`
    );
    let handoffTurnId: string;
    try {
      handoffTurnId = await refused(core, host, 'The handoff cannot be stored');
    } finally {
      affect(nanohost, 'DROP TRIGGER IF EXISTS fail_handoff_update');
    }
    expect(sessionHandoffState(nanohost, handoffTurnId)).toMatchObject({
      handoffState: 'pending',
    });

    affect(
      nanohost,
      `CREATE TRIGGER fail_launching_update
       BEFORE UPDATE OF state ON worker_backend_sessions
       WHEN NEW.state = 'launching'
       BEGIN
         SELECT RAISE(ABORT, 'injected_launching_failure');
       END`
    );
    let launchTurnId: string;
    try {
      launchTurnId = await refused(core, host, 'The launch cannot be stored');
    } finally {
      affect(nanohost, 'DROP TRIGGER IF EXISTS fail_launching_update');
    }
    expect(sessionHandoffState(nanohost, launchTurnId)).toMatchObject({
      handoffState: 'complete',
    });

    // After both triggers are removed, a fresh task runs through handoff, launching, and Host start.
    const controlThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Control after triggers dropped', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const control = ok(
      await core.call(
        'task.start',
        { workspaceId, threadId: controlThreadId, input: 'Control after triggers dropped' },
        owner.session
      )
    );
    const controlTask: WorkerTask = {
      workspaceId,
      threadId: controlThreadId,
      turnId: control.turn.id,
    };
    expect(await endOfTask(core, host, controlTask, owner)).toMatchObject({ status: 'completed' });
    expect(started(host)).toHaveLength(1);

    await host.disconnect();
    await core.stop();
  });
});
