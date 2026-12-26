import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { walkWorkspaceSourceForBackupSync } from '../workspace/workspace-backup-files.js';
import { prepareDatabases } from './boot-preparation.js';
import { listWorkspaceDirectories } from './db.js';
import { workspaceGenerationPath } from './fs-layout.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('keeps a private source copy out of workspace discovery and out of a workspace backup', () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-source-copy-'));
  roots.push(dataRoot);
  const workspaceId = 'ws_kept';
  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  const database = workspaceGenerationPath(workspaceRoot, workspaceId, 1);
  mkdirSync(dirname(database), { recursive: true });
  writeFileSync(database, 'selected');
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'in the workspace');
  const copy = join(dataRoot, 'workspaces', '.staging', 'artifact-upload-copy', 'input.pdf');
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, 'private source');

  expect(listWorkspaceDirectories(dataRoot)).toEqual([workspaceId]);
  const walked = walkWorkspaceSourceForBackupSync({
    dataRoot,
    workspaceId,
    sourceGeneration: 1,
  });
  const paths = [
    walked.selectedWorkspaceDbPath,
    ...walked.regularFiles.map((file) => file.sourcePath),
    ...walked.directories.map((directory) => join(workspaceRoot, directory.path)),
  ];
  expect(paths.some((path) => path.includes(`${join('workspaces', '.staging')}`))).toBe(false);
  expect(walked.regularFiles.map((file) => file.relPath)).toEqual(['notes.txt']);
  expect(readFileSync(copy, 'utf8')).toBe('private source');
});

it('removes a crash leftover under workspaces/.staging at the next start and nothing else', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'openkit-source-start-'));
  roots.push(parent);
  const dataRoot = join(parent, 'data');
  const staging = join(dataRoot, 'workspaces', '.staging');
  const leftover = join(staging, 'artifact-upload-crash', 'page.pdf');
  const version = join(staging, 'artifact-version-old', 'page.pdf');
  const host = join(staging, 'nanohost-export-kept', 'page.pdf');
  const unrelated = join(staging, 'vision-view-2020-photos', 'keep.txt');
  const neighbor = join(dataRoot, 'workspaces', 'ws_neighbor', 'keep.txt');
  const outside = join(parent, 'vision-view-2020-photos', 'keep.txt');
  for (const path of [leftover, version, host, unrelated, neighbor, outside]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'stays unless it is a leftover');
  }

  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });

  expect(existsSync(leftover)).toBe(false);
  expect(existsSync(dirname(leftover))).toBe(false);
  expect(existsSync(version)).toBe(false);
  expect(existsSync(dirname(version))).toBe(false);
  expect(readFileSync(host, 'utf8')).toBe('stays unless it is a leftover');
  expect(readFileSync(unrelated, 'utf8')).toBe('stays unless it is a leftover');
  expect(readFileSync(neighbor, 'utf8')).toBe('stays unless it is a leftover');
  expect(readFileSync(outside, 'utf8')).toBe('stays unless it is a leftover');
  expect(listWorkspaceDirectories(dataRoot)).toEqual(['ws_neighbor']);
});
