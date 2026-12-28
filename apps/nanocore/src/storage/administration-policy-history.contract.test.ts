import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { gatewayCopy } from '../capability/gateway-copy.js';
import { applyNativeScopeMigrations, assertSupportedNativeLedger } from './migrate.js';
import { exportWorkspaceRecords, WorkspaceCopy } from './workspace-copy.js';

const workspace = fileURLToPath(new URL('../../drizzle/workspace/', import.meta.url));

/** Reproduce the last Workspace journal that cannot interpret the invocation binding. */
function copyPredecessor(folder: string): void {
  const journal = JSON.parse(readFileSync(join(workspace, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  expect(journal.entries[14]?.tag).toBe('0014_s2_runtime_config_spine');
  expect(journal.entries[15]?.tag).toBe('0015_administration_tool_invocation');
  const entries = journal.entries.slice(0, 15);
  mkdirSync(join(folder, 'meta'));
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) {
    copyFileSync(join(workspace, `${tag}.sql`), join(folder, `${tag}.sql`));
  }
}

describe('Administration Tool invocation history (A-EVO-15–17, A-EVD-4)', () => {
  it('keeps historical calls unbound and excludes the previous reader and writer after upgrade', () => {
    const folder = mkdtempSync(join(tmpdir(), 'openkit-invocation-'));
    const db = new Database(join(folder, 'workspace.db'));
    try {
      copyPredecessor(folder);
      applyNativeScopeMigrations(db, 'workspace', folder);
      const callId = allocateEntityId('cap');
      const requestId = randomUUID();
      db.prepare(
        `INSERT INTO capability_calls (call_id, workspace_id, request_id, capability_id,
          family, operation, status, redaction_class, started_at, completed_at)
         VALUES (?, ?, ?, 'llm.decision', 'llm', 'decision', 'succeeded', 'metadata',
           '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:01.000Z')`
      ).run(callId, allocateEntityId('ws'), requestId);
      assertSupportedNativeLedger(db, 'workspace', folder);
      applyNativeScopeMigrations(db, 'workspace');
      const stored = db.prepare('SELECT * FROM capability_calls WHERE call_id = ?').get(callId);
      expect(stored).toMatchObject({
        request_id: requestId,
        status: 'succeeded',
        step_ordinal: null,
        invocation_input_hash: null,
      });
      for (const admit of [assertSupportedNativeLedger, applyNativeScopeMigrations]) {
        expect(() => admit(db, 'workspace', folder)).toThrow(
          expect.objectContaining({ code: 'migration_unsupported_workspace' })
        );
      }
      expect(db.prepare('SELECT * FROM capability_calls WHERE call_id = ?').get(callId)).toEqual(
        stored
      );
    } finally {
      db.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('admits one original call per Workspace Turn position and preserves the exact pair on native copy', () => {
    const db = new Database(':memory:');
    try {
      applyNativeScopeMigrations(db, 'workspace');
      const tool = 'administration.configuration.propose';
      const hash = `sha256:${'4a'.repeat(32)}`;
      const first = {
        workspace: allocateEntityId('ws'),
        thread: allocateEntityId('th'),
        turn: allocateEntityId('tu'),
        item: allocateEntityId('it'),
        request: randomUUID(),
        call: allocateEntityId('cap'),
        ordinal: 1,
        hash,
      };
      const write = db.prepare(
        `INSERT INTO capability_calls (workspace_id, thread_id, turn_id, item_id, request_id,
          call_id, family, capability_id, operation, status, redaction_class, started_at,
          step_ordinal, invocation_input_hash)
         VALUES (@workspace, @thread, @turn, @item, @request, @call, 'workspace', @tool, @tool,
           'running', 'metadata', '2026-12-28T00:00:00.000Z', @ordinal, @hash)`
      );
      write.run({ ...first, tool });
      const second = {
        ...first,
        tool,
        call: allocateEntityId('cap'),
        request: randomUUID(),
        item: allocateEntityId('it'),
      };
      expect(() => write.run(second)).toThrow(
        /UNIQUE constraint failed: capability_calls.workspace_id, capability_calls.turn_id, capability_calls.step_ordinal/
      );
      write.run({ ...second, ordinal: 3 });
      write.run({
        ...second,
        call: allocateEntityId('cap'),
        item: allocateEntityId('it'),
        request: randomUUID(),
        turn: allocateEntityId('tu'),
      });
      const copied = new Database(db.serialize(), { readonly: true });
      try {
        assertSupportedNativeLedger(copied, 'workspace');
        expect(
          copied
            .prepare(
              'SELECT call_id, step_ordinal, invocation_input_hash FROM capability_calls WHERE turn_id = ? ORDER BY step_ordinal'
            )
            .all(first.turn)
        ).toEqual([
          { call_id: first.call, step_ordinal: 1, invocation_input_hash: hash },
          { call_id: second.call, step_ordinal: 3, invocation_input_hash: hash },
        ]);
      } finally {
        copied.close();
      }
      for (const change of [
        'step_ordinal = NULL',
        'invocation_input_hash = NULL',
        'step_ordinal = 0',
        'step_ordinal = 1.5',
        'step_ordinal = 9007199254740992',
        "invocation_input_hash = 'sha256:00'",
        'invocation_input_hash = upper(invocation_input_hash)',
        "family = 'tool'",
        "capability_id = 'other'",
        "operation = 'other'",
        'schema_version = 2',
        'item_id = NULL',
        'thread_id = NULL',
        'turn_id = NULL',
        'request_id = NULL',
      ]) {
        expect(
          () =>
            db.prepare(`UPDATE capability_calls SET ${change} WHERE call_id = ?`).run(first.call),
          change
        ).toThrow(/CHECK constraint failed: capability_calls_invocation_check/);
      }
    } finally {
      db.close();
    }
  });

  it('exports the original call identity without the private invocation position or input hash', async () => {
    const db = new Database(':memory:');
    try {
      applyNativeScopeMigrations(db, 'workspace');
      const workspaceId = allocateEntityId('ws');
      const callId = allocateEntityId('cap');
      const hash = `sha256:${'6f'.repeat(32)}`;
      db.prepare(
        `INSERT INTO capability_calls (workspace_id, thread_id, turn_id, item_id, request_id,
          call_id, family, capability_id, operation, status, redaction_class, started_at,
          step_ordinal, invocation_input_hash)
         VALUES (?, ?, ?, ?, ?, ?, 'workspace', 'administration.configuration.propose',
          'administration.configuration.propose', 'running', 'metadata', '2026-12-28T00:00:00.000Z', 7, ?)`
      ).run(
        workspaceId,
        allocateEntityId('th'),
        allocateEntityId('tu'),
        allocateEntityId('it'),
        randomUUID(),
        callId,
        hash
      );
      const copy = new WorkspaceCopy(workspaceId, workspace, new Set(), {
        get: <Row>(sql: string, ...params: unknown[]) =>
          db.prepare(sql).get(...params) as Row | undefined,
        all: <Row>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as Row[],
      });
      const files = new Map<string, unknown[]>();
      await exportWorkspaceRecords(gatewayCopy, copy, {
        workspace: { lifecycleState: 'active', ownerUserId: allocateEntityId('usr') },
        lines: async (path, rows) => {
          files.set(path, [...rows]);
        },
        json: async () => {},
        text: async () => {},
        file: async () => {},
        requires: () => {},
      });
      const calls = files.get('records/tables/capability_calls.jsonl');
      expect(calls).toEqual([expect.objectContaining({ call_id: callId })]);
      expect(calls?.[0]).not.toHaveProperty('step_ordinal');
      expect(calls?.[0]).not.toHaveProperty('invocation_input_hash');
      expect(JSON.stringify(calls)).not.toContain(hash);
      expect(
        db
          .prepare('SELECT call_id, step_ordinal, invocation_input_hash FROM capability_calls')
          .all()
      ).toEqual([{ call_id: callId, step_ordinal: 7, invocation_input_hash: hash }]);
    } finally {
      db.close();
    }
  });
});
