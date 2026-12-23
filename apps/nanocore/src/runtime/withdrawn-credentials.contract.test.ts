// openkit-test-platform: posix
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { coreDbPath, workspaceGenerationPath } from '../storage/fs-layout.js';
import { type Core, disposeCores, ok, type Reply } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  completeTurn,
  endOfTask,
  type OutsideHost,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
} from '../test-support/worker-secret.js';

/*
 * Nobody can take a value back from a Worker that has it, so its withdrawal stops the Worker. The answer
 * says that the credential is out of use only when the end of the Sandbox is proved. The anchors are
 * A-VLT-13 and A-VLT-22 in docs/core/vault.md, and A-SBX-46 in docs/core/sandbox.md.
 */

const ARCHIVE = Buffer.from(
  'OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:what the Worker did so far\n'
);
const PATIENCE = { timeout: 45_000, interval: 100 };
const STOPPED = {
  status: 'interrupted',
  error: { code: 'credential_withdrawn', message: expect.stringContaining('was withdrawn') },
};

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

type Withdrawal = 'vault.grant-revoke' | 'vault.secret-revoke';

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
function workspaceDatabase({ dataRoot }: Core): string {
  const { workspaceId } = seed.team;
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

function withdraw(core: Core, operation: Withdrawal): Promise<Reply> {
  const { workspaceId, administrator } = seed.team;
  const { grantId, referenceId } = secret;
  const target = operation === 'vault.grant-revoke' ? { grantId } : { referenceId };
  return core.call(operation, { workspaceId, ...target }, administrator.session);
}

async function openSandboxes(core: Core): Promise<number> {
  const { items } = ok(
    await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
  );
  return items.filter(({ source }: { source: string }) => source === 'sandbox-runtime').length;
}

/** Whether Core stores these bytes anywhere under its Data Root. */
async function isStored(core: Core, bytes: Buffer): Promise<boolean> {
  const entries = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
  for (const entry of entries)
    if (entry.isFile() && (await readFile(join(entry.parentPath, entry.name))).includes(bytes))
      return true;
  return false;
}

/** A Worker that changed files and works until Core interrupts it, or until the case lets it end. */
async function workerAtWork(): Promise<{
  readonly core: Core;
  readonly host: OutsideHost;
  readonly task: WorkerTask;
  readonly complete: () => void;
}> {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  let complete = () => {};
  const completed = new Promise<'completed'>((resolve) => {
    complete = () => resolve('completed');
  });
  let interrupt = () => {};
  const interrupted = new Promise<'interrupted'>((resolve) => {
    interrupt = () => resolve('interrupted');
  });
  host.answer = ({ operation }) => {
    if (operation === 'turn.interrupt') interrupt();
    return undefined;
  };
  const started = new Promise<void>((resolve) => {
    host.worker = async (turn) => {
      await turn.start();
      host.leave(turn, ARCHIVE);
      resolve();
      if ((await Promise.race([completed, interrupted])) === 'interrupted')
        accepted(await turn.finish(CANCELLED));
      else accepted(await turn.finish());
    };
  });
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  await started;
  return { core, host, task, complete };
}

it.each<Withdrawal>(['vault.grant-revoke', 'vault.secret-revoke'])(
  'stops the Worker that has the credential before %s succeeds, and keeps its files',
  async (operation) => {
    const { core, host, task } = await workerAtWork();
    ok(await withdraw(core, operation));
    // The Worker is stopped at the moment of the answer, and not some time later.
    expect(await openSandboxes(core)).toBe(0);
    expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject(STOPPED);
    expect(await isStored(core, ARCHIVE)).toBe(true);
  },
  120_000
);

it('stops a Worker that is about to start, although nobody confirmed that it got the credential', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  let withdrawal: Promise<Reply> | undefined;
  host.answer = async ({ operation }) => {
    if (operation !== 'session.open') return undefined;
    withdrawal = withdraw(core, 'vault.grant-revoke');
    // The Harness opened the session and did not say so yet.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return undefined;
  };
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject(STOPPED);
  ok(await withdrawal!);
  expect(await openSandboxes(core)).toBe(0);
  expect(host.turns).toEqual([]);
}, 120_000);

it.each<Withdrawal>(['vault.grant-revoke', 'vault.secret-revoke'])(
  'says that the end of the Worker is not proved while its Host is away, and proves it when %s is sent again',
  async (operation) => {
    const { core, host, task } = await workerAtWork();
    await host.disconnect();
    const unproved = await withdraw(core, operation);
    expect(unproved.status).toBe(409);
    expect(unproved.body).toMatchObject({
      code: 'credential_containment_unresolved',
      message: expect.stringMatching(/is withdrawn.*no proof yet.*Host is not connected/),
    });
    expect(await openSandboxes(core)).toBe(1);

    await host.connect();
    await expect.poll(async () => (await withdraw(core, operation)).status, PATIENCE).toBe(200);
    expect(await openSandboxes(core)).toBe(0);
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('interrupted');
  },
  120_000
);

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
  'stops the Worker when %s is stored and Core cannot write %s, and completes it when asked again',
  async (operation, missing) => {
    const { core, host, task } = await workerAtWork();
    const { workspaceId, administrator, owner } = seed.team;
    const { grantId } = secret;
    const inServer = (sql: string) => inDatabase(coreDbPath(core.dataRoot), (db) => db.exec(sql));
    inServer(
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
        isNarrowing
          ? new RegExp(`is withdrawn, and no Worker has it.*Revoke the earlier grant ${grantId}`)
          : /is withdrawn, and no Worker has it.*Send the same request again/
      ),
    });
    expect(await openSandboxes(core)).toBe(0);
    const grant = inDatabase(workspaceDatabase(core), (db) =>
      db.prepare('SELECT status FROM vault_grants WHERE grant_id = ?').get(grantId)
    );
    expect(grant).toEqual({ status: 'revoked' });
    expect(await endOfTask(core, host, task, owner)).toMatchObject(STOPPED);

    inServer('DROP TRIGGER unwritable');
    ok(await withdraw(core, isNarrowing ? 'vault.grant-revoke' : operation));
  },
  120_000
);

it('gives no proof while a Worker runs in a Workspace whose records of use cannot be read', async () => {
  const { core, host, task } = await workerAtWork();
  inDatabase(workspaceDatabase(core), (db) =>
    db.exec('ALTER TABLE vault_use_records RENAME TO unreadable')
  );
  const unproved = await withdraw(core, 'vault.secret-revoke');
  expect(unproved.status).toBe(409);
  expect(unproved.body).toMatchObject({
    code: 'credential_containment_unresolved',
    message: expect.stringContaining('could not read which Workers already had it'),
  });
  // The records are still unreadable, but no Worker is left that they could name.
  expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('interrupted');
  await expect
    .poll(async () => (await withdraw(core, 'vault.secret-revoke')).status, PATIENCE)
    .toBe(200);
  expect(await openSandboxes(core)).toBe(0);
}, 120_000);

it('says after a narrowing without proof which request asks for it', async () => {
  const { core, host, task } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  await host.disconnect();
  const constraints = { targetAgentId: WORKER_AGENT };
  const narrowing = { workspaceId, grantId: secret.grantId, constraints };
  const unproved = await core.call('vault.grant-narrow', narrowing, administrator.session);
  expect(unproved.body).toMatchObject({
    code: 'credential_containment_unresolved',
    message: expect.stringContaining(`Revoke the earlier grant ${secret.grantId}`),
  });
  await host.connect();
  await expect
    .poll(async () => (await withdraw(core, 'vault.grant-revoke')).status, PATIENCE)
    .toBe(200);
  expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
}, 120_000);

it('leaves a Worker alone that did not get the credential through the withdrawn grant', async () => {
  const { core, host, task, complete } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  const other = { workspaceId, referenceId: secret.referenceId, injectionPath: 'runtime-env' };
  const { grantId } = ok(await core.call('vault.grant-create', other, administrator.session));
  ok(await core.call('vault.grant-revoke', { workspaceId, grantId }, administrator.session));
  complete();
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
}, 120_000);

it('succeeds at once when every Worker that had the credential has ended', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  host.worker = completeTurn;
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
  await expect.poll(() => openSandboxes(core), PATIENCE).toBe(0);
  await host.disconnect();
  ok(await withdraw(core, 'vault.secret-revoke'));
}, 120_000);
