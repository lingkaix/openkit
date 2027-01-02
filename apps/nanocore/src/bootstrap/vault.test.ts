// openkit-test-platform: posix
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { checkBootVaultBackend } from './vault.js';

describe('boot vault backend check', () => {
  it('unlocks the Vault from a valid owner-only key file', async () => {
    const { dataRoot, close } = await createLocalWorkspaceFixture();
    const keyRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-vault-key-root-'));
    const keyFilePath = join(keyRoot, 'vault.key');
    const masterKey = Buffer.alloc(32, 0x11);
    const vaultUnlockState = createVaultUnlockState({
      dataRoot,
    });
    writeFileSync(keyFilePath, masterKey, { mode: 0o600 });

    try {
      expect(await checkBootVaultBackend({ keyFilePath, vaultUnlockState })).toEqual({
        status: 'ok',
      });
      expect(vaultUnlockState.backend().health()).toMatchObject({
        state: 'available',
      });
    } finally {
      vaultUnlockState.lock();
      masterKey.fill(0);
      await close();
      rmSync(keyRoot, { force: true, recursive: true });
    }
  });

  it('keeps the Vault locked when the configured key file is missing', async () => {
    const { dataRoot, close } = await createLocalWorkspaceFixture();
    const keyRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-vault-key-root-'));
    const vaultUnlockState = createVaultUnlockState({
      dataRoot,
    });

    try {
      expect(
        await checkBootVaultBackend({
          keyFilePath: join(keyRoot, 'missing.key'),
          vaultUnlockState,
        })
      ).toMatchObject({
        status: 'degraded',
        reason: {
          code: 'vault.locked',
          blocks: ['vault.read', 'vault.use', 'secret.inject'],
        },
      });
      expect(vaultUnlockState.backend().health()).toMatchObject({
        state: 'locked',
      });
    } finally {
      await close();
      rmSync(keyRoot, { force: true, recursive: true });
    }
  });

  it('keeps an existing Vault locked when the key is wrong without leaking secrets', async () => {
    const { dataRoot, close } = await createLocalWorkspaceFixture();
    const keyRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-vault-key-root-'));
    const keyFilePath = join(keyRoot, 'wrong-vault.key');
    const correctKey = Buffer.alloc(32, 0x22);
    const wrongKey = Buffer.alloc(32, 0x33);
    const initializingState = createVaultUnlockState({ dataRoot });
    const vaultUnlockState = createVaultUnlockState({ dataRoot });

    try {
      await initializingState.unlock({ masterKey: correctKey });
      initializingState.lock();
      writeFileSync(keyFilePath, wrongKey, { mode: 0o600 });

      const outcome = await checkBootVaultBackend({ keyFilePath, vaultUnlockState });
      const serializedOutcome = JSON.stringify(outcome);

      expect(outcome).toMatchObject({
        status: 'degraded',
        reason: {
          code: 'vault.locked',
          blocks: ['vault.read', 'vault.use', 'secret.inject'],
        },
      });
      expect(vaultUnlockState.backend().health()).toMatchObject({
        state: 'locked',
      });
      expect(serializedOutcome).not.toContain(keyFilePath);
      expect(serializedOutcome).not.toContain(wrongKey.toString('base64'));
      expect(serializedOutcome).not.toContain(wrongKey.toString('hex'));
    } finally {
      initializingState.lock();
      vaultUnlockState.lock();
      correctKey.fill(0);
      wrongKey.fill(0);
      await close();
      rmSync(keyRoot, { force: true, recursive: true });
    }
  });

  it.each([
    ['direct path', false],
    ['parent-directory symlink', true],
  ] as const)(
    'keeps the backend locked when a %s resolves beneath the Data Root',
    async (_, useAlias) => {
      const { dataRoot, close } = await createLocalWorkspaceFixture();
      const aliasRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-vault-key-alias-'));
      const keyFilePath = join(dataRoot, 'vault.key');
      const aliasPath = join(aliasRoot, 'data-root');
      const configuredKeyFilePath = useAlias ? join(aliasPath, 'vault.key') : keyFilePath;
      const masterKey = Buffer.alloc(32, 0x44);
      const outsideKeyFilePath = join(aliasRoot, 'outside-vault.key');
      const outsideKey = Buffer.alloc(32, 0x77);
      const vaultUnlockState = createVaultUnlockState({
        dataRoot,
      });
      writeFileSync(keyFilePath, masterKey, { mode: 0o600 });
      writeFileSync(outsideKeyFilePath, outsideKey, { mode: 0o600 });
      if (useAlias) {
        symlinkSync(dataRoot, aliasPath, 'dir');
      }

      try {
        expect
          .soft(
            await checkBootVaultBackend({
              keyFilePath: configuredKeyFilePath,
              vaultUnlockState,
            })
          )
          .toMatchObject({
            status: 'degraded',
            reason: {
              code: 'vault.locked',
              blocks: ['vault.read', 'vault.use', 'secret.inject'],
            },
          });
        expect.soft(vaultUnlockState.backend().health()).toMatchObject({
          state: 'locked',
        });
        // Verify the refused unlock persisted no Core Vault key check: a different external key still initializes cleanly.
        expect(
          await checkBootVaultBackend({
            keyFilePath: outsideKeyFilePath,
            vaultUnlockState,
          })
        ).toEqual({ status: 'ok' });
        expect(vaultUnlockState.backend().health()).toMatchObject({ state: 'available' });
      } finally {
        vaultUnlockState.lock();
        masterKey.fill(0);
        outsideKey.fill(0);
        await close();
        rmSync(aliasRoot, { force: true, recursive: true });
      }
    }
  );
});
