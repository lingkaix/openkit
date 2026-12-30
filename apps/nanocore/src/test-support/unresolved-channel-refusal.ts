import { readFile, writeFile } from 'node:fs/promises';
import { expect } from 'vitest';
import { channelsRequested, channelsSettled } from '../workspace/channel-refusal.js';
import { type Caller, type Core, ok, readStandingConfig, walkLiveTree } from './core-process.js';

export async function reviewChannelAllow(core: Core, workspaceId: string, ownerSession: Caller) {
  const settings = await readStandingConfig(core, ownerSession, {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  });
  return { expectedReadSet: settings.readSet };
}

/**
 * Records a real Channel refusal request and a subsequent allow through public `workspace.update`
 * calls so `workspace.settings/default` allows Channels while the refusal request Audit is stored.
 */
export async function recordUnresolvedChannelRefusal(
  core: Core,
  workspaceId: string,
  ownerSession: Caller
): Promise<void> {
  ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, ownerSession));
  ok(
    await core.call(
      'workspace.update',
      {
        workspaceId,
        channels: 'on',
        ...(await reviewChannelAllow(core, workspaceId, ownerSession)),
      },
      ownerSession
    )
  );
}

/**
 * Leaves the owner-recorded Channel refusal request unresolved in the stopped Workspace database
 * by mutating the settled `workspace.update.completed` summary bytes in place (same byte length,
 * unindexed column, SQLite `PRAGMA integrity_check` unchanged). Core must be stopped first.
 */
export async function leaveChannelRefusalUnresolved(
  dataRoot: string,
  workspaceId: string
): Promise<void> {
  const replacements = (['off', 'on'] as const).map((choice) => {
    const settled = channelsSettled(choice);
    const unresolved = settled.replace('synchronized.', 'not confirmed');
    if (unresolved === settled || Buffer.byteLength(unresolved, 'ascii') !== settled.length) {
      throw new Error(`Expected equal-length ASCII damage replacement for "${settled}".`);
    }
    return {
      needle: Buffer.from(settled, 'ascii'),
      damaged: Buffer.from(unresolved, 'ascii'),
    };
  });
  const databases = (await walkLiveTree(dataRoot)).filter(
    ({ kind, path }) =>
      kind === 'file' && path.includes(`/${workspaceId}/db/`) && path.endsWith('.sqlite')
  );
  expect(databases.length).toBeGreaterThan(0);
  let replaced = 0;
  for (const { path } of databases) {
    const bytes = await readFile(path);
    let changed = false;
    for (const { needle, damaged } of replacements) {
      let offset = 0;
      while (true) {
        const at = bytes.indexOf(needle, offset);
        if (at < 0) break;
        damaged.copy(bytes, at);
        changed = true;
        replaced += 1;
        offset = at + needle.length;
      }
    }
    if (changed) await writeFile(path, bytes); // write-time-exception: damage-class setup leaves owner-recorded Channel refusal request unresolved in stopped SQLite file while workspace.settings allows Channels
  }
  expect(replaced).toBeGreaterThanOrEqual(2);
}

/**
 * Proves through public Core operations on the running server that the named Workspace's stored
 * `workspace.settings/default` allows Channels, yet `workspace.read` refuses Channels because of
 * the stored unresolved `workspace.update` refusal request in Audit.
 */
export async function assertUnresolvedChannelRefusal(
  core: Core,
  workspaceId: string,
  ownerSession: Caller,
  administratorSession: Caller
): Promise<void> {
  const settings = await readStandingConfig(core, administratorSession, {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  });
  expect(settings.document?.channels).toBeUndefined();
  expect(ok(await core.call('workspace.read', { workspaceId }, ownerSession))).toMatchObject({
    channels: 'off',
  });
  const audits = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 100 }, ownerSession)
  ).auditEvents as Array<{ readonly action: string; readonly summary: string }>;
  expect(
    audits.some(
      (event) => event.action === 'workspace.update' && event.summary === channelsRequested('off')
    )
  ).toBe(true);
  expect(
    audits.some(
      (event) =>
        event.action === 'workspace.update.completed' &&
        (event.summary === channelsSettled('off') || event.summary === channelsSettled('on'))
    )
  ).toBe(false);
}
