import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createChannelHost, type Manage, type ManagementCalls } from '@openkit/channels';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { insertOpenKitAccessTokenRecordInTx } from '../auth/identity-tx.js';
import { createChannelManagementModule } from '../composition/channel-management.js';
import type { CoreServices } from '../composition/core-module.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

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

function setupHarness(onManage?: (op: keyof ManagementCalls) => Promise<void> | void) {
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

  async function confirmPair(grantOwnerId: string, grantPeerId: string, sendLimit = 5) {
    const { offer } = await invoke(
      'channel.pair-propose',
      {
        workspaceId: fixture.workspaceId,
        grantId: grantOwnerId,
        peerUserId: PEER,
        sendLimit,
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
    const { pair } = await invoke(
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
    return pair;
  }

  return { invoke, confirmPair, manage: baseManage, hostRoot };
}

describe('desktop Channel delivery boundary guarantees (A-COM-8, A-STO-23)', () => {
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
      { channelId: pair.id, text: 'Must never reach withdrawn reader', requestId: reqId },
      grantA.ctx
    );
    expect(sent.state).toBe('waiting');

    await expect(
      invoke('channel.receive', { channelId: pair.id }, grantB.ctx)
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
        { channelId: pair.id, text: 'Must never reach withdrawn reader', requestId: reqId },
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
      { channelId: pair.id, text: 'Body deleted before receive', requestId: randomUUID() },
      grantA.ctx
    );
    expect(sent.state).toBe('waiting');

    // Simulate missing body row while durable receipt still exists.
    fixture.workspace.prepare('DELETE FROM channel_message_sources').run();

    await expect(
      invoke('channel.receive', { channelId: pair.id }, grantB.ctx)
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
      { channelId: pair.id, text: 'Generation 1 text', requestId: reqId },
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
    const received = await invoke('channel.receive', { channelId: pair.id }, grantB.ctx);
    expect(received.messages).toEqual([]);
    expect(received.cursor).toBeNull();
    expect(received.uncertain).toBe(0);
  });
});
