// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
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
import {
  assertUnresolvedChannelRefusal,
  leaveChannelRefusalUnresolved,
  recordUnresolvedChannelRefusal,
  reviewChannelAllow,
} from '../test-support/unresolved-channel-refusal.js';

const NAMES = [
  'Allowed',
  'Refused',
  'Asked to refuse',
  'Refused in the backup',
  'Refused and deleted',
] as const;
type Name = (typeof NAMES)[number];

let owner: Person;
let administrator: Person;
let ids: Record<Name, string>;
/** A complete backup, and its stopped deployment, which changed after the backup. */
let made: { readonly dataRoot: string; readonly backupRoot: string };

/** Corrupts the stored initial Workspace Policy digest bytes in the stopped Workspace database so restore requires acceptance for that Policy owner alone. */
async function corruptWorkspacePolicy(dataRoot: string, workspaceId: string): Promise<void> {
  const digest = policyDigest({ schemaVersion: 1, statements: [] });
  const needle = Buffer.from(digest, 'ascii');
  const damaged = Buffer.from(`${digest.slice(0, -1)}${digest.endsWith('0') ? '1' : '0'}`, 'ascii');
  const databases = (await walkLiveTree(dataRoot)).filter(
    ({ kind, path }) =>
      kind === 'file' && path.includes(`/${workspaceId}/db/`) && path.endsWith('.sqlite')
  );
  expect(databases.length).toBeGreaterThan(0);
  let replaced = 0;
  for (const { path } of databases) {
    const bytes = await readFile(path);
    let offset = 0;
    let changed = false;
    while (true) {
      const at = bytes.indexOf(needle, offset);
      if (at < 0) break;
      damaged.copy(bytes, at);
      changed = true;
      replaced += 1;
      offset = at + needle.length;
    }
    if (changed) await writeFile(path, bytes); // write-time-exception: damage-class setup corrupts stored Workspace Policy digest bytes in stopped SQLite file
  }
  expect(replaced).toBeGreaterThan(0);
}

const choose = async (core: Core, name: Name, channels: 'on' | 'off') =>
  core.call(
    'workspace.update',
    {
      workspaceId: ids[name],
      channels,
      ...(channels === 'on' ? await reviewChannelAllow(core, ids[name], owner.session) : {}),
    },
    owner.session
  );

beforeAll(async () => {
  const team = await seedTeam();
  ({ owner, administrator } = team);
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const created: [Name, string][] = [];
  for (const name of NAMES)
    created.push([name, ok(await core.call('workspace.create', { name }, owner.session)).id]);
  ids = Object.fromEntries(created) as Record<Name, string>;
  ok(await choose(core, 'Refused in the backup', 'off'));
  const { backupId } = ok(await core.call('backup.create', {}, administrator.session));

  ok(await choose(core, 'Refused', 'off'));
  ok(await choose(core, 'Refused in the backup', 'on'));
  ok(await choose(core, 'Refused and deleted', 'off'));
  await recordUnresolvedChannelRefusal(core, ids['Asked to refuse'], owner.session);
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
  await leaveChannelRefusalUnresolved(core.dataRoot, ids['Asked to refuse']);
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
    const dataRoot = await copyRoot(made.dataRoot);
    const before = await startCore({ dataRoot, mode: 'server' });
    try {
      await assertUnresolvedChannelRefusal(
        before,
        ids['Asked to refuse'],
        owner.session,
        administrator.session
      );
    } finally {
      await before.stop();
    }
    const { notices, refused, recorded } = await restore(dataRoot);
    expect(refused).toEqual(['Refused in the backup']);
    expect([...notices, ...recorded]).toEqual([]);
  });

  it('requires acceptance of the unreadable Workspace Policy before using the saved Channel settings', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    await corruptWorkspacePolicy(dataRoot, ids.Allowed);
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
    const databases = (await walkLiveTree(dataRoot)).filter(
      ({ kind, path }) => kind === 'file' && path.includes(`/${ids['Asked to refuse']}/db/`)
    );
    expect(databases.length).toBeGreaterThan(0);
    for (const { path } of databases) await writeFile(path, 'not a database');
    // Corrupting only the Policy revision in SQLite makes that Workspace's Policy unreadable
    // while keeping the Workspace database itself readable.
    await corruptWorkspacePolicy(dataRoot, ids.Refused);

    const owners = [
      `workspace:${ids['Asked to refuse']}`,
      `workspace-policy:${ids['Asked to refuse']}`,
      `workspace-policy:${ids.Refused}`,
    ];
    const stopped = await restore(dataRoot);
    for (const unread of owners) expect(stopped.output).toContain(`- ${unread}:`);
    expect(stopped.output).not.toContain(`- workspace:${ids.Refused}:`);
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
