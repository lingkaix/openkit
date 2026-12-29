import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureLayout } from './fs-layout.js';

const roots: string[] = [];
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-first-config-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('does not publish the layout marker when initial configuration fails', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  mkdirSync(join(root, 'config'));
  writeFileSync(agents, 'not a directory');
  expect(() => ensureLayout(root)).toThrow();
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  rmSync(agents);
  ensureLayout(root);
  expect(existsSync(join(agents, 'pi.agent.jsonc'))).toBe(true);
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(true);
});

it('withholds the marker while an Agent directory sync fails even after the files are visible', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  const last = join(agents, 'pi.agent.jsonc');
  const marker = join(root, 'server', 'layout.json');
  const sync = fs.fsyncSync;
  const fault = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (existsSync(last) && fs.fstatSync(fd).ino === fs.statSync(agents).ino)
      throw new Error('Agent directory sync failed');
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => ensureLayout(root)).toThrow('Agent directory sync failed');
      expect(existsSync(last)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  ensureLayout(root);
  expect(existsSync(marker)).toBe(true);
});
