import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeBootConfig } from '../test-support/core-process.js';
import { bootConfigPath, compareBootLaunchView, loadBootConfig } from './boot-config.js';

const tempDirs: string[] = [];
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 's2-boot-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S2 Boot contract (loadBootConfig)', () => {
  it('boots a fresh local Data Root without creating config/boot.jsonc', () => {
    const root = makeRoot();
    const resolved = loadBootConfig({ dataRoot: root, env: {} });
    expect(resolved.launchView.mode).toBe('local');
    expect(resolved.launchView.bindHost).toBe('127.0.0.1');
    expect(resolved.launchView.bindPort).toBe(4000);
    expect(resolved.launchView.bootFilePresent).toBe(false);
    expect(existsSync(bootConfigPath(root))).toBe(false);
  });

  it('refuses an unconverted mixed config/server.jsonc root instead of treating it as fresh local', () => {
    const fileRoot = makeRoot();
    mkdirSync(join(fileRoot, 'config'), { recursive: true });
    writeFileSync(join(fileRoot, 'config', 'server.jsonc'), '{"schemaVersion":1,"mode":"local"}\n');
    let fileErr: unknown;
    try {
      loadBootConfig({ dataRoot: fileRoot, env: {} });
    } catch (error) {
      fileErr = error;
    }
    expect(fileErr).toMatchObject({
      code: 'unconverted_root_requires_stopped_conversion',
    });
    expect((fileErr as Error).message).toMatch(/This Data Root comes from an earlier release/i);
    expect((fileErr as Error).message).toMatch(/fresh install only/i);
    expect((fileErr as Error).message).toMatch(/Nothing was changed/i);
    expect((fileErr as Error).message).toMatch(/whole-Server backup made by this release/i);

    const dirRoot = makeRoot();
    mkdirSync(join(dirRoot, 'config', 'server.jsonc'), { recursive: true });
    let dirErr: unknown;
    try {
      loadBootConfig({ dataRoot: dirRoot, env: {} });
    } catch (error) {
      dirErr = error;
    }
    expect(dirErr).toMatchObject({
      code: 'unconverted_root_requires_stopped_conversion',
    });
    expect((dirErr as Error).message).toMatch(
      /cannot be admitted because config\/server\.jsonc is unreadable or is not a regular file/i
    );
    expect((dirErr as Error).message).toMatch(/Nothing was changed/i);
  });

  it('refuses an established server root missing explicit mode rather than inferring local', () => {
    const root = makeRoot();
    mkdirSync(join(root, 'server'), { recursive: true });
    writeFileSync(
      join(root, 'server', 'layout.json'),
      JSON.stringify({ layoutVersion: 1, deploymentId: 'dep_0195f000-0000-7000-8000-000000000001' })
    );
    expect(() => loadBootConfig({ dataRoot: root, env: {} })).toThrow(/missing boot mode/i);
  });

  it('validates read-only server boot.jsonc, rejects duplicate keys, port conflicts, TLS half-pairs, and deployment mismatch', () => {
    const root = makeRoot();
    mkdirSync(join(root, 'config'), { recursive: true });
    mkdirSync(join(root, 'server'), { recursive: true });
    writeFileSync(
      join(root, 'server', 'layout.json'),
      JSON.stringify({ layoutVersion: 1, deploymentId: 'dep_0195f000-0000-7000-8000-000000000002' })
    );
    writeFileSync(
      bootConfigPath(root),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '0.0.0.0', port: 4100 } },
        nanohost: {
          bind: { host: '127.0.0.1', port: 4443 },
          rendezvousUrl: 'https://core.example.com',
          identityId: 'nh-1',
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000002',
          credentialRef: 'nh_cred_1',
          credentialSlots: {
            A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
            B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
          },
        },
      })
    );

    // Missing BETTER_AUTH_SECRET refused in server mode.
    expect(() => loadBootConfig({ dataRoot: root, env: {} })).toThrow(/BETTER_AUTH_SECRET/i);

    // Half TLS pair refused.
    expect(() =>
      loadBootConfig({
        dataRoot: root,
        env: { BETTER_AUTH_SECRET: 's'.repeat(32), OPENKIT_TLS_CERT_FILE: '/etc/tls/cert.pem' },
      })
    ).toThrow(/OPENKIT_TLS_CERT_FILE/i);

    // Port conflict between App bind and NanoHost bind refused.
    expect(() =>
      loadBootConfig({
        dataRoot: root,
        env: { BETTER_AUTH_SECRET: 's'.repeat(32), PORT: '4443' },
      })
    ).toThrow(/must be distinct/i);

    // Valid server boot succeeds and captures non-secret launch view.
    const ok = loadBootConfig({
      dataRoot: root,
      env: { BETTER_AUTH_SECRET: 's'.repeat(32) },
    });
    expect(ok.launchView.mode).toBe('server');
    expect(ok.launchView.bindPort).toBe(4100);
    expect(
      compareBootLaunchView(root, ok.launchView, { BETTER_AUTH_SECRET: 's'.repeat(32) })
        .restartRequired
    ).toBe(false);

    // Deployment ID mismatch between boot.jsonc and server/layout.json refused.
    writeFileSync(
      bootConfigPath(root),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '0.0.0.0', port: 4100 } },
        nanohost: {
          bind: { host: '127.0.0.1', port: 4443 },
          rendezvousUrl: 'https://core.example.com',
          identityId: 'nh-1',
          deploymentId: 'dep_0195f000-0000-7000-8000-000000009999',
          credentialRef: 'nh_cred_1',
          credentialSlots: {
            A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
            B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
          },
        },
      })
    );
    expect(() =>
      loadBootConfig({
        dataRoot: root,
        env: { BETTER_AUTH_SECRET: 's'.repeat(32) },
      })
    ).toThrow(/does not match server\/layout\.json/i);

    // External operator edit to boot.jsonc surfaces restart-required drift without rebinding.
    writeFileSync(
      bootConfigPath(root),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '0.0.0.0', port: 4200 } },
      })
    );
    const drift = compareBootLaunchView(root, ok.launchView, {
      BETTER_AUTH_SECRET: 's'.repeat(32),
    });
    expect(drift.restartRequired).toBe(true);
    expect(drift.changedFields).toContain('server.bind.port');

    // Duplicate JSONC keys refused.
    writeFileSync(bootConfigPath(root), '{"schemaVersion":1,"mode":"local","mode":"server"}');
    expect(() => loadBootConfig({ dataRoot: root, env: {} })).toThrow(/Duplicate JSONC key/i);
  });

  it('accepts additional Host identities in Boot and refuses a malformed value', async () => {
    const root = makeRoot();
    const nanohost = {
      bind: { host: '127.0.0.1', port: 4443 },
      rendezvousUrl: 'https://core.example.com',
      identityId: 'nh-1',
      credentialRef: 'nh_cred_1',
      credentialSlots: {
        A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
        B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
      },
    };
    await mergeBootConfig(root, {
      mode: 'server',
      server: { bind: { host: '0.0.0.0', port: 4100 } },
      nanohost: { ...nanohost, additionalIdentityIds: ['stand-in-host'] },
    });
    const accepted = loadBootConfig({
      dataRoot: root,
      env: { BETTER_AUTH_SECRET: 's'.repeat(32) },
    });
    expect(accepted.launchView.nanohost?.additionalIdentityIds).toEqual(['stand-in-host']);

    writeFileSync(
      bootConfigPath(root),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '0.0.0.0', port: 4100 } },
        nanohost: { ...nanohost, additionalIdentityIds: [' nh-2'] },
      })
    ); // write-time-exception: inject padded additionalIdentityIds that Boot schema refuses
    expect(() =>
      loadBootConfig({ dataRoot: root, env: { BETTER_AUTH_SECRET: 's'.repeat(32) } })
    ).toThrow(/additionalIdentityIds/);
  });

  it('reports NanoHost transport drift when additional Host identities change and none when they do not', async () => {
    const root = makeRoot();
    const nanohost = {
      bind: { host: '127.0.0.1', port: 4443 },
      rendezvousUrl: 'https://core.example.com',
      identityId: 'nh-1',
      additionalIdentityIds: ['stand-in-host', 'spare-host'],
      credentialRef: 'nh_cred_1',
      credentialSlots: {
        A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
        B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
      },
    };
    await mergeBootConfig(root, {
      mode: 'server',
      server: { bind: { host: '0.0.0.0', port: 4100 } },
      nanohost,
    });
    const launched = loadBootConfig({
      dataRoot: root,
      env: { BETTER_AUTH_SECRET: 's'.repeat(32) },
    });
    await mergeBootConfig(root, {
      nanohost: { ...nanohost, additionalIdentityIds: ['spare-host', 'stand-in-host'] },
    });
    const reordered = compareBootLaunchView(root, launched.launchView, {
      BETTER_AUTH_SECRET: 's'.repeat(32),
    });
    expect(reordered.unreadableOnDisk).toBe(false);
    expect(reordered.restartRequired).toBe(false);
    expect(reordered.changedFields).toEqual([]);

    await mergeBootConfig(root, {
      nanohost: { ...nanohost, additionalIdentityIds: ['stand-in-host'] },
    });
    const drift = compareBootLaunchView(root, launched.launchView, {
      BETTER_AUTH_SECRET: 's'.repeat(32),
    });
    expect(drift.unreadableOnDisk).toBe(false);
    expect(drift.restartRequired).toBe(true);
    expect(drift.changedFields).toContain('nanohost.transport');
  });

  it('enforces local loopback bind restriction even when overridden via OPENKIT_BIND_HOST', () => {
    const root = makeRoot();
    expect(() =>
      loadBootConfig({
        dataRoot: root,
        env: { OPENKIT_CORE_MODE: 'local', OPENKIT_BIND_HOST: '0.0.0.0' },
      })
    ).toThrow(/loopback/i);
  });
});
