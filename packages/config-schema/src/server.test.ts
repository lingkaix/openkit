import { randomUUID } from 'node:crypto';
import { allocateEntityId, RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';

import {
  getConfigPolicyCatalog,
  NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS,
  OpenKitConfigSchema,
} from './index.js';

describe('server config schema', () => {
  it('admits optional pause and trusted-hop settings without adding defaults to historical config', () => {
    expect(OpenKitConfigSchema.parse({ schemaVersion: 1 })).toEqual({ schemaVersion: 1 });
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: 1,
        security: { pauseAgentWork: true },
        auth: { trustedProxyHops: 2 },
      })
    ).toMatchObject({ security: { pauseAgentWork: true }, auth: { trustedProxyHops: 2 } });
    for (const trustedProxyHops of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'])
      expect(
        OpenKitConfigSchema.safeParse({ schemaVersion: 1, auth: { trustedProxyHops } }).success
      ).toBe(false);
    expect(
      OpenKitConfigSchema.safeParse({ schemaVersion: 1, security: { pauseAgentWork: 'true' } })
        .success
    ).toBe(false);
    expect(
      OpenKitConfigSchema.safeParse({ schemaVersion: 1, security: { unknownAuthority: true } })
        .success
    ).toBe(false);
  });

  it('admits authored Server format v1 with descriptive additions', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        futureNote: 'retained description',
      })
    ).toEqual({ schemaVersion: RETAINED_FORMAT_VERSION });
  });

  it('refuses missing or unknown authored Server format versions', () => {
    expect(OpenKitConfigSchema.safeParse({}).success).toBe(false);
    expect(OpenKitConfigSchema.safeParse({ schemaVersion: 2 }).success).toBe(false);
  });

  it('refuses retired Workspace approval-mode grammar in authored Server Policy', () => {
    expect(
      OpenKitConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: {
          workspaceApprovalModes: {
            [allocateEntityId('ws')]: { 'repo.push': 'require_human_approval' },
          },
        },
      }).success
    ).toBe(false);
  });

  it('refuses retired Worker Git-read assignment grammar in authored Server Policy', () => {
    expect(
      OpenKitConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: {
          workerGitReadMaintenance: [
            {
              responsibleUserId: allocateEntityId('usr'),
              agentId: randomUUID(),
              networkGrantId: 'git-read',
              host: 'git.example.com',
              port: 443,
              protocol: 'rest',
              repositoryPaths: ['/team/project.git'],
              binaries: ['/usr/bin/git'],
              validFrom: '2026-01-01T00:00:00.000Z',
              expiresAt: '2099-01-01T00:00:00.000Z',
              enabled: true,
            },
          ],
        },
      }).success
    ).toBe(false);
  });

  it('admits scope-owned finite Worker Git-read permissions without changing omission', () => {
    const assignment = {
      kind: 'worker-git-read-maintenance',
      networkGrantId: 'git-read',
      host: 'git.example.com',
      port: 443,
      protocol: 'rest',
      repositoryPaths: ['/team/project.git'],
      binaries: ['/usr/bin/git'],
      validFrom: '2026-01-01T00:00:00.000Z',
    };
    const userId = allocateEntityId('usr');
    const container = { owner: { kind: 'server' }, kind: 'agent', id: 'agent_worker' };
    const statement = {
      kind: 'permission',
      id: 'git-read-maintenance',
      author: { kind: 'human', id: userId },
      authority: { kind: 'human', userId },
      authoredAt: '2026-01-01T00:00:00.000Z',
      state: 'active',
      scope: {
        subjects: [{ kind: 'human', id: userId }],
        actions: ['administration.configuration.apply'],
        resources: [{ kind: 'container', container }],
      },
      lifetime: { anchor: container, notAfter: '2099-01-01T00:00:00.000Z' },
      effect: 'allow',
      grant: assignment,
    };
    expect(
      OpenKitConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: { mediation: { schemaVersion: 1, statements: [statement] } },
      }).success
    ).toBe(true);
    expect(
      OpenKitConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION }).policy
    ).toBeUndefined();
    for (const change of [
      { protocol: 'grpc' },
      { port: 0 },
      { host: '*.example.com' },
      { host: 'git.example.com:443' },
      { host: 'GIT.example.com' },
      { host: 'git.example.com/path' },
      { repositoryPaths: [] },
      { repositoryPaths: ['/team/*'] },
      { repositoryPaths: ['/team/../project.git'] },
      { repositoryPaths: ['/team/%2fproject.git'] },
      { repositoryPaths: ['/team/project.git?service=git-upload-pack'] },
      { repositoryPaths: ['/team/project.git', '/team/project.git'] },
      { binaries: ['git'] },
      { binaries: ['/usr/bin/../bin/git'] },
      { validFrom: '2026-01-01T00:00:00+00:00' },
      { action: 'arbitrary' },
    ]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          policy: {
            mediation: {
              schemaVersion: 1,
              statements: [{ ...statement, grant: { ...assignment, ...change } }],
            },
          },
        }).success,
        JSON.stringify(change)
      ).toBe(false);
    }
    for (const change of [
      { state: undefined },
      { scope: { ...statement.scope, subjects: [{ kind: 'human', id: allocateEntityId('th') }] } },
      { scope: { ...statement.scope, subjects: [{ kind: 'human', id: randomUUID() }] } },
    ]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          policy: { mediation: { schemaVersion: 1, statements: [{ ...statement, ...change }] } },
        }).success
      ).toBe(false);
    }
    for (const lifetime of [
      { anchor: container },
      { anchor: container, notAfter: assignment.validFrom },
    ]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          policy: { mediation: { schemaVersion: 1, statements: [{ ...statement, lifetime }] } },
        }).success
      ).toBe(false);
    }
    expect(
      OpenKitConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: {
          mediation: {
            schemaVersion: 1,
            statements: [statement, { ...statement, id: 'duplicate-tuple', state: 'inactive' }],
          },
        },
      }).success
    ).toBe(false);
  });
  const hostConfig = {
    bind: { host: '127.0.0.1', port: 9443 },
    credentialRef: 'nanohost-slot',
    credentialSlots: {
      A: { companionPath: '/run/nanohost/a.json', secretPath: '/run/nanohost/a.token' },
      B: { companionPath: '/run/nanohost/b.json', secretPath: '/run/nanohost/b.token' },
    },
    deploymentId: 'dep_00000000-0000-7780-8ff7-8a77c50b1701',
    identityId: 'host',
    rendezvousUrl: 'https://core.example',
  };

  it('accepts exact additional Host identities without changing the retained default', () => {
    const longest = 'h'.repeat(256);
    const legacy = 'h'.repeat(257);
    for (const additionalIdentityIds of [undefined, [], ['H', 'h', longest]]) {
      const nanohost = {
        ...hostConfig,
        identityId: legacy,
        ...(additionalIdentityIds && { additionalIdentityIds }),
      };
      expect(
        OpenKitConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION, nanohost }).nanohost
      ).toEqual(nanohost);
    }
  });

  it('rejects invalid additional Host identities at their own index without echoing secrets', () => {
    const secretShape = ['okt', 'synthetic'].join('_');
    for (const entry of [
      'h'.repeat(257),
      '',
      ' ',
      ' b',
      'b ',
      'a',
      hostConfig.identityId,
      1,
      secretShape,
    ]) {
      const result = OpenKitConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: { ...hostConfig, additionalIdentityIds: ['a', entry] },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map(({ path }) => path)).toContainEqual([
          'nanohost',
          'additionalIdentityIds',
          1,
        ]);
        expect(JSON.stringify(result.error.issues).includes(secretShape)).toBe(false);
      }
    }
  });

  it('admits an authored positive Sandbox active-Turn bound with a default of twenty', () => {
    const nanohost = hostConfig;
    expect(NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS).toBe(20);
    expect(
      OpenKitConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION, nanohost }).nanohost
        ?.maxActiveTurnsPerSandbox
    ).toBeUndefined();
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: { ...nanohost, maxActiveTurnsPerSandbox: 8 },
      }).nanohost?.maxActiveTurnsPerSandbox
    ).toBe(8);
    for (const maxActiveTurnsPerSandbox of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          nanohost: { ...nanohost, maxActiveTurnsPerSandbox },
        }).success
      ).toBe(false);
    }
    expect(
      OpenKitConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION, nanohost }).nanohost
        ?.maxSandboxes
    ).toBeUndefined();
    for (const maxSandboxes of [1, 2, 8, 32]) {
      expect(
        OpenKitConfigSchema.parse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          nanohost: { ...nanohost, maxSandboxes },
        }).nanohost?.maxSandboxes
      ).toBe(maxSandboxes);
    }
    for (const maxSandboxes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          nanohost: { ...nanohost, maxSandboxes },
        }).success
      ).toBe(false);
    }
  });

  it('RET Native Transcripts And Runtime Logs defaults the bound to 16 MiB and capture on (#732)', () => {
    expect(
      OpenKitConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION }).policy
    ).toBeUndefined();
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: { workDataCapture: {} },
      }).policy?.workDataCapture
    ).toEqual({ value: 'on', nativeLogMaxBytes: 16_777_216 });
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: { workDataCapture: { value: 'on' } },
      }).policy?.workDataCapture
    ).toEqual({ value: 'on', nativeLogMaxBytes: 16_777_216 });
    expect(
      OpenKitConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        policy: { workDataCapture: { value: 'maybe' } },
      }).success
    ).toBe(false);
  });

  it('keeps Server Policy overrides deployment-owned', () => {
    expect(getConfigPolicyCatalog()).toContainEqual(
      expect.objectContaining({
        kind: 'server',
        path: '$.policy.mediation',
        reloadClass: 'hot-swappable',
        workspaceOverride: 'forbidden',
      })
    );
  });

  it('accepts the final Server Agent fallback', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        defaults: { defaultAgentId: 'agent_codex_host' },
      }).defaults
    ).toEqual({ defaultAgentId: 'agent_codex_host' });
  });

  it.each([
    { auth: { enabled: true } },
    { auth: { localModeUserId: 'usr_00000000-0000-7000-8000-000000000001' } },
    { auth: { provider: 'better-auth' } },
    { defaults: { agentId: 'agent_codex_host' } },
    { defaults: { workspaceId: 'ws_00000000-0000-7345-bbf3-167695f526ce' } },
    { server: { cors: { origins: ['ftp://console.openkit.example'] } } },
    { server: { publicBaseUrl: 'https://core.openkit.example/path' } },
    { server: { trustedProxies: ['127.0.0.1'] } },
  ])('rejects unsupported configuration instead of accepting ghost fields: %j', (config) => {
    expect(() =>
      OpenKitConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION, ...config })
    ).toThrow();
  });

  it('strips unknown top-level fields while retaining strict known sections', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        dataRoot: './data',
        unknownTopLevel: true,
      })
    ).toEqual({ schemaVersion: RETAINED_FORMAT_VERSION });
    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        auth: { unknownTopLevel: true },
      })
    ).toThrow();
  });

  it('marks provider profile and agent config surfaces as restart-required', () => {
    expect(getConfigPolicyCatalog()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'provider',
          path: '$',
          reloadClass: 'restart-required',
        }),
        expect.objectContaining({
          kind: 'agent',
          path: '$',
          reloadClass: 'restart-required',
        }),
      ])
    );
  });

  it('accepts an absolute encrypted-file vault key path', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        vault: {
          encryptedFile: {
            keyFilePath: '/run/secrets/openkit-vault.key',
          },
        },
      })
    ).toEqual({
      schemaVersion: RETAINED_FORMAT_VERSION,
      vault: {
        encryptedFile: {
          keyFilePath: '/run/secrets/openkit-vault.key',
        },
      },
    });
  });

  it('rejects relative key paths and unknown vault fields', () => {
    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        vault: {
          encryptedFile: {
            keyFilePath: './openkit-vault.key',
          },
        },
      })
    ).toThrow();

    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        vault: {
          encryptedFile: {
            keyFilePath: '/run/secrets/openkit-vault.key',
            unknownEncryptedFileField: true,
          },
        },
      })
    ).toThrow();

    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        vault: {
          encryptedFile: {
            keyFilePath: '/run/secrets/openkit-vault.key',
          },
          unknownVaultField: true,
        },
      })
    ).toThrow();
  });

  /**
   * NanoCore deployment config projects a default
   * NanoHost identity, rendezvous endpoint, and non-secret credential
   * reference (`legacy:docs/specs/20260628-nanocore_config_identity_contract.md`).
   */
  it('accepts the secret-free NanoHost deployment projection', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: {
          bind: { host: '0.0.0.0', port: 4318 },
          identityId: 'integration_nanohost_primary',
          deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
          rendezvousUrl: 'https://nanocore.example:8443',
          credentialRef: 'nanohost-transport:primary',
          credentialSlots: {
            A: {
              secretPath: '/run/credentials/nanohost-a.token',
              companionPath: '/run/credentials/nanohost-a.meta',
            },
            B: {
              secretPath: '/run/credentials/nanohost-b.token',
              companionPath: '/run/credentials/nanohost-b.meta',
            },
          },
        },
      })
    ).toEqual({
      schemaVersion: RETAINED_FORMAT_VERSION,
      nanohost: {
        bind: { host: '0.0.0.0', port: 4318 },
        identityId: 'integration_nanohost_primary',
        deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
        rendezvousUrl: 'https://nanocore.example:8443',
        credentialRef: 'nanohost-transport:primary',
        credentialSlots: {
          A: {
            secretPath: '/run/credentials/nanohost-a.token',
            companionPath: '/run/credentials/nanohost-a.meta',
          },
          B: {
            secretPath: '/run/credentials/nanohost-b.token',
            companionPath: '/run/credentials/nanohost-b.meta',
          },
        },
      },
    });
  });

  it('requires one exact dedicated NanoHost listener bind', () => {
    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: {
          credentialRef: 'nanohost-transport:primary',
          credentialSlots: {
            A: {
              companionPath: '/run/credentials/nanohost-a.meta',
              secretPath: '/run/credentials/nanohost-a.token',
            },
            B: {
              companionPath: '/run/credentials/nanohost-b.meta',
              secretPath: '/run/credentials/nanohost-b.token',
            },
          },
          deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
          identityId: 'integration_nanohost_primary',
          rendezvousUrl: 'https://nanocore.example:8443',
        },
      })
    ).toThrow();
  });

  it('ignores unknown top-level Cell topology keys and rejects raw NanoHost token material', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        openshellCellSshTarget: 'root@127.0.0.1',
      })
    ).toEqual({ schemaVersion: RETAINED_FORMAT_VERSION });

    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: {
          bind: { host: '127.0.0.1', port: 4318 },
          credentialSlots: {
            A: {
              companionPath: '/run/credentials/nanohost-a.meta',
              secretPath: '/run/credentials/nanohost-a.token',
            },
            B: {
              companionPath: '/run/credentials/nanohost-b.meta',
              secretPath: '/run/credentials/nanohost-b.token',
            },
          },
          deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
          identityId: 'integration_nanohost_primary',
          rendezvousUrl: 'https://nanocore.example:8443',
          credentialRef: 'nanohost-transport:primary',
          token: 'okt_FAKE_2da1',
        },
      })
    ).toThrow();
  });

  it('marks NanoHost deployment configuration restart-required and secret-free', () => {
    expect(getConfigPolicyCatalog()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'server',
          path: '$.nanohost',
          reloadClass: 'restart-required',
          secretPolicy: 'no-secret',
        }),
      ])
    );
  });

  it('accepts optional app-update host identity with absolute key paths', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        appUpdate: {
          host: '127.0.0.1',
          user: 'openkit-update',
          port: 22,
          identityFile: '/run/openkit/app-update/id_ed25519',
          knownHostsFile: '/run/openkit/app-update/known_hosts',
        },
      }).appUpdate
    ).toEqual({
      host: '127.0.0.1',
      user: 'openkit-update',
      port: 22,
      identityFile: '/run/openkit/app-update/id_ed25519',
      knownHostsFile: '/run/openkit/app-update/known_hosts',
    });
  });

  it.each([
    {
      identityFile: 'id_ed25519',
      knownHostsFile: '/run/openkit/app-update/known_hosts',
    },
    {
      identityFile: '/run/openkit/app-update/id_ed25519',
      knownHostsFile: 'known_hosts',
    },
    {
      identityFile: '/run/openkit/app-update/id_ed25519',
      knownHostsFile: '/run/openkit/app-update/id_ed25519',
    },
  ])('rejects app-update key paths that are relative or not distinct: %j', (paths) => {
    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        appUpdate: {
          host: '127.0.0.1',
          user: 'openkit-update',
          port: 22,
          ...paths,
        },
      })
    ).toThrow();
  });

  it.each([
    { command: '/usr/local/libexec/openkit-app-update' },
    { repository: 'https://github.com/openkit/openkit.git' },
    { dockerSocket: '/var/run/docker.sock' },
  ])('rejects request-chosen app-update host fields: %j', (extra) => {
    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        appUpdate: {
          host: '127.0.0.1',
          user: 'openkit-update',
          port: 22,
          identityFile: '/run/openkit/app-update/id_ed25519',
          knownHostsFile: '/run/openkit/app-update/known_hosts',
          ...extra,
        },
      })
    ).toThrow();
  });

  it('marks app-update configuration restart-required and request-forbidden', () => {
    expect(getConfigPolicyCatalog()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'server',
          path: '$.appUpdate',
          reloadClass: 'restart-required',
          requestOverride: 'forbidden',
          secretPolicy: 'no-secret',
        }),
      ])
    );
  });

  it('rejects colliding NanoHost credential slot paths and raw-secret-shaped strings', () => {
    const baseNanohost = {
      bind: { host: '127.0.0.1', port: 4318 },
      credentialRef: 'nanohost-transport:primary',
      credentialSlots: {
        A: {
          secretPath: '/run/credentials/nanohost-a.token',
          companionPath: '/run/credentials/nanohost-a.meta',
        },
        B: {
          secretPath: '/run/credentials/nanohost-b.token',
          companionPath: '/run/credentials/nanohost-b.meta',
        },
      },
      deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
      identityId: 'integration_nanohost_primary',
      rendezvousUrl: 'https://nanocore.example:8443',
    };

    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: {
          ...baseNanohost,
          credentialSlots: {
            ...baseNanohost.credentialSlots,
            A: {
              secretPath: '/run/credentials/same.path',
              companionPath: '/run/credentials/same.path',
            },
          },
        },
      })
    ).toThrow('NanoHost credential secret and companion paths must be distinct.');

    expect(() =>
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        nanohost: {
          ...baseNanohost,
          credentialSlots: {
            ...baseNanohost.credentialSlots,
            B: {
              secretPath: '/run/credentials/nanohost-a.token',
              companionPath: '/run/credentials/nanohost-b.meta',
            },
          },
        },
      })
    ).toThrow('NanoHost credential slot paths must be distinct.');

    for (const secretCanary of ['okt_canary', 'sk-canary', 'ghp_canary', 'hf_canary']) {
      expect(() =>
        OpenKitConfigSchema.parse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          nanohost: { ...baseNanohost, credentialRef: secretCanary },
        })
      ).toThrow('NanoHost deployment configuration must not contain raw-secret-shaped strings.');
      expect(() =>
        OpenKitConfigSchema.parse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          appUpdate: {
            host: '127.0.0.1',
            user: secretCanary,
            port: 22,
            identityFile: '/run/openkit/app-update/id_ed25519',
            knownHostsFile: '/run/openkit/app-update/known_hosts',
          },
        })
      ).toThrow('NanoHost deployment configuration must not contain raw-secret-shaped strings.');
    }
  });

  it('enforces port bounds and server fileReserveBytes limits', () => {
    expect(
      OpenKitConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        server: { fileReserveBytes: 0, bind: { host: '127.0.0.1', port: 65_535 } },
      }).server
    ).toEqual({ fileReserveBytes: 0, bind: { host: '127.0.0.1', port: 65_535 } });

    for (const port of [0, -1, 65_536, 80.5]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          server: { bind: { port } },
        }).success
      ).toBe(false);
    }
    for (const fileReserveBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          server: { fileReserveBytes },
        }).success
      ).toBe(false);
    }
  });
});

it('retains the authored Policy collection without conflating its format with a revision', () => {
  const mediation = { schemaVersion: 1, statements: [] };
  expect(
    OpenKitConfigSchema.parse({ schemaVersion: 1, policy: { mediation } }).policy?.mediation
  ).toEqual(mediation);
  expect(
    OpenKitConfigSchema.safeParse({
      schemaVersion: 1,
      policy: { mediation: { ...mediation, revision: 'mutable-label' } },
    }).success
  ).toBe(false);
});

// RET §Native Transcripts And Runtime Logs: combined 16 MiB/Turn, operator-adjustable;
// RET-2 keeps capture OFF. The limit is not part of captureCoverage.
describe('RET-2 native log policy', () => {
  it('accepts positive safe-integer overrides and refuses invalid limits', () => {
    for (const nativeLogMaxBytes of [1, 97, Number.MAX_SAFE_INTEGER]) {
      const result = OpenKitConfigSchema.safeParse({
        schemaVersion: 1,
        policy: { workDataCapture: { value: 'off', nativeLogMaxBytes } },
      });
      expect(result.success).toBe(true);
      expect(result.data?.policy?.workDataCapture).toEqual({ value: 'off', nativeLogMaxBytes });
    }
    for (const nativeLogMaxBytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '97', null]) {
      expect(
        OpenKitConfigSchema.safeParse({
          schemaVersion: 1,
          policy: { workDataCapture: { value: 'off', nativeLogMaxBytes } },
        }).success
      ).toBe(false);
    }
  });
});
