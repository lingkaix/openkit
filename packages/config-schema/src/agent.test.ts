import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  AuthoredAgentConfigSchema,
  getConfigSchemaCatalog,
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  WorkerCredentialBindingsSchema,
  WorkerCredentialReceiptSchema,
} from './index.js';

/** Returns one valid opaque worker AgentManifest fixture. */
function validAgentConfig() {
  return {
    schemaVersion: 1,
    requiredFeatures: [],
    id: 'agent_worker_fixture',
    displayName: 'Worker Fixture',
    models: {
      preferredLogicalModelId: 'reasoning',
      allowedLogicalModelIds: ['reasoning'],
    },
    runtime: {
      kind: 'future-runtime',
      adapter: 'future-adapter',
      image: {
        kind: 'reference',
        ref: 'ghcr.io/openkit/worker-fixture:0.1.0',
        pullPolicy: 'if-not-present',
      },
      binaries: [
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'future-runtime', path: '/usr/local/bin/future-runtime' },
      ],
    },
    sandbox: {
      network: [
        {
          id: 'runtime_api',
          host: 'api.example.com',
          port: 443,
          protocol: 'https',
          access: 'read-write',
          purpose: 'Call the governed runtime API.',
          binaries: ['/usr/local/bin/future-runtime'],
        },
      ],
    },
  };
}

describe('AuthoredAgentConfigSchema', () => {
  it.each([
    { host: 'https://registry.npmjs.org', accepted: false },
    { host: 'registry.npmjs.org/packages', accepted: false },
    { host: 'registry.npmjs.org:443', accepted: false },
    { host: ' registry.npmjs.org', accepted: false },
    { host: 'registry.npmjs.org ', accepted: false },
    { host: 'registry .npmjs.org', accepted: false },
    { host: 'registry.npmjs.org', accepted: true },
    { host: '203.0.113.10', accepted: true },
    { host: '2001:db8::10', accepted: true },
  ])('validates exact build-egress host $host', ({ host, accepted }) => {
    const config = validAgentConfig();
    const content = 'FROM scratch';
    const result = AuthoredAgentConfigSchema.safeParse({
      ...config,
      runtime: {
        ...config.runtime,
        image: {
          arguments: {},
          contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          contextRef: 'build-context://empty/v1',
          egress: [{ host, port: 8443 }],
          input: {
            content,
            digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
            kind: 'dockerfile',
          },
          kind: 'build',
          layerLimit: 1,
          outputLimitBytes: 1024,
          timeLimitSeconds: 60,
        },
      },
    });

    // AEP Declared Build Egress: grants preserve one explicit host-port pair, never a URL or path.
    expect(result.success).toBe(accepted);
    if (result.success && result.data.runtime.image.kind === 'build') {
      expect(result.data.runtime.image.egress).toEqual([{ host, port: 8443 }]);
    }
  });

  it.each(['runtime', 'sandbox'] as const)('refuses profile-owned %s authority', (field) => {
    const config = validAgentConfig();
    const result = AuthoredAgentConfigSchema.safeParse({
      ...config,
      profiles: [{ id: 'review', [field]: config[field] }],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ['profiles', 0, field] })
      );
    }
  });

  it('keeps profile behavior while ignoring descriptive additions', () => {
    const profile = {
      id: 'review',
      instructionsRef: 'instructions:review',
      preferredLogicalModelId: 'reasoning',
      reasoningEffort: 'high',
      allowedLogicalModelIds: ['reasoning'],
      skills: [{ id: 'review-skill' }],
      mcp: [{ id: 'review-tools' }],
    };
    expect(
      AuthoredAgentConfigSchema.parse({
        ...validAgentConfig(),
        profiles: [{ ...profile, description: 'Review behavior.' }],
      }).profiles
    ).toEqual([profile]);
  });

  it('projects encoded-slash authority only on the qualifying closed editor schema and manifest shape', () => {
    const schema = getConfigSchemaCatalog().find((entry) => entry.kind === 'agent')!.schema as {
      properties: {
        sandbox: {
          properties: {
            network: {
              items: {
                anyOf: Array<{
                  properties: Record<string, unknown>;
                  additionalProperties: boolean;
                }>;
              };
            };
          };
        };
      };
    };
    const branches = schema.properties.sandbox.properties.network.items.anyOf;
    expect(branches.filter((branch) => 'allowEncodedSlash' in branch.properties)).toEqual([
      expect.objectContaining({
        additionalProperties: false,
        properties: expect.objectContaining({
          allowEncodedSlash: { type: 'boolean' },
          access: expect.objectContaining({ const: 'read-only' }),
          protocol: expect.objectContaining({ const: 'rest' }),
          rules: { not: {} },
        }),
      }),
    ]);
    expect(branches.every((branch) => branch.additionalProperties === false)).toBe(true);
    const config = validAgentConfig();
    const grant = {
      ...config.sandbox.network[0]!,
      protocol: 'rest',
      access: 'read-only',
      allowEncodedSlash: true,
    };
    expect(
      AuthoredAgentConfigSchema.parse({ ...config, sandbox: { network: [grant] } }).sandbox
        ?.network[0]
    ).toMatchObject(grant);
    expect(
      AuthoredAgentConfigSchema.safeParse({
        ...config,
        sandbox: {
          network: [
            grant,
            { ...grant, id: 'strict', host: 'API.EXAMPLE.COM.', allowEncodedSlash: false },
          ],
        },
      }).success
    ).toBe(false);
  });

  it('preserves authored resource intent for retained configuration even when runtime support is absent', () => {
    const resources = { cpu: { maxCores: 1 }, futureLimit: { value: 0 } };
    expect(AuthoredAgentConfigSchema.parse({ ...validAgentConfig(), resources }).resources).toEqual(
      resources
    );
    expect(
      AuthoredAgentConfigSchema.parse({ ...validAgentConfig(), resources: {} }).resources
    ).toEqual({});
    expect(AuthoredAgentConfigSchema.parse(validAgentConfig()).resources).toBeUndefined();
  });

  it('accepts reusable credential requirements and rejects ambiguous direct grants', () => {
    const requirement = AuthoredAgentConfigSchema.parse({
      ...validAgentConfig(),
      sandbox: {
        credentialDeclarations: [
          {
            id: 'github_token',
            purpose: 'Authenticate GitHub CLI.',
            required: true,
            requirementId: 'github-token',
            targetEnvVarName: 'GITHUB_TOKEN',
            visibility: 'runtime-env',
          },
        ],
        network: [],
      },
    });

    expect(requirement.sandbox?.credentialDeclarations[0]).toMatchObject({
      requirementId: 'github-token',
      required: true,
    });
    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...validAgentConfig(),
        sandbox: {
          credentialDeclarations: [
            {
              id: 'ambiguous_token',
              requirementId: 'github-token',
              targetEnvVarName: 'GITHUB_TOKEN',
              vaultGrantId: 'grant_00000000-0000-7fe9-9377-b84721e910b4',
              visibility: 'runtime-env',
            },
          ],
          network: [],
        },
      })
    ).toThrow(/must not declare requirementId/);
  });

  // Hashing and parsing real 256 MiB boundary inputs needs extra time under parallel CI load.
  it('accepts exactly one reference or bounded build image form', () => {
    const config = validAgentConfig();
    const dockerfile = 'FROM node:24.16.0';
    const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfile).digest('hex')}`;
    const reference = {
      ...config,
      runtime: {
        ...config.runtime,
        image: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'ghcr.io/openkit/worker-fixture:0.1.0',
        },
      },
    };
    const build = {
      ...config,
      runtime: {
        ...config.runtime,
        image: {
          arguments: { NODE_VERSION: '24.16.0' },
          contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          contextRef: 'build-context://empty/v1',
          egress: [{ host: 'registry.npmjs.org', port: 443 }],
          input: { content: dockerfile, digest: dockerfileDigest, kind: 'dockerfile' },
          kind: 'build',
          layerLimit: 128,
          outputLimitBytes: 21_474_836_480,
          timeLimitSeconds: 1800,
        },
      },
    };

    expect(AuthoredAgentConfigSchema.parse(reference).runtime.image).toEqual(
      reference.runtime.image
    );
    expect(AuthoredAgentConfigSchema.parse(build).runtime.image).toEqual(build.runtime.image);
    const atMaximum = 'a'.repeat(268_435_456);
    for (const [content, accepted] of [
      ['', false],
      ['a', true],
      [atMaximum, true],
      [`${atMaximum}a`, false],
    ] as const) {
      const image = {
        ...build.runtime.image,
        input: {
          content,
          digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
          kind: 'dockerfile' as const,
        },
      };
      expect(
        AuthoredAgentConfigSchema.safeParse({
          ...config,
          runtime: { ...config.runtime, image },
        }).success,
        `Dockerfile UTF-8 byte length ${Buffer.byteLength(content)} had the wrong disposition`
      ).toBe(accepted);
    }
    expect(
      AuthoredAgentConfigSchema.safeParse({
        ...build,
        runtime: {
          ...build.runtime,
          image: {
            ...build.runtime.image,
            input: { ...build.runtime.image.input, digest: `sha256:${'0'.repeat(64)}` },
          },
        },
      }).success
    ).toBe(false);
    expect(
      AuthoredAgentConfigSchema.safeParse({
        ...build,
        runtime: {
          ...build.runtime,
          image: {
            ...build.runtime.image,
            layerLimit: 1,
            outputLimitBytes: 1,
            timeLimitSeconds: 1,
          },
        },
      }).success
    ).toBe(true);
    for (const image of [
      {},
      { ...reference.runtime.image, ...build.runtime.image },
      { ...build.runtime.image, ...reference.runtime.image },
      { ...build.runtime.image, contextRef: undefined },
      { ...build.runtime.image, contextDigest: undefined },
      { ...build.runtime.image, contextRef: 'workspace://build-context' },
      { ...build.runtime.image, contextRef: 'build-context://empty/v2' },
      { ...build.runtime.image, egress: undefined },
      { ...build.runtime.image, egress: [{ host: '*', port: 443 }] },
      { ...build.runtime.image, pullPolicy: 'always' },
      { ...build.runtime.image, arguments: { token: 'forbidden-secret' } },
      { ...build.runtime.image, layerLimit: 129 },
      { ...build.runtime.image, outputLimitBytes: 21_474_836_481 },
      { ...build.runtime.image, timeLimitSeconds: 1801 },
      { ...build.runtime.image, egress: [{ host: 'registry.npmjs.org' }] },
      { ...build.runtime.image, layerLimit: 0 },
      { ...build.runtime.image, outputLimitBytes: 0 },
      { ...build.runtime.image, timeLimitSeconds: 0 },
      { ...build.runtime.image, layerLimit: undefined },
      { ...build.runtime.image, outputLimitBytes: undefined },
      { ...build.runtime.image, timeLimitSeconds: undefined },
    ]) {
      expect(
        AuthoredAgentConfigSchema.safeParse({
          ...config,
          runtime: { ...config.runtime, image },
        }).success,
        `accepted invalid image ${JSON.stringify(image)}`
      ).toBe(false);
    }
  }, 30_000);

  it('accepts one strict opaque runtime declaration', () => {
    const parsed = AuthoredAgentConfigSchema.parse(validAgentConfig());

    expect(parsed.runtime).toEqual(validAgentConfig().runtime);
  });

  const config = validAgentConfig();
  it.each([
    [
      'an image without a pull policy',
      {
        ...config,
        runtime: {
          ...config.runtime,
          image: { kind: 'reference', ref: config.runtime.image.ref },
        },
      },
      ['runtime', 'image', 'pullPolicy'],
    ],
    [
      'an empty runtime binary list',
      { ...config, runtime: { ...config.runtime, binaries: [] }, sandbox: { network: [] } },
      ['runtime', 'binaries'],
    ],
    [
      'a relative runtime binary path',
      {
        ...config,
        runtime: { ...config.runtime, binaries: [{ id: 'runtime', path: 'bin/runtime' }] },
        sandbox: { network: [] },
      },
      ['runtime', 'binaries', 0, 'path'],
    ],
    [
      'a network binary absent from runtime.binaries',
      {
        ...config,
        sandbox: {
          network: [
            { ...config.sandbox.network[0], binaries: ['/usr/local/bin/undeclared-runtime'] },
          ],
        },
      },
      ['sandbox', 'network', 0, 'binaries', 0],
    ],
    [
      'an omitted network binary list',
      {
        ...config,
        sandbox: {
          network: [{ ...config.sandbox.network[0], binaries: undefined }],
        },
      },
      ['sandbox', 'network', 0],
    ],
    [
      'an empty network binary list',
      {
        ...config,
        sandbox: {
          network: [{ ...config.sandbox.network[0], binaries: [] }],
        },
      },
      ['sandbox', 'network', 0, 'binaries'],
    ],
  ])('rejects %s', (_name, candidate, path) => {
    expect(
      AuthoredAgentConfigSchema.safeParse({ ...config, sandbox: { network: [] } }).success
    ).toBe(true);
    expect(AuthoredAgentConfigSchema.safeParse(config).success).toBe(true);
    expect(AuthoredAgentConfigSchema.safeParse(candidate).error?.issues).toEqual([
      expect.objectContaining({ path }),
    ]);
  });

  it.each([
    ['mode', 'local'],
    ['deployment', { local: {} }],
    ['transport', { kind: 'stdio' }],
    ['runtimeConfig', { command: ['runtime'] }],
  ])('rejects retired per-agent execution field %s', (field, value) => {
    expect(
      AuthoredAgentConfigSchema.safeParse({ ...validAgentConfig(), [field]: value }).success
    ).toBe(false);
  });

  it('rejects authored provider fallbacks', () => {
    expect(
      AuthoredAgentConfigSchema.safeParse({
        ...validAgentConfig(),
        provider: { fallbacks: [], model: 'model', ref: 'provider' },
      }).success
    ).toBe(false);
  });

  it('accepts registered required features', () => {
    const parsed = AuthoredAgentConfigSchema.parse({
      ...validAgentConfig(),
      requiredFeatures: ['workspace.mount.fuse'],
    });

    expect(parsed.requiredFeatures).toEqual(['workspace.mount.fuse']);
  });

  it('rejects unregistered required features', () => {
    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...validAgentConfig(),
        requiredFeatures: ['workspace.mount.telepathy'],
      })
    ).toThrow('Unregistered required feature: workspace.mount.telepathy');
  });

  it('accepts backend capability requirements under sandbox backend', () => {
    const config = validAgentConfig();
    const parsed = AuthoredAgentConfigSchema.parse({
      ...config,
      sandbox: {
        ...config.sandbox,
        backend: {
          allowedKinds: ['openshell'],
          preferred: 'openshell',
          requiredCapabilities: ['git-materialization', 'change-set-collection'],
        },
      },
    });

    expect(parsed.sandbox?.backend?.requiredCapabilities).toEqual([
      'git-materialization',
      'change-set-collection',
    ]);
  });

  it('rejects unknown backend capability requirements', () => {
    const config = validAgentConfig();

    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...config,
        sandbox: {
          ...config.sandbox,
          backend: {
            requiredCapabilities: ['telepathy-materialization'],
          },
        },
      })
    ).toThrow();
  });
});

/** Public environment settings belong only to the Server Agent runtime. */
describe('authored native environment', () => {
  it('strips inert runtime metadata without treating environment variable names as metadata', () => {
    const manifest = validAgentConfig();
    const parsed = AuthoredAgentConfigSchema.parse({
      ...manifest,
      runtime: {
        ...manifest.runtime,
        note: 'inert',
        environmnt: {},
        environment: { note: '', environmnt: null },
      },
    });
    expect(parsed.runtime).toEqual({
      ...manifest.runtime,
      environment: { note: '', environmnt: null },
    });
  });
  it.each([
    'requiredFeatures',
    'minCoreVersion',
    'command',
    'env',
    'runtimeEnvironment',
    'nativeEnvironment',
  ])('refuses authored runtime authority or required key %s', (key) => {
    const manifest = validAgentConfig();
    expect(
      AuthoredAgentConfigSchema.safeParse({
        ...manifest,
        runtime: { ...manifest.runtime, [key]: 'unsupported' },
      }).success
    ).toBe(false);
  });

  it.each(['credentials', 'credentialRef', 'credentialDeclarations', 'token', 'process'])(
    'strips optional authored runtime metadata named %s',
    (key) => {
      const manifest = validAgentConfig();
      expect(
        AuthoredAgentConfigSchema.parse({
          ...manifest,
          runtime: { ...manifest.runtime, [key]: { description: 'inert metadata' } },
        }).runtime
      ).toEqual(manifest.runtime);
    }
  );
  it.each(['DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_MODE', 'DSH_TELEMETRY_OTLP_URL'])(
    'refuses DeepSeek managed override or removal %s',
    (name) => {
      const manifest = validAgentConfig();
      for (const value of ['literal-canary', null]) {
        const result = AuthoredAgentConfigSchema.safeParse({
          ...manifest,
          runtime: { ...manifest.runtime, adapter: 'deepseek', environment: { [name]: value } },
        });
        expect(result.success, `${name}=${value}`).toBe(false);
        if (!result.success)
          expect(result.error.issues).toContainEqual(
            expect.objectContaining({
              path: ['runtime', 'environment', name],
              message: 'Native environment name is managed.',
            })
          );
      }
    }
  );

  it.each(['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CODEX_ROLLOUT_TRACE_ROOT'])(
    'refuses Codex managed override or removal %s',
    (name) => {
      const manifest = validAgentConfig();
      for (const value of ['literal-canary', null]) {
        const result = AuthoredAgentConfigSchema.safeParse({
          ...manifest,
          runtime: { ...manifest.runtime, adapter: 'codex', environment: { [name]: value } },
        });
        expect(result.success, `${name}=${value}`).toBe(false);
        if (!result.success)
          expect(result.error.issues).toContainEqual(
            expect.objectContaining({
              path: ['runtime', 'environment', name],
              message: 'Native environment name is managed.',
            })
          );
      }
    }
  );

  it('admits harmless Codex vendor names at authoring', () => {
    const manifest = validAgentConfig();
    const environment = { OPENAI_LOG: 'public-canary', CODEX_BIN: '/unused', CODEX_ARGS: '' };
    expect(
      AuthoredAgentConfigSchema.parse({
        ...manifest,
        runtime: { ...manifest.runtime, adapter: 'codex', environment },
      }).runtime.environment
    ).toEqual(environment);
  });

  it('admits benign vendor settings and literal overrides/removals', () => {
    const manifest = validAgentConfig();
    const runtime = {
      ...manifest.runtime,
      environment: { VENDOR_SETTING: '', REMOVE_DEFAULT: null, PATH: '/native/tools' },
    };
    expect(AuthoredAgentConfigSchema.parse({ ...manifest, runtime }).runtime.environment).toEqual(
      runtime.environment
    );
  });
  it.each(['HOME', 'OPENKIT_CONTROL', 'NODE_OPTIONS', 'NO_PROXY', 'BASH_ENV'])(
    'refuses managed override or removal %s',
    (name) => {
      const manifest = validAgentConfig();
      for (const value of ['', null])
        expect(
          AuthoredAgentConfigSchema.safeParse({
            ...manifest,
            runtime: { ...manifest.runtime, environment: { [name]: value } },
          }).success
        ).toBe(false);
    }
  );
});

it('admits canonical Agent and selected-profile effort defaults', () => {
  const fixture = validAgentConfig();
  const authored = {
    ...fixture,
    models: { ...fixture.models, reasoningEffort: 'none' },
    profiles: [{ id: 'deep', reasoningEffort: 'max' }],
  };
  expect(AuthoredAgentConfigSchema.parse(authored)).toMatchObject(authored);
  expect(
    AuthoredAgentConfigSchema.safeParse({
      ...fixture,
      models: { ...fixture.models, reasoningEffort: 'default' },
    }).success
  ).toBe(false);
  expect(
    AuthoredAgentConfigSchema.safeParse({
      ...fixture,
      profiles: [{ id: 'deep', reasoningEffort: 'default' }],
    }).success
  ).toBe(false);
});

describe('authored agent model set, duplicate declarations, and worker credential bindings', () => {
  it('requires preferredLogicalModelId in allowedLogicalModelIds unless all is selected and rejects duplicate model ids', () => {
    const base = validAgentConfig();
    expect(
      AuthoredAgentConfigSchema.parse({
        ...base,
        models: { preferredLogicalModelId: 'custom', allowedLogicalModelIds: 'all' },
      }).models.allowedLogicalModelIds
    ).toBe('all');

    const missingPreferred = AuthoredAgentConfigSchema.safeParse({
      ...base,
      models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: ['fast'] },
    });
    expect(missingPreferred.success).toBe(false);
    if (!missingPreferred.success) {
      expect(missingPreferred.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['models', 'preferredLogicalModelId'],
          message: 'The preferred logical model must be included in the allowed model list.',
        })
      );
    }

    expect(
      AuthoredAgentConfigSchema.safeParse({
        ...base,
        models: {
          preferredLogicalModelId: 'reasoning',
          allowedLogicalModelIds: ['reasoning', 'reasoning'],
        },
      }).success
    ).toBe(false);
  });

  it('rejects duplicate profile, credential, requirement, filesystem, and network ids and forbidden authority sections', () => {
    const base = validAgentConfig();
    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...base,
        profiles: [{ id: 'dup' }, { id: 'dup' }],
      })
    ).toThrow('Duplicate Agent profile: dup.');

    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...base,
        sandbox: {
          ...base.sandbox,
          credentialDeclarations: [
            {
              id: 'cred_1',
              purpose: 'Authenticate tool A.',
              requirementId: 'req-1',
              targetEnvVarName: 'TOKEN_A',
              visibility: 'runtime-env',
            },
            {
              id: 'cred_1',
              purpose: 'Authenticate tool B.',
              requirementId: 'req-2',
              targetEnvVarName: 'TOKEN_B',
              visibility: 'runtime-env',
            },
          ],
        },
      })
    ).toThrow('Duplicate credential declaration: cred_1.');

    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...base,
        sandbox: {
          ...base.sandbox,
          credentialDeclarations: [
            {
              id: 'cred_1',
              purpose: 'Authenticate tool A.',
              requirementId: 'req-dup',
              targetEnvVarName: 'TOKEN_A',
              visibility: 'runtime-env',
            },
            {
              id: 'cred_2',
              purpose: 'Authenticate tool B.',
              requirementId: 'req-dup',
              targetEnvVarName: 'TOKEN_B',
              visibility: 'runtime-env',
            },
          ],
        },
      })
    ).toThrow('Duplicate credential requirement: req-dup.');

    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...base,
        sandbox: {
          ...base.sandbox,
          filesystem: [
            { id: 'fs_dup', targetPath: '/workspace/a', access: 'read-only', purpose: 'Read A.' },
            { id: 'fs_dup', targetPath: '/workspace/b', access: 'read-only', purpose: 'Read B.' },
          ],
        },
      })
    ).toThrow('Duplicate sandbox filesystem declaration: fs_dup.');

    expect(() =>
      AuthoredAgentConfigSchema.parse({
        ...base,
        sandbox: {
          ...base.sandbox,
          network: [
            base.sandbox.network[0]!,
            { ...base.sandbox.network[0]!, host: 'other.example.com' },
          ],
        },
      })
    ).toThrow('Duplicate sandbox network declaration: runtime_api.');

    for (const forbidden of ['vault', 'policy', 'providers', 'tools', 'scale'] as const) {
      expect(
        AuthoredAgentConfigSchema.safeParse({ ...base, [forbidden]: {} }).success,
        forbidden
      ).toBe(false);
    }
  });

  it('validates placement-neutral worker credential file bindings, non-overlapping sandbox paths, and receipts', () => {
    const binding = {
      declarationId: 'decl_1',
      planId: 'plan_1',
      receiptId: 'rcpt_1',
      material: {
        referenceId: 'vault_00000000-0000-7000-8000-000000000001',
        version: 1,
        format: WORKER_CREDENTIAL_FILE_REQUIREMENT.format,
      },
      target: { kind: 'file' as const, path: '/sandbox/.config/tool/auth.json' },
      access: WORKER_CREDENTIAL_FILE_REQUIREMENT.access,
      requiredProtection: { ...WORKER_CREDENTIAL_FILE_REQUIREMENT.requiredProtection },
    };

    expect(WorkerCredentialBindingsSchema.parse([binding])).toEqual([binding]);

    const receipt = {
      declarationId: 'decl_1',
      planId: 'plan_1',
      receiptId: 'rcpt_1',
      materialVersion: 1,
      access: 'read-only' as const,
      realizedProtection: { ...WORKER_CREDENTIAL_FILE_REQUIREMENT.requiredProtection },
    };
    expect(WorkerCredentialReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(
      WorkerCredentialReceiptSchema.safeParse({
        ...receipt,
        realizedProtection: { ...receipt.realizedProtection, ephemeral: false },
      }).success
    ).toBe(false);

    for (const badPath of [
      '/workspace/creds.json',
      '/sandbox/openkit',
      '/sandbox/openkit/creds.json',
      '/sandbox/../creds.json',
      '/sandbox/./creds.json',
      '/sandbox//creds.json',
      '/sandbox/creds\\file.json',
      '/sandbox/creds\u0000.json',
    ]) {
      expect(
        WorkerCredentialBindingsSchema.safeParse([
          { ...binding, target: { kind: 'file', path: badPath } },
        ]).success,
        badPath
      ).toBe(false);
    }

    // Rejects overlapping target paths, duplicate identities, and control characters in identities.
    expect(() =>
      WorkerCredentialBindingsSchema.parse([
        binding,
        {
          ...binding,
          declarationId: 'decl_2',
          planId: 'plan_2',
          receiptId: 'rcpt_2',
          target: { kind: 'file', path: '/sandbox/.config/tool/auth.json/nested' },
        },
      ])
    ).toThrow(
      'Credential bindings require unique identities and nonoverlapping canonical targets.'
    );

    expect(() =>
      WorkerCredentialBindingsSchema.parse([
        binding,
        {
          ...binding,
          planId: 'plan_2',
          receiptId: 'rcpt_2',
          target: { kind: 'file', path: '/sandbox/.config/other.json' },
        },
      ])
    ).toThrow(
      'Credential bindings require unique identities and nonoverlapping canonical targets.'
    );

    expect(() =>
      WorkerCredentialBindingsSchema.parse([{ ...binding, declarationId: 'decl\u0007control' }])
    ).toThrow(
      'Credential bindings require unique identities and nonoverlapping canonical targets.'
    );
  });
});
