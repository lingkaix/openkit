import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { findWorkspaceDamage } from './workspace-damage.js';

const place = { dataRoot: '', workspaceId: 'ws_damage', sourceGeneration: 1 };
let database = '';

beforeEach(() => {
  place.dataRoot = mkdtempSync(join(tmpdir(), 'openkit-damage-'));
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
