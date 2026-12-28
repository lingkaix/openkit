// openkit-test-platform: posix
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { storedChannels } from './workspace-settings-file.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openkit-workspace-settings-'));
  mkdirSync(join(root, 'config'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (workspace: object) =>
  writeFileSync(
    join(root, 'config', 'workspace.jsonc'),
    JSON.stringify({ schemaVersion: 1, workspace })
  );

// A-STO-124. Settings that cannot be read are not a permission.
it('reads a choice about Channels only from a settings directory at its own place', () => {
  expect(storedChannels(root)).toBe('unreadable');
  write({ name: 'Work' });
  expect(storedChannels(root)).toBe('on');

  renameSync(join(root, 'config'), join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(root, 'config'));
  expect(storedChannels(root)).toBe('unreadable');
});

it('reads a refusal also when another setting beside it is wrong', () => {
  write({ name: 7, channels: 'off' });
  expect(storedChannels(root)).toBe('off');
  write({ name: 7 });
  expect(storedChannels(root)).toBe('unreadable');
});
