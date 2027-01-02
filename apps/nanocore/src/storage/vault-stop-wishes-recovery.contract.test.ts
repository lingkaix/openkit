// openkit-test-platform: posix

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  completeTurn,
  endOfTask,
  holdAnswer,
  restart,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  openWorkersWithSecret,
  openWorkersWithSecrets,
  SECRET_FILE,
  type StoredGrant,
  storeSecret,
  WORKER_ARCHIVE,
  withdrawSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { SPLIT_STORAGE_DB_PATHS } from './migrate.js';

/*
 * An administrator withdraws a secret in an emergency, or takes it back from one Worker, and Core has to
 * stop each Worker that has it. That request is stored, so no crash, absent Host or unreadable database
 * makes Core forget it. Anchors: A-VLT-13, A-VLT-21, A-VLT-22, A-VLT-30 in docs/core/vault.md; A-SBX-29,
 * A-SBX-46 in docs/core/sandbox.md.
 */

const PATIENCE = { timeout: 45_000, interval: 100 };
const NOBODY = { turns: [], hiddenCount: 0, complete: true };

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

/** Runs statements in a database around Core, as a fault of the disk or a person with a tool would. */
function change(file: string, sql: string): void {
  const db = new Database(file);
  try {
    db.pragma('busy_timeout = 5000');
    db.exec(sql); // write-time-exception: a fault of the disk or of a person with a tool, which no operation of Core makes
  } finally {
    db.close();
  }
}

/** The database that a Workspace uses now. */
function workspaceDatabase({ dataRoot }: Core, workspaceId: string): string {
  const db = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const generation = db
      .prepare('SELECT active_db_generation FROM workspace_registry WHERE workspace_id = ?')
      .pluck()
      .get(workspaceId) as number;
    return workspaceGenerationPath(
      workspaceLiveDir(dataRoot, workspaceId),
      workspaceId,
      generation
    );
  } finally {
    db.close();
  }
}

/** Makes Core fail to write each use of a secret, or only the end of its holder. Gives back the repair. */
function blockUses(core: Core, what: 'every change' | 'the end of a holder'): () => void {
  const file = workspaceDatabase(core, seed.team.workspaceId);
  const when = what === 'every change' ? '' : 'WHEN NEW.holder_ended_at IS NOT NULL';
  change(
    file,
    `CREATE TRIGGER block_uses BEFORE UPDATE ON vault_use_records ${when} BEGIN SELECT RAISE(ABORT, 'blocked by the case'); END`
  );
  return () => change(file, 'DROP TRIGGER block_uses');
}

/** Takes a table away, so that Core cannot read it. Gives back the repair. */
function hideTable(file: string, table: string): () => void {
  change(file, `ALTER TABLE ${table} RENAME TO ${table}_hidden`);
  return () => change(file, `ALTER TABLE ${table}_hidden RENAME TO ${table}`);
}

/** How many requests to stop a Worker Core has stored and not yet settled. No answer shows them. */
function openStopRequests(core: Core): number {
  const db = new Database(workspaceDatabase(core, seed.team.workspaceId), { readonly: true });
  try {
    return db
      .prepare(
        'SELECT count(*) FROM vault_use_records WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL'
      )
      .pluck()
      .get() as number;
  } finally {
    db.close();
  }
}

/** Waits until Core says in its log that it met this problem. */
async function problemIsLogged(core: Core, problem: string): Promise<void> {
  await expect
    .poll(() => core.output().includes(problem), { ...PATIENCE, message: `Core logs ${problem}` })
    .toBe(true);
}

/** Waits until every Worker is stopped and no request to stop one is open. */
async function everythingIsStopped(core: Core): Promise<void> {
  await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
  await expect.poll(() => openStopRequests(core), PATIENCE).toBe(0);
}

interface Use {
  readonly useId: string;
  readonly outcome: string;
  readonly deliveredAt: string | null;
  readonly holderEndedAt: string | null;
  readonly holderEndProof: string | null;
}

/** Every use of a secret that Core shows to an administrator. */
async function readUses(core: Core): Promise<readonly Use[]> {
  const { workspaceId, administrator } = seed.team;
  return ok(await core.call('vault.use-list', { workspaceId }, administrator.session))
    .vaultUseRecords;
}

/** The use through which the only Worker got the secret. */
async function deliveredUse(core: Core): Promise<Use> {
  const delivered = (await readUses(core)).filter(
    ({ outcome, deliveredAt }) => outcome === 'succeeded' && deliveredAt !== null
  );
  expect(delivered).toHaveLength(1);
  return delivered[0]!;
}

/** An administrator takes the secret back from the Worker of this use. */
function takeBack(core: Core, { threadId }: WorkerTask, useId: string) {
  const { workspaceId, administrator } = seed.team;
  const requestId = randomUUID();
  const input = { workspaceId, bindingThreadId: threadId, useId, requestId };
  return core.call('vault.binding-revoke', input, administrator.session, requestId);
}

/** Who may still have the secret, as a person sees it before a withdrawal. */
async function workersWithValue(core: Core, { referenceId }: StoredGrant): Promise<unknown> {
  const { workspaceId, administrator } = seed.team;
  const target = { workspaceId, referenceId };
  return ok(await core.call('vault.withdrawal-preview', target, administrator.session))
    .workersWithValue;
}

const only = ({ threadId, turnId }: WorkerTask) => ({ ...NOBODY, turns: [{ threadId, turnId }] });

describe('the stored request to stop the Workers that have a secret', () => {
  it.each(['plain', 'with-replacement'] as const)(
    'stops the Worker when the Host returns after a crash that followed the withdrawal from it (%s)',
    async (variant) => {
      const secret = await storeSecret(seed, `crash-${randomUUID()}`, 'runtime-file');
      const { core, host, task } = await workerWithSecretAtWork(seed, secret);
      const { workspaceId, owner, administrator } = seed.team;
      let { useId } = await deliveredUse(core);
      if (variant === 'with-replacement') {
        const { referenceId } = secret;
        const material = `rotated-${randomUUID()}`;
        const rotation = { workspaceId, referenceId, material };
        ok(await core.call('vault.secret-rotate', rotation, administrator.session));
        const requestId = randomUUID();
        const target = { workspaceId, bindingThreadId: task.threadId, useId, requestId };
        const replacement = { ...target, materialVersion: 2 };
        const replaced = ok(
          await core.call('vault.binding-replace', replacement, administrator.session, requestId)
        );
        expect(replaced.useId).not.toBe(useId);
        useId = replaced.useId;
      }

      await host.disconnect();
      expect(ok(await takeBack(core, task, useId))).toMatchObject({ stillMayHave: only(task) });
      await core.kill();
      const restarted = await restart(core);
      expect(await countOpenSandboxes(restarted, seed)).toBe(1);

      await host.connect();
      await everythingIsStopped(restarted);
      expect((await readUses(restarted)).find((use) => use.useId === useId)).toMatchObject({
        holderEndedAt: expect.any(String),
        holderEndProof: 'release',
      });

      // Only this Worker lost the secret. The grant is active, so the next one gets it.
      const before = new Set((await readUses(restarted)).map((use) => use.useId));
      host.worker = completeTurn;
      const next = await startTask(restarted, workspaceId, owner);
      expect(await endOfTask(restarted, host, next, owner)).toMatchObject({ status: 'completed' });
      expect((await readUses(restarted)).filter((use) => !before.has(use.useId))).toContainEqual(
        expect.objectContaining({ outcome: 'succeeded', deliveredAt: expect.any(String) })
      );
    },
    180_000
  );

  it('keeps an earlier state of the Workspace from being restored until the Host proves the stop', async () => {
    const secret = await storeSecret(seed, `restore-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;
    const backupId = allocateEntityId('wsbak');
    const capture = { workspaceId, backupId, purpose: 'backup' };
    ok(await core.call('workspace.backup-capture', capture, administrator.session));
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const reviewed = await reviewedRestore(core, workspaceId, backupId, administrator.session);
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));

    const running = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted.resolve();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running.resolve();
      await interrupted.promise;
      host.leave(turn, WORKER_ARCHIVE);
      accepted(await turn.finish(CANCELLED));
    };
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await running.promise;
    const { useId } = await deliveredUse(core);

    await host.disconnect();
    expect(
      ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke')).stillMayHave
    ).toEqual(only(task));

    const archive = (input: object = {}) =>
      core.call('workspace.archive', { workspaceId, ...input }, administrator.session);
    const unconfirmed = await archive();
    expect(unconfirmed).toMatchObject({
      status: 409,
      body: { code: 'cascade_confirmation_required' },
    });
    const { confirmationDigest } = unconfirmed.body.details as { confirmationDigest: string };
    expect(ok(await archive({ confirmCascadeDigest: confirmationDigest })).state).toBe('archiving');
    const previewRestore = () =>
      restorePreview(core, { workspaceId, backupId }, administrator.session);
    const selected = await previewRestore();
    expect(selected.canRestore).toBe(false);
    expect(selected.blockers).toContainEqual(
      expect.objectContaining({ code: 'workspace_not_archived' })
    );
    const restore = await core.call('workspace.backup-restore', reviewed, administrator.session);
    expect(restore).toMatchObject({
      status: 409,
      body: { code: 'workspace_lifecycle_conflict' },
    });

    await host.connect();
    await expect.poll(async () => (await previewRestore()).canRestore, PATIENCE).toBe(true);
    expect(await countOpenSandboxes(core, seed)).toBe(0);
    const now = await reviewedRestore(core, workspaceId, backupId, administrator.session);
    ok(await core.call('workspace.backup-restore', now, administrator.session));
    // The backup is older than the use. The restored Workspace still says who had the secret, and until when.
    expect(await deliveredUse(core)).toMatchObject({
      useId,
      holderEndedAt: expect.any(String),
      holderEndProof: 'release',
    });
  }, 180_000);

  it('keeps every other secret from its Worker, also before Core could interrupt it', async () => {
    const password = `git-active-${randomUUID()}`;
    const { core, host, stored } = await openWorkersWithSecrets(seed, [
      {
        id: 'file-cred',
        material: `withdrawn-${randomUUID()}`,
        way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
      },
      {
        id: 'active-git',
        material: JSON.stringify({ username: 'bot', password }),
        way: {
          visibility: 'runtime-token',
          consumer: 'credential-helper',
          helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
        },
      },
    ]);
    const { workspaceId, owner } = seed.team;
    const askForGit = (turn: WorkerTurn) =>
      turn.control('credential-helper', {
        lineage: turn.lineage,
        declarationId: 'active-git',
        request: {
          protocol: 'git',
          operation: 'get',
          attributes: { protocol: 'https', host: 'git.example.test' },
        },
      });
    const before = Promise.withResolvers<Awaited<ReturnType<typeof askForGit>>>();
    const after = Promise.withResolvers<Awaited<ReturnType<typeof askForGit>>>();
    const requestIsStored = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted.resolve();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      before.resolve(await askForGit(turn));
      await requestIsStored.promise;
      after.resolve(await askForGit(turn));
      await interrupted.promise;
      accepted(await turn.finish(CANCELLED));
    };
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    const given = await before.promise;
    expect(given.status, given.text).toBe(200);
    expect(given.text).toContain(password);

    // Core stores the withdrawal, but it cannot find the Sandbox of the Worker, so it interrupts nothing.
    const sandboxes = join(core.dataRoot, SPLIT_STORAGE_DB_PATHS.nanohost);
    const repair = hideTable(sandboxes, 'sandbox_runtime_records');
    const withdrawn = withdrawSecret(
      core,
      seed,
      { injectionPath: 'runtime-file', ...stored.get('file-cred')! },
      'vault.secret-emergency-revoke'
    );
    await problemIsLogged(core, 'worker.stop_wish_open_sandboxes_read_failed');
    const interruptions = () =>
      host.commands.filter(({ operation }) => operation === 'turn.interrupt').length;
    expect(openStopRequests(core)).toBe(1);
    expect(interruptions()).toBe(0);
    requestIsStored.resolve();
    const refused = await after.promise;
    expect(refused.status, refused.text).toBe(403);
    expect(JSON.parse(refused.text)).toEqual({
      code: 'credential_helper_unavailable',
      message: 'Credential unavailable.',
    });
    expect(interruptions()).toBe(0);
    repair();
    ok(await withdrawn);
    await everythingIsStopped(core);
  }, 180_000);

  it('survives that Core cannot read which Sandboxes are open, and stops the Worker afterwards', async () => {
    const secret = await storeSecret(seed, `sandboxes-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;
    const running = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    const mayFinish = Promise.withResolvers<void>();
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted.resolve();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running.resolve();
      await mayFinish.promise;
      accepted(await turn.finish(CANCELLED));
    };
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await running.promise;
    await host.disconnect();
    ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'));
    await host.connect();
    await interrupted.promise;

    const sandboxes = join(core.dataRoot, SPLIT_STORAGE_DB_PATHS.nanohost);
    const repair = hideTable(sandboxes, 'sandbox_runtime_records');
    await problemIsLogged(core, 'worker.stop_wish_sync_failed');
    ok(await core.call('vault.status', {}, administrator.session));
    repair();

    // The fault can also end the session of the Host, which then connects again.
    await host.disconnect().catch(() => {});
    await host.connect();
    mayFinish.resolve();
    await everythingIsStopped(core);
  }, 180_000);

  it.each(['while-running', 'at-start'] as const)(
    'is not forgotten when the database of the Workspace cannot be read for a time (%s)',
    async (phase) => {
      const secret = await storeSecret(seed, `unread-${randomUUID()}`, 'runtime-file');
      const { core, host } = await workerWithSecretAtWork(seed, secret);
      await host.disconnect();
      ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'));
      expect(openStopRequests(core)).toBe(1);
      if (phase === 'at-start') await core.stop();
      const database = workspaceDatabase(core, seed.team.workspaceId);
      const repair = hideTable(database, 'vault_use_records');
      const active = phase === 'at-start' ? await restart(core) : core;
      await host.connect();
      await problemIsLogged(active, 'worker.stop_wish_read_failed');
      repair();
      await everythingIsStopped(active);
    },
    180_000
  );

  it('ends with an Audit event about its secret, also when the database of another Workspace is damaged', async () => {
    const secret = await storeSecret(seed, `other-damaged-${randomUUID()}`, 'runtime-file');
    const { core, host } = await workerWithSecretAtWork(seed, secret);
    const { workspaceId, administrator } = seed.team;
    const { id: otherId } = ok(
      await core.call('workspace.create', { name: 'Damaged' }, administrator.session)
    );
    await host.disconnect();
    ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'));
    hideTable(workspaceDatabase(core, otherId), 'vault_use_records');
    await host.connect();
    await everythingIsStopped(core);
    await problemIsLogged(core, 'worker.stop_wish_read_failed');

    // The answer to the withdrawal could not say it, and the proof of the stop does.
    const outcomes = async () => {
      const page = { workspaceId, limit: 100 };
      const { auditEvents } = ok(
        await core.call('audit.workspace-list', page, administrator.session)
      ) as { auditEvents: { action: string; outcome: string; resource: string }[] };
      return auditEvents
        .filter(({ action }) => action === 'vault.holders-stopped')
        .map(({ outcome, resource }) => ({ outcome, resource }));
    };
    const resource = `vault-reference:${secret.referenceId}`;
    await expect.poll(outcomes, PATIENCE).toHaveLength(2);
    expect(await outcomes()).toEqual(
      expect.arrayContaining([
        { outcome: 'unknown', resource },
        { outcome: 'succeeded', resource },
      ])
    );
  }, 180_000);

  // A-VLT-13, A-VLT-22. One stop can complete more than one withdrawal.
  it.each(['plain', 'unreadable unrelated Workspace'])(
    'records each withdrawal once when two secrets share one Worker and the first Audit write fails (%s)',
    async (variant) => {
      const { workspaceId, owner, administrator } = seed.team;
      const { core, host, stored } = await openWorkersWithSecrets(seed, [
        {
          id: 'first-file',
          material: randomUUID(),
          way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
        },
        {
          id: 'second-file',
          material: randomUUID(),
          way: { visibility: 'runtime-file', targetPath: SECRET_FILE + '-second' },
        },
      ]);
      const first = stored.get('first-file')!.referenceId;
      const second = stored.get('second-file')!.referenceId;
      const other =
        variant === 'plain'
          ? undefined
          : ok(await core.call('workspace.create', { name: 'Unrelated' }, administrator.session))
              .id;
      const withdraw = (server: typeof core, referenceId: string) =>
        server
          .call(
            'vault.secret-emergency-revoke',
            { workspaceId, referenceId },
            administrator.session
          )
          .then(ok);
      async function audit(server: typeof core) {
        const events = ok(
          await server.call(
            'audit.workspace-list',
            { workspaceId, limit: 100 },
            administrator.session
          )
        ).auditEvents as {
          action: string;
          resource: string;
          outcome: string;
        }[];
        const count = (
          referenceId: string,
          outcome = 'succeeded',
          action = 'vault.holders-stopped'
        ) =>
          events.filter(
            (event) =>
              event.action === action &&
              event.resource === `vault-reference:${referenceId}` &&
              event.outcome === outcome
          ).length;
        return {
          first: count(first),
          second: count(second),
          unknown: count(first, 'unknown'),
          secondStored: count(second, 'succeeded', 'vault.secret-emergency-revoke'),
        };
      }

      const started = Promise.withResolvers<void>();
      const interrupted = Promise.withResolvers<void>();
      host.worker = async (turn) => {
        await turn.start();
        started.resolve();
        await interrupted.promise;
        accepted(await turn.finish(CANCELLED));
      };
      const task = await startTask(core, workspaceId, owner);
      await workerTurn(host, task);
      await started.promise;
      const holder = only(task);
      await host.disconnect();
      expect((await withdraw(core, first)).stillMayHave).toEqual(holder);
      expect(await audit(core)).toMatchObject({ unknown: 1, first: 0, second: 0 });

      // Only the success of the first withdrawal cannot be written.
      const database = workspaceDatabase(core, workspaceId);
      change(
        database,
        `CREATE TRIGGER refuse_first_success BEFORE INSERT ON audit_events
          WHEN NEW.action = 'vault.holders-stopped' AND NEW.outcome = 'succeeded'
            AND NEW.resource = 'vault-reference:${first}'
          BEGIN SELECT RAISE(ABORT, 'first_withdrawal_audit_unavailable'); END`
      );

      const stop = holdAnswer(host, 'turn.interrupt');
      await host.connect();
      await stop.asked;
      const pending = withdraw(core, second);
      try {
        await expect.poll(async () => (await audit(core)).secondStored, PATIENCE).toBe(1);
      } finally {
        stop.letGo();
        interrupted.resolve();
      }
      expect((await pending).stoppedTurns).toEqual(holder);
      expect(await audit(core)).toMatchObject({ first: 0, second: 1 });
      await host.disconnect();
      await core.stop();

      change(database, 'DROP TRIGGER refuse_first_success');
      if (other) hideTable(workspaceDatabase(core, other), 'vault_use_records');

      const recovered = await restart(core);
      await expect.poll(() => audit(recovered), PATIENCE).toMatchObject({ first: 1, second: 1 });
      expect(core.output().includes('vault.stop_wish_clear_failed')).toBe(true);
      await withdraw(recovered, first);
      await withdraw(recovered, second);
      expect(await audit(recovered)).toMatchObject({ first: 1, second: 1 });
      await recovered.stop();
      const again = await restart(recovered);
      expect(await audit(again)).toMatchObject({ first: 1, second: 1 });
    },
    180_000
  );

  it('stops the Worker that has the key in a file, and not the one that signs with it through OpenKit', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const { core, host, stored } = await openWorkersWithSecrets(seed, [
      {
        id: 'key',
        material: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        way: { visibility: 'external-handle', consumer: 'ssh-agent' },
      },
    ]);
    const { workspaceId, owner, administrator } = seed.team;
    const signing = stored.get('key')!;
    const { referenceId } = signing;
    const { grantId } = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId, injectionPath: 'runtime-file' },
        administrator.session
      )
    );
    const FILE_AGENT = 'codex-with-key-file';
    const server = { scopeKind: 'server' as const, ownerId: 'server', kind: 'agent' };
    const signer = await readStandingConfig(core, administrator.session, {
      ...server,
      instanceId: WORKER_AGENT,
    });
    const fileAgent = { ...server, instanceId: FILE_AGENT };
    await applyStandingConfig(
      core,
      administrator.session,
      fileAgent,
      {
        ...signer.document,
        id: FILE_AGENT,
        displayName: 'Codex with the key as a file',
        sandbox: {
          ...signer.document.sandbox,
          credentialDeclarations: [
            {
              id: 'key-file',
              requirementId: 'key-file',
              required: true,
              visibility: 'runtime-file',
              targetPath: SECRET_FILE,
              purpose: 'Use a program that reads the key from a file.',
            },
          ],
        },
      },
      await readStandingConfig(core, administrator.session, fileAgent),
      'Add an Agent that gets the key as a file.'
    );
    const settings = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const current = await readStandingConfig(core, administrator.session, settings);
    await applyStandingConfig(
      core,
      administrator.session,
      settings,
      {
        ...current.document,
        agents: [
          ...current.document.agents,
          {
            agentId: FILE_AGENT,
            credentialBindings: [{ requirementId: 'key-file', vaultGrantId: grantId }],
          },
        ],
      },
      current,
      'Bind the grant of the file.'
    );
    await host.disconnect();
    host.capacity = 2;
    await host.connect();

    const start = async (name: string, agentId: string): Promise<WorkerTask> => {
      const thread = { workspaceId, name, visibility: 'workspace' };
      const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
      const work = { workspaceId, threadId, input: name, agentId };
      const { turn } = ok(await core.call('task.start', work, owner.session));
      return { workspaceId, threadId, turnId: turn.id };
    };
    const interrupted = Promise.withResolvers<void>();
    const interruptions: unknown[] = [];
    host.answer = ({ operation, body }) => {
      if (operation === 'turn.interrupt') {
        interruptions.push(body.turnId);
        interrupted.resolve();
      }
      return undefined;
    };
    const signed = Promise.withResolvers<{ status: number; text: string }>();
    const maySignerFinish = Promise.withResolvers<void>();
    host.worker = async (turn) => {
      await turn.start();
      const { lineage } = turn;
      const request = { protocol: 'ssh-agent', operation: 'identities' };
      signed.resolve(
        await turn.control('credential-helper', { lineage, declarationId: 'key', request })
      );
      await maySignerFinish.promise;
      accepted(await turn.finish());
    };
    const signerTask = await start('Sign with the key.', WORKER_AGENT);
    await workerTurn(host, signerTask);
    const identities = await signed.promise;
    expect(identities.status, identities.text).toBe(200);

    const running = Promise.withResolvers<void>();
    host.worker = async (turn) => {
      await turn.start();
      running.resolve();
      await interrupted.promise;
      accepted(await turn.finish(CANCELLED));
    };
    const fileTask = await start('Use the key file.', FILE_AGENT);
    await workerTurn(host, fileTask);
    await running.promise;

    const target = { workspaceId, referenceId };
    expect(
      ok(await core.call('vault.withdrawal-preview', target, administrator.session))
    ).toMatchObject({
      workersWithValue: only(fileTask),
      workersUsingThroughOpenKit: only(signerTask),
    });
    expect(
      ok(await core.call('vault.secret-emergency-revoke', target, administrator.session))
    ).toMatchObject({ stoppedTurns: only(fileTask), stillMayHave: NOBODY });
    expect(new Set(interruptions)).toEqual(new Set([fileTask.turnId]));
    maySignerFinish.resolve();
    expect(await endOfTask(core, host, signerTask, owner)).toMatchObject({ status: 'completed' });
  }, 180_000);

  it('is settled by the same Core after the end of the Worker could not be written', async () => {
    const secret = await storeSecret(seed, `end-unwritten-${randomUUID()}`, 'runtime-file');
    const { core, task } = await workerWithSecretAtWork(seed, secret);
    const { useId } = await deliveredUse(core);
    const repair = blockUses(core, 'the end of a holder');
    expect(ok(await takeBack(core, task, useId))).toMatchObject({ useId, state: 'removed' });
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    await problemIsLogged(core, 'vault.stop_wish_clear_failed');
    expect(openStopRequests(core)).toBe(1);
    expect(await deliveredUse(core)).toMatchObject({ holderEndedAt: null, holderEndProof: null });

    repair();
    await everythingIsStopped(core);
    expect(await deliveredUse(core)).toMatchObject({
      useId,
      holderEndedAt: expect.any(String),
      holderEndProof: 'release',
    });
  }, 180_000);

  it('is stored later when the withdrawal could not store it, and stops the Worker when the Host returns', async () => {
    const secret = await storeSecret(seed, `stored-later-${randomUUID()}`, 'runtime-file');
    const { core, host, task } = await workerWithSecretAtWork(seed, secret);
    await host.disconnect();
    const repair = blockUses(core, 'every change');
    expect(
      ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'))
    ).toMatchObject({ status: 'revoked', stillMayHave: { ...only(task), complete: false } });
    expect(openStopRequests(core)).toBe(0);
    repair();
    await expect.poll(() => openStopRequests(core), PATIENCE).toBe(1);

    await host.connect();
    await everythingIsStopped(core);
  }, 180_000);

  it.each(['active-worker', 'held-after-final-status'] as const)(
    'is not needed to stop the Worker after a crash that came before it was stored (%s)',
    async (phase) => {
      const secret = await storeSecret(seed, `never-stored-${randomUUID()}`, 'runtime-file');
      const { core, host, task, complete } = await workerWithSecretAtWork(seed, secret);
      const collecting = Promise.withResolvers<void>();
      const hostIsAway = Promise.withResolvers<void>();
      if (phase === 'held-after-final-status') {
        host.beforeChecks = async (mode) => {
          if (mode !== 'capture') return;
          collecting.resolve();
          await hostIsAway.promise;
          throw new Error('The Host went away while Core collected the files.');
        };
        complete();
        await collecting.promise;
      }
      const leaving = host.disconnect();
      hostIsAway.resolve();
      await leaving;
      host.beforeChecks = async () => {};

      const repair = blockUses(core, 'every change');
      const { status, stillMayHave } = ok(
        await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke')
      );
      expect(status).toBe('revoked');
      expect(stillMayHave.turns).toEqual(only(task).turns);
      await core.kill();
      repair();
      expect(openStopRequests(core)).toBe(0);

      const restarted = await restart(core);
      expect(await countOpenSandboxes(restarted, seed)).toBe(1);
      expect(await workersWithValue(restarted, secret)).toMatchObject({
        turns: only(task).turns,
      });
      await host.connect();
      await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
      expect(await workersWithValue(restarted, secret)).toEqual(NOBODY);
    },
    180_000
  );
});
