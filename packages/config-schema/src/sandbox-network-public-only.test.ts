import { describe, expect, it } from 'vitest';
import {
  isNonPublicWorkerSandboxNetworkHost,
  WorkerSandboxNetworkGrantSchema,
} from './agent-environment.js';

describe('public-only Worker sandbox network grants on read and write', () => {
  it.each([
    'localhost',
    'sub.localhost',
    '127.0.0.1',
    '10.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '192.168.1.1',
    '198.18.0.1',
    '0.0.0.0',
    '[::1]',
    '[::ffff:100.64.0.1]',
    '[64:ff9b::10.0.0.1]',
    'host.openshell.internal',
    'host.docker.internal',
    'metadata.google.internal',
  ])('refuses private or non-public host %s in WorkerSandboxNetworkGrantSchema', (host) => {
    expect(isNonPublicWorkerSandboxNetworkHost(host)).toBe(true);
    const parsed = WorkerSandboxNetworkGrantSchema.safeParse({
      id: 'grant_non_public',
      host,
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/bin/curl'],
      access: 'read-only',
      purpose: 'must be refused',
      scope: 'session',
    });
    expect(parsed.success).toBe(false);
  });

  it.each(['api.example.com', '8.8.8.8', '1.1.1.1'])(
    'admits public host %s in WorkerSandboxNetworkGrantSchema',
    (host) => {
      expect(isNonPublicWorkerSandboxNetworkHost(host)).toBe(false);
      const parsed = WorkerSandboxNetworkGrantSchema.safeParse({
        id: 'grant_public',
        host,
        port: 443,
        protocol: 'rest',
        binaries: ['/usr/bin/curl'],
        access: 'read-only',
        purpose: 'public endpoint',
        scope: 'session',
      });
      expect(parsed.success).toBe(true);
    }
  );
});
