import { describe, expect, it } from 'vitest';
import { BootV1Schema } from './boot.js';

describe('BootV1Schema', () => {
  it('accepts a minimal local boot document without optional sections', () => {
    const parsed = BootV1Schema.parse({ schemaVersion: 1, mode: 'local' });
    expect(parsed.mode).toBe('local');
  });

  it('accepts a full server boot document with distinct ports and NanoHost slots', () => {
    const parsed = BootV1Schema.parse({
      schemaVersion: 1,
      extensions: { schemaVersion: 1 },
      mode: 'server',
      server: { bind: { host: '0.0.0.0', port: 4000 } },
      vault: { encryptedFile: { keyFilePath: '/etc/openkit/vault.key' } },
      nanohost: {
        bind: { host: '127.0.0.1', port: 4443 },
        rendezvousUrl: 'https://core.example.com',
        identityId: 'host-primary',
        credentialRef: 'nh_cred_1',
        credentialSlots: {
          A: { secretPath: '/etc/openkit/slot-a.sec', companionPath: '/etc/openkit/slot-a.env' },
          B: { secretPath: '/etc/openkit/slot-b.sec', companionPath: '/etc/openkit/slot-b.env' },
        },
      },
    });
    expect(parsed.nanohost?.bind.port).toBe(4443);
  });

  it('rejects runtime-only fields, Policy, capacities, raw secrets, and unknown extension keys', () => {
    expect(() =>
      BootV1Schema.parse({ schemaVersion: 1, auth: { signup: { enabled: true } } })
    ).toThrow();
    expect(() =>
      BootV1Schema.parse({
        schemaVersion: 1,
        server: { bind: { port: 4000 }, publicBaseUrl: 'https://example.com' },
      })
    ).toThrow();
    expect(() =>
      BootV1Schema.parse({
        schemaVersion: 1,
        nanohost: {
          bind: { host: '127.0.0.1', port: 4443 },
          rendezvousUrl: 'https://core.example.com',
          identityId: 'host-primary',
          credentialRef: 'nh_cred_1',
          maxSandboxes: 4,
          credentialSlots: {
            A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
            B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
          },
        },
      })
    ).toThrow();
    expect(() =>
      BootV1Schema.parse({
        schemaVersion: 1,
        extensions: { schemaVersion: 1, extra: true },
      })
    ).toThrow();
    expect(() =>
      BootV1Schema.parse({
        schemaVersion: 1,
        server: { bind: { host: '127.0.0.1', port: 4000 } },
        nanohost: {
          bind: { host: '127.0.0.1', port: 4000 },
          rendezvousUrl: 'https://core.example.com',
          identityId: 'host-primary',
          credentialRef: 'nh_cred_1',
          credentialSlots: {
            A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
            B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
          },
        },
      })
    ).toThrow(/distinct/i);

    const nanohost = (credentialRef: string) =>
      BootV1Schema.safeParse({
        schemaVersion: 1,
        nanohost: {
          bind: { host: '127.0.0.1', port: 4443 },
          rendezvousUrl: 'https://core.example.com',
          identityId: 'host-primary',
          credentialRef,
          credentialSlots: {
            A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
            B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
          },
        },
      });
    expect(nanohost('nh_cred_1').success).toBe(true);
    expect(nanohost('okt_FAKE_2da1').error?.issues[0]?.path).toEqual(['nanohost', 'credentialRef']);
    expect(BootV1Schema.safeParse({ schemaVersion: 1, policy: {} }).error?.issues).toEqual([
      expect.objectContaining({ code: 'unrecognized_keys', keys: ['policy'] }),
    ]);
  });
});
