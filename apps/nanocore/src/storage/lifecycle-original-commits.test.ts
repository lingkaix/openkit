import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { seedReceipt } from '../test-support/receipt-setup.js';
import { openWorkspaceDb } from './db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { applyScopedMigrations } from './migrate.js';

it('installs the P03 ledger before first use and replays its original key without runtime DDL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-ledger-'));
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  let db = openWorkspaceDb(root, workspaceId);
  onTestFinished(() => {
    if (db.sqlite.open) db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  expect(() => readDurableOriginalCommitByKey(db.sqlite, 'unknown')).toThrow(/no such table/);
  expect(() => readDurableOriginalCommitByRequestId(db.sqlite, 'unknown')).toThrow(/no such table/);
  applyScopedMigrations(db);
  expect(db.sqlite.pragma('index_list(lifecycle_original_commits)')).toContainEqual(
    expect.objectContaining({ name: 'lifecycle_original_commits_request_idx' })
  );
  const input = {
    ownerModule: 'History',
    objectName: 'Turn',
    edgeId: 'T1',
    originalKey: 'turn-admit:original:1',
    requestId: 'original',
    intent: { turnRevision: 1 },
    committedState: 'Running',
    committedAt: '2026-01-01T00:00:00.000Z',
  } as const;
  const schema = db.sqlite.pragma('schema_version', { simple: true });
  const write = () => seedReceipt(db.sqlite.name, { kind: 'original', input });
  await write();
  const first = readDurableOriginalCommitByKey(db.sqlite, input.originalKey);
  expect(first?.committedState).toBe('Running');
  db.sqlite.close();
  db = openWorkspaceDb(root, workspaceId);
  await write();
  expect(readDurableOriginalCommitByRequestId(db.sqlite, input.requestId)).toEqual(first);
  expect(db.sqlite.pragma('schema_version', { simple: true })).toBe(schema);
});
