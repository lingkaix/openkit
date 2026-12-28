// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { bootConfigPath, legacyMixedServerConfigPath } from '../config/boot-config.js';
import { disposeCores, fixtureRoot, ok, startCore } from '../test-support/core-process.js';

afterAll(disposeCores);

describe('S2 full-boot mixed-root startup refusal (A-STO-43 / S2 §§4.6, 5.4)', () => {
  it('refuses a fileless local S2 root that acquires legacy config/server.jsonc alone during the config boot phase before parsing server.jsonc, creating templates, binding listeners, opening Vault, or consuming stale mode', async () => {
    const dataRoot = join(await fixtureRoot(), 'data');

    // 1. Boot a real fileless local Core process and persist an S2 SQLite config head.
    const first = await startCore({ dataRoot });
    let workspaceId: string;
    let committedRevisionId: string;
    try {
      const wsBody = ok(
        await first.call('workspace.create', {
          name: 'Full Boot Mixed WS',
        })
      );
      workspaceId = wsBody.id as string;

      const wsKey = {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      };
      const initialRead = ok(await first.call('config.read', { key: wsKey }));
      expect(typeof initialRead.currentRevisionId).toBe('string');

      const applyRequestId = randomUUID();
      const applied = ok(
        await first.call(
          'config.apply',
          {
            requestId: applyRequestId,
            key: wsKey,
            targetGeneration: 'gen_1',
            expectedRevisionId: initialRead.currentRevisionId,
            text: JSON.stringify({
              schemaVersion: 2,
              channels: 'off',
              agents: [],
              internalRoles: [],
              roots: [],
            }),
            remove: false,
            reason: 'Persist S2 workspace.settings head on fileless local root',
          },
          undefined,
          applyRequestId
        )
      );
      committedRevisionId = applied.revisionId as string;
    } finally {
      expect(await first.stop()).toBe(0);
    }

    // Confirm fileless local S2 root has neither boot.jsonc, server.jsonc, nor legacy templates.
    expect(existsSync(bootConfigPath(dataRoot))).toBe(false);
    expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'gateway.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'model-presets.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
    expect(
      existsSync(join(dataRoot, 'config', 'agents'))
        ? readdirSync(join(dataRoot, 'config', 'agents'))
        : []
    ).toEqual([]);

    // 2. Introduce legacy config/server.jsonc ALONE carrying stale server mode, an invalid Vault
    //    key path, and an unbindable privileged port. If full boot parsed server.jsonc or reached
    //    auth-secret / listener / Vault / template setup before refusing, a different error or
    //    side effect would occur.
    const strayLegacyPath = legacyMixedServerConfigPath(dataRoot);
    const strayLegacyBytes = `${JSON.stringify(
      {
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '127.0.0.1', port: 1 } },
        vault: { encryptedFile: { keyFilePath: join(dataRoot, 'nonexistent-legacy-vault.key') } },
      },
      null,
      2
    )}\n`;
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(strayLegacyPath, strayLegacyBytes);

    // 3. Full real Core boot MUST fail closed during the critical "config" phase with
    //    unconverted_mixed_root BEFORE any legacy template, auth secret, listener, Vault, or
    //    recovery step runs.
    let bootFailureMessage = '';
    try {
      await startCore({
        dataRoot,
        env: { OPENKIT_CORE_MODE: '' },
      });
      throw new Error('Expected full Core boot to refuse mixed fileless S2 root.');
    } catch (error) {
      bootFailureMessage = error instanceof Error ? error.message : String(error);
    }
    expect(bootFailureMessage).toContain('critical phase "config"');
    expect(bootFailureMessage).toContain('unconverted mixed config/server.jsonc');
    expect(bootFailureMessage).not.toContain('BETTER_AUTH_SECRET');
    expect(bootFailureMessage).not.toContain('nonexistent-legacy-vault.key');

    // Legacy template seeding did not run, and config/server.jsonc bytes are untouched.
    expect(existsSync(join(dataRoot, 'config', 'gateway.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'model-presets.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
    expect(
      existsSync(join(dataRoot, 'config', 'agents'))
        ? readdirSync(join(dataRoot, 'config', 'agents'))
        : []
    ).toEqual([]);
    expect(readFileSync(strayLegacyPath, 'utf8')).toBe(strayLegacyBytes);

    // 4. Removing ONLY the stray config/server.jsonc lets full Core boot recover cleanly with the
    //    exact persisted S2 head intact and no lingering instance lock.
    rmSync(strayLegacyPath);
    const recovered = await startCore({ dataRoot });
    try {
      const health = await recovered.request('/api/health', { method: 'GET' });
      expect(health.status).toBe(200);
      const readAfter = ok(
        await recovered.call('config.read', {
          key: {
            scopeKind: 'workspace',
            ownerId: workspaceId,
            kind: 'workspace.settings',
            instanceId: 'default',
          },
        })
      );
      expect(readAfter.currentRevisionId).toBe(committedRevisionId);
      expect(readAfter.document?.channels).toBe('off');
    } finally {
      expect(await recovered.stop()).toBe(0);
    }
  });
});
