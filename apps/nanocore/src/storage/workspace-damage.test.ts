import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { KEPT_AS_FOUND_FILE, workspaceBackupDir } from './workspace-backup-bundle.js';
import {
  findWorkspaceDamage,
  keepWorkspaceAsFound,
  verifyKeptWorkspace,
} from './workspace-damage.js';

const place = {
  dataRoot: '',
  workspaceId: 'ws_01a29bf6-0000-7000-8000-000000000004',
  sourceGeneration: 1,
};
let database = '';

beforeEach(() => {
  place.dataRoot = mkdtempSync(join(tmpdir(), 'openkit-damage-'));
  ensureLayout(place.dataRoot);
  database = workspaceGenerationPath(
    workspaceLiveDir(place.dataRoot, place.workspaceId),
    place.workspaceId,
    place.sourceGeneration
  );
  mkdirSync(dirname(database), { recursive: true });
});
afterEach(() => rmSync(place.dataRoot, { recursive: true, force: true }));

it('calls a database damaged when its bytes are not a database', async () => {
  writeFileSync(database, 'not a database, and longer than the header of one '.repeat(4));
  expect(await findWorkspaceDamage(place)).toMatchObject({
    failedChecks: ['database'],
    peopleReadable: false,
  });
});

it('says nothing about a database that it could not read', async () => {
  const holder = new Database(database);
  try {
    holder.exec('CREATE TABLE kept (id TEXT); BEGIN EXCLUSIVE;');
    await expect(findWorkspaceDamage(place)).rejects.toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('could not finish the check'),
    });
  } finally {
    holder.close();
  }
}, 20_000);

it.each([
  ['another byte', (archive: string) => appendFileSync(archive, 'x')],
  ['no archive', (archive: string) => rmSync(archive)],
  ['another file', (archive: string) => writeFileSync(join(dirname(archive), 'more'), 'x')],
])('does not accept a kept damaged state with %s', async (_what, change) => {
  // A-STO-37, A-FLT-64
  writeFileSync(database, 'not a database, and longer than the header of one '.repeat(4));
  const damage = await findWorkspaceDamage(place);
  const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
  const { manifestDigest } = await keepWorkspaceAsFound({
    ...place,
    ...damage!,
    backupId,
    capturedRevision: 1,
    purpose: 'preservation',
    request: {
      command: 'workspace.backup-restore',
      requestId: '01a29bf6-0000-4000-8000-000000000002',
      actorId: 'user_01a29bf6-0000-7000-8000-000000000003',
      inputHash: 'a'.repeat(64),
    },
    createdAt: '2026-12-23T00:00:00.000Z',
  });
  const kept = { backupId, manifestDigest, sourceGeneration: place.sourceGeneration };
  await expect(verifyKeptWorkspace({ ...place, kept })).resolves.toBeUndefined();
  const bundle = workspaceBackupDir(place.dataRoot, place.workspaceId, backupId);
  chmodSync(bundle, 0o700);
  change(join(bundle, KEPT_AS_FOUND_FILE));
  await expect(verifyKeptWorkspace({ ...place, kept })).rejects.toMatchObject({
    code: 'recovery_required',
  });
});
