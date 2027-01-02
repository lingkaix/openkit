import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BootV1Schema, ServerRuntimeConfigV1Schema } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { loadStartupBootAndConfig } from './runtime-config.js';

describe('Server settings', () => {
  it('starts without a default Agent before standing settings are hydrated', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-config-'));
    try {
      const { initialSnapshot } = loadStartupBootAndConfig({ dataRoot, env: {} });
      expect(initialSnapshot.openKitConfig.defaults?.defaultAgentId).toBeUndefined();
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('treats a config without defaults as having no default Agent', () => {
    const config = ServerRuntimeConfigV1Schema.parse({ schemaVersion: 1 });
    expect(config).toEqual({ schemaVersion: 1 });
    expect(config.defaults?.defaultAgentId).toBeUndefined();
  });

  it('loads defaults.defaultAgentId when it is a valid string', () => {
    const config = ServerRuntimeConfigV1Schema.parse({
      schemaVersion: 1,
      defaults: { defaultAgentId: 'agent_codex' },
    });
    expect(config.defaults?.defaultAgentId).toBe('agent_codex');
  });

  it('rejects non-string defaults.defaultAgentId values', () => {
    expect(() =>
      ServerRuntimeConfigV1Schema.parse({ schemaVersion: 1, defaults: { defaultAgentId: 7 } })
    ).toThrow(/defaultAgentId/);
  });

  it('keeps deployment mode in Boot and the default Agent in runtime settings', () => {
    const boot = { schemaVersion: 1, mode: 'server' };
    const settings = { schemaVersion: 1, defaults: { defaultAgentId: 'agent_codex' } };
    expect(BootV1Schema.parse(boot).mode).toBe('server');
    expect(ServerRuntimeConfigV1Schema.parse(settings)).toEqual(settings);
    expect(BootV1Schema.safeParse(settings).success).toBe(false);
    expect(ServerRuntimeConfigV1Schema.safeParse(boot).success).toBe(false);
  });

  it('keeps listener bind separate from the public URL, CORS and signup', () => {
    const boot = {
      schemaVersion: 1,
      mode: 'server',
      server: { bind: { host: '127.0.0.1', port: 3000 } },
    };
    const settings = {
      schemaVersion: 1,
      server: {
        publicBaseUrl: 'https://openkit.example.com',
        cors: { origins: ['https://console.openkit.example.com'] },
      },
      auth: { signup: { enabled: false } },
      defaults: { defaultAgentId: 'agent_codex' },
    };
    expect(BootV1Schema.parse(boot)).toEqual(boot);
    expect(ServerRuntimeConfigV1Schema.parse(settings)).toEqual(settings);
    expect(
      BootV1Schema.safeParse({
        ...boot,
        server: { ...boot.server, publicBaseUrl: 'https://openkit.example.com' },
      }).success
    ).toBe(false);
    expect(
      BootV1Schema.safeParse({
        ...boot,
        server: { ...boot.server, cors: { origins: ['https://console.openkit.example.com'] } },
      }).success
    ).toBe(false);
    expect(
      BootV1Schema.safeParse({
        ...boot,
        auth: { signup: { enabled: false } },
      }).success
    ).toBe(false);
    expect(
      ServerRuntimeConfigV1Schema.safeParse({
        ...settings,
        server: { ...settings.server, bind: { host: '127.0.0.1', port: 3000 } },
      }).success
    ).toBe(false);
  });

  it('refuses a misplaced Provider without exposing its raw API key', () => {
    const result = ServerRuntimeConfigV1Schema.safeParse({
      schemaVersion: 1,
      providers: [{ apiKey: 'sk-FAKE_43d0' }],
    });
    expect(result.error?.message).toContain('providers');
    expect(JSON.stringify(result.error)).not.toContain('sk-FAKE_43d0');
  });
  it.each(['extraBody', 'extraHeaders'])('refuses the unowned Provider field %s', (field) => {
    expect(() =>
      ServerRuntimeConfigV1Schema.parse({ schemaVersion: 1, [field]: { example: true } })
    ).toThrow(field);
  });
  it('rejects invalid deployment modes', () => {
    expect(() => BootV1Schema.parse({ schemaVersion: 1, mode: 'desktop' })).toThrow(/mode/);
  });
});
