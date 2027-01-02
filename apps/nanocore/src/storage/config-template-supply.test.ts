import fs, {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  assertEarlierReleaseRootRefused,
  legacyMixedServerConfigPath,
} from '../config/boot-config.js';
import { ensureLayout, findConfigTemplateFile } from './fs-layout.js';

const roots: string[] = [];
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-first-config-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('does not publish the layout marker when initial server directory creation fails and never writes legacy templates', () => {
  const root = freshRoot();
  const serverDir = join(root, 'server');
  writeFileSync(serverDir, 'not a directory');
  expect(() => ensureLayout(root)).toThrow();
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  rmSync(serverDir);
  ensureLayout(root);
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(true);
  expect(existsSync(join(root, 'config', 'server.jsonc'))).toBe(false);
  expect(readdirSync(join(root, 'config', 'agents'))).toEqual([]);
  expect(readdirSync(join(root, 'config', 'providers'))).toEqual([]);
});

it('withholds the layout marker while initial marker sync fails and publishes it once sync recovers', () => {
  const root = freshRoot();
  const marker = join(root, 'server', 'layout.json');
  const sync = fs.fsyncSync;
  const fault = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (!existsSync(marker) && fs.fstatSync(fd).isFile()) {
      throw new Error('Layout marker sync failed');
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => ensureLayout(root)).toThrow('Layout marker sync failed');
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  ensureLayout(root);
  expect(existsSync(marker)).toBe(true);
});

it('preserves the layout marker across restarts with zero legacy files while keeping shipped SQLite default templates resolvable', () => {
  const root = freshRoot();
  ensureLayout(root);
  const markerPath = join(root, 'server', 'layout.json');
  const initialMarker = readFileSync(markerPath, 'utf8');
  const configDir = join(root, 'config');
  for (const retired of [
    'server.jsonc',
    'gateway.jsonc',
    'internal-role-profiles.jsonc',
    'model-catalog.jsonc',
    'model-presets.jsonc',
  ]) {
    expect(existsSync(join(configDir, retired))).toBe(false);
  }
  expect(readdirSync(join(configDir, 'agents'))).toEqual([]);
  expect(readdirSync(join(configDir, 'providers'))).toEqual([]);

  // Restart layout initialization keeps the exact deployment marker and still plants no legacy files.
  ensureLayout(root);
  expect(readFileSync(markerPath, 'utf8')).toBe(initialMarker);
  expect(existsSync(legacyMixedServerConfigPath(root))).toBe(false);

  // Shipped default template files remain resolvable for SQLite default seeding.
  for (const shipped of [
    'gateway.jsonc',
    'internal-role-profiles.jsonc',
    'model-catalog.jsonc',
    'agents/pi.agent.jsonc',
    'providers/openrouter-default.provider.jsonc',
  ]) {
    const templatePath = findConfigTemplateFile(shipped);
    expect(templatePath, `Expected shipped SQLite default template ${shipped}`).not.toBeNull();
    expect(readFileSync(templatePath!, 'utf8').length).toBeGreaterThan(0);
  }
});

it('refuses an earlier-release config/server.jsonc marker on an initialized root without mutating layout or marker bytes', () => {
  const root = freshRoot();
  ensureLayout(root);
  const markerPath = join(root, 'server', 'layout.json');
  const markerBefore = readFileSync(markerPath, 'utf8');
  const legacyPath = legacyMixedServerConfigPath(root);
  const legacyBytes = '{"schemaVersion":1,"mode":"local"}\n';
  writeFileSync(legacyPath, legacyBytes, 'utf8');

  let caught: unknown;
  try {
    assertEarlierReleaseRootRefused(root);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    status: 409,
    code: 'unconverted_root_requires_stopped_conversion',
  });
  expect((caught as Error).message).toMatch(/This Data Root comes from an earlier release/i);
  expect((caught as Error).message).toMatch(/Nothing was changed/i);
  expect(readFileSync(markerPath, 'utf8')).toBe(markerBefore);
  expect(readFileSync(legacyPath, 'utf8')).toBe(legacyBytes);
});
