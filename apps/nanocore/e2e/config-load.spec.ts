import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type NanoCoreHarness,
  readStandingConfig,
  removeDataRoot,
  seedLocalSmartSupply,
  serverConfigKey,
  startNanoCoreHarness,
  writeBootConfig,
} from './_lib/harness.js';

let harness: NanoCoreHarness | null = null;
const vaultKeyFilePath = join(tmpdir(), `openkit-vault-config-e2e-${process.pid}.key`);

afterEach(async () => {
  const current = harness;
  harness = null;

  if (current) {
    await current.stop();
    await removeDataRoot(current.dataRoot);
  }
  rmSync(vaultKeyFilePath, { force: true });
});

describe('nanocore e2e config loading', () => {
  it('loads published provider and Agent configuration through diagnostics after restart', async () => {
    harness = await startNanoCoreHarness();

    // Seeds provider_e2e and routes the configured default logical model (`core`) to it.
    await seedLocalSmartSupply(harness);
    const shipped = await readStandingConfig(harness, serverConfigKey('agent', 'agent_codex_host'));
    if (!shipped.document) throw new Error('Expected the shipped Codex Agent configuration.');
    await applyStandingConfig(
      harness,
      serverConfigKey('agent', 'agent_e2e'),
      {
        ...shipped.document,
        schemaVersion: 2,
        id: 'agent_e2e',
        displayName: 'E2E Agent',
      },
      await readStandingConfig(harness, serverConfigKey('agent', 'agent_e2e')),
      'Publish the e2e Agent.'
    );

    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot: harness.dataRoot });

    const setupResponse = await fetch(`${harness.baseUrl}/api/app/operations/diagnostics.setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(setupResponse.status).toBe(200);
    const diagnostics = (await setupResponse.json()) as {
      providers: Array<{ id: string }>;
      agents: Array<{ id: string; readiness: { status: string } }>;
    };

    expect(diagnostics.providers).toContainEqual(expect.objectContaining({ id: 'provider_e2e' }));
    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_e2e',
        readiness: expect.objectContaining({ status: 'ready' }),
      })
    );
  });

  it('unlocks the vault with the configured key and locks it after a wrong-key restart', async () => {
    harness = await startNanoCoreHarness();
    const dataRoot = harness.dataRoot;

    await harness.stop();
    writeFileSync(vaultKeyFilePath, Buffer.alloc(32, 7), { mode: 0o600 });
    await writeBootConfig(dataRoot, {
      schemaVersion: 1,
      vault: {
        encryptedFile: { keyFilePath: vaultKeyFilePath },
      },
    });

    harness = await startNanoCoreHarness({ dataRoot });
    const available = await fetch(`${harness.baseUrl}/api/app/operations/vault.status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(available.status).toBe(200);
    await expect(available.json()).resolves.toMatchObject({
      state: 'available',
    });

    await harness.stop();
    writeFileSync(vaultKeyFilePath, Buffer.alloc(32, 8));
    harness = await startNanoCoreHarness({ dataRoot });
    const locked = await fetch(`${harness.baseUrl}/api/app/operations/vault.status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(locked.status).toBe(200);
    await expect(locked.json()).resolves.toMatchObject({
      state: 'locked',
    });
  });
});
