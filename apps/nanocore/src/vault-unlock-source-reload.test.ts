// openkit-test-platform: posix
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { initializeTestCore } from './test-support/store.js';
import { createVaultUnlockState } from './vault/vault-unlock-state.js';

it('configuration identity publishes only a protected unlock source for the same Vault without changing current lock state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-unlock-source-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  initializeTestCore(dataRoot);
  const state = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server', 'vault'),
  });
  const original = join(root, 'first');
  const next = join(root, 'second');
  const key = Buffer.alloc(32, 28);
  const write = (path: string) =>
    writeFileSync(
      join(dataRoot, 'config', 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, vault: { encryptedFile: { keyFilePath: path } } })
    );
  try {
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(original, key, { mode: 0o600 });
    writeFileSync(next, Buffer.alloc(32, 99), { mode: 0o600 });
    const backend = state.unlock({ masterKey: key });
    write(original);
    const manager = createRuntimeConfigManager({
      dataRoot,
      verifyVaultKeyFile: (path) => state.verifyKeyFile(dataRoot, path),
    });
    const before = manager.current();
    writeFileSync(join(dataRoot, 'config', 'server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
    const removed = await manager.reload({ mode: 'safe' });
    expect(removed.status).toBe('failed');
    expect(manager.current()).toBe(before);
    expect(state.backend()).toBe(backend);
    write(next);
    const invalid = await manager.reload({ mode: 'safe' });
    expect(invalid.status).toBe('failed');
    expect(JSON.stringify(invalid)).not.toContain(next);
    expect(manager.current()).toBe(before);
    expect(state.backend()).toBe(backend);
    writeFileSync(next, key);
    const preview = await manager.reload({ mode: 'strict', dryRun: true });
    expect(preview.plan.applied).toContainEqual(
      expect.objectContaining({ path: 'vault.encryptedFile.keyFilePath' })
    );
    expect(manager.current()).toBe(before);
    expect((await manager.reload({ mode: 'strict' })).status).toBe('applied');
    expect(manager.current().openKitConfig.vault?.encryptedFile?.keyFilePath).toBe(next);
    expect(state.backend()).toBe(backend);
    state.lock();
    write(original);
    expect((await manager.reload({ mode: 'safe' })).status).toBe('applied');
    expect(state.backend().health().state).toBe('locked');
  } finally {
    key.fill(0);
    state.lock();
    rmSync(root, { recursive: true, force: true });
  }
});
