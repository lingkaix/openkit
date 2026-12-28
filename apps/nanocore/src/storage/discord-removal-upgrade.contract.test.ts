// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { parseOpenKitConfigWithDiagnosticsFromText } from '../config/openkit-config.js';
import { PolicyInterception } from '../policy/interception.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { arrangeSwitchedOff } from '../test-support/conversation-policy.js';
import {
  disposeCores,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { raiseRestriction } from '../test-support/governed-change.js';
import { issueToken } from '../test-support/outside-agent.js';
import { applyServerOwnerJournal } from './migrate.js';

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

let activeDataRoot: string | undefined;

afterAll(async () => {
  await disposeCores();
  if (activeDataRoot) await shutdownCoreStorageClient(activeDataRoot);
});

/**
 * Rebuilds `server/db/core.sqlite` from all Core journal entries strictly before this unit's first
 * migration (`*_drop_discord_and_notifications`), copying all surviving rows from the seeded
 * database and inserting realistic pre-upgrade rows into all five retired tables,
 * `idempotency_requests` (`channel.inbound` beside surviving permanent, expiring, and
 * `core-write.receipt` rows), and historical `audit_events`.
 *
 * Returns the full pre-upgrade surviving `idempotency_requests` rows (all 12 columns) so the test
 * can assert byte-exact preservation after the table rebuild.
 */
function buildPreUpgradeCoreDb(
  dataRoot: string,
  ids: {
    readonly memberUserId: string;
    readonly workspaceId: string;
    readonly pendingThreadId: string;
    readonly pendingApprovalId: string;
    readonly bindingRevision: string;
    readonly historicAuditId: string;
    readonly survivingPermanentKey: string;
    readonly survivingExpiringKey: string;
    readonly survivingCoreWriteReceiptKey: string;
    readonly retiredInboundKey: string;
  }
): readonly Record<string, unknown>[] {
  const corePath = join(dataRoot, 'server', 'db', 'core.sqlite');
  const prePath = `${corePath}.pre`;
  const coreDir = fileURLToPath(new URL('../../drizzle/core/', import.meta.url));
  const journal = JSON.parse(readFileSync(join(coreDir, 'meta', '_journal.json'), 'utf8')) as {
    readonly entries: readonly { readonly tag: string; readonly when: number }[];
  };
  const firstUnitIndex = journal.entries.findIndex((entry) =>
    entry.tag.endsWith('_drop_discord_and_notifications')
  );
  expect(firstUnitIndex).toBeGreaterThan(0);
  const preEntries = journal.entries.slice(0, firstUnitIndex);

  const pre = new Database(prePath);
  let survivingBefore: readonly Record<string, unknown>[];
  try {
    pre.pragma('journal_mode = WAL');
    pre.pragma('foreign_keys = OFF');
    pre.exec(
      `CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`
    );
    for (const entry of preEntries) {
      const sql = readFileSync(join(coreDir, `${entry.tag}.sql`), 'utf8');
      pre.exec(sql);
      pre
        .prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`)
        .run(sha256Hex(sql), entry.when);
    }

    pre.exec(`ATTACH DATABASE '${corePath.replace(/'/g, "''")}' AS src`);
    const srcTables = pre
      .prepare(
        `SELECT name FROM src.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations'`
      )
      .all() as { readonly name: string }[];
    for (const { name } of srcTables) {
      // Project the seed onto the actual pre-upgrade journal. Later tables have no columns here.
      const dstCols = (
        pre.prepare(`PRAGMA main.table_info("${name}")`).all() as { readonly name: string }[]
      ).map((col) => col.name);
      if (dstCols.length === 0) continue;
      const srcCols = dstCols.map((col) =>
        name === 'openkit_access_tokens' && col === 'last_used_channel' ? 'last_used_entry' : col
      );
      pre.exec(
        `INSERT INTO main."${name}" (${dstCols.map((c) => `"${c}"`).join(', ')}) SELECT ${srcCols.map((c) => `"${c}"`).join(', ')} FROM src."${name}"`
      );
    }
    pre.exec('DETACH DATABASE src');
    pre.pragma('foreign_keys = ON');
    pre.exec(`UPDATE openkit_access_tokens SET last_used_channel = 'remote-mcp'`);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const laterIso = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();

    // 1. Real rows in all five retired Discord and notification tables.
    pre
      .prepare(
        `INSERT INTO channel_account_bindings (revision, channel_kind, external_account_id, user_id, paired_at, revoked_at)
         VALUES (?, 'discord', '4200123456789', ?, ?, NULL)`
      )
      .run(ids.bindingRevision, ids.memberUserId, nowMs - 60_000);
    pre
      .prepare(
        `INSERT INTO channel_pairing_challenges (digest, channel_kind, user_id, expires_at, consumed_at)
         VALUES (?, 'discord', ?, ?, NULL)`
      )
      .run(sha256Hex('open-challenge'), ids.memberUserId, nowMs + 300_000);
    pre
      .prepare(
        `INSERT INTO channel_disclosures (token_digest, channel_kind, external_account_id, binding_revision, workspace_id, thread_id, pending_request_id, kind, content_digest, expires_at)
         VALUES (?, 'discord', '4200123456789', ?, ?, ?, ?, 'approval', ?, ?)`
      )
      .run(
        sha256Hex('disclosure-token'),
        ids.bindingRevision,
        ids.workspaceId,
        ids.pendingThreadId,
        ids.pendingApprovalId,
        sha256Hex('disclosed-effect'),
        nowMs + 300_000
      );
    const attentionId = `req_${randomUUID()}`;
    pre
      .prepare(
        `INSERT INTO notification_attention (id, workspace_id, thread_id, source_kind, request_id, recipient_user_id, channel, created_at)
         VALUES (?, ?, ?, 'approval-request', ?, ?, 'discord', ?)`
      )
      .run(
        attentionId,
        ids.workspaceId,
        ids.pendingThreadId,
        ids.pendingApprovalId,
        ids.memberUserId,
        nowIso
      );
    pre
      .prepare(
        `INSERT INTO notification_delivery_attempts (attention_id, channel, status, failure_code, started_at, finished_at)
         VALUES (?, 'discord', 'sending', NULL, ?, NULL)`
      )
      .run(attentionId, nowIso);

    // 2. Retired channel.inbound receipt beside surviving permanent, expiring, and acknowledged
    //    core-write.receipt rows (with acknowledged_at and response_json filled).
    const insertReceipt = pre.prepare(
      `INSERT INTO idempotency_requests (
         request_key, command_name, request_id, scope_json, input_hash,
         response_kind, response_id, response_json, created_at, expires_at,
         acknowledged_at, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    );
    insertReceipt.run(
      ids.retiredInboundKey,
      'channel.inbound',
      'discord-evt-1',
      JSON.stringify({ channel: 'discord', externalAccountId: '4200123456789' }),
      sha256Hex('inbound-body'),
      'storage-receipt',
      'discord-evt-1',
      null,
      nowIso,
      null,
      null
    );
    insertReceipt.run(
      ids.survivingPermanentKey,
      'relay-pairing-audit',
      'relay-evt-1',
      JSON.stringify({ scope: 'server' }),
      sha256Hex('relay-body'),
      'storage-receipt',
      'relay-evt-1',
      null,
      nowIso,
      null,
      null
    );
    insertReceipt.run(
      ids.survivingExpiringKey,
      'token.create',
      'tok-req-1',
      JSON.stringify({ scope: 'server' }),
      sha256Hex('tok-body'),
      'access-token',
      'tok_00000000-0000-7000-8000-000000000001',
      JSON.stringify({ tokenId: 'tok_00000000-0000-7000-8000-000000000001' }),
      nowIso,
      laterIso,
      null
    );
    insertReceipt.run(
      ids.survivingCoreWriteReceiptKey,
      'core-write.receipt',
      'cw-req-1',
      JSON.stringify({ owner: 'policy', scope: 'server' }),
      sha256Hex('core-write-body'),
      'core-write-result',
      'cw-res-1',
      JSON.stringify({ admitted: true, revision: 'rev-1' }),
      nowIso,
      laterIso,
      nowIso
    );

    survivingBefore = pre
      .prepare(
        `SELECT * FROM idempotency_requests WHERE request_key IN (?, ?, ?) ORDER BY request_key`
      )
      .all(
        ids.survivingPermanentKey,
        ids.survivingExpiringKey,
        ids.survivingCoreWriteReceiptKey
      ) as readonly Record<string, unknown>[];
    expect(survivingBefore).toHaveLength(3);
    expect(Object.keys(survivingBefore[0]!)).toHaveLength(12);

    // 3. Historical Audit row with a retired Discord action name.
    pre
      .prepare(
        `INSERT INTO audit_events (
           schema_version, audit_event_id, actor_json, category, action,
           resource, outcome, severity, summary, created_at, occurred_at
         ) VALUES (1, ?, ?, 'command', 'channel.discord.pair', 'channel:discord', 'succeeded', 'info', 'Paired legacy Discord account.', ?, ?)`
      )
      .run(
        ids.historicAuditId,
        JSON.stringify({ kind: 'user', id: ids.memberUserId }),
        nowIso,
        nowIso
      );

    pre.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    pre.close();
  }

  for (const suffix of ['-wal', '-shm']) rmSync(`${corePath}${suffix}`, { force: true });
  renameSync(prePath, corePath);
  for (const suffix of ['-wal', '-shm']) rmSync(`${prePath}${suffix}`, { force: true });
  return survivingBefore;
}

describe('pre-upgrade Core database with retired Discord and notification state', () => {
  it('migrates cleanly, warns on channels.discord, preserves requests/decisions/Audit, and keeps gate decisions human-only', async () => {
    const team = await seedTeam();
    const { dataRoot, workspaceId } = team;
    activeDataRoot = dataRoot;

    // Seed surviving live data: active member Token, one decided approval, one pending approval.
    const setupCore = await startCore({ dataRoot, mode: 'server' });
    const setupAdmin = await openSession(setupCore, 'administrator');
    const setupMember = await openSession(setupCore, 'member');
    const memberToken = await issueToken(setupCore, setupAdmin, team.member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const pending = await raiseRestriction(setupCore, workspaceId, setupMember);
    const decided = await raiseRestriction(setupCore, workspaceId, setupMember);
    ok(
      await setupCore.call(
        'approval.respond',
        {
          workspaceId,
          threadId: decided.desk,
          turnId: decided.turnId,
          approvalRequestId: decided.approvalRequestId,
          decision: 'denied',
        },
        setupMember.session,
        randomUUID()
      )
    );
    await setupCore.stop();

    // Store an admitted old Policy with the retired `discord` switch, and add old `channels.discord` config.
    await arrangeSwitchedOff(dataRoot, team.administrator.userId, 'discord');
    const serverConfigPath = join(dataRoot, 'config', 'server.jsonc');
    const serverConfig = JSON.parse(readFileSync(serverConfigPath, 'utf8')) as Record<
      string,
      unknown
    >;
    serverConfig.channels = {
      discord: {
        applicationId: '100000000000000001',
        publicKey: 'ab'.repeat(32),
        botTokenRef: 'env:DISCORD_BOT_TOKEN',
      },
    };
    const legacyServerConfigText = `${JSON.stringify(serverConfig, null, 2)}\n`;
    writeFileSync(serverConfigPath, legacyServerConfigText, 'utf8');

    // Verify the old config parses cleanly with a warning about the unknown `channels` key.
    const parsed = parseOpenKitConfigWithDiagnosticsFromText(
      legacyServerConfigText,
      serverConfigPath
    );
    expect(parsed.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'warning',
          message: expect.stringContaining('channels'),
        }),
      ])
    );

    const bindingRevision = `req_${randomUUID()}`;
    const historicAuditId = allocateEntityId('aud');
    const survivingPermanentKey = `relay-pairing-audit:${randomUUID()}`;
    const survivingExpiringKey = `token.create:${randomUUID()}`;
    const survivingCoreWriteReceiptKey = `core-write.receipt:${randomUUID()}`;
    const retiredInboundKey = `channel.inbound:${randomUUID()}`;

    const survivingReceiptsBefore = buildPreUpgradeCoreDb(dataRoot, {
      memberUserId: team.member.userId,
      workspaceId,
      pendingThreadId: pending.desk,
      pendingApprovalId: pending.approvalRequestId,
      bindingRevision,
      historicAuditId,
      survivingPermanentKey,
      survivingExpiringKey,
      survivingCoreWriteReceiptKey,
      retiredInboundKey,
    });

    // Boot upgraded Core directly against the pre-upgrade database + old server.jsonc.
    const upgraded = await startCore({ dataRoot, mode: 'server' });
    const administrator = await openSession(upgraded, 'administrator');
    const member = await openSession(upgraded, 'member');

    // 1. Old Discord endpoint and retired operations open nothing.
    const discordWebhookUnauth = await upgraded.send('/api/channels/discord/interactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(discordWebhookUnauth.status).toBe(401);
    const discordWebhookAuthed = await upgraded.send(
      '/api/channels/discord/interactions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
      member.session
    );
    expect(discordWebhookAuthed.status).toBe(404);
    for (const retiredOp of [
      'channel.discord.status',
      'channel.discord.pair',
      'notification.list',
      'notification.send',
    ]) {
      const reply = await upgraded.call(retiredOp, {}, member.session);
      expect([reply.status, reply.raw], retiredOp).toEqual([
        400,
        expect.stringContaining('unsupported_operation'),
      ]);
    }

    // 2. Old discord-pairing credential is absent and cannot be used or revoked; surviving Token stays active.
    const credentials = ok(await upgraded.call('credential.list', {}, member.session)) as {
      readonly items: readonly {
        readonly kind: string;
        readonly id: string;
        readonly record?: { readonly lastUsedEntry?: string | null };
      }[];
    };
    expect(credentials.items.some((item) => item.kind === 'discord-pairing')).toBe(false);
    expect(credentials.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'access-token',
          id: memberToken.tokenId,
          record: expect.objectContaining({ lastUsedEntry: 'remote-mcp' }),
        }),
      ])
    );
    const revokeRetired = await upgraded.call(
      'credential.revoke',
      { kind: 'discord-pairing', id: bindingRevision },
      member.session
    );
    expect(revokeRetired.status).toBe(400);

    // 3. Old Policy switch `discord` remains readable and shown in server.jsonc.
    const configFile = ok(
      await upgraded.call('runtime.file-read', { id: 'server.jsonc' }, administrator.session)
    ) as { readonly content: string };
    expect(configFile.content).toContain('"id": "discord"');
    const loadedPolicy = JSON.parse(configFile.content).policy?.mediation;

    // 4. Waiting requests, decided requests, and historical Audit rows with old names stay readable.
    const attention = ok(await upgraded.call('attention.list', { workspaceId }, member.session));
    expect(JSON.stringify(attention)).toContain(pending.approvalRequestId);
    expect(JSON.stringify(attention)).not.toContain(decided.approvalRequestId);

    const serverAudit = ok(
      await upgraded.call('audit.server-list', { limit: 100 }, administrator.session)
    ) as { readonly auditEvents: readonly { readonly id: string; readonly action: string }[] };
    expect(serverAudit.auditEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: historicAuditId, action: 'channel.discord.pair' }),
      ])
    );

    // 5. Without channelProof, approval.respond and question.answer still require a signed-in human
    //    (or local use) and refuse an active member bearer Token.
    const bearer = { authorization: `Bearer ${memberToken.token}` };
    const tokenApprove = await upgraded.call(
      'approval.respond',
      {
        workspaceId,
        threadId: pending.desk,
        turnId: pending.turnId,
        approvalRequestId: pending.approvalRequestId,
        decision: 'granted',
      },
      bearer,
      randomUUID()
    );
    expect(tokenApprove.status).toBe(403);
    const tokenAnswer = await upgraded.call(
      'question.answer',
      {
        workspaceId,
        threadId: pending.desk,
        userInputRequestId: 'pr_00000000-0000-7000-8000-000000000099',
        answers: { q1: ['yes'] },
      },
      bearer,
      randomUUID()
    );
    expect(tokenAnswer.status).toBe(403);

    // Signed-in human session still decides the pre-upgrade pending approval cleanly.
    ok(
      await upgraded.call(
        'approval.respond',
        {
          workspaceId,
          threadId: pending.desk,
          turnId: pending.turnId,
          approvalRequestId: pending.approvalRequestId,
          decision: 'denied',
        },
        member.session,
        randomUUID()
      )
    );
    await upgraded.stop();

    // Stored `discord` switch still closes the `channel` exposure group against the upgraded Core DB.
    expect(
      await PolicyInterception.isExposureAvailableOffMain({
        coreDb: { dataRoot },
        policy: loadedPolicy,
        exposure: { kind: 'switchable', owner: 'channel', group: 'channel' },
      })
    ).toBe(false);
    await shutdownCoreStorageClient(dataRoot);

    // 6. Inspect upgraded core.sqlite directly: retired tables/index/rows gone, surviving rows intact.
    const after = new Database(join(dataRoot, 'server', 'db', 'core.sqlite'));
    try {
      const retiredTables = after
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
             'channel_account_bindings',
             'channel_pairing_challenges',
             'channel_disclosures',
             'notification_attention',
             'notification_delivery_attempts'
           )`
        )
        .all();
      expect(retiredTables).toEqual([]);

      const retiredIndex = after
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'command_log_channel_inbound_event_idx'`
        )
        .get();
      expect(retiredIndex).toBeUndefined();

      const survivingIndex = after
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'command_receipts_pending_target_idx'`
        )
        .get();
      expect(survivingIndex).toBeDefined();

      const survivingReceiptsAfter = after
        .prepare(
          `SELECT * FROM idempotency_requests WHERE request_key IN (?, ?, ?, ?) ORDER BY request_key`
        )
        .all(
          retiredInboundKey,
          survivingPermanentKey,
          survivingExpiringKey,
          survivingCoreWriteReceiptKey
        ) as readonly Record<string, unknown>[];
      expect(survivingReceiptsAfter).toEqual(survivingReceiptsBefore);
      expect(survivingReceiptsAfter).toContainEqual(
        expect.objectContaining({
          request_key: survivingCoreWriteReceiptKey,
          command_name: 'core-write.receipt',
          acknowledged_at: expect.any(String),
          response_json: JSON.stringify({ admitted: true, revision: 'rev-1' }),
        })
      );

      // Rebuilt CHECK constraint refuses new permanent channel.inbound rows.
      expect(() =>
        after
          .prepare(
            `INSERT INTO idempotency_requests (
               request_key, command_name, request_id, scope_json, input_hash,
               response_kind, response_id, response_json, created_at, expires_at, schema_version
             ) VALUES ('new-inbound', 'channel.inbound', 'evt-2', '{}', 'hash', 'storage-receipt', 'evt-2', NULL, '2026-12-26T00:00:00.000Z', NULL, 1)`
          )
          .run()
      ).toThrow(/CHECK constraint failed/);

      const tokenCols = (
        after.prepare(`PRAGMA table_info("openkit_access_tokens")`).all() as {
          readonly name: string;
        }[]
      ).map((col) => col.name);
      expect(tokenCols).toContain('last_used_entry');
      expect(tokenCols).not.toContain('last_used_channel');
    } finally {
      after.close();
    }

    // 7. NanoHost extension journal upgrades from all entries before *_rename_last_used_entry,
    //    renaming last_used_channel to last_used_entry in place.
    const nhPath = join(dataRoot, 'server', 'extensions', 'nanohost', 'state.sqlite');
    mkdirSync(dirname(nhPath), { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${nhPath}${suffix}`, { force: true });
    const nhDir = fileURLToPath(new URL('../../drizzle/extensions/nanohost/', import.meta.url));
    const nhJournal = JSON.parse(readFileSync(join(nhDir, 'meta', '_journal.json'), 'utf8')) as {
      readonly entries: readonly {
        readonly idx: number;
        readonly tag: string;
        readonly when: number;
      }[];
    };
    const nhFirstUnitIndex = nhJournal.entries.findIndex((entry) =>
      entry.tag.endsWith('_rename_last_used_entry')
    );
    expect(nhFirstUnitIndex).toBeGreaterThan(0);
    const nhDb = new Database(nhPath);
    try {
      nhDb.pragma('journal_mode = WAL');
      nhDb.pragma('foreign_keys = ON');
      nhDb.exec(
        `CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`
      );
      for (const entry of nhJournal.entries.slice(0, nhFirstUnitIndex)) {
        const sql = readFileSync(join(nhDir, `${entry.tag}.sql`), 'utf8');
        nhDb.exec(sql);
        nhDb
          .prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`)
          .run(sha256Hex(sql), entry.when);
      }
      nhDb
        .prepare(
          `INSERT INTO nanohost_transport_tokens (
             token_id, token_hash, owner_nanohost_identity_id, token_type, scope, deployment_id,
             status, issued_at, expires_at, responsible_server_admin_actor_id, last_used_channel
           ) VALUES (?, ?, 'nh-id-1', 'nanohost-transport', 'nanohost:transport', 'dep_00000000-0000-7000-8000-000000000001', 'active', '2026-12-26T00:00:00.000Z', '2027-12-26T00:00:00.000Z', ?, 'nanohost-h2')`
        )
        .run(
          'nhtt_00000000-0000-7000-8000-000000000001',
          sha256Hex('nh-secret'),
          team.administrator.userId
        );
      applyServerOwnerJournal(nhDb, 'nanohost', () => new Database(':memory:'));

      const nhCols = (
        nhDb.prepare(`PRAGMA table_info("nanohost_transport_tokens")`).all() as {
          readonly name: string;
        }[]
      ).map((col) => col.name);
      expect(nhCols).toContain('last_used_entry');
      expect(nhCols).not.toContain('last_used_channel');
      const row = nhDb
        .prepare(`SELECT last_used_entry FROM nanohost_transport_tokens LIMIT 1`)
        .get() as { readonly last_used_entry: string };
      expect(row.last_used_entry).toBe('nanohost-h2');
    } finally {
      nhDb.close();
    }
  });
});
