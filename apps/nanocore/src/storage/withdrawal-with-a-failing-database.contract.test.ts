// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, type Reply } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  type StoredSecret,
  storeSecret,
  type Withdrawal,
  withdrawSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';

/*
 * A withdrawal of a credential writes to the database of its owner first, and then to others. A database
 * that fails after that keeps no Worker from being stopped on emergency withdrawal, does not overclaim on
 * ordinary withdrawal, and says what is missing. The anchors are A-VLT-13 and A-VLT-22 in docs/core/vault.md.
 * `../runtime/withdrawn-credentials.contract.test.ts` has the withdrawal without such a fault.
 */

const PATIENCE = { timeout: 45_000, interval: 100 };

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, 'value-of-the-stored-token-77d1');
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const withdraw = (core: Core, operation: Withdrawal): Promise<Reply> =>
  withdrawSecret(core, seed, secret, operation);
const openSandboxes = (core: Core) => countOpenSandboxes(core, seed);
const workerAtWork = () => workerWithSecretAtWork(seed, secret);

/** Changes one database of a running Core, for a fault that no public operation can cause. */
function inDatabase<T>(path: string, use: (db: Database.Database) => T): T {
  const db = new Database(path);
  try {
    db.pragma('busy_timeout = 5000');
    return use(db);
  } finally {
    db.close();
  }
}
const inServer = (core: Core, sql: string) =>
  inDatabase(coreDbPath(core.dataRoot), (db) => db.exec(sql));
function workspaceDatabase({ dataRoot }: Core): string {
  const { workspaceId } = seed.team;
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

const UNWRITABLE = {
  'its Audit event': "INSERT ON audit_events WHEN NEW.action LIKE 'vault.workspace_%'",
  'the end of the plans in the server database': 'UPDATE ON vault_injection_plans',
};

it.each<[Withdrawal | 'vault.grant-narrow', keyof typeof UNWRITABLE]>([
  ['vault.grant-revoke', 'its Audit event'],
  ['vault.secret-revoke', 'its Audit event'],
  ['vault.grant-revoke', 'the end of the plans in the server database'],
  ['vault.secret-revoke', 'the end of the plans in the server database'],
  ['vault.grant-narrow', 'the end of the plans in the server database'],
])(
  'keeps the Worker running on ordinary %s when Core cannot write %s, does not claim no Worker has it, and completes when asked again',
  async (operation, missing) => {
    const { core, host, task, complete } = await workerAtWork();
    const { workspaceId, administrator, owner } = seed.team;
    const { grantId } = secret;
    inServer(
      core,
      `CREATE TRIGGER unwritable BEFORE ${UNWRITABLE[missing]} BEGIN SELECT RAISE(ABORT, 'unwritable'); END`
    );
    const isNarrowing = operation === 'vault.grant-narrow';
    const narrowing = { workspaceId, grantId, constraints: { targetAgentId: WORKER_AGENT } };
    const answer = isNarrowing
      ? await core.call(operation, narrowing, administrator.session)
      : await withdraw(core, operation);
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({
      code: 'recovery_required',
      message: expect.stringMatching(
        operation === 'vault.secret-revoke'
          ? /^The credential is withdrawn, and no Worker gets it any more.*Send the same request again/
          : new RegExp(
              `^The grant ${grantId} is withdrawn, and no Worker gets the credential through it any more.*${isNarrowing ? `Revoke the earlier grant ${grantId}` : 'Send the same request again'}`
            )
      ),
    });
    expect(await openSandboxes(core)).toBe(1);
    const grant = inDatabase(workspaceDatabase(core), (db) =>
      db.prepare('SELECT status FROM vault_grants WHERE grant_id = ?').get(grantId)
    );
    expect(grant).toEqual({ status: 'revoked' });

    inServer(core, 'DROP TRIGGER unwritable');
    const retried = ok(await withdraw(core, isNarrowing ? 'vault.grant-revoke' : operation));
    expect(retried.keptByTurns).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    complete();
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  },
  120_000
);

it('stops the Worker on emergency withdrawal even when Core cannot write the end of the plans, and completes when asked again', async () => {
  const { core, host, task } = await workerAtWork();
  const { owner } = seed.team;
  const { grantId } = secret;
  inServer(
    core,
    `CREATE TRIGGER unwritable BEFORE ${UNWRITABLE['the end of the plans in the server database']} BEGIN SELECT RAISE(ABORT, 'unwritable'); END`
  );
  const answer = await withdraw(core, 'vault.secret-emergency-revoke');
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({
    code: 'recovery_required',
    message: expect.stringMatching(
      /^The credential is withdrawn, and no Worker has it any more.*Send the same request again/
    ),
  });
  expect(await openSandboxes(core)).toBe(0);
  const grant = inDatabase(workspaceDatabase(core), (db) =>
    db.prepare('SELECT status FROM vault_grants WHERE grant_id = ?').get(grantId)
  );
  expect(grant).toEqual({ status: 'revoked' });
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'interrupted',
    error: { code: 'credential_withdrawn' },
  });

  inServer(core, 'DROP TRIGGER unwritable');
  const completed = ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  expect(completed.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
}, 120_000);

it('marks preview, ordinary withdrawal, and emergency withdrawal incomplete while records of use cannot be read, and stops known holders on emergency', async () => {
  const { core, host, task } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  inDatabase(workspaceDatabase(core), (db) =>
    db.exec('ALTER TABLE vault_use_records RENAME TO unreadable')
  );
  const preview = ok(
    await core.call(
      'vault.withdrawal-preview',
      { workspaceId, referenceId: secret.referenceId },
      administrator.session
    )
  );
  expect(preview.workersWithValue.complete).toBe(false);

  const ordinary = ok(await withdraw(core, 'vault.secret-revoke'));
  expect(ordinary.keptByTurns.complete).toBe(false);
  expect(await openSandboxes(core)).toBe(1);

  const emergency = ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  // Receipt lineage still lets emergency withdrawal stop the Worker; once no Sandbox remains in the Workspace, complete becomes true.
  expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
  expect(await openSandboxes(core)).toBe(0);
  expect(emergency.stillMayHave.turns).toEqual([]);
  await expect
    .poll(
      async () =>
        ok(
          await core.call(
            'vault.withdrawal-preview',
            { workspaceId, referenceId: secret.referenceId },
            administrator.session
          )
        ).workersWithValue,
      PATIENCE
    )
    .toEqual({ turns: [], hiddenCount: 0, complete: true });
}, 120_000);

it('says only what the withdrawn grant ended, when a Worker has the credential through another one', async () => {
  const { core, host, task, complete } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  const other = { workspaceId, referenceId: secret.referenceId, injectionPath: 'runtime-env' };
  const { grantId } = ok(await core.call('vault.grant-create', other, administrator.session));
  inServer(
    core,
    `CREATE TRIGGER unwritable BEFORE ${UNWRITABLE['its Audit event']} BEGIN SELECT RAISE(ABORT, 'unwritable'); END`
  );
  const answer = await core.call(
    'vault.grant-revoke',
    { workspaceId, grantId },
    administrator.session
  );
  expect(answer.body).toMatchObject({
    code: 'recovery_required',
    message: expect.stringMatching(
      new RegExp(`^The grant ${grantId} is withdrawn, and no Worker gets the credential through it`)
    ),
  });
  complete();
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
}, 120_000);
