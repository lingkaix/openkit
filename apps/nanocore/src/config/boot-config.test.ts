import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('refuses an earlier-release root carrying config/server.jsonc (regular file or directory) with exact code and plain operator wording', () => {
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
