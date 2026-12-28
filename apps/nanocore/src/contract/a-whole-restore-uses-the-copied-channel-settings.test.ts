// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKSPACE_RESOURCE_POLICY_FEATURE, WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { hashPassword } from 'better-auth/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readBetterAuthOffMain, writeBetterAuthOffMain } from '../auth/identity-storage.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  runRestoreCommand,
  seedTeam,
  startCore,
  WEB_ORIGIN,
  walkLiveTree,
} from '../test-support/core-process.js';

const NAMES = [
  'Allowed',
  'Refused',
  'Asked to refuse',
  'Refused in the backup',
  'Refused and deleted',
] as const;
type Name = (typeof NAMES)[number];

let owner: Person;
let ids: Record<Name, string>;
/** A complete backup, and its stopped deployment, which changed after the backup. */
let made: { readonly dataRoot: string; readonly backupRoot: string };

const configOf = (dataRoot: string, name: Name) =>
  join(dataRoot, 'workspaces', ids[name], 'config');
const choose = (core: Core, name: Name, channels: 'on' | 'off') =>
  core.call('workspace.update', { workspaceId: ids[name], channels }, owner.session);

beforeAll(async () => {
  const team = await seedTeam();
  ({ owner } = team);
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const created: [Name, string][] = [];
  for (const name of NAMES)
    created.push([name, ok(await core.call('workspace.create', { name }, owner.session)).id]);
  ids = Object.fromEntries(created) as Record<Name, string>;
  ok(await choose(core, 'Refused in the backup', 'off'));
  const { backupId } = ok(await core.call('backup.create', {}, team.administrator.session));

  ok(await choose(core, 'Refused', 'off'));
  ok(await choose(core, 'Refused in the backup', 'on'));
  ok(await choose(core, 'Refused and deleted', 'off'));
  const config = configOf(core.dataRoot, 'Asked to refuse');
  await chmod(config, 0o500);
  try {
    expect((await choose(core, 'Asked to refuse', 'off')).status).toBe(409);
  } finally {
    await chmod(config, 0o700);
  }
  const workspaceId = ids['Refused and deleted'];
  ok(await core.call('workspace.archive', { workspaceId }, owner.session));
  const { items } = ok(await core.call('workspace.list', {}, owner.session));
  const { registryRevision } = items.find(
    (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
  );
  ok(
    await core.call(
      'workspace.delete',
      {
        workspaceId,
        expectedRegistryRevision: registryRevision,
        confirmation: `permanently-delete-workspace:${workspaceId}:${registryRevision}`,
      },
      owner.session
    )
  );
  await core.stop();
  made = { dataRoot: core.dataRoot, backupRoot: join(`${core.dataRoot}.backups`, backupId) };
}, 120_000);
afterAll(disposeCores);

// A restore without a replaced deployment has no sign-in credentials. Issue one for the same owner.
async function renewOwnerSignIn(dataRoot: string) {
  const password = randomUUID();
  try {
    expect(await readBetterAuthOffMain(dataRoot, { action: 'count', model: 'account' })).toEqual({
      kind: 'count',
      count: 0,
    });
    const now = new Date();
    const issued = await writeBetterAuthOffMain(dataRoot, {
      kind: 'credential-account-create',
      record: {
        id: allocateEntityId('acct'),
        accountId: owner.userId,
        userId: owner.userId,
        providerId: 'credential',
        password: await hashPassword(password),
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(issued.ok).toBe(true);
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }

  return async (core: Core) => {
    const response = await core.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: owner.email, password }),
    });
    expect(response.ok).toBe(true);
    const { user } = (await response.json()) as { user: { id: string } };
    expect(user.id).toBe(owner.userId);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    return { cookie };
  };
}

/** Restores the backup, and returns what the command said and which Workspaces refuse Channels now. */
async function restore(dataRoot: string, ...options: readonly string[]) {
  const backupRoot = await copyRoot(made.backupRoot);
  const args = ['--backup-root', backupRoot, '--data-root', dataRoot, ...options];
  const { code, output } = await runRestoreCommand(...args);
  if (code !== 0) return { output, notices: [], refused: [], recorded: [] };
  const notices = (JSON.parse(output).notices as string[]).filter((notice) =>
    notice.includes('refuses Channels')
  );
  const renew = options.some(
    (option, index) => option === '--replaces' && options[index + 1] === 'none'
  )
    ? await renewOwnerSignIn(dataRoot)
    : null;
  const core = await startCore({ dataRoot, mode: 'server' });
  // A restore ends every session.
  const session = renew ? await renew(core) : (await openSession(core, 'owner')).session;
  const refused: Name[] = [];
  const recorded: Name[] = [];
  for (const name of NAMES) {
    const workspaceId = ids[name];
    const workspace = await core.call('workspace.read', { workspaceId }, session);
    if (ok(workspace).channels === 'off') refused.push(name);
    const { auditEvents } = ok(
      await core.call('audit.workspace-list', { workspaceId, limit: 100 }, session)
    );
    if (
      auditEvents.some(({ summary }: { summary: string }) =>
        summary.startsWith('The backup allowed Channels.')
      )
    )
      recorded.push(name);
  }
  return { output, notices, refused, recorded };
}

// A-STO-124 governs the settings after the connection reset required by A-STO-123.
describe('the restore of a whole deployment from a backup', () => {
  it('uses the saved Channel settings after later changes and an unfinished refusal', async () => {
    const { notices, refused, recorded } = await restore(await copyRoot(made.dataRoot));
    expect(refused).toEqual(['Refused in the backup']);
    expect([...notices, ...recorded]).toEqual([]);
  });

  it('requires acceptance of the unreadable Workspace Policy before using the saved Channel settings', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    await writeFile(join(configOf(dataRoot, 'Allowed'), 'workspace.jsonc'), 'not settings');
    const owners = `workspace-policy:${ids.Allowed}`;
    expect((await restore(dataRoot)).output).toContain(`--allow-backup-access-for ${owners}`);
    const { notices, refused, recorded } = await restore(
      dataRoot,
      '--allow-backup-access-for',
      owners
    );
    expect(refused).toEqual(['Refused in the backup']);
    expect([...notices, ...recorded]).toEqual([]);
  });

  it('requires acceptance for both damaged owners and restores the saved Channel settings', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    // The request to refuse was only in this database.
    const databases = (await walkLiveTree(dataRoot)).filter(
      ({ kind, path }) => kind === 'file' && path.includes(`/${ids['Asked to refuse']}/db/`)
    );
    expect(databases.length).toBeGreaterThan(0);
    for (const { path } of databases) await writeFile(path, 'not a database');
    // A Policy that names another Workspace is not valid here. The refusal beside it can be read.
    const path = join(configOf(dataRoot, 'Refused'), 'workspace.jsonc');
    const settings = JSON.parse(await readFile(path, 'utf8'));
    const elsewhere = { kind: 'workspace', workspaceId: ids.Allowed };
    const boundary = {
      author: { kind: 'human', id: owner.userId },
      authority: { kind: 'human', userId: owner.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      state: 'active',
      lifetime: { anchor: { owner: elsewhere, kind: 'workspace', id: ids.Allowed } },
      kind: 'managed-boundary',
      id: 'private-thread',
      scope: {
        subjects: [],
        actions: [],
        resources: [
          {
            kind: 'container',
            container: { owner: elsewhere, kind: 'thread', id: allocateEntityId('th') },
          },
        ],
      },
    };
    settings.requiredFeatures = [WORKSPACE_RESOURCE_POLICY_FEATURE];
    settings.workspace.policy = { mediation: { schemaVersion: 1, statements: [boundary] } };
    WorkspaceConfigSchema.parse(settings);
    await writeFile(path, JSON.stringify(settings));

    const owners = [`workspace:${ids['Asked to refuse']}`, `workspace-policy:${ids.Refused}`];
    const stopped = await restore(dataRoot);
    for (const unread of owners) expect(stopped.output).toContain(`- ${unread}:`);
    const accept = ['--allow-backup-access-for', owners.join(',')];
    const { notices, refused, recorded } = await restore(dataRoot, ...accept);
    expect(refused).toEqual(['Refused in the backup']);
    expect([...notices, ...recorded]).toEqual([]);
  });

  it('takes the settings of the backup where no deployment is replaced', async () => {
    const dataRoot = join(await copyRoot(made.backupRoot), 'new-place');
    const { notices, refused, recorded } = await restore(dataRoot, '--replaces', 'none');
    expect(refused).toEqual(['Refused in the backup']);
    expect([...notices, ...recorded]).toEqual([]);
  });
});
