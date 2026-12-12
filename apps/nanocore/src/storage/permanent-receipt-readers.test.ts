import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { applyNativeScopeMigrations } from './migrate.js';

it('names the last reader for each permanent Core storage receipt and enforces its original key and expiry', () => {
  const register = JSON.parse(
    readFileSync(
      new URL('../../../../docs/core/retained-format-register.json', import.meta.url),
      'utf8'
    )
  );
  const family = register.sqliteAuthorityFamilies.find(
    (entry: { family: string }) => entry.family === 'Core command receipts'
  );
  const sqlite = new Database(':memory:');
  onTestFinished(() => {
    sqlite.close();
  });
  applyNativeScopeMigrations(sqlite, 'core');
  const insert = sqlite.prepare(`INSERT INTO idempotency_requests
 (request_key,command_name,request_id,scope_json,input_hash,response_kind,response_id,created_at,expires_at)
 VALUES (?,?,?,'{}','digest','storage-receipt','result','2026-01-01T00:00:00Z',?)`);
  for (const [reader, commands] of Object.entries({
    inspectChannelInboundReceipt: ['channel.inbound'],
    inspectPairingAuditReceipt: ['relay-pairing-audit'],
    inspectServerWorkReceipt: [
      'admit-thread',
      'admit-turn',
      'settle-turn',
      'admit-call',
      'settle-call',
      'settle-usage',
    ],
    inspectNanoHostEpochFenceReceipt: ['fence-vault-epoch'],
    readWorkspaceLifecycleReceipt: ['workspace.backup-restore', 'workspace.lifecycle-delete'],
  })) {
    for (const command of commands) {
      expect(() => insert.run(command, command, command, '2027-01-01T00:00:00Z')).toThrow(/CHECK/);
      insert.run(command, command, command, null);
      expect(() => insert.run(command, command, command, null)).toThrow(/UNIQUE/);
      expect(family.readerBoundary).toContain(command);
      expect(family.readerBoundary).toContain(reader);
    }
  }
});
