// openkit-test-platform: posix

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotRetainedFileBytes, snapshotRetainedTree } from './retained-tree.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'retained-tree-oracle-'));
  roots.push(root);
  mkdirSync(join(root, 'db'));
  writeFileSync(join(root, 'db', 'workspace.sqlite'), Buffer.from([0, 1, 2, 3, 4]));
  return { root, database: join(root, 'db', 'workspace.sqlite') };
}

describe('retained tree oracle', () => {
  it('accepts an unchanged tree while exposing only bounded digest entries', () => {
    const { root } = fixture();
    const snapshot = snapshotRetainedTree(root);
    expect(snapshot.compare(root)).toBeNull();
    const database = snapshot.entries.find((entry) => entry.path === 'db/workspace.sqlite');
    expect(database).toMatchObject({ kind: 'file', size: 5 });
    expect(database).not.toHaveProperty('bytes');
    expect(database?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(snapshot.entries).length).toBeLessThan(1_000);
  });

  it('reports digest, size and first differing byte offset without rendering the bytes', () => {
    const { root, database } = fixture();
    const snapshot = snapshotRetainedTree(root);
    writeFileSync(database, Buffer.from([0, 1, 2, 99, 4]));
    const mismatch = snapshot.compare(root);
    expect(mismatch).toContain('db/workspace.sqlite');
    expect(mismatch).toContain('size=5');
    expect(mismatch).toMatch(/expected [^;]*sha256=[a-f0-9]{64}/u);
    expect(mismatch).toMatch(/actual [^;]*sha256=[a-f0-9]{64}/u);
    expect(mismatch).toContain('first differing offset=3');
    expect(mismatch).toContain('expectedByte=0x03');
    expect(mismatch).toContain('actualByte=0x63');
    expect(mismatch!.length).toBeLessThan(400);
  });

  it('reports the end of a common prefix as the first differing offset', () => {
    const { root, database } = fixture();
    const snapshot = snapshotRetainedTree(root);
    writeFileSync(database, Buffer.from([0, 1, 2, 3, 4, 5]));
    expect(snapshot.compare(root)).toContain('first differing offset=5');
  });

  it('detects additions and removals', () => {
    const { root, database } = fixture();
    const snapshot = snapshotRetainedFileBytes(root);
    rmSync(database);
    expect(snapshot.compare(root)).toContain('missing file');
    writeFileSync(database, Buffer.from([0, 1, 2, 3, 4]));
    writeFileSync(join(root, 'added'), 'x');
    expect(snapshot.compare(root)).toContain('added file');
  });

  it('keeps full-tree metadata and symlink identity inside its original oracle', () => {
    const { root, database } = fixture();
    const link = join(root, 'database-link');
    symlinkSync(database, link);
    const snapshot = snapshotRetainedTree(root);
    expect(snapshot.compare(root)).toBeNull();
    const originalMode = statSync(database).mode & 0o777;
    chmodSync(database, originalMode === 0o600 ? 0o644 : 0o600);
    expect(snapshot.compare(root)).toContain('mode expected=');
    chmodSync(database, originalMode);
    rmSync(link);
    symlinkSync('db/workspace.sqlite', link);
    expect(snapshot.compare(root)).not.toBeNull();
  });

  it('keeps file-byte snapshots independent of directory metadata', () => {
    const { root } = fixture();
    const snapshot = snapshotRetainedFileBytes(root);
    const directory = join(root, 'db');
    const originalMode = statSync(directory).mode & 0o777;
    chmodSync(directory, originalMode === 0o700 ? 0o755 : 0o700);
    expect(snapshot.compare(root)).toBeNull();
  });
});
