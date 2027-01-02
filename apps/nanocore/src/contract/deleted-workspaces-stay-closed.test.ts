// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceDeletionState } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import {
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import {
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  verifyPortableSqliteIntegrity,
} from '../storage/migrate.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  partOfSetup,
  type Reply,
  seedTeam,
  snapshotDataRoot,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { dailyBackupIsMade, eventually } from '../test-support/outside-host.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  type RegisteredTool,
  registerTool,
} from '../test-support/stored-credentials.js';
import { storedBytes } from '../test-support/vault-values.js';
import {
  type ContentRead,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';
import { createVaultReferenceOffMain, readVaultItem } from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  type ServerWorkspaceBackupRequestBinding,
  verifyServerWorkspaceBackupBundleSync,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import { readClosedCopy } from '../workspace/workspace-backup-files.js';
import { listWorkspaceBackups } from '../workspace/workspace-backup-shelf.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let team: Awaited<ReturnType<typeof seedTeam>>;
let upstream: McpHttpStub;
let operator: Caller;
/** A tool of the Workspace, and the grant by which it gets the stored secret of the Workspace. */
let secret: () => {
  readonly tool: RegisteredTool;
  readonly grantId: string;
  readonly referenceId: string;
};
const earlier = { referenceId: allocateEntityId('vault'), material: randomUUID() };
const laterMaterial = 'fixture-workspace-secret';
let storedValues: () => { earlier: Uint8Array; later: Uint8Array };
let daily: {
  backupId: string;
  deploymentId: string;
  manifestDigest: string;
  request: ServerWorkspaceBackupRequestBinding;
};
/** The deployment with an archived Workspace that has content, a Token and a stored secret. */
let archived: string;
/** The registry revision that a person sees when a case begins. */
let revision: number;
let content: readonly ContentRead[];
let knowledge: () => readonly ContentRead[];
let bearer: Caller;

function start(dataRoot: string): Promise<Core> {
  // A deletion records the build that made its last backup.
  return startCore({ dataRoot, mode: 'server', identified: true });
}

/** Starts one more copy of the deployment for a case. */
async function resume(dataRoot?: string): Promise<Core> {
  const core = await start(dataRoot ?? (await copyRoot(archived)));
  const { items } = ok(await call(core, 'workspace.list', {}, team.owner.session));
  const isIt = ({ workspace }: { workspace: { id: string } }) => workspace.id === team.workspaceId;
  revision = items.find(isIt).registryRevision;
  return core;
}

/** Calls one operation, and waits while a backup that Core takes by itself holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller?: Caller,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function remove(core: Core, caller: Caller, requestId: string = randomUUID(), change = {}) {
  const { workspaceId } = team;
  return call(
    core,
    'workspace.delete',
    {
      workspaceId,
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
      ...change,
    },
    caller,
    requestId
  );
}

/** Counts the changes of the files of a Core, and ends its process right after the `last` one. */
function watchChanges(core: Core, last = Number.POSITIVE_INFINITY) {
  let changes = 0;
  const watcher = watch(core.dataRoot, { recursive: true }, (kind) => {
    if (kind !== 'rename') return;
    changes += 1;
    if (changes === last) void core.kill();
  });
  return {
    /** Stops counting, and says how many changes there were. */
    stop: (): number => {
      watcher.close();
      return changes;
    },
  };
}

const callers = (): readonly (readonly [string, Caller])[] => [
  ['the owner', team.owner.session],
  ['a member', team.member.session],
  ['a Token of a member', bearer],
  ['an administrator', team.administrator.session],
];

/**
 * Core refused this to the caller. An error of Core, an operation that holds the Workspace for a moment,
 * and a mistake in the input are no such refusal, and prove nothing about a deletion.
 */
function expectRefusal({ status, body, raw }: Reply, what: string, hidden?: string): void {
  expect(status, `${what}: ${raw}`).toBeGreaterThan(400);
  expect(status, `${what}: ${raw}`).toBeLessThan(500);
  expect([...BUSY, 'invalid_request'], `${what}: ${raw}`).not.toContain(body?.code);
  if (hidden !== undefined) expect(raw, what).not.toContain(hidden);
}

/** Whether each caller reads the content; a Workspace is open to all of them or closed to all of them. */
async function access(core: Core, reads = content): Promise<'open' | 'closed'> {
  const seen = new Set<string>();
  for (const [name, caller] of callers()) {
    for (const { name: what, operation, input, marker } of reads) {
      const reply = await call(core, operation, input, caller);
      if (reply.status === 200) expect(reply.raw, `${what} for ${name}`).toContain(marker);
      else expectRefusal(reply, `${what} for ${name}`, marker);
      seen.add(reply.status === 200 ? 'open' : 'closed');
    }
    const listed = await call(core, 'workspace.list', {}, caller);
    ok(listed);
    seen.add(listed.raw.includes(team.workspaceId) ? 'open' : 'closed');
  }
  expect([...seen]).toHaveLength(1);
  return seen.has('open') ? 'open' : 'closed';
}

/** Put one item in the stopped seed through its Vault before the daily backup can start. */
async function storeBeforeBackup(keyFilePath: string) {
  const { dataRoot, workspaceId, owner } = team;
  const vault = createVaultUnlockState({ dataRoot });
  try {
    const backend = await vault.unlock({ keyFilePath });
    const metadata = { ownerScope: 'workspace', workspaceId } as const;
    await backend.store({ ...earlier, metadata }, async (_version, sealed) => {
      const { reference } = await createVaultReferenceOffMain(dataRoot, {
        ...metadata,
        referenceId: earlier.referenceId,
        actor: { kind: 'user', id: owner.userId },
        displayName: 'Before the daily backup',
        secretKind: 'api-key',
        sealed,
      });
      return reference;
    });
  } finally {
    vault.lock();
    await shutdownFileWorker();
    await shutdownCoreStorageClient(dataRoot);
  }
}

function backupOf(dataRoot: string, purpose: 'backup' | 'final') {
  const { backups, unreadable } = listWorkspaceBackups({ dataRoot, workspaceId: team.workspaceId });
  expect(unreadable.length).toBe(0);
  const matching = backups.filter((entry) => entry.purpose === purpose);
  expect(matching.length).toBe(1);
  return matching[0]!;
}

/** A-STO-31/121, A-VLT-7/23. Only the earlier item belongs in this sealed daily database. */
async function checkCopy(dataRoot: string, deletionRequest?: string) {
  const { workspaceId, owner } = team;
  const retained = deletionRequest === undefined;
  const backupId = retained ? daily.backupId : backupOf(dataRoot, 'final').backupId;
  const { bundleDir, manifest } = verifyServerWorkspaceBackupBundleSync({
    bundleDir: workspaceBackupDir(dataRoot, workspaceId, backupId),
    expectedDeploymentId: daily.deploymentId,
    expectedWorkspaceId: workspaceId,
    expectedSourceGeneration: 1,
    expectedBackupId: backupId,
    expectedPurposes: [retained ? 'backup' : 'final'],
    expectedManifestDigest: retained ? daily.manifestDigest : undefined,
    expectedRequest: retained
      ? daily.request
      : {
          command: 'workspace.delete',
          requestId: deletionRequest,
          actorId: owner.userId,
          inputHash: sha256CanonicalJson({ workspaceId, expectedRegistryRevision: revision }),
        },
    verifySqlite: verifyPortableSqliteIntegrity,
  });
  const databasePath = join(bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH);
  await readClosedCopy(
    {
      workspaceId,
      root: bundleDir,
      databasePath,
      files: manifest.inventory.map((entry) => entry.path),
    },
    async (copy) => {
      type Row = { reference_id: string; ciphertext: Uint8Array };
      const rows = [...copy.rows<Row>('vault_material')];
      expect(rows.some((row) => row.reference_id === secret().referenceId)).toBe(false);
      expect(rows.length).toBe(retained ? 1 : 0);
      if (retained) {
        expect(rows[0]!.reference_id === earlier.referenceId).toBe(true);
        expect(Buffer.from(rows[0]!.ciphertext).equals(storedValues().earlier)).toBe(true);
      }
    }
  );
  const database = manifest.inventory.find(
    (entry) => entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH
  );
  return { databasePath, backupId: manifest.backupId, digest: database?.sha256 };
}

/** Both values must be live in this copy of the first generation, independently of the shelf. */
async function beforeDeletion(core: Core) {
  const { workspaceId } = team;
  const root = workspaceLiveDir(core.dataRoot, workspaceId);
  const live = workspaceGenerationPath(root, workspaceId, 1);
  const bytes = await readFile(live);
  const values = storedValues();
  expect(bytes.includes(values.earlier)).toBe(true);
  expect(bytes.includes(values.later)).toBe(true);
  await checkCopy(core.dataRoot);
  const all = await storedBytes(core);
  expect(all.includes(values.later)).toBe(true);
  expect(all.includes(earlier.material)).toBe(false);
  expect(all.includes(laterMaterial)).toBe(false);
}

/** W8: check the reply immediately. No directory, other backup or disappearing file is exempt. */
async function afterDeletion(core: Core, requestId: string, deletion: WorkspaceDeletionState) {
  if (deletion.status !== 'deleted') throw new Error('Deletion did not finish.');
  expect(deletion.phase).toBe('cleaned');
  expect(deletion.retainedStaging).toBe(false);
  expect(deletion.requestId === requestId && deletion.workspaceId === team.workspaceId).toBe(true);
  const retained = await checkCopy(core.dataRoot);
  const final = await checkCopy(core.dataRoot, requestId);
  expect(deletion.recoveryBackupId === final.backupId).toBe(true);
  expect(final.backupId !== retained.backupId).toBe(true);
  expect(deletion.remainingBackupIds?.includes(retained.backupId)).toBe(true);
  expect(deletion.remainingBackupIds?.includes(final.backupId)).toBe(true);

  const values = storedValues();
  const { directories, files } = snapshotDataRoot(core);
  const staging =
    join(core.dataRoot, 'server', 'backups', '.staging', 'workspaces', team.workspaceId) + '/';
  expect(directories.some((dir) => dir.startsWith(staging))).toBe(false);
  let foundDaily = false;
  for (const { path, bytes } of files) {
    expect(path.startsWith(staging)).toBe(false);
    expect(bytes.includes(earlier.material)).toBe(false);
    expect(bytes.includes(laterMaterial)).toBe(false);
    expect(bytes.includes(values.later)).toBe(false);
    if (path === retained.databasePath) {
      expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}` === retained.digest).toBe(
        true
      );
      const first = bytes.indexOf(values.earlier);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(bytes.indexOf(values.earlier, first + 1)).toBe(-1);
      foundDaily = true;
    } else {
      expect(bytes.includes(values.earlier)).toBe(false);
    }
  }
  expect(foundDaily).toBe(true);
}

beforeAll(async () => {
  team = await seedTeam();
  const { workspaceId, owner, member, administrator } = team;
  await storeBeforeBackup(await placeVaultKey(team.dataRoot));
  upstream = await createMcpHttpStub();
  const started = new Date().toISOString().slice(0, 10);
  let core = await start(team.dataRoot);
  await dailyBackupIsMade(core, team, started);
  const { backupId, manifestDigest, request } = backupOf(team.dataRoot, 'backup');
  const day = request?.requestId;
  if (!day || (day !== started && day !== new Date().toISOString().slice(0, 10))) {
    throw new Error('Missing daily request for the day of capture.');
  }
  daily = {
    backupId,
    manifestDigest,
    deploymentId: readDataRootLayoutMarker(team.dataRoot).deploymentId,
    request: {
      command: 'workspace.backup-daily',
      requestId: day,
      actorId: 'daily-backup',
      inputHash: sha256CanonicalJson({ workspaceId, day }),
    },
  };
  // A Knowledge source of an archived Workspace has no reader today, so this file cannot use it as a witness.
  knowledge = await partOfSetup(async () =>
    (await writeKnowledge(core, workspaceId, owner)).filter(
      ({ operation }) => operation !== 'knowledge.source.read'
    )
  );
  content = await writeWorkspaceContent(core, workspaceId, owner);
  bearer = {
    authorization: `Bearer ${
      ok(
        await core.call(
          'token.create',
          {
            scope: 'workspace',
            workspaceIds: [workspaceId],
            ownerUserId: member.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          administrator.session
        )
      ).token
    }`,
  };
  operator = await openOperator(core, administrator);
  secret = await partOfSetup(async () => {
    const owned = { kind: 'workspace', workspaceId } as const;
    const tool = await registerTool(core, operator, owned, upstream.url);
    const material = { secretKind: 'mcp-credential', material: laterMaterial };
    const { referenceId } = ok(
      await core.call('vault.secret-create', { workspaceId, ...material }, operator)
    );
    const grant = {
      workspaceId,
      referenceId,
      injectionPath: 'gateway-only',
      destination: new URL(upstream.url).origin,
    };
    const { grantId } = ok(await core.call('vault.grant-create', grant, operator));
    const { reply, presented } = await presentCredential(core, operator, upstream, tool, grantId);
    ok(reply);
    expect(presented).toContain('Bearer fixture-workspace-secret');
    return { tool, grantId, referenceId };
  });
  await core.stop();

  // Ask the Vault of the stopped deployment for the bytes to look for after deletion.
  storedValues = await partOfSetup(async () => {
    try {
      const target = { ownerScope: 'workspace', workspaceId } as const;
      expect(earlier.referenceId !== secret().referenceId).toBe(true);
      const first = await readVaultItem(team.dataRoot, target, earlier.referenceId);
      const second = await readVaultItem(team.dataRoot, target, secret().referenceId);
      if (!first?.sealed || !second?.sealed) throw new Error('Missing live Workspace value.');
      expect(Buffer.from(first.sealed.ciphertext).equals(second.sealed.ciphertext)).toBe(false);
      return { earlier: first.sealed.ciphertext, later: second.sealed.ciphertext };
    } finally {
      await shutdownCoreStorageClient(team.dataRoot);
    }
  });
  core = await start(team.dataRoot);
  // An archive can be accepted first and complete later; the same request then tells its state.
  const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
  await eventually('the archive', async () =>
    (await archive()).body?.state === 'archived' ? true : undefined
  );
  expect(await access(core)).toBe('open');
  await core.stop();
  archived = core.dataRoot;
});

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

describe('a deleted Workspace', () => {
  /** What people and programs get from one deleted Workspace, first at once and then after a crash. */
  let afterwards: () => readonly {
    readonly content: 'open' | 'closed';
    readonly knowledge: 'open' | 'closed';
    readonly unarchive: readonly (readonly [string, Reply])[];
    readonly credential: Awaited<ReturnType<typeof presentCredential>>;
  }[];
  let first: () => WorkspaceDeletionState;
  let repeated: () => WorkspaceDeletionState;

  beforeAll(async () => {
    const { workspaceId, owner } = team;
    const requestId = randomUUID();
    let core = await resume();
    first = await partOfSetup(async () => {
      expect(await access(core, knowledge())).toBe('open');
      return ok(await remove(core, owner.session, requestId)).deletion;
    });
    afterwards = await partOfSetup(async () => {
      const seen = [];
      for (const restarted of [false, true]) {
        if (restarted) {
          await core.kill();
          core = await start(core.dataRoot);
        }
        const { tool, grantId } = secret();
        const unarchive: [string, Reply][] = [];
        for (const [name, caller] of callers())
          unarchive.push([name, await call(core, 'workspace.unarchive', { workspaceId }, caller)]);
        seen.push({
          content: await access(core),
          knowledge: await access(core, knowledge()),
          unarchive,
          credential: await presentCredential(core, operator, upstream, tool, grantId),
        });
      }
      return seen;
    });
    repeated = await partOfSetup(
      async () => ok(await remove(core, owner.session, requestId)).deletion
    );
    await core.stop();
  }, 120_000);

  it('gives nobody its content or its place in a list, also after a crash', () => {
    // A-STO-101, A-POL-121
    const deleted = { workspaceId: team.workspaceId, status: 'deleted' };
    expect(first()).toMatchObject(deleted);
    expect(afterwards().map(({ content }) => content)).toEqual(['closed', 'closed']);
    for (const { unarchive } of afterwards())
      for (const [name, reply] of unarchive) expectRefusal(reply, `unarchive for ${name}`);
    // The same request is answered with the same deletion.
    expect(repeated()).toMatchObject({ ...deleted, requestId: first().requestId });
  });

  it('leaves nobody the use of its stored secret, also after a crash', () => {
    // A-STO-101, A-VLT-13
    for (const { credential } of afterwards()) {
      expectRefusal(credential.reply, 'the use of the grant');
      expect(credential.presented).toEqual([]);
    }
    expect(afterwards()).toHaveLength(2);
  });

  it('gives nobody its Knowledge, also after a crash', () => {
    // A-STO-101
    expect(first().status).toBe('deleted');
    expect(afterwards().map(({ knowledge: seen }) => seen)).toEqual(['closed', 'closed']);
  });

  it('takes its stored secrets along, and none of another Workspace', async () => {
    // A-STO-101; ENG-DELETED-FINAL-1223
    const { owner } = team;
    let core = await resume();
    const other = ok(await call(core, 'workspace.create', { name: 'Other team' }, owner.session));
    const kept = { secretKind: 'mcp-credential', material: 'fixture-other-secret' };
    const { referenceId } = ok(
      await call(core, 'vault.secret-create', { workspaceId: other.id, ...kept }, operator)
    );
    // Finish all active owners' daily captures before observing the whole root, not after deletion.
    await core.stop();
    const active = await activeWorkspaceTargets(core.dataRoot).finally(() =>
      shutdownCoreStorageClient(core.dataRoot)
    );
    const day = new Date().toISOString().slice(0, 10);
    core = await resume(core.dataRoot);
    const ids = active.map(({ dbKey }) => dbKey.slice('workspace:'.length));
    expect(ids.includes(other.id)).toBe(true);
    expect(ids.includes(team.workspaceId)).toBe(false);
    for (const workspaceId of ids) {
      await dailyBackupIsMade(core, { workspaceId, administrator: team.administrator }, day);
    }
    const requestId = randomUUID();
    await beforeDeletion(core);
    const { deletion } = ok(await remove(core, owner.session, requestId));
    await afterDeletion(core, requestId, deletion);
    // Issuing this grant requires the current value of the other Workspace to open.
    ok(
      await call(
        core,
        'vault.grant-create',
        {
          workspaceId: other.id,
          referenceId,
          injectionPath: 'gateway-only',
          destination: new URL(upstream.url).origin,
        },
        operator
      )
    );
  });

  it('takes its stored secrets along while nobody can open the Vault', async () => {
    // A-STO-101; ENG-DELETED-FINAL-1223
    const { owner } = team;
    const dataRoot = await copyRoot(archived);
    const path = join(dataRoot, 'config', 'boot.jsonc');
    const { vault: _key, ...locked } = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify(locked)); // write-time-exception: operator removes Vault key path from boot.jsonc so nobody can open the Vault
    const core = await resume(dataRoot);
    const requestId = randomUUID();
    await beforeDeletion(core);
    const { deletion } = ok(await remove(core, owner.session, requestId));
    await afterDeletion(core, requestId, deletion);
  });

  it('needs a current authority, the exact confirmation and the current revision, and a member has no such authority', async () => {
    // A-POL-23, A-FLT-58, A-POL-76; SUP-WS-DELETE-RIGHTS-1222
    const core = await resume();
    const { workspaceId, owner, member, outsider, administrator } = team;
    const older = revision - 1;
    const old = {
      expectedRegistryRevision: older,
      confirmation: `permanently-delete-workspace:${workspaceId}:${older}`,
    };
    for (const [name, status, caller, change] of [
      ['no credential', 401, {}, {}],
      ['a person outside the Workspace', 403, outsider.session, {}],
      ['a member', 403, member.session, {}],
      ['a Token of a member', 403, bearer, {}],
      ['no confirmation', 400, owner.session, { confirmation: 'yes' }],
      ['an older revision', 409, owner.session, old],
    ] as const) {
      const refused = await remove(core, caller, undefined, change);
      expect(refused.status, `${name}: ${refused.raw}`).toBe(status);
    }
    expect(await access(core)).toBe('open');
    // An administrator has the authority, also without a place in the Workspace.
    ok(await remove(core, administrator.session));
    expect(await access(core)).toBe('closed');
  });

  it('is closed or complete, never something between, wherever a crash interrupts its deletion', async () => {
    // A-STO-101, A-FLT-57
    // How far a deletion is shows in the changes of its files, and a busy machine does not shift them.
    const whole = await resume();
    await beforeDeletion(whole);
    const wholeRequest = randomUUID();
    const files = watchChanges(whole);
    const { deletion } = ok(await remove(whole, team.owner.session, wholeRequest));
    // The crashes come closer and closer to the change that decides between open and closed.
    let [open, closed] = [0, files.stop()];
    await afterDeletion(whole, wholeRequest, deletion);
    await whole.stop();

    let interrupted = 0;
    while (closed - open > 1) {
      const last = Math.floor((open + closed) / 2);
      let core = await resume();
      const requestId = randomUUID();
      await beforeDeletion(core);
      const crash = watchChanges(core, last);
      // Core is killed before it answers, or it has finished.
      const reply = await remove(core, team.owner.session, requestId).catch(() => undefined);
      crash.stop();
      await core.kill();
      core = await start(core.dataRoot);
      const state = await access(core);
      if (reply) {
        ok(reply);
        expect(state).toBe('closed');
      } else interrupted += 1;
      if (state === 'closed') closed = last;
      else open = last;
      // Without an answer the outcome is unknown; the same request settles it.
      const settled = await remove(core, team.owner.session, requestId);
      expect(settled.status, `after change ${last} of a deletion: ${settled.raw}`).toBe(200);
      await afterDeletion(core, requestId, settled.body.deletion);
      expect(await access(core)).toBe('closed');
      await core.stop();
    }
    expect(interrupted).toBeGreaterThan(0);
  }, 300_000);
});
