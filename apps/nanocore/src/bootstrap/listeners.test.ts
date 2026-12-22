import { describe, expect, it } from 'vitest';
import { prepareListeners, resolveNanoHostTransportListener } from './listeners.js';

const nanohost = {
  bind: { host: '127.0.0.1', port: 4318 },
  credentialRef: 'nanohost-transport:primary',
  credentialSlots: {
    A: { companionPath: '/run/nanohost-a.meta', secretPath: '/run/nanohost-a.token' },
    B: { companionPath: '/run/nanohost-b.meta', secretPath: '/run/nanohost-b.token' },
  },
  deploymentId: 'deployment-test',
  identityId: 'nanohost-test',
  rendezvousUrl: 'http://127.0.0.1:4318',
} as const;

describe('Core listeners', () => {
  it('needs a certificate before other machines can reach the App', async () => {
    await expect(
      prepareListeners({ OPENKIT_BIND_HOST: '0.0.0.0', PORT: '4317' }, 'server', {})
    ).rejects.toThrow(/tls/i);
    const local = await prepareListeners(
      { OPENKIT_BIND_HOST: '127.0.0.1', PORT: '4317' },
      'server',
      {}
    );
    expect(local.checkTlsChange).toBeUndefined();
  });

  it('serves NanoHosts in plain text only when both addresses are on this machine', () => {
    expect(resolveNanoHostTransportListener(nanohost, 4317)).toEqual({
      hostname: '127.0.0.1',
      port: 4318,
      secure: false,
    });
    for (const exposed of [
      { ...nanohost, bind: { host: '0.0.0.0', port: 4318 } },
      { ...nanohost, rendezvousUrl: 'http://nanocore.example:4318' },
    ])
      expect(() => resolveNanoHostTransportListener(exposed, 4317)).toThrow(
        'Plaintext NanoHost HTTP/2 requires loopback'
      );
    expect(
      resolveNanoHostTransportListener(
        {
          ...nanohost,
          bind: { host: '0.0.0.0', port: 4318 },
          rendezvousUrl: 'https://nanocore.example:4318',
        },
        4317
      )
    ).toEqual({ hostname: '0.0.0.0', port: 4318, secure: true });
  });

  it('refuses one port for both listeners', () => {
    expect(() => resolveNanoHostTransportListener(nanohost, 4318)).toThrow(
      'App and NanoHost listeners must use distinct TCP ports.'
    );
  });
});
