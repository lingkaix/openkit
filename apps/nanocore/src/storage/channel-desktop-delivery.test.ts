import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createChannelHost, type Manage, type ManagementCalls } from '@openkit/channels';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { disableCanonicalUserOffMain } from '../auth/identity-port.js';
import { insertOpenKitAccessTokenRecordInTx } from '../auth/identity-tx.js';
import { createChannelManagementModule } from '../composition/channel-management.js';
import * as sources from '../composition/channel-message-sources.js';
import type { CoreServices } from '../composition/core-module.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { removeWorkspaceMemberOffMain } from '../workspace/workspace-provisioning.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const PEER = 'usr_00000000-0000-7000-8000-000000000002';

let fixture: StorageFixture;
let channelHost: ReturnType<typeof createChannelHost> | undefined;
const tempDirs: string[] = [];

beforeEach(() => {
  fixture = createStorageFixture([OWNER, PEER]);
  const insertUser = fixture.core.prepare(
    "INSERT INTO users (id, display_name, email, status, kind) VALUES (?, ?, ?, 'active', 'human')"
  );
  insertUser.run(OWNER, 'Owner', 'owner@example.test');
  insertUser.run(PEER, 'Peer', 'peer@example.test');
  initializeFixturePolicy(fixture);
});

afterEach(async () => {
  if (channelHost) {
    await channelHost.close();
    channelHost = undefined;
  }
  await fixture.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function issueDesktopGrant(userId: string) {
  const tokenId = allocateEntityId('tok');
  const now = new Date();
  const tokenHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
  const tx = {
    run: (sql: string, ...params: unknown[]) => fixture.core.prepare(sql).run(...params),
    get: (sql: string, ...params: unknown[]) => fixture.core.prepare(sql).get(...params),
    all: (sql: string, ...params: unknown[]) => fixture.core.prepare(sql).all(...params),
  };
  insertOpenKitAccessTokenRecordInTx(
    tx as unknown as Parameters<typeof insertOpenKitAccessTokenRecordInTx>[0],
    {
      tokenId,
      tokenHash,
      ownerUserId: userId,
      scope: 'workspace',
      workspaceIds: [fixture.workspaceId],
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
      issuerRef: { kind: 'user', id: userId },
      principalRef: null,
    }
  );
  return {
    tokenId,
    ctx: {
      kind: 'public',
      actor: {
        kind: 'token',
        userId,
        tokenId,
        tokenScope: 'workspace',
        tokenWorkspaceIds: [fixture.workspaceId],
      },
      delivery: 'model',
      ingress: 'remote-mcp',
    } as OperationInvocationContext,
  };
}

function setupHarness(
  onManage?: (op: keyof ManagementCalls) => Promise<void> | void,
  beforeManage?: (op: keyof ManagementCalls) => Promise<void> | void
) {
  const hostRoot = mkdtempSync(join(tmpdir(), 'channel-desktop-delivery-'));
  tempDirs.push(hostRoot);
  channelHost = createChannelHost(hostRoot, {
    reconcile: async () => undefined,
    allowed: async () => true,
    inbox: {
      workspaces: async () => [],
      attention: async () => [],
      release: async () => null,
    },
  });
  const baseManage = channelHost.manage;
  const wrappedManage: Manage = async (op, input) => {
    await beforeManage?.(op);
    const result = await baseManage(op, input);
    await onManage?.(op);
    return result;
  };
  const compiledServerPolicy = compileServerPolicy(null);
  const admission = {
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () => ({ openKitConfig: {}, workspaceConfigs: [], compiledServerPolicy }) as never,
      refusesChannels: () => false,
    },
    readers: {},
  };
  const module = createChannelManagementModule(
    { ...admission, admission } as unknown as CoreServices,
    wrappedManage
  );
  const invoke = createOperationEngine({ ...module.operations! }, admission);
  const asOwner: OperationInvocationContext = {
    kind: 'public',
    actor: { kind: 'session', userId: OWNER },
  };
  const asPeer: OperationInvocationContext = {
    kind: 'public',
    actor: { kind: 'session', userId: PEER },
  };

  async function preparePair(
    grantOwnerId: string,
    grantPeerId: string,
    sendLimit: number,
    previous?: { id: string; binding: string }
  ) {
    const { offer } = await invoke(
      'channel.pair-propose',
      {
        workspaceId: fixture.workspaceId,
        grantId: grantOwnerId,
        peerUserId: PEER,
        sendLimit,
        ...(previous ? { replacesId: previous.id, replacesBinding: previous.binding } : {}),
      },
      asOwner
    );
    await invoke(
      'channel.pair-accept',
      {
        id: offer.id,
        binding: offer.binding,
        workspaceId: fixture.workspaceId,
        ownerUserId: OWNER,
        ownerGrantId: grantOwnerId,
        grantId: grantPeerId,
        sendLimit,
      },
      asPeer
    );
    const confirm = () =>
      invoke(
        'channel.pair-confirm',
        {
          id: offer.id,
          binding: offer.binding,
          workspaceId: fixture.workspaceId,
          grantId: grantOwnerId,
          peerUserId: PEER,
          peerGrantId: grantPeerId,
          sendLimit,
        },
        asOwner
      );
    return Object.assign(confirm, { offer });
  }

  async function confirmPair(grantOwnerId: string, grantPeerId: string, sendLimit = 5) {
    const confirm = await preparePair(grantOwnerId, grantPeerId, sendLimit);
    return (await confirm()).pair;
  }

  return {
    invoke,
    asOwner,
    asPeer,
    preparePair,
    confirmPair,
    manage: baseManage,
    hostRoot,
    reconcile: module.reconcile,
  };
}

describe('desktop Channel delivery boundary guarantees (A-COM-8, A-STO-23)', () => {
  it('does not discard a staged body when a program account changes before acceptance (A-STO-23)', async () => {
    const a = issueDesktopGrant(OWNER);
    const b = issueDesktopGrant(PEER);
    let observed = false;
    const harness = setupHarness(undefined, async (op) => {
      if (op !== 'message-accept') return;
      expect(
        fixture.workspace.prepare('SELECT body_text FROM channel_message_sources').get()
      ).toEqual({ body_text: 'Staged body' });
      // The program endpoint invokes the same reconciliation when an account changes.
      await harness.reconcile();
      observed = true;
    });
    const pair = await harness.confirmPair(a.tokenId, b.tokenId);
    const sent = await harness.invoke(
      'channel.send',
      { channelId: pair.id, binding: pair.binding, text: 'Staged body', requestId: randomUUID() },
      a.ctx
    );
    expect(observed).toBe(true);
    const delivery = await harness.invoke(
      'channel.receive',
      { channelId: pair.id, binding: pair.binding },
      b.ctx
    );
    if (!('messages' in delivery)) throw new Error('Expected a page');
    expect(delivery.messages).toMatchObject([{ messageId: sent.messageId, text: 'Staged body' }]);
  });

  it('reports an unknown removal even if deletion committed before its reply was lost (A-STO-23)', async () => {
    const a = issueDesktopGrant(OWNER);
    const b = issueDesktopGrant(PEER);
    const { invoke, confirmPair } = setupHarness();
    const { id, binding } = await confirmPair(a.tokenId, b.tokenId);
    await invoke(
      'channel.send',
      { channelId: id, binding, text: 'Temporary text', requestId: randomUUID() },
      a.ctx
    );
    const original = sources.deleteChannelMessageSourcesForPair;
    let removed = 0;
    const lost = vi
      .spyOn(sources, 'deleteChannelMessageSourcesForPair')
      .mockImplementationOnce(async (...args) => {
        removed = await original(...args);
        throw new Error('Lost removal reply');
      });
    try {
      await expect(
        invoke(
          'channel.pair-close',
          { id, binding },
          { kind: 'public', actor: { kind: 'session', userId: PEER } }
        )
      ).rejects.toMatchObject({ status: 503, code: 'channel_text_removal_unknown' });
      expect(removed).toBe(1);
      await expect(
        invoke('channel.receive', { channelId: id, binding }, b.ctx)
      ).rejects.toMatchObject({
        status: 404,
      });
    } finally {
      lost.mockRestore();
    }
  });

  it('keeps both source states and the original Token when a new end is confirmed after two sends (A-COM-39)', async () => {
    const a = issueDesktopGrant(OWNER);
    const b = issueDesktopGrant(PEER);
    const other = issueDesktopGrant(PEER);
    const { invoke, confirmPair, preparePair, manage } = setupHarness();
    const pair = await confirmPair(a.tokenId, b.tokenId, 2);
    const confirm = await preparePair(a.tokenId, other.tokenId, 3, pair);
    const channelId = pair.id;
    const send = (text: string, grant: typeof a) =>
      invoke(
        'channel.send',
        { channelId, binding: pair.binding, text, requestId: randomUUID() },
        grant.ctx
      );
    const first = await send('First body', a);
    const page = await invoke('channel.receive', { channelId, binding: pair.binding }, b.ctx);
    if (!('messages' in page)) throw new Error('Expected a page');
    expect(page.messages[0]?.messageId).toBe(first.messageId);
    const second = await send('Second body', b);
    const sources = () =>
      fixture.workspace
        .prepare('SELECT source_id,body_text FROM channel_message_sources ORDER BY body_text')
        .all();
    const authority = () =>
      fixture.core
        .prepare(
          'SELECT token_id,status,principal_ref_json FROM openkit_access_tokens WHERE principal_ref_json IS NOT NULL ORDER BY token_id'
        )
        .all();
    const prior = authority();
    expect(prior).toHaveLength(1);
    await expect(confirm()).rejects.toMatchObject({
      status: 409,
      code: 'channel_messages_pending',
      details: { uncollected: 1, unknown: 1 },
    });
    expect(authority()).toEqual(prior);
    expect(sources()).toEqual([
      { source_id: first.messageId, body_text: 'First body' },
      { source_id: second.messageId, body_text: 'Second body' },
    ]);
    expect(await manage('pair-usage', { id: channelId, binding: pair.binding })).toEqual({
      used: 2,
      uncertain: 1,
    });
    const again = await invoke('channel.receive', { channelId, binding: pair.binding }, b.ctx);
    if (!('messages' in again)) throw new Error('Expected a page');
    expect(again.messages).toEqual([]);
    expect(again.uncertain).toBe(1);
  });

  it('keeps cancellation separate from closure in either order and never retargets a stale request (A-COM-8)', async () => {
    const a = issueDesktopGrant(OWNER);
    const b = issueDesktopGrant(PEER);
    const c = issueDesktopGrant(PEER);
    const { invoke, asOwner, asPeer, confirmPair, preparePair } = setupHarness();
    const pair = await confirmPair(a.tokenId, b.tokenId, 3);
    const id = pair.id;
    const active = () =>
      fixture.core
        .prepare(
          "SELECT token_id FROM openkit_access_tokens WHERE principal_ref_json IS NOT NULL AND status='active'"
        )
        .all();
    const send = (binding: string) =>
      invoke(
        'channel.send',
        { channelId: id, binding, requestId: randomUUID(), text: 'Owed' },
        a.ctx
      );
    const check = async (binding: string, grant: typeof b) => {
      const tokens = active();
      expect(tokens).toHaveLength(1);
      const read = await invoke('channel.receive', { channelId: id, binding }, grant.ctx);
      if (!('messages' in read) || !read.cursor) throw new Error('Expected a page');
      expect(read.messages).toMatchObject([{ text: 'Owed' }]);
      expect(read.remaining).toBe(2);
      await invoke(
        'channel.receive',
        { channelId: id, binding, ackCursor: read.cursor, limit: 0 },
        grant.ctx
      );
      expect(active()).toEqual(tokens);
    };
    const cancel = (offerBinding: string) =>
      invoke('channel.pair-close', { id, offerBinding }, asPeer);
    const first = await preparePair(a.tokenId, c.tokenId, 3, pair);
    await send(pair.binding);
    const original = active();
    await cancel(first.offer.binding);
    await expect(first()).rejects.toMatchObject({ status: 404 });
    expect(active()).toEqual(original);
    await check(pair.binding, b);
    const change = await preparePair(a.tokenId, c.tokenId, 3, pair);
    const renewed = (await change()).pair;
    await send(renewed.binding);
    const current = active();
    await expect(cancel(change.offer.binding)).rejects.toMatchObject({ status: 404 });
    await expect(send(pair.binding)).rejects.toMatchObject({ code: 'channel_changed' });
    await expect(
      invoke('channel.receive', { channelId: id, binding: pair.binding }, a.ctx)
    ).rejects.toMatchObject({ code: 'channel_changed' });
    await expect(
      invoke(
        'channel.pair-update',
        { id, binding: pair.binding, change: { kind: 'pause' } },
        asOwner
      )
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      invoke('channel.pair-close', { id, binding: pair.binding }, asOwner)
    ).rejects.toMatchObject({ status: 404 });
    expect(active()).toEqual(current);
    await check(renewed.binding, c);
  });

  it('never restores an ended Token by repeating a lost pause clearance (A-IDN-13)', async () => {
    const a = issueDesktopGrant(OWNER);
    const b = issueDesktopGrant(PEER);
    const { invoke, confirmPair, asOwner, asPeer } = setupHarness();
    const { id, binding } = await confirmPair(a.tokenId, b.tokenId);
    const update = (kind: 'pause' | 'resume' | 'restore-authority', actor = asOwner) =>
      invoke('channel.pair-update', { id, binding, change: { kind } }, actor);
    await update('pause');
    expect(
      fixture.core
        .prepare(
          "UPDATE openkit_access_tokens SET status='revoked', revoked_at=? WHERE principal_ref_json IS NOT NULL"
        )
        .run(new Date().toISOString()).changes
    ).toBe(1);
    await update('resume');
    expect((await update('resume')).pair).toMatchObject({
      pausedBy: 'neither',
      state: 'paused',
      problem:
        'Access for this pair was ended. Use Restore access to restore it without changing active pauses or the remaining send limit.',
    });
    expect((await invoke('channel.pair-list', {}, asPeer)).pairs[0]).toMatchObject({
      problem:
        'Access for this pair was ended. The pair owner must use Restore access to restore it without changing active pauses or the remaining send limit.',
    });
    await expect(update('restore-authority', asPeer)).rejects.toMatchObject({ status: 403 });
    expect(
      fixture.core
        .prepare(
          "SELECT count(*) n FROM openkit_access_tokens WHERE principal_ref_json IS NOT NULL AND status='active'"
        )
        .get()
    ).toEqual({ n: 0 });
    // Expired authority also directs to owner Restore access (never Renew/Resume).
    expect(
      fixture.core
        .prepare(
          "UPDATE openkit_access_tokens SET status='active', revoked_at=NULL, expires_at=? WHERE principal_ref_json IS NOT NULL"
        )
        .run('2020-01-01T00:00:00.000Z').changes
    ).toBe(1);
    expect((await invoke('channel.pair-list', {}, asOwner)).pairs[0]).toMatchObject({
      problem:
        'Access for this pair has expired. Use Restore access to restore it without changing active pauses or the remaining send limit.',
    });
    expect((await invoke('channel.pair-list', {}, asPeer)).pairs[0]).toMatchObject({
      problem:
        'Access for this pair has expired. The pair owner must use Restore access to restore it without changing active pauses or the remaining send limit.',
    });
    // Missing/unfinished authority directs to owner Restore access (never Resume).
    expect(
      fixture.core
        .prepare('DELETE FROM openkit_access_tokens WHERE principal_ref_json IS NOT NULL')
        .run().changes
    ).toBe(1);
    expect((await invoke('channel.pair-list', {}, asOwner)).pairs[0]).toMatchObject({
      problem:
        'The last access change was not finished. Use Restore access to restore it without changing active pauses or the remaining send limit.',
    });
    expect((await invoke('channel.pair-list', {}, asPeer)).pairs[0]).toMatchObject({
      problem:
        'The last access change was not finished. The pair owner must use Restore access to restore it without changing active pauses or the remaining send limit.',
    });
    await update('pause', asPeer);
    expect((await update('restore-authority')).pair).toMatchObject({
      binding,
      pausedBy: 'peer',
      state: 'paused',
      remaining: 5,
      problem: null,
    });
    expect((await update('resume', asPeer)).pair).toMatchObject({
      binding,
      pausedBy: 'neither',
      state: 'open',
      remaining: 5,
      problem: null,
    });
  });

  it('cannot accept an old-binding send between replacement preparation and publication (A-COM-39)', async () => {
    const a = issueDesktopGrant(OWNER);
    const b = issueDesktopGrant(PEER);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    let replacing = false;
    const { invoke, confirmPair, preparePair, manage } = setupHarness(async (op) => {
      if (!replacing) return;
      if (op === 'pair-offer-prepare-confirm') {
        entered.resolve();
        await release.promise;
      }
      if (op === 'configuration') read.resolve();
    });
    const pair = await confirmPair(a.tokenId, b.tokenId, 2);
    const confirm = await preparePair(a.tokenId, b.tokenId, 4, pair);
    replacing = true;
    const renewed = confirm();
    await entered.promise;
    const send = invoke(
      'channel.send',
      {
        channelId: pair.id,
        binding: pair.binding,
        text: 'Earlier binding',
        requestId: randomUUID(),
      },
      a.ctx
    );
    try {
      await read.promise;
    } finally {
      release.resolve();
    }
    await expect(send).rejects.toMatchObject({ code: 'channel_changed' });
    expect((await renewed).pair).toMatchObject({ used: 0, remaining: 4 });
    expect(await manage('message-retained', null)).toEqual([]);
    expect(
      fixture.workspace.prepare('SELECT count(*) AS n FROM channel_message_sources').get()
    ).toEqual({ n: 0 });
  });

  it('refuses disclosure, marks claimed page refused, and deletes SQLite text when reader grant is withdrawn right after claim', async () => {
    const grantA = issueDesktopGrant(OWNER);
    const grantB = issueDesktopGrant(PEER);
    let revokedAfterClaim = false;

    const { invoke, confirmPair, manage, hostRoot } = setupHarness((op) => {
      if (op === 'message-claim' && !revokedAfterClaim) {
        revokedAfterClaim = true;
        fixture.core
          .prepare(
            "UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?"
          )
          .run(new Date().toISOString(), grantB.tokenId);
      }
    });

    const pair = await confirmPair(grantA.tokenId, grantB.tokenId);
    const reqId = randomUUID();
    const sent = await invoke(
      'channel.send',
      {
        channelId: pair.id,
        binding: pair.binding,
        text: 'Must never reach withdrawn reader',
        requestId: reqId,
      },
      grantA.ctx
    );
    expect(sent.state).toBe('waiting');

    await expect(
      invoke('channel.receive', { channelId: pair.id, binding: pair.binding }, grantB.ctx)
    ).rejects.toMatchObject({ status: 403 });
    expect(revokedAfterClaim).toBe(true);

    // Claimed page was definitively refused, retained queue is empty, and Workspace text was deleted.
    expect(
      fixture.workspace.prepare('SELECT COUNT(*) AS count FROM channel_message_sources').get()
    ).toEqual({ count: 0 });
    expect(await manage('message-retained', null)).toEqual([]);
    const history = readFileSync(
      join(hostRoot, 'server', 'extensions', 'channels', 'messages.jsonl'),
      'utf8'
    );
    expect(history).toContain(`"message":"${sent.messageId}","state":"refused"`);
    // Even retries recheck both ends' live authority.
    await expect(
      invoke(
        'channel.send',
        {
          channelId: pair.id,
          binding: pair.binding,
          text: 'Must never reach withdrawn reader',
          requestId: reqId,
        },
        grantA.ctx
      )
    ).rejects.toMatchObject({ status: 403 });
  });

  it('stops delivery with recovery_required without claiming when required Workspace body is missing', async () => {
    const grantA = issueDesktopGrant(OWNER);
    const grantB = issueDesktopGrant(PEER);
    const { invoke, confirmPair, manage } = setupHarness();
    const pair = await confirmPair(grantA.tokenId, grantB.tokenId);

    const sent = await invoke(
      'channel.send',
      {
        channelId: pair.id,
        binding: pair.binding,
        text: 'Body deleted before receive',
        requestId: randomUUID(),
      },
      grantA.ctx
    );
    expect(sent.state).toBe('waiting');

    // Simulate missing body row while durable receipt still exists.
    fixture.workspace.prepare('DELETE FROM channel_message_sources').run();

    await expect(
      invoke('channel.receive', { channelId: pair.id, binding: pair.binding }, grantB.ctx)
    ).rejects.toMatchObject({ code: 'recovery_required', status: 503 });

    // Message was never claimed (uncertain stays 0).
    const usage = await manage('pair-usage', { id: pair.id, binding: pair.binding });
    expect(usage).toEqual({ used: 1, uncertain: 0 });
  });

  it('refuses stale-generation messages after a Workspace generation switch and never delivers old text', async () => {
    const grantA = issueDesktopGrant(OWNER);
    const grantB = issueDesktopGrant(PEER);
    const { invoke, confirmPair } = setupHarness();
    const pair = await confirmPair(grantA.tokenId, grantB.tokenId);

    const reqId = randomUUID();
    const sent = await invoke(
      'channel.send',
      { channelId: pair.id, binding: pair.binding, text: 'Generation 1 text', requestId: reqId },
      grantA.ctx
    );
    expect(sent.state).toBe('waiting');

    // Switch Core selection to generation 2 and initialize the generation 2 Workspace DB (restore simulation).
    const members = fixture.workspace.prepare('SELECT * FROM workspace_members').all() as Record<
      string,
      unknown
    >[];
    const gen2Path = workspaceGenerationPath(
      join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
      fixture.workspaceId,
      2
    );
    mkdirSync(dirname(gen2Path), { recursive: true });
    const gen2 = new Database(gen2Path);
    try {
      applyNativeScopeMigrations(gen2, 'workspace');
      gen2.pragma('foreign_keys = OFF');
      gen2
        .prepare(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{"kind":"general"}')`
        )
        .run(fixture.workspaceId);
      for (const m of members) {
        gen2
          .prepare(
            `INSERT INTO workspace_members (membership_id, workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            m.membership_id,
            m.workspace_id,
            m.user_id,
            m.status,
            m.invitation_id,
            m.joined_at,
            m.removed_at,
            m.revision,
            m.created_at,
            m.updated_at
          );
      }
    } finally {
      gen2.close();
    }
    await getCoreStorageClient(fixture.dataRoot).closeDb('*', { checkpoint: false });
    fixture.core
      .prepare('UPDATE workspace_registry SET active_db_generation = 2 WHERE workspace_id = ?')
      .run(fixture.workspaceId);

    // Receiving on generation 2 never delivers the generation 1 message and refuses it.
    const received = await invoke(
      'channel.receive',
      { channelId: pair.id, binding: pair.binding },
      grantB.ctx
    );
    if (!('messages' in received)) throw new Error('Expected a page');
    expect(received.messages).toEqual([]);
    expect(received.cursor).toBeNull();
    expect(received.uncertain).toBe(0);
  });

  it('projects authorized member display names on desktop pair offers and pairs and clears them when a peer loses access', async () => {
    const grantA = issueDesktopGrant(OWNER);
    const grantB = issueDesktopGrant(PEER);
    const { invoke, asOwner, asPeer } = setupHarness();

    const proposed = await invoke(
      'channel.pair-propose',
      {
        workspaceId: fixture.workspaceId,
        grantId: grantA.tokenId,
        peerUserId: PEER,
        sendLimit: 4,
      },
      asOwner
    );
    expect(proposed.offer).toMatchObject({
      first: { user: OWNER, displayName: 'Owner', grant: grantA.tokenId },
      peerUser: PEER,
      peerDisplayName: 'Peer',
      second: null,
    });

    const pendingList = await invoke('channel.pair-list', {}, asPeer);
    expect(pendingList.offers).toContainEqual(
      expect.objectContaining({
        id: proposed.offer.id,
        first: expect.objectContaining({ user: OWNER, displayName: 'Owner' }),
        peerUser: PEER,
        peerDisplayName: 'Peer',
      })
    );

    const accepted = await invoke(
      'channel.pair-accept',
      {
        id: proposed.offer.id,
        binding: proposed.offer.binding,
        workspaceId: fixture.workspaceId,
        ownerUserId: OWNER,
        ownerGrantId: grantA.tokenId,
        grantId: grantB.tokenId,
        sendLimit: 4,
      },
      asPeer
    );
    expect(accepted.offer).toMatchObject({
      first: { user: OWNER, displayName: 'Owner' },
      peerUser: PEER,
      peerDisplayName: 'Peer',
      second: { user: PEER, displayName: 'Peer' },
    });

    const confirmed = await invoke(
      'channel.pair-confirm',
      {
        id: proposed.offer.id,
        binding: proposed.offer.binding,
        workspaceId: fixture.workspaceId,
        grantId: grantA.tokenId,
        peerUserId: PEER,
        peerGrantId: grantB.tokenId,
        sendLimit: 4,
      },
      asOwner
    );
    expect(confirmed.pair.ends).toEqual([
      { user: OWNER, displayName: 'Owner', grant: grantA.tokenId },
      { user: PEER, displayName: 'Peer', grant: grantB.tokenId },
    ]);

    const paused = await invoke(
      'channel.pair-update',
      { id: confirmed.pair.id, binding: confirmed.pair.binding, change: { kind: 'pause' } },
      asOwner
    );
    expect(paused.pair.ends).toEqual([
      { user: OWNER, displayName: 'Owner', grant: grantA.tokenId },
      { user: PEER, displayName: 'Peer', grant: grantB.tokenId },
    ]);

    // Removing the peer through the membership owner drops their display name from the remaining member's pair list.
    await removeWorkspaceMemberOffMain(fixture.dataRoot, {
      caller: { kind: 'user', userId: OWNER, isDeploymentAdministrator: false },
      mode: 'remove',
      workspaceId: fixture.workspaceId,
      memberUserId: PEER,
      requestId: randomUUID(),
      expectedRevision: 1,
    });
    const afterRemoval = await invoke('channel.pair-list', {}, asOwner);
    expect(afterRemoval.pairs[0]?.ends).toEqual([
      { user: OWNER, displayName: 'Owner', grant: grantA.tokenId },
      { user: PEER, displayName: null, grant: grantB.tokenId },
    ]);
  });

  it('clears a disabled peer display name from channel.pair-list even while their membership row stays active', async () => {
    const grantA = issueDesktopGrant(OWNER);
    const grantB = issueDesktopGrant(PEER);
    const { invoke, asOwner, confirmPair } = setupHarness();
    await confirmPair(grantA.tokenId, grantB.tokenId);

    await disableCanonicalUserOffMain(fixture.dataRoot, {
      actor: { kind: 'local', userId: OWNER },
      targetUserId: PEER,
      requestId: randomUUID(),
      serverMode: false,
    });
    const afterDisable = await invoke('channel.pair-list', {}, asOwner);
    expect(afterDisable.pairs[0]?.ends).toEqual([
      { user: OWNER, displayName: 'Owner', grant: grantA.tokenId },
      { user: PEER, displayName: null, grant: grantB.tokenId },
    ]);
  });
});
