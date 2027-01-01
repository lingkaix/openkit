// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { type Core, disposeCores, ok, type Reply } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { endOfTask, restart, seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import {
  archiveWithWork,
  countOpenSandboxes,
  readArchiveRecords,
  readRecordsWhenArchived,
  type StoredSecret,
  storeSecret,
  type Withdrawal,
  withdrawSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';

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
/** Sends a withdrawal as one request, which a person may send again as it was. */
function withdrawalRequest(core: Core, operation: Withdrawal): () => Promise<Reply> {
  const { workspaceId, administrator } = seed.team;
  const { grantId, referenceId } = secret;
  const target = operation === 'vault.grant-revoke' ? { grantId } : { referenceId };
  const requestId = randomUUID();
  return () => core.call(operation, { workspaceId, ...target }, administrator.session, requestId);
}
/** What the Audit list of the Workspace says about withdrawals of its secrets and grants. */
async function auditedWithdrawals(core: Core): Promise<unknown[]> {
  const { workspaceId, administrator } = seed.team;
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId }, administrator.session)
  ) as { auditEvents: { action: string; outcome: string }[] };
  return auditEvents
    .filter(({ action }) => action.includes('revoke'))
    .map(({ action, outcome }) => ({ action, outcome }));
}
const openSandboxes = (core: Core) => countOpenSandboxes(core, seed);
const records = (core: Core) => readArchiveRecords(core, seed);
const recordsWhenArchived = (core: Core) => readRecordsWhenArchived(core, seed);
const archive = (core: Core, input?: { deleteAfter?: true }) => archiveWithWork(core, seed, input);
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
function workspaceDatabase({ dataRoot }: Core, workspaceId = seed.team.workspaceId): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

/** Makes Core fail to record the end of a Worker with the secret. Gives back the repair. */
function keepEndsUnrecorded(core: Core): () => void {
  const change = (sql: string) => inDatabase(workspaceDatabase(core), (db) => db.exec(sql));
  change(
    "CREATE TRIGGER unwritable BEFORE UPDATE ON vault_use_records WHEN NEW.holder_ended_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'unwritable'); END"
  );
  return () => change('DROP TRIGGER unwritable');
}

/** The recorded end of each use of the secret, also when an accepted deletion closes the reads of people. */
function recordedEnds(core: Core): unknown[] {
  return inDatabase(workspaceDatabase(core), (db) =>
    db.prepare('SELECT holder_end_proof FROM vault_use_records').pluck().all()
  );
}

const UNWRITABLE = {
  'its Audit event': "INSERT ON audit_events WHEN NEW.action LIKE 'vault.workspace_%'",
};

it.each<[Withdrawal, keyof typeof UNWRITABLE, string]>([
  ['vault.grant-revoke', 'its Audit event', 'vault.workspace_revoke-grant'],
  ['vault.secret-revoke', 'its Audit event', 'vault.workspace_revoke'],
])(
  'keeps the Worker running on ordinary %s when Core cannot write %s, does not claim no Worker has it, and completes when the same request is sent again',
  async (operation, missing, action) => {
    const { core, host, task, complete } = await workerAtWork();
    const { owner } = seed.team;
    const { grantId } = secret;
    const send = withdrawalRequest(core, operation);
    inServer(
      core,
      `CREATE TRIGGER unwritable BEFORE ${UNWRITABLE[missing]} BEGIN SELECT RAISE(ABORT, 'unwritable'); END`
    );
    const answer = await send();
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({
      code: 'recovery_required',
      message: expect.stringMatching(
        operation === 'vault.secret-revoke'
          ? /^The credential is withdrawn, and no Worker gets it any more.*Send the same request again/
          : new RegExp(
              `^The grant ${grantId} is withdrawn, and no Worker gets the credential through it any more.*Send the same request again`
            )
      ),
    });
    expect(await openSandboxes(core)).toBe(1);
    const grant = inDatabase(workspaceDatabase(core), (db) =>
      db.prepare('SELECT status FROM vault_grants WHERE grant_id = ?').get(grantId)
    );
    expect(grant).toEqual({ status: 'revoked' });
    expect(await auditedWithdrawals(core)).toEqual([]);

    inServer(core, 'DROP TRIGGER unwritable');
    const retried = ok(await send());
    expect(retried.keptByTurns).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(await auditedWithdrawals(core)).toEqual([{ action, outcome: 'succeeded' }]);
    // A person who did not get this answer either asks once more.
    expect(ok(await send())).toEqual(retried);
    complete();
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  },
  120_000
);

it('answers an emergency withdrawal that is sent again with the same end, and no Worker has the credential', async () => {
  const { core, host, task } = await workerAtWork();
  const send = withdrawalRequest(core, 'vault.secret-emergency-revoke');
  const nobody = { turns: [], hiddenCount: 0, complete: true };
  const first = ok(await send());
  expect(first).toMatchObject({
    status: 'revoked',
    stoppedTurns: {
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    },
    stillMayHave: nobody,
  });
  expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('interrupted');
  // The Worker was stopped by the first delivery, so the second one names none.
  expect(ok(await send())).toEqual({ ...first, stoppedTurns: nobody });
  expect(await openSandboxes(core)).toBe(0);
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
  // Unknown exposure counts as exposed (A-VLT-13, A-VLT-21): emergency withdrawal stops open Sandboxes in the unreadable Workspace; once none remain, complete becomes true.
  expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
  expect(await openSandboxes(core)).toBe(0);
  expect(emergency.stillMayHave.turns).toEqual([]);
  expect(emergency.stoppedTurns.complete).toBe(false);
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

it('neither archives nor deletes a Workspace while the database refuses the proved stop of its Worker, and then does both', async () => {
  // A-VLT-10: what a deletion keeps is the last evidence, so it must have the proved end.
  const { core, host } = await workerAtWork();
  const { workspaceId } = seed.team;
  await host.disconnect();
  ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  const again = await archive(core, { deleteAfter: true });
  const repair = keepEndsUnrecorded(core);
  await host.connect();
  await expect.poll(() => openSandboxes(core), PATIENCE).toBe(0);
  // Without the open end, Core needs less time than this for the archive and the deletion.
  for (const until = Date.now() + 5_000; Date.now() < until; ) {
    const { status, body, raw } = await again();
    expect(status, raw).toBe(409);
    expect(body).toMatchObject({
      code: 'recovery_required',
      message: expect.stringMatching(/^The archive is accepted and not finished yet/),
    });
    expect(recordedEnds(core)).toEqual([null]);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  repair();
  // Core tries both the record and the archive again by itself, each after a pause.
  // Nobody asks meanwhile: a repeat of the request would go on with the archive itself.
  const retries = { ...PATIENCE, timeout: 150_000 };
  const place = join(core.dataRoot, 'workspaces', workspaceId);
  await expect.poll(() => existsSync(place), retries).toBe(false);
  expect(ok(await again()).state).toBe('deleted');
  const closures = join(core.dataRoot, 'server', 'exports', 'workspace-closures', workspaceId);
  const [closure, ...others] = readdirSync(closures);
  expect(others).toEqual([]);
  const kept = (file: string) =>
    readFileSync(join(closures, closure!, 'records', file), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));
  expect(kept('vault-use.jsonl')).toEqual([
    expect.objectContaining({ holderEndedAt: expect.any(String), holderEndProof: 'release' }),
  ]);
  const stops = kept('workspace-audit-events.jsonl').filter(
    ({ action, outcome }) => action === 'vault.holders-stopped' && outcome === 'succeeded'
  );
  expect(stops).toHaveLength(1);
}, 240_000);

it('records the end and archives a Workspace while nobody can read who used the secrets of another Workspace and of a User', async () => {
  // A-VLT-10
  const { core, complete } = await workerAtWork();
  const { owner, outsider } = seed.team;
  const other = ok(await core.call('workspace.create', { name: 'Other' }, owner.session));
  // Core makes the database of a User for the first personal record.
  const personal = { secretKind: 'api-key', material: randomUUID() };
  ok(await core.call('vault.user-secret-create', personal, outsider.session));
  for (const path of [
    workspaceDatabase(core, other.id),
    userDbPath(core.dataRoot, outsider.userId),
  ])
    inDatabase(path, (db) => {
      db.exec('ALTER TABLE vault_use_records RENAME TO unreadable'); // write-time-exception: damage
    });
  await archive(core);
  complete();
  expect(await recordsWhenArchived(core)).toEqual({ archived: true, end: 'release', stops: [] });
}, 120_000);

/** Puts a stopped Core into the state of an earlier version, which archived before it recorded the end. */
function openTheEndAgain(core: Core): void {
  inDatabase(workspaceDatabase(core), (db) => {
    db.exec('UPDATE vault_use_records SET holder_ended_at = NULL, holder_end_proof = NULL'); // write-time-exception: this version does not leave an archived Workspace so
  });
}

/** The owner asks for the deletion of the archived Workspace, in the revision that the list shows. */
async function remove(core: Core, revision?: number): Promise<Reply> {
  const { workspaceId, owner } = seed.team;
  const { items } = ok(await core.call('workspace.list', {}, owner.session)) as {
    items: { workspace: { id: string }; registryRevision: number }[];
  };
  const listed = items.find((item) => item.workspace.id === workspaceId);
  const expectedRegistryRevision = revision ?? listed!.registryRevision;
  const confirmation = `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`;
  const input = { workspaceId, expectedRegistryRevision, confirmation };
  return core.call('workspace.delete', input, owner.session);
}

it('does not delete an archived Workspace that an earlier version left with an open end, until its owner unarchives it and Core records the end', async () => {
  // A-VLT-10
  let { core, host, complete } = await workerAtWork();
  const { workspaceId, owner } = seed.team;
  await archive(core);
  complete();
  await recordsWhenArchived(core);
  await core.stop();
  openTheEndAgain(core);
  core = await restart(core, { host });
  const refused = await remove(core);
  expect(refused.status, refused.raw).toBe(409);
  expect(refused.body.code).toBe('workspace_lifecycle_conflict');
  expect(await records(core)).toEqual({ archived: true, end: null, stops: [] });

  ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
  await expect
    .poll(() => records(core), PATIENCE)
    .toEqual({ archived: false, end: 'release', stops: [] });
  ok(await core.call('workspace.archive', { workspaceId }, owner.session));
  await recordsWhenArchived(core);
  expect(ok(await remove(core)).deletion).toMatchObject({ status: 'deleted' });
}, 180_000);

it('keeps the deletion pending that an earlier version accepted with the archive but left with an open end', async () => {
  // A-VLT-10
  let { core, host, complete } = await workerAtWork();
  const { workspaceId, owner } = seed.team;
  const again = await archive(core, { deleteAfter: true });
  // The deletion needs this place, and the archive does not.
  const closures = join(core.dataRoot, 'server', 'exports', 'workspace-closures', workspaceId);
  mkdirSync(closures, { recursive: true, mode: 0o700 });
  chmodSync(closures, 0o500);
  onTestFinished(() => chmodSync(closures, 0o700));
  complete();
  const pending = { state: 'archived', deletionPending: true };
  await expect.poll(async () => (await again()).body, PATIENCE).toMatchObject(pending);
  await core.stop();
  chmodSync(closures, 0o700);
  openTheEndAgain(core);

  core = await restart(core, { host });
  // Without the open end, Core needs less time than this to go on with the deletion.
  for (const until = Date.now() + 5_000; Date.now() < until; ) {
    expect(ok(await again(core))).toMatchObject(pending);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // The list does not show a Workspace whose deletion is accepted already.
  const revision = inDatabase(coreDbPath(core.dataRoot), (db) =>
    db
      .prepare('SELECT revision FROM workspace_registry WHERE workspace_id = ?')
      .pluck()
      .get(workspaceId)
  ) as number;
  const refused = await remove(core, revision);
  expect(refused.status, refused.raw).toBe(409);
  expect(refused.body.code).toBe('recovery_required');
  expect(refused.body.message).not.toMatch(/unarchive/i);
  const reopened = await core.call('workspace.unarchive', { workspaceId }, owner.session);
  expect(reopened.status, reopened.raw).toBe(403);
  expect(recordedEnds(core)).toEqual([null]);
}, 180_000);

it.each([
  ['the uses of its secrets cannot be read', 'ALTER TABLE vault_use_records RENAME TO unreadable'],
  [
    'the recorded place of its Worker is another Sandbox',
    "UPDATE vault_use_records SET holder_place_json = json_set(holder_place_json, '$.sandboxIncarnationId', 'sbxi_another')",
  ],
])(
  'does not archive a Workspace while %s, although its Sandbox is gone',
  async (_what, damage) => {
    // A-VLT-10
    let { core, host } = await workerAtWork();
    await host.disconnect();
    const again = await archive(core);
    await core.stop();
    inDatabase(workspaceDatabase(core), (db) => {
      db.exec(damage); // write-time-exception: damage
    });
    core = await restart(core, { host });
    await expect.poll(() => openSandboxes(core), PATIENCE).toBe(0);
    // Without the damage, Core needs less time than this for the archive.
    for (const until = Date.now() + 5_000; Date.now() < until; ) {
      const { status, body, raw } = await again(core);
      expect(status, raw).toBe(409);
      expect(body.code).toBe('recovery_required');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  },
  180_000
);

it('archives and deletes a Workspace with a use of a secret from before Core recorded which Worker had it', async () => {
  // A-VLT-10
  let { core, host, task, complete } = await workerAtWork();
  const { workspaceId, owner } = seed.team;
  complete();
  await endOfTask(core, host, task, owner);
  await expect.poll(() => openSandboxes(core), PATIENCE).toBe(0);
  await core.stop();
  inDatabase(workspaceDatabase(core), (db) => {
    db.exec(
      'UPDATE vault_use_records SET holder_kind = NULL, holder_id = NULL, holder_place_json = NULL, delivered_at = NULL, delivery_proof_json = NULL, holder_ended_at = NULL, holder_end_proof = NULL'
    ); // write-time-exception: the migration workspace/0008 leaves an old use so
  });
  core = await restart(core, { host });
  expect(ok(await core.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
    'archived'
  );
  expect(recordedEnds(core)).toEqual([null]);
  expect(ok(await remove(core)).deletion).toMatchObject({ status: 'deleted' });
}, 180_000);
