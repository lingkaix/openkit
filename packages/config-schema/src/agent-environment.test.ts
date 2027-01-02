import { createHash } from 'node:crypto';
import { WORKER_RUNTIME_PROVENANCE_FEATURE as WORKER_PROTOCOL_RUNTIME_PROVENANCE_FEATURE } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';

import {
  AgentEnvironmentBinarySchema,
  AgentEnvironmentCapabilitiesSchema,
  AgentEnvironmentControlAdapterSchema,
  AgentEnvironmentCredentialDeclarationSchema,
  AgentEnvironmentLlmSchema,
  AgentEnvironmentMcpServerSchema,
  AgentEnvironmentPackageSchema,
  AgentEnvironmentRuntimeCommandSchema,
  AgentEnvironmentRuntimeSchema,
  AgentEnvironmentSupplySchema,
  isNonPublicWorkerSandboxNetworkHost,
  OPENKIT_WORKER_CONTROL_POST_PATHS,
  RetainedAgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
  validateAgentEnvironmentPackageForBackend,
  WORKER_RUNTIME_PROVENANCE_FEATURE,
  WorkerGovernanceBackendCapabilitiesSchema,
  WorkerSandboxAccessSchema,
  WorkerSandboxNetworkGrantSchema,
} from './index.js';

/**
 * Creates a valid NanoHost-targeted package fixture with local Integration bindings.
 *
 * @returns Agent environment package fixture.
 */
function openshellPackageFixture() {
  return {
    schemaVersion: 1,
    packageId: 'aepkg_demo',
    snapshotId: 'aepsnap_demo',
    createdAt: '2026-06-16T00:00:00.000Z',
    scope: {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      launchId: 'launch_00000000-0000-7860-9e37-d1a60b30c856',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      requestId: 'req_demo',
    },
    agent: {
      agentId: 'agent_codex_container',
      profileId: 'coder',
      displayName: 'Codex Worker',
      runtimeKind: 'codex',
      runtimeVersion: '0.153.4',
      profileKind: 'coder',
      instructions: [],
      capabilityRequests: ['llm', 'shell', 'filesystem', 'network', 'artifacts'],
    },
    runtime: {
      image: {
        kind: 'reference',
        ref: 'ghcr.io/openkit/codex-worker:2026-06-16',
        pullPolicy: 'if-not-present',
      },
      binaries: [
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'node', path: '/usr/local/bin/node' },
        { id: 'codex', path: '/usr/local/bin/codex' },
        { id: 'codex-native', path: '/usr/local/lib/codex/bin/codex' },
        { id: 'git', path: '/usr/bin/git' },
      ],
      command: {
        argv: ['openkit-worker-shim'],
        workingDirectory: '/workspace/repo',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
      process: {
        user: 'openkit-worker',
        group: 'openkit-worker',
        umask: '0022',
      },
      session: {
        reuse: 'never',
        resumeHandleRef: null,
      },
    },
    workspace: {
      root: '/workspace',
      inputs: [
        {
          id: 'repo',
          kind: 'directory',
          source: {
            kind: 'host-dir',
            pathRef: 'workspace://files/repo',
          },
          target: '/workspace/repo',
          access: 'read-write',
        },
      ],
      generatedFiles: [],
      outputs: [
        {
          id: 'default-output',
          path: '/workspace/output',
          registerAsArtifacts: true,
          retention: 'sync-on-turn-end',
        },
      ],
    },
    supply: {
      skills: [
        {
          id: 'repo-guidelines',
          version: '1.0.0',
          sourceRef: 'server:skills/repo-guidelines',
          target:
            '/openkit/sessions/launch_00000000-0000-76aa-9543-aa11abd11aa9/supply/inputs/repo-guidelines',
          allowedRuntimeAdapters: ['codex'],
          allowedWorkspaceScopes: ['workspace'],
          integrity: { sha256: 'sha256-repo-guidelines-v1' },
          materialization: {
            kind: 'filesystem-copy',
            targetPath:
              '/openkit/sessions/launch_00000000-0000-76aa-9543-aa11abd11aa9/supply/inputs/repo-guidelines',
          },
          policyRefIds: ['policy_worker_skill_repo_guidelines'],
          reviewStatus: 'approved',
          secretRefIds: [],
        },
      ],
      mcpServers: [
        {
          id: 'github',
          catalogDigest: `sha256:${'a'.repeat(64)}`,
          componentVersionDigest: `sha256:${'b'.repeat(64)}`,
          bindingRevision: 1,
          bindingScope: 'workspace',
          lineage: {
            pluginMemberKey: 'mcp/github',
            pluginVersionDigest: `sha256:${'c'.repeat(64)}`,
          },
          allowedTools: ['repos.get', 'issues.list'],
          schemaPolicy: 'tracking',
          pinnedSchemaSnapshotId: null,
        },
      ],
      services: [],
    },
    control: {
      protocol: 'openkit-worker-control-v1',
      mode: 'sandbox-integration',
      bindings: {
        capabilities: {
          pathPrefix: '/capabilities/',
          tokenRef: 'runtime://openkit/capability-token',
        },
        inference: {
          pathPrefix: '/inference/',
          tokenRef: 'runtime://openkit/inference-token',
        },
        workerControl: {
          pathPrefix: '/worker-control/',
          tokenRef: 'runtime://openkit/worker-control-token',
        },
      },
      transcript: {
        root: '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64',
        eventsPath:
          '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/events.jsonl',
        itemsPath:
          '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/items.jsonl',
        flush: 'line',
        import: 'turn-end',
        required: true,
      },
      channels: {
        events: 'batch',
        artifacts: 'batch',
        heartbeats: true,
        logs: 'summary-only',
      },
      events: ['worker.ready', 'turn.started', 'item.created', 'turn.completed'],
      adapter: {
        kind: 'openkit-worker-shim',
        targetRuntime: 'codex',
      },
    },
    capabilities: {
      protocol: 'openkit-worker-capability-v1',
      mode: 'disabled',
      routes: [],
    },
    vault: {
      references: [
        {
          id: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
          kind: 'secret-ref',
          secretRef: 'vault://github/read',
        },
      ],
      grants: [
        {
          id: 'grant_00000000-0000-7d98-b1e4-8d2f442e5137',
          vaultRefId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
          scope: 'launch',
          expiresAt: '2026-06-16T01:00:00.000Z',
        },
      ],
    },
    policy: {
      snapshotId: 'worker_turn_launch_policy',
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', rules: [] },
      process: { default: 'deny', rules: [] },
      inference: { allowedProviderInstanceIds: ['provider_github_read'] },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'gateway',
      preferredLogicalModelId: 'gpt-5',
      routes: [
        {
          id: 'default-openai',
          providerInstanceId: 'provider_openai_default',
          model: 'gpt-5',
          endpoint: {
            kind: 'openai-compatible',
            upstream: {
              kind: 'nanocore-gateway',
            },
          },
          credentialVisibility: 'placeholder',
        },
      ],
    },
    resources: {
      cpu: { maxCores: 2 },
      memory: { maxBytes: 4_294_967_296 },
      wallClock: { maxSeconds: 3600 },
    },
    observability: {
      captureCoverage: { scope: 'server', value: 'off' },
      audit: { required: true, formats: { preferred: 'ocsf-json' } },
      evidence: { collectBackendLogs: true, collectSessionFiles: true },
    },
    backend: {
      preferred: 'openshell',
      allowedKinds: ['openshell'],
      requiredCapabilities: [
        'container',
        'transcript-sink',
        'network-policy',
        'worker-control',
        'provider-attachments',
        'credential-placeholder',
        'nanocore-inference-upstream',
        'audit-export',
      ],
      degrade: {
        allowHostMode: false,
        allowMissingAudit: false,
      },
    },
    extensions: {},
  };
}

/**
 * Creates a package that requires the trusted worker-inference relay.
 *
 * @returns Relay-required agent environment package fixture.
 */
function trustedWorkerInferenceRelayPackageFixture(): Record<string, unknown> {
  const fixture = openshellPackageFixture() as Record<string, unknown>;
  const backend = fixture.backend as Record<string, unknown>;
  const policy = fixture.policy as Record<string, unknown>;
  const supply = fixture.supply as Record<string, unknown>;

  return {
    ...fixture,
    backend: {
      ...backend,
      requiredCapabilities: [
        ...(backend.requiredCapabilities as string[]),
        'trusted-worker-inference-relay',
      ],
    },
    credentials: { declarations: [] },
    llm: {
      mode: 'gateway',
      preferredLogicalModelId: 'openai/gpt-5.2',
      routes: [
        {
          credentialVisibility: 'placeholder',
          endpoint: {
            kind: 'openai-compatible',
            upstream: {
              kind: 'nanocore-gateway',
            },
          },
          id: 'worker-inference',
          model: 'openai/gpt-5.2',
          providerInstanceId: 'openkit-gateway',
        },
      ],
    },
    policy: {
      ...policy,
      inference: { mode: 'gateway' },
      network: {
        default: 'deny',
        enforcement: 'openshell',
        rules: [],
      },
    },
    supply: { ...supply, mcpServers: [] },
    vault: { grants: [], references: [] },
  };
}

/**
 * Creates a relay-required package that declares bounded runtime provenance outputs.
 *
 * @returns Runtime provenance package fixture.
 */
function runtimeProvenancePackageFixture(): Record<string, unknown> {
  const fixture = trustedWorkerInferenceRelayPackageFixture();
  const backend = fixture.backend as Record<string, unknown>;
  const control = fixture.control as Record<string, unknown>;
  const transcript = control.transcript as Record<string, unknown>;

  return {
    ...fixture,
    backend: {
      ...backend,
      requiredCapabilities: [
        ...(backend.requiredCapabilities as string[]),
        'worker.runtime-provenance.v1',
      ],
    },
    control: {
      ...control,
      transcript: {
        ...transcript,
        root: '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64',
        eventsPath:
          '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/events.jsonl',
        itemsPath:
          '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/items.jsonl',
        runtimeProvenance: {
          rawStreamsRoot:
            '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/raw',
          streamManifestPath:
            '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/raw-streams.json',
          nativeOriginIndexPath:
            '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/native-origin-index.jsonl',
          maxTotalBytes: 268_435_456,
          maxStreamCount: 64,
        },
      },
    },
  };
}

describe('agent environment package schema', () => {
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
    const fixture = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    const content = 'FROM scratch';
    const result = AgentEnvironmentPackageSchema.safeParse({
      ...fixture,
      runtime: {
        ...fixture.runtime,
        image: {
          arguments: {},
          argumentsDigest: 'sha256:arguments',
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

  it.each([
    { kind: 'user', id: 'usr_01890f3e-0000-7000-8000-000000000001' },
    {
      kind: 'agent',
      id: 'agent_fixture',
      responsibleUserId: 'usr_01890f3e-0000-7000-8000-000000000001',
    },
    { kind: 'integration', id: 'integration_fixture', responsibleUserId: null },
    { kind: 'system', id: 'system_fixture', responsibleUserId: null },
    {
      kind: 'automation',
      id: 'auto_01890f3e-0000-7000-8000-000000000001',
      responsibleUserId: 'usr_01890f3e-0000-7000-8000-000000000001',
    },
  ])('retains every accepted $kind actor branch while stripping descriptive additions', (actor) => {
    const base = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    const parsed = RetainedAgentEnvironmentPackageSchema.parse({
      ...base,
      scope: { ...base.scope, triggerActor: { ...actor, description: 'Synthetic retained note' } },
    });
    expect(parsed.scope.triggerActor).toEqual(actor);
    const invalid =
      actor.kind === 'automation'
        ? { ...actor, id: 'ws_01890f3e-0000-7000-8000-000000000001' }
        : { ...actor, kind: 'unknown' };
    expect(
      RetainedAgentEnvironmentPackageSchema.safeParse({
        ...base,
        scope: { ...base.scope, triggerActor: invalid },
      }).success
    ).toBe(false);
  });

  it.each(['server', 'workspace', 'task'])(
    'preserves the admitted %s capture binding independently of provenance',
    (scope) => {
      const fixture = openshellPackageFixture() as Record<string, unknown>;
      const observability = fixture.observability as Record<string, unknown>;
      for (const value of ['off', 'on']) {
        const captureCoverage = { scope, value };
        const parsed = AgentEnvironmentPackageSchema.parse({
          ...fixture,
          observability: { ...observability, captureCoverage },
        });
        expect(parsed.observability).toMatchObject({ captureCoverage });
        expect(parsed.backend.requiredCapabilities).not.toContain(
          WORKER_RUNTIME_PROVENANCE_FEATURE
        );
      }
    }
  );

  it.each([
    undefined,
    null,
    {},
    { scope: 'server' },
    { value: 'off' },
    { scope: 'thread', value: 'on' },
    { scope: 'server', value: 'enabled' },
    { scope: 'server', value: 'off', mutable: true },
  ])('rejects a missing or malformed immutable capture binding %#', (captureCoverage) => {
    const fixture = openshellPackageFixture() as Record<string, unknown>;
    const observability = fixture.observability as Record<string, unknown>;
    expect(
      AgentEnvironmentPackageSchema.safeParse({
        ...fixture,
        observability: { ...observability, captureCoverage },
      }).success
    ).toBe(false);
  });

  it('accepts only embedded AEP schemaVersion 1', () => {
    const current = openshellPackageFixture() as Record<string, unknown>;

    expect(AgentEnvironmentPackageSchema.parse(current).schemaVersion).toBe(1);
    for (const schemaVersion of [undefined, 2, 3, 4]) {
      const candidate = { ...current };
      if (schemaVersion === undefined) delete candidate.schemaVersion;
      else candidate.schemaVersion = schemaVersion;
      expect(AgentEnvironmentPackageSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it('accepts exactly one reference or immutable bounded build image projection', () => {
    const runtime = (openshellPackageFixture() as { runtime: Record<string, unknown> }).runtime;
    const dockerfile = 'FROM node:24.16.0-bookworm-slim';
    const reference = {
      kind: 'reference',
      pullPolicy: 'if-not-present',
      ref: 'ghcr.io/openkit/codex-worker:2026-08-09',
    };
    const build = {
      arguments: { NODE_VERSION: '24.16.0' },
      argumentsDigest: 'sha256:arguments',
      contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      contextRef: 'build-context://empty/v1',
      egress: [{ host: 'registry.npmjs.org', port: 443 }],
      input: {
        content: dockerfile,
        digest: `sha256:${createHash('sha256').update(dockerfile).digest('hex')}`,
        kind: 'dockerfile',
      },
      kind: 'build',
      layerLimit: 128,
      outputLimitBytes: 21_474_836_480,
      timeLimitSeconds: 1800,
    };

    expect(AgentEnvironmentRuntimeSchema.safeParse({ ...runtime, image: reference }).success).toBe(
      true
    );
    expect(AgentEnvironmentRuntimeSchema.safeParse({ ...runtime, image: build }).success).toBe(
      true
    );
    const recordedDockerfile = 'é'.repeat(965_971);
    expect(Buffer.byteLength(recordedDockerfile)).toBe(1_931_942);
    expect(
      AgentEnvironmentRuntimeSchema.safeParse({
        ...runtime,
        image: {
          ...build,
          input: {
            content: recordedDockerfile,
            digest: `sha256:${createHash('sha256').update(recordedDockerfile).digest('hex')}`,
            kind: 'dockerfile',
          },
        },
      }).success
    ).toBe(true);
    expect(
      AgentEnvironmentRuntimeSchema.safeParse({
        ...runtime,
        image: {
          ...build,
          input: { ...build.input, digest: `sha256:${'0'.repeat(64)}` },
        },
      }).success
    ).toBe(false);
    expect(
      AgentEnvironmentRuntimeSchema.safeParse({
        ...runtime,
        image: { ...build, layerLimit: 1, outputLimitBytes: 1, timeLimitSeconds: 1 },
      }).success
    ).toBe(true);
    for (const image of [
      {},
      { ...reference, ...build },
      { ...build, contextRef: undefined },
      { ...build, contextDigest: undefined },
      { ...build, contextRef: 'workspace://build-context' },
      { ...build, contextRef: 'build-context://empty/v2' },
      { ...build, contextDigest: `sha256:${'a'.repeat(64)}` },
      {
        ...build,
        contextDigest: `sha256:${'a'.repeat(64)}`,
        contextRef: 'build-context://empty/v2',
      },
      { ...build, egress: [] },
      { ...build, egress: [{ host: '*', port: 443 }] },
      { ...build, pullPolicy: 'always' },
      { ...build, arguments: { NPM_TOKEN: 'secret://npm' } },
      { ...build, layerLimit: 129 },
      { ...build, outputLimitBytes: 21_474_836_481 },
      { ...build, timeLimitSeconds: 1801 },
      { ...build, egress: [{ host: 'registry.npmjs.org' }] },
      { ...build, layerLimit: 0 },
      { ...build, outputLimitBytes: 0 },
      { ...build, timeLimitSeconds: 0 },
      { ...build, layerLimit: undefined },
      { ...build, outputLimitBytes: undefined },
      { ...build, timeLimitSeconds: undefined },
    ]) {
      expect
        .soft(AgentEnvironmentRuntimeSchema.safeParse({ ...runtime, image }).success)
        .toBe(false);
    }
  });

  it('accepts only version 1 package scope with one exact trigger actor', () => {
    const fixture = openshellPackageFixture() as Record<string, unknown>;
    const scope = fixture.scope as Record<string, unknown>;
    const parsed = AgentEnvironmentPackageSchema.parse(fixture);

    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.scope.triggerActor).toEqual({
      kind: 'user',
      id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    });
    expect(
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        scope: {
          ...scope,
          triggerActor: {
            kind: 'automation',
            id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
            responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
          },
        },
      }).scope.triggerActor
    ).toEqual({
      kind: 'automation',
      id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
      responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    });
    expect(AgentEnvironmentPackageSchema.safeParse({ ...fixture, schemaVersion: 4 }).success).toBe(
      false
    );
    expect(AgentEnvironmentPackageSchema.safeParse({ ...fixture, schemaVersion: 2 }).success).toBe(
      false
    );
    expect(
      AgentEnvironmentPackageSchema.safeParse({
        ...fixture,
        scope: { ...scope, triggerActor: undefined },
      }).success
    ).toBe(false);

    for (const legacyKey of ['userId', 'automationId', 'organizationId']) {
      expect(
        AgentEnvironmentPackageSchema.safeParse({
          ...fixture,
          scope: { ...scope, [legacyKey]: `${legacyKey}_legacy` },
        }).success
      ).toBe(false);
    }
  });

  it('accepts explicit worker sandbox access declarations', () => {
    expect(
      WorkerSandboxAccessSchema.parse({
        credentialDeclarations: [
          {
            id: 'registry_token',
            targetEnvVarName: 'NPM_TOKEN',
            vaultGrantId: 'grant_00000000-0000-796e-9496-5f944b238610',
            visibility: 'runtime-env',
          },
        ],
        filesystem: [
          {
            access: 'read-write',
            id: 'build_cache',
            purpose: 'Build cache',
            scope: 'session',
            targetPath: '/sandbox/.cache/build',
          },
        ],
        network: [
          {
            access: 'read-write',
            binaries: ['/usr/bin/npm'],
            host: 'registry.npmjs.org',
            id: 'npm_registry',
            port: 443,
            protocol: 'rest',
            purpose: 'Install package dependencies',
          },
          {
            binaries: ['/usr/bin/git'],
            host: 'github.com',
            id: 'github_git_read',
            port: 443,
            protocol: 'rest',
            purpose: 'Clone and fetch Git repositories',
            rules: [
              { method: 'GET', path: '/**/info/refs*' },
              { method: 'POST', path: '/**/git-upload-pack' },
            ],
          },
        ],
      })
    ).toEqual(
      expect.objectContaining({
        credentialDeclarations: [expect.objectContaining({ id: 'registry_token' })],
        filesystem: [expect.objectContaining({ id: 'build_cache' })],
        network: expect.arrayContaining([
          expect.objectContaining({ id: 'npm_registry' }),
          expect.objectContaining({ id: 'github_git_read' }),
        ]),
      })
    );
    expect(
      WorkerSandboxAccessSchema.parse({
        network: [
          {
            binaries: ['/usr/bin/curl'],
            host: 'fcdn.example.com',
            id: 'normal_fc_domain',
            port: 443,
            purpose: 'Normal public host',
          },
        ],
      })
    ).toMatchObject({
      network: [expect.objectContaining({ host: 'fcdn.example.com' })],
    });
  });

  it('rejects ambiguous or unsupported exact worker sandbox REST rules', () => {
    const base = {
      binaries: ['/usr/bin/git'],
      host: 'github.com',
      id: 'github_git_read',
      port: 443,
      protocol: 'rest',
      purpose: 'Clone and fetch Git repositories',
      rules: [{ method: 'GET', path: '/**/info/refs*' }],
    };

    expect(() =>
      WorkerSandboxAccessSchema.parse({
        network: [{ ...base, access: 'read-only' }],
      })
    ).toThrow();
    expect(() =>
      WorkerSandboxAccessSchema.parse({
        network: [{ ...base, protocol: 'https' }],
      })
    ).toThrow();
    for (const rules of [
      [{ method: 'DELETE', path: '/repo' }],
      [{ method: 'GET', path: 'relative/path' }],
      [{ method: 'GET', path: '/repo\nreceive-pack' }],
      [],
    ]) {
      expect(() =>
        WorkerSandboxAccessSchema.parse({
          network: [{ ...base, rules }],
        })
      ).toThrow();
    }
  });

  it('rejects unsafe worker sandbox access declarations', () => {
    const grant = {
      binaries: ['/usr/local/bin/node'],
      host: 'api.example.com',
      id: 'egress',
      port: 443,
      purpose: 'Governed egress',
    };
    expect(WorkerSandboxAccessSchema.safeParse({ network: [grant] }).success).toBe(true);
    for (const host of ['*.example.com', '10.0.0.1', '::1', '[::1]', 'fd00::1']) {
      expect(
        WorkerSandboxAccessSchema.safeParse({ network: [{ ...grant, host }] }).error?.issues,
        host
      ).toEqual([expect.objectContaining({ path: ['network', 0, 'host'] })]);
    }

    expect(() =>
      WorkerSandboxAccessSchema.parse({
        filesystem: [
          {
            access: 'read-write',
            id: 'server_data',
            purpose: 'Server data',
            targetPath: '/openkit/server/data',
          },
        ],
      })
    ).toThrow();

    for (const targetPath of [
      '/openkit/config',
      '/openkit/sessions',
      '/openkit/sessions/launch_00000000-0000-75c4-8f9b-15087ed5df6e/context',
    ]) {
      expect(() =>
        WorkerSandboxAccessSchema.parse({
          filesystem: [
            { access: 'read-write', id: 'core_config', purpose: 'Core config', targetPath },
          ],
        })
      ).toThrow();
    }

    for (const readOnlyRoot of [
      '/usr',
      '/lib',
      '/proc',
      '/dev/urandom',
      '/app',
      '/etc',
      '/opt',
      '/var/log',
    ]) {
      for (const targetPath of ['/', readOnlyRoot, `${readOnlyRoot}/nested`]) {
        expect(() =>
          WorkerSandboxAccessSchema.parse({
            filesystem: [
              { access: 'read-write', id: 'immutable', purpose: 'Immutable path', targetPath },
            ],
          })
        ).toThrow();
      }
    }

    expect(() =>
      WorkerSandboxAccessSchema.parse({
        filesystem: [
          {
            access: 'read-write',
            id: 'aliased',
            purpose: 'Aliased path',
            targetPath: '/sandbox/../opt',
          },
        ],
      })
    ).toThrow();

    expect(() =>
      WorkerSandboxAccessSchema.parse({
        filesystem: [
          {
            access: 'read-write',
            id: 'ws_00000000-0000-7d5d-8f65-dbe6c4bd0d3a',
            purpose: 'Workspace cache',
            targetPath: '/workspace/.cache',
          },
          {
            access: 'read-only',
            id: 'python_supply',
            purpose: 'Python supply',
            targetPath: '/opt/openkit/venv',
          },
        ],
      })
    ).not.toThrow();
  });

  it('accepts worker credential access declarations for provider, runtime file, and runtime env', () => {
    expect(
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'foo_api',
        provider: {
          credentialKey: 'FOO_API_KEY',
          instanceId: 'provider_foo_api',
          profileId: 'okp-local-foo-api-v1',
          type: 'generic',
        },
        vaultGrantId: 'grant_00000000-0000-7d22-ae13-a30bf74a22d5',
        visibility: 'sandbox-provider',
      })
    ).toMatchObject({ id: 'foo_api', visibility: 'sandbox-provider' });

    expect(
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'bar_config',
        targetPath: '/sandbox/.config/bar/credentials.json',
        vaultGrantId: 'grant_00000000-0000-7996-b400-20237e93aeb3',
        visibility: 'runtime-file',
      })
    ).toMatchObject({ targetPath: '/sandbox/.config/bar/credentials.json' });

    expect(
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'legacy_cli_key',
        targetEnvVarName: 'LEGACY_API_KEY',
        vaultGrantId: 'grant_00000000-0000-780b-9bcb-1d11752198db',
        visibility: 'runtime-env',
      })
    ).toMatchObject({ targetEnvVarName: 'LEGACY_API_KEY' });
  });

  it('rejects malformed worker credential access declarations', () => {
    expect(() =>
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'missing_provider',
        vaultGrantId: 'grant_00000000-0000-7725-8e8e-b0289d7f01c4',
        visibility: 'sandbox-provider',
      })
    ).toThrow();

    expect(() =>
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'old_provider_name',
        provider: {
          credentialKey: 'OLD_API_KEY',
          instanceId: 'provider_old_api',
          profileId: 'okp-local-old-api-v1',
          type: 'generic',
        },
        vaultGrantId: 'grant_00000000-0000-7798-96b1-41c1983c2ea9',
        visibility: 'openshell-provider-proxy',
      })
    ).toThrow();

    expect(() =>
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'relative_file',
        targetPath: 'relative/path.json',
        vaultGrantId: 'grant_00000000-0000-7308-b239-54fd56841c9f',
        visibility: 'runtime-file',
      })
    ).toThrow();

    expect(() =>
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'bad_env',
        targetEnvVarName: 'bad-env',
        vaultGrantId: 'grant_00000000-0000-7ae0-97d2-18f30aed2117',
        visibility: 'runtime-env',
      })
    ).toThrow();

    expect(() =>
      AgentEnvironmentCredentialDeclarationSchema.parse({
        id: 'inline_secret',
        token: 'ghp_FAKE_85b7',
        vaultGrantId: 'grant_00000000-0000-719c-b513-7cac61e31ec9',
        visibility: 'runtime-env',
        targetEnvVarName: 'INLINE_SECRET',
      })
    ).toThrow();
  });

  it('rejects duplicate worker credential declaration ids and targets in package snapshots', () => {
    const packageFixture = openshellPackageFixture();

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...packageFixture,
        credentials: {
          declarations: [
            {
              id: 'dup',
              targetEnvVarName: 'DUPLICATE_SECRET',
              vaultGrantId: 'grant_00000000-0000-70f3-9fb5-882dd7cf73ef',
              visibility: 'runtime-env',
            },
            {
              id: 'dup',
              targetEnvVarName: 'OTHER_SECRET',
              vaultGrantId: 'grant_00000000-0000-7ef9-ae35-6acc0e2d8c64',
              visibility: 'runtime-env',
            },
          ],
        },
      })
    ).toThrow();

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...packageFixture,
        credentials: {
          declarations: [
            {
              id: 'one',
              targetPath: '/sandbox/.config/shared.json',
              vaultGrantId: 'grant_00000000-0000-70f3-9fb5-882dd7cf73ef',
              visibility: 'runtime-file',
            },
            {
              id: 'two',
              targetPath: '/sandbox/.config/shared.json',
              vaultGrantId: 'grant_00000000-0000-7ef9-ae35-6acc0e2d8c64',
              visibility: 'runtime-file',
            },
          ],
        },
      })
    ).toThrow();
  });

  it('accepts a NanoHost-targeted package with fail-closed local Integration bindings', () => {
    const parsed = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());

    expect(parsed.control).toMatchObject({
      mode: 'sandbox-integration',
      bindings: {
        capabilities: {
          pathPrefix: '/capabilities/',
          tokenRef: 'runtime://openkit/capability-token',
        },
        inference: {
          pathPrefix: '/inference/',
          tokenRef: 'runtime://openkit/inference-token',
        },
        workerControl: {
          pathPrefix: '/worker-control/',
          tokenRef: 'runtime://openkit/worker-control-token',
        },
      },
      channels: {
        artifacts: 'batch',
        events: 'batch',
      },
    });
    expect(parsed.control).not.toHaveProperty('commands');
    expect(parsed.control).not.toHaveProperty('endpoint');
    expect(parsed.control).not.toHaveProperty('auth');
    expect(parsed.control.transcript?.itemsPath).toBe(
      '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/items.jsonl'
    );
    expect(parsed.supply.skills[0]).toMatchObject({
      id: 'repo-guidelines',
      reviewStatus: 'approved',
      materialization: { kind: 'filesystem-copy' },
    });
    expect(parsed.supply.mcpServers[0]).toMatchObject({
      id: 'github',
      allowedTools: ['repos.get', 'issues.list'],
      catalogDigest: `sha256:${'a'.repeat(64)}`,
      schemaPolicy: 'tracking',
    });
    expect(parsed.capabilities).toEqual({
      mode: 'disabled',
      protocol: 'openkit-worker-capability-v1',
      routes: [],
    });
    expect(parsed.llm.routes[0]?.endpoint).not.toHaveProperty('workerBaseUrl');
    expect(parsed.policy.snapshotId).toBe('worker_turn_launch_policy');
  });

  it('ignores an additive transcript field no longer processed by this reader', () => {
    const fixture = openshellPackageFixture() as {
      control: { transcript: Record<string, unknown> };
    };
    fixture.control.transcript.artifactsPath = '/openkit/session/artifacts.jsonl';

    const parsed = AgentEnvironmentPackageSchema.parse(fixture);

    expect(parsed.control.transcript).not.toHaveProperty('artifactsPath');
    expect(parsed.control.transcript.itemsPath).toBe(
      '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/items.jsonl'
    );
  });

  it('rejects an unknown value in a known transcript core field', () => {
    const fixture = openshellPackageFixture() as {
      control: { transcript: Record<string, unknown> };
    };
    fixture.control.transcript.flush = 'incremental';

    expect(AgentEnvironmentPackageSchema.safeParse(fixture).success).toBe(false);
  });

  it('requires a nonempty runtime-owned list of absolute binaries', () => {
    const fixture = openshellPackageFixture() as Record<string, unknown>;
    const runtime = fixture.runtime as Record<string, unknown>;
    const policy = fixture.policy as Record<string, unknown>;
    const network = policy.network as Record<string, unknown>;
    const runtimeWithoutBinaries = { ...runtime };
    delete runtimeWithoutBinaries.binaries;

    expect
      .soft(
        [runtimeWithoutBinaries, { ...runtime, binaries: [] }].every(
          (candidate) => !AgentEnvironmentRuntimeSchema.safeParse(candidate).success
        )
      )
      .toBe(true);
    expect
      .soft(AgentEnvironmentBinarySchema.safeParse({ id: 'codex', path: 'codex' }).success)
      .toBe(false);
    expect
      .soft(
        AgentEnvironmentPackageSchema.safeParse({
          ...fixture,
          policy: {
            ...policy,
            network: {
              ...network,
              rules: [
                {
                  action: 'allow',
                  binaries: ['/usr/bin/undeclared'],
                  host: 'github.com',
                  id: 'github-read',
                  port: 443,
                  protocol: 'rest',
                  rules: [{ method: 'GET', path: '/**' }],
                },
              ],
            },
          },
        }).success
      )
      .toBe(false);
  });

  it('accepts only the fixed generic shim command', () => {
    const command = {
      argv: ['openkit-worker-shim'],
      workingDirectory: '/workspace/repo',
    };

    expect(
      AgentEnvironmentRuntimeCommandSchema.safeParse({
        ...command,
        argv: ['codex', 'exec'],
      }).success
    ).toBe(false);
  });

  it('rejects runtime-specific control adapter kinds', () => {
    const control = (openshellPackageFixture() as Record<string, unknown>).control as Record<
      string,
      unknown
    >;
    const adapter = control.adapter as Record<string, unknown>;

    expect(
      AgentEnvironmentControlAdapterSchema.safeParse({
        ...adapter,
        kind: 'openkit-codex-shim',
      }).success
    ).toBe(false);
  });

  it('accepts optional strict model parameters with the full canonical modality vocabulary', () => {
    const llm = (openshellPackageFixture() as Record<string, unknown>).llm as {
      routes: Record<string, unknown>[];
    };
    const modelParameters = {
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      inputModalities: ['text', 'image', 'audio', 'video', 'pdf'],
      reasoning: false,
    };
    const parsed = AgentEnvironmentLlmSchema.safeParse({
      ...llm,
      routes: [{ ...llm.routes[0], modelParameters }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw parsed.error;
    expect(parsed.data.routes[0]).toHaveProperty('modelParameters', modelParameters);
    expect(AgentEnvironmentLlmSchema.safeParse(llm).success).toBe(true);

    for (const invalid of [
      { ...modelParameters, contextWindow: 0 },
      { ...modelParameters, maxOutputTokens: 1.5 },
      { ...modelParameters, inputModalities: ['unknown'] },
      { ...modelParameters, reasoning: undefined },
      { ...modelParameters, cost: 0 },
    ]) {
      expect(
        AgentEnvironmentLlmSchema.safeParse({
          ...llm,
          routes: [{ ...llm.routes[0], modelParameters: invalid }],
        }).success
      ).toBe(false);
    }
  });

  it('requires a nonempty uniquely identified resolved LLM route list', () => {
    const llm = (openshellPackageFixture() as Record<string, unknown>).llm as {
      routes: unknown[];
    };

    for (const routes of [[], [llm.routes[0], llm.routes[0]]]) {
      expect(AgentEnvironmentLlmSchema.safeParse({ ...llm, routes }).success).toBe(false);
    }
    expect(
      AgentEnvironmentLlmSchema.safeParse({
        ...llm,
        routes: [
          llm.routes[0],
          { ...(llm.routes[0] as object), id: 'alternate', model: 'alternate-model' },
        ],
      }).success
    ).toBe(true);
  });

  it('accepts only local Integration gateway inference coherence', () => {
    const endpoint = { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } };
    const route = {
      credentialVisibility: 'placeholder',
      endpoint,
      id: 'default',
      model: 'gpt-5',
      providerInstanceId: 'provider',
    };

    expect
      .soft(
        AgentEnvironmentLlmSchema.safeParse({
          mode: 'gateway',
          preferredLogicalModelId: 'gpt-5',
          routes: [route],
        }).success
      )
      .toBe(true);

    for (const invalidRoute of [
      { ...route, credentialVisibility: 'environment' },
      { ...route, endpoint: { ...endpoint, kind: 'provider-compatible' } },
      { ...route, endpoint: { ...endpoint, upstream: { kind: 'direct-provider' } } },
      { ...route, endpoint: { ...endpoint, workerBaseUrl: 'https://nanocore.local' } },
    ]) {
      expect
        .soft(
          AgentEnvironmentLlmSchema.safeParse({
            mode: 'gateway',
            preferredLogicalModelId: 'gpt-5',
            routes: [invalidRoute],
          }).success
        )
        .toBe(false);
    }
    for (const mode of ['direct-external', 'backend-local']) {
      expect
        .soft(
          AgentEnvironmentLlmSchema.safeParse({
            mode,
            preferredLogicalModelId: 'gpt-5',
            routes: [route],
          }).success
        )
        .toBe(false);
    }
  });

  it.each([
    {
      mode: 'direct-external',
      credentialVisibility: 'environment',
      endpoint: { kind: 'provider-compatible', upstream: { kind: 'direct-provider' } },
    },
    {
      mode: 'backend-local',
      credentialVisibility: 'none',
      endpoint: { kind: 'backend-local', upstream: { kind: 'backend-local' } },
    },
  ])('rejects coherent $mode inference outside the governed Gateway binding', (alternative) => {
    // AEP section154 and manifest resolution384 admit no direct-provider exception.
    expect(
      AgentEnvironmentLlmSchema.safeParse({
        mode: alternative.mode,
        preferredLogicalModelId: 'gpt-5',
        routes: [
          {
            id: 'default',
            providerInstanceId: 'provider',
            model: 'gpt-5',
            credentialVisibility: alternative.credentialVisibility,
            endpoint: alternative.endpoint,
          },
        ],
      }).success
    ).toBe(false);
  });

  it('keeps historical supply absent and admits only exact scoped connector versions', () => {
    const original = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    const local = {
      scope: 'workspace',
      entryId: 'reports',
      version: `sha256:${'b'.repeat(64)}`,
      bindingRevision: 2,
    };
    const shared = { ...local, scope: 'server' };
    const selected = (connectors: unknown[]) => ({
      ...original,
      supply: { ...original.supply, connectors },
    });

    for (const reader of [AgentEnvironmentPackageSchema, RetainedAgentEnvironmentPackageSchema]) {
      expect(reader.parse(original).supply).not.toHaveProperty('connectors');
      expect(reader.parse(selected([])).supply.connectors).toEqual([]);
      expect(reader.parse(selected([local, shared])).supply.connectors).toEqual([local, shared]);
      for (const invalid of [
        [local, { ...local, bindingRevision: 3 }],
        [local, { ...local, version: shared.version.replaceAll('b', 'c') }],
        [{ ...local, scope: 'user' }],
        [{ ...local, entryId: '../reports' }],
        [{ ...local, version: 'latest' }],
        [{ ...local, bindingRevision: 0 }],
        [{ ...local, bindingRevision: 1.5 }],
        [{ ...local, connection: { grants: [] } }],
        [{ ...local, command: 'local-tool', args: [] }],
        [{ ...local, tools: [{ name: 'read' }] }],
      ]) {
        expect(reader.safeParse(selected(invalid)).success).toBe(false);
      }
    }
  });

  it('rejects runtime binary and native argv authority in supply', () => {
    for (const supply of [
      {
        binaries: [{ id: 'git', path: '/usr/bin/git' }],
        mcpServers: [],
        services: [],
        skills: [],
      },
    ]) {
      expect.soft(AgentEnvironmentSupplySchema.safeParse(supply).success).toBe(false);
    }
    const supply = openshellPackageFixture().supply;
    expect(AgentEnvironmentSupplySchema.safeParse(supply).success).toBe(true);
    expect(
      AgentEnvironmentSupplySchema.safeParse({
        ...supply,
        mcpServers: [{ ...supply.mcpServers[0], command: ['github-mcp-server'] }],
      }).error?.issues
    ).toEqual([
      expect.objectContaining({
        code: 'unrecognized_keys',
        keys: ['command'],
        path: ['mcpServers', 0],
      }),
    ]);
  });

  it.each(['direct-nanocore', 'transcript-sink', 'backend-relay', 'sidecar', 'stdio', 'disabled'])(
    'rejects retired worker control mode %s',
    (mode) => {
      const fixture = openshellPackageFixture() as Record<string, unknown>;
      const control = fixture.control as Record<string, unknown>;

      expect(() =>
        AgentEnvironmentPackageSchema.parse({
          ...fixture,
          control: { ...control, mode },
        })
      ).toThrow();
    }
  );

  it.each(['sidecar', 'direct-nanocore'])('rejects retired worker capability mode %s', (mode) => {
    const routes = ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'];
    const capabilities = { protocol: 'openkit-worker-capability-v1', routes };
    expect(
      AgentEnvironmentCapabilitiesSchema.safeParse({ ...capabilities, mode: 'enabled' }).success
    ).toBe(true);
    for (const retired of [
      { ...capabilities, mode },
      { ...capabilities, mode, routes: [] },
    ]) {
      expect(
        AgentEnvironmentPackageSchema.safeParse({
          ...openshellPackageFixture(),
          capabilities: retired,
        }).error?.issues
      ).toEqual([expect.objectContaining({ path: ['capabilities', 'mode'] })]);
    }
  });

  it('accepts worker-control and rejects retired backend control capabilities', () => {
    const backend = {
      capabilities: ['worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell',
    };

    expect(WorkerGovernanceBackendCapabilitiesSchema.parse(backend).capabilities).toEqual([
      'worker-control',
    ]);
    for (const capability of [
      'control-relay',
      'sidecar-control-endpoint',
      'sidecar-capability-endpoint',
      'generic-local-endpoint-relay',
    ]) {
      expect(() =>
        WorkerGovernanceBackendCapabilitiesSchema.parse({
          ...backend,
          capabilities: [capability],
        })
      ).toThrow();
    }
  });

  it('declares no worker-control command channel', () => {
    const fixture = openshellPackageFixture() as Record<string, unknown>;
    const control = fixture.control as Record<string, unknown>;
    const channels = control.channels as Record<string, unknown>;

    expect(() => AgentEnvironmentPackageSchema.parse(fixture)).not.toThrow();
    // Private Harness `turn.interrupt` is the only interrupt, so the package declares no command.
    for (const invalidControl of [
      { ...control, commands: ['interrupt'] },
      { ...control, commands: ['interrupt', 'terminal-command'] },
      { ...control, channels: { ...channels, commands: true } },
    ]) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({ ...fixture, control: invalidControl })
      ).toThrow();
    }
    expect(OPENKIT_WORKER_CONTROL_POST_PATHS).not.toContain('/api/worker-control/terminal-results');
    expect(OPENKIT_WORKER_CONTROL_POST_PATHS).not.toContain(
      '/api/worker-control/knowledge-proposal-summary'
    );
    // Private Harness `turn.interrupt` replaced the worker command poll and acknowledgement.
    expect(OPENKIT_WORKER_CONTROL_POST_PATHS).not.toContain('/api/worker-control/commands/poll');
    expect(OPENKIT_WORKER_CONTROL_POST_PATHS).not.toContain('/api/worker-control/commands/ack');
  });

  it('rejects false local Integration control declarations', () => {
    const fixture = openshellPackageFixture() as Record<string, unknown>;
    const control = fixture.control as Record<string, unknown>;
    const bindings = control.bindings as Record<string, Record<string, unknown>>;
    const channels = control.channels as Record<string, unknown>;
    const adapter = control.adapter as Record<string, unknown>;
    const invalidControls = [
      { ...control, transcript: undefined },
      { ...control, bindings: undefined },
      {
        ...control,
        bindings: {
          ...bindings,
          workerControl: { ...bindings.workerControl, pathPrefix: '/wrong/' },
        },
      },
      {
        ...control,
        bindings: {
          ...bindings,
          inference: {
            ...bindings.inference,
            tokenRef: bindings.workerControl?.tokenRef,
          },
        },
      },
      { ...control, endpoint: { baseUrl: 'https://nanocore.local/api/worker-control' } },
      { ...control, auth: { tokenRef: 'runtime://openkit/raw-control-token' } },
      { ...control, channels: undefined },
      { ...control, channels: { ...channels, heartbeats: false } },
      { ...control, channels: { ...channels, events: 'live' } },
      { ...control, channels: { ...channels, artifacts: 'live' } },
      { ...control, adapter: undefined },
      { ...control, adapter: { ...adapter, targetTransport: 'stdio' } },
    ];

    for (const invalidControl of invalidControls) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({ ...fixture, control: invalidControl })
      ).toThrow();
    }
  });

  it('rejects endpoint, auth, and routes when worker capabilities are disabled', () => {
    const fixture = openshellPackageFixture() as Record<string, unknown>;
    const capabilities = fixture.capabilities as Record<string, unknown>;
    const invalidCapabilities = [
      {
        ...capabilities,
        endpoint: {
          baseUrl: 'https://nanocore.local/api/worker-capabilities',
          implementation: 'direct-nanocore',
          kind: 'direct-url',
          required: true,
        },
      },
      {
        ...capabilities,
        auth: {
          credentialVisibility: 'environment',
          kind: 'sandbox-session-token',
          tokenRef: 'runtime://sandbox-session-token',
        },
      },
      {
        ...capabilities,
        routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
      },
    ];

    for (const invalidCapability of invalidCapabilities) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({ ...fixture, capabilities: invalidCapability })
      ).toThrow();
    }
  });

  it('accepts only the exact enabled MCP route set with selected server supply', () => {
    const fixture = openshellPackageFixture();
    const enabled = {
      mode: 'enabled',
      protocol: 'openkit-worker-capability-v1',
      routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
    };

    expect(
      AgentEnvironmentPackageSchema.parse({ ...fixture, capabilities: enabled }).capabilities
    ).toEqual(enabled);
    for (const routes of [
      [],
      ['mcp.list_servers', 'mcp.list_tools', 'mcp.call_tool'],
      ['mcp.list-servers', 'mcp.call-tool'],
      ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool', 'knowledge.read'],
    ]) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({
          ...fixture,
          capabilities: { ...enabled, routes },
        })
      ).toThrow();
    }
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        capabilities: enabled,
        supply: { ...fixture.supply, mcpServers: [] },
      })
    ).toThrow();
  });

  it('accepts manifest-authored network grants with a placeholder-backed trusted inference route', () => {
    const fixture = trustedWorkerInferenceRelayPackageFixture();
    const policy = fixture.policy as Record<string, unknown>;
    const networkRule = {
      action: 'allow',
      binaries: ['/usr/bin/git'],
      host: 'github.com',
      id: 'github-git-read',
      port: 443,
      protocol: 'rest',
      purpose: 'Clone and fetch Git repositories',
      rules: [
        { method: 'GET', path: '/**/info/refs*' },
        { method: 'POST', path: '/**/git-upload-pack' },
      ],
      scope: 'session',
    };
    const parsed = AgentEnvironmentPackageSchema.parse({
      ...fixture,
      policy: {
        ...policy,
        network: {
          default: 'deny',
          enforcement: 'openshell',
          rules: [networkRule],
        },
      },
    });

    expect(parsed.backend.requiredCapabilities).toContain('trusted-worker-inference-relay');
    expect(parsed.llm.routes).toEqual([
      expect.objectContaining({
        credentialVisibility: 'placeholder',
        endpoint: expect.objectContaining({
          upstream: expect.objectContaining({ kind: 'nanocore-gateway' }),
        }),
      }),
    ]);
    expect(parsed.llm.routes[0]?.endpoint).not.toHaveProperty('workerBaseUrl');
    expect(parsed.policy.network?.rules).toEqual([networkRule]);

    for (const networkBoundary of [
      { default: 'allow', enforcement: 'openshell' },
      { default: 'deny', enforcement: 'none' },
    ]) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({
          ...fixture,
          policy: {
            ...policy,
            network: { ...networkBoundary, rules: [networkRule] },
          },
        })
      ).toThrow();
    }

    const control = fixture.control as { adapter: { targetRuntime: string } };
    const runtime = fixture.runtime as {
      binaries: Array<{ id: string; path: string }>;
    };
    for (const binaryId of [
      control.adapter.targetRuntime,
      `${control.adapter.targetRuntime}-native`,
    ]) {
      const binary = runtime.binaries.find((candidate) => candidate.id === binaryId);
      if (!binary) {
        throw new Error(`Trusted inference fixture is missing runtime binary: ${binaryId}`);
      }

      expect(
        () =>
          AgentEnvironmentPackageSchema.parse({
            ...fixture,
            policy: {
              ...policy,
              network: {
                default: 'deny',
                enforcement: 'openshell',
                rules: [{ ...networkRule, binaries: [binary.path] }],
              },
            },
          }),
        `expected declared external network rule for ${binaryId} to be accepted`
      ).not.toThrow();
    }
  });

  it('accepts bounded runtime provenance outputs behind the trusted relay feature', () => {
    const parsed = AgentEnvironmentPackageSchema.parse(runtimeProvenancePackageFixture());

    expect(WORKER_RUNTIME_PROVENANCE_FEATURE).toBe('worker.runtime-provenance.v1');
    expect(WORKER_RUNTIME_PROVENANCE_FEATURE).toBe(WORKER_PROTOCOL_RUNTIME_PROVENANCE_FEATURE);
    expect(parsed.backend.requiredCapabilities).toContain(WORKER_RUNTIME_PROVENANCE_FEATURE);
    expect(parsed.control.transcript?.runtimeProvenance).toEqual({
      rawStreamsRoot:
        '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/raw',
      streamManifestPath:
        '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/raw-streams.json',
      nativeOriginIndexPath:
        '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/native-origin-index.jsonl',
      maxTotalBytes: 268_435_456,
      maxStreamCount: 64,
    });
  });

  it('requires runtime provenance declarations and the trusted inference relay together', () => {
    const missingDeclaration = runtimeProvenancePackageFixture();
    const missingControl = missingDeclaration.control as Record<string, unknown>;
    const missingTranscript = missingControl.transcript as Record<string, unknown>;
    const { runtimeProvenance: _runtimeProvenance, ...transcriptWithoutProvenance } =
      missingTranscript;
    const missingRelay = runtimeProvenancePackageFixture();
    const missingRelayBackend = missingRelay.backend as Record<string, unknown>;

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...missingDeclaration,
        control: { ...missingControl, transcript: transcriptWithoutProvenance },
      })
    ).toThrow();

    const declarationWithoutFeature = trustedWorkerInferenceRelayPackageFixture();
    const declarationControl = declarationWithoutFeature.control as Record<string, unknown>;
    const declarationTranscript = declarationControl.transcript as Record<string, unknown>;
    const sourceRuntimeProvenance = (
      (runtimeProvenancePackageFixture().control as Record<string, unknown>).transcript as Record<
        string,
        unknown
      >
    ).runtimeProvenance;

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...declarationWithoutFeature,
        control: {
          ...declarationControl,
          transcript: {
            ...declarationTranscript,
            runtimeProvenance: sourceRuntimeProvenance,
          },
        },
      })
    ).toThrow();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...missingRelay,
        backend: {
          ...missingRelayBackend,
          requiredCapabilities: (missingRelayBackend.requiredCapabilities as string[]).filter(
            (feature) => feature !== 'trusted-worker-inference-relay'
          ),
        },
      })
    ).toThrow();
  });

  it('rejects invalid runtime provenance paths and non-positive limits', () => {
    const fixture = runtimeProvenancePackageFixture();
    const control = fixture.control as Record<string, unknown>;
    const transcript = control.transcript as Record<string, unknown>;
    const runtimeProvenance = transcript.runtimeProvenance as Record<string, unknown>;

    for (const override of [
      { rawStreamsRoot: '/tmp/runtime/raw' },
      {
        rawStreamsRoot:
          '/openkit/threads/sibling/codex/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/raw',
      },
      {
        rawStreamsRoot:
          '/openkit/threads/th_00000000-0000-7000-8000-000000000001/pi/capture/tu_00000000-0000-77e3-bfde-66477d556f64/runtime/raw',
      },
      {
        rawStreamsRoot:
          '/openkit/threads/th_00000000-0000-7000-8000-000000000001/codex/capture/other_turn/runtime/raw',
      },
      { streamManifestPath: '../raw-streams.json' },
      { nativeOriginIndexPath: '/openkit/session/native-origin-index.jsonl' },
      { maxTotalBytes: 0 },
      { maxStreamCount: -1 },
    ]) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({
          ...fixture,
          control: {
            ...control,
            transcript: {
              ...transcript,
              runtimeProvenance: { ...runtimeProvenance, ...override },
            },
          },
        })
      ).toThrow();
    }

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        control: {
          ...control,
          transcript: {
            ...transcript,
            root: '/different/session',
          },
        },
      })
    ).toThrow();
  });

  it('reports missing backend runtime provenance capability through existing negotiation', () => {
    const parsed = AgentEnvironmentPackageSchema.parse(runtimeProvenancePackageFixture());
    const backend = WorkerGovernanceBackendCapabilitiesSchema.parse({
      kind: 'openshell',
      capabilities: parsed.backend.requiredCapabilities.filter(
        (capability) => capability !== WORKER_RUNTIME_PROVENANCE_FEATURE
      ),
      dynamicCapabilities: [],
      version: '0.0.80',
    });

    expect(validateAgentEnvironmentPackageForBackend(parsed, backend)).toContainEqual(
      expect.objectContaining({
        code: 'backend_missing_required_capability',
        message: expect.stringContaining(WORKER_RUNTIME_PROVENANCE_FEATURE),
      })
    );
  });

  it('rejects bypassable routes when trusted worker inference is required', () => {
    const fixture = trustedWorkerInferenceRelayPackageFixture();
    const llm = fixture.llm as { routes: Array<Record<string, unknown>> };
    const route = llm.routes[0] as Record<string, unknown>;
    const endpoint = route.endpoint as Record<string, unknown>;

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        llm: {
          ...llm,
          routes: [
            {
              ...route,
              endpoint: { ...endpoint, workerBaseUrl: 'https://inference.local/v1' },
            },
          ],
        },
      })
    ).toThrow();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        llm: { ...llm, routes: [{ ...route, credentialVisibility: 'none' }] },
      })
    ).toThrow();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        llm: {
          ...llm,
          routes: [
            {
              ...route,
              endpoint: { ...endpoint, upstream: { kind: 'direct-provider' } },
            },
          ],
        },
      })
    ).toThrow();
    for (const kind of ['provider-compatible', 'backend-local'] as const) {
      expect(() =>
        AgentEnvironmentPackageSchema.parse({
          ...fixture,
          llm: {
            ...llm,
            routes: [
              {
                ...route,
                endpoint: { ...endpoint, kind },
              },
            ],
          },
        })
      ).toThrow();
    }
  });

  it('allows governed tool credentials alongside trusted worker inference', () => {
    const fixture = trustedWorkerInferenceRelayPackageFixture();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        credentials: {
          declarations: [
            {
              id: 'github_runtime_env',
              targetEnvVarName: 'GITHUB_TOKEN',
              vaultGrantId: 'grant_00000000-0000-7442-973b-70a1859f99e7',
              visibility: 'runtime-env',
            },
          ],
        },
        vault: {
          grants: [
            {
              id: 'grant_00000000-0000-7442-973b-70a1859f99e7',
              scope: 'launch',
              vaultRefId: 'vault_00000000-0000-772b-b39c-2e9eac94d65d',
            },
          ],
          references: [
            {
              id: 'vault_00000000-0000-772b-b39c-2e9eac94d65d',
              kind: 'secret-ref',
              secretRef: 'vault://workspace/github',
            },
          ],
        },
      })
    ).not.toThrow();
  });

  it('requires trusted worker inference routes to match one gateway provider and model', () => {
    const fixture = trustedWorkerInferenceRelayPackageFixture();
    const llm = fixture.llm as { routes: Array<Record<string, unknown>> };
    const route = llm.routes[0] as Record<string, unknown>;

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        llm: {
          ...llm,
          routes: [{ ...route, providerInstanceId: 'missing-provider' }],
        },
      })
    ).toThrow();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        llm: {
          ...llm,
          routes: [{ ...route, model: 'openai/unbound-model' }],
        },
      })
    ).toThrow();
  });

  it('rejects direct NanoCore inference and worker-control endpoints', () => {
    const fixture = trustedWorkerInferenceRelayPackageFixture();
    const llm = fixture.llm as { routes: Array<Record<string, unknown>> };
    const route = llm.routes[0] as Record<string, unknown>;
    const endpoint = route.endpoint as Record<string, unknown>;
    const control = fixture.control as Record<string, unknown>;
    const policy = fixture.policy as Record<string, unknown>;
    const network = policy.network as { rules: Array<Record<string, unknown>> };

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        llm: {
          ...llm,
          routes: [
            { ...route, endpoint: { ...endpoint, workerBaseUrl: 'https://nanocore.local' } },
          ],
        },
      })
    ).toThrow();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        control: { ...control, endpoint: { baseUrl: 'https://nanocore.local' } },
      })
    ).toThrow();
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...fixture,
        policy: {
          ...policy,
          network: {
            ...network,
            rules: [
              {
                action: 'allow',
                binaries: ['/usr/local/bin/openkit-worker-shim'],
                host: 'nanocore.local',
                id: 'direct-nanocore-worker-control',
                port: 443,
                protocol: 'rest',
                rules: [{ method: 'POST', path: '/api/worker-control/heartbeat' }],
              },
            ],
          },
        },
      })
    ).toThrow();
  });

  it('rejects host backend capabilities and host runtime images', () => {
    const backend = { kind: 'openshell', capabilities: ['container'], dynamicCapabilities: [] };
    expect(WorkerGovernanceBackendCapabilitiesSchema.safeParse(backend).success).toBe(true);
    expect(
      WorkerGovernanceBackendCapabilitiesSchema.safeParse({ ...backend, kind: 'host' }).error
        ?.issues
    ).toEqual([expect.objectContaining({ path: ['kind'] })]);
    for (const capability of ['host-process', 'stdio-control']) {
      expect(
        WorkerGovernanceBackendCapabilitiesSchema.safeParse({
          ...backend,
          capabilities: [capability],
        }).error?.issues
      ).toEqual([expect.objectContaining({ path: ['capabilities', 0] })]);
    }

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...openshellPackageFixture(),
        runtime: {
          ...(openshellPackageFixture() as { runtime: Record<string, unknown> }).runtime,
          image: {
            kind: 'host-binary',
            ref: 'codex',
          },
        },
      })
    ).toThrow();
  });

  it('rejects unknown top-level fields and raw secret-bearing fields', () => {
    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...openshellPackageFixture(),
        backendContainerId: 'container_private',
      })
    ).toThrow();

    expect(() =>
      AgentEnvironmentPackageSchema.parse({
        ...openshellPackageFixture(),
        providers: {},
      })
    ).toThrow();

    expect(
      AgentEnvironmentPackageSchema.safeParse({
        ...openshellPackageFixture(),
        extensions: { demo: { note: 'public' } },
      }).success
    ).toBe(true);
    for (const field of [
      'apiKey',
      'clientSecret',
      'password',
      'secret',
      'token',
      'backendSessionId',
      'containerId',
      'processId',
      'vmId',
    ]) {
      expect(
        AgentEnvironmentPackageSchema.safeParse({
          ...openshellPackageFixture(),
          extensions: { demo: [{ [field]: 'public' }] },
        }).error?.issues
      ).toEqual([
        {
          code: 'custom',
          message: `${field} is not allowed in agent environment packages.`,
          path: ['extensions', 'demo', 0, field],
        },
      ]);
    }
  });

  it('preserves the canonical control token reference while redacting private runtime references and host paths', () => {
    const parsed = AgentEnvironmentPackageSchema.parse({
      ...openshellPackageFixture(),
      runtime: {
        ...(openshellPackageFixture() as { runtime: Record<string, unknown> }).runtime,
        command: {
          argv: ['openkit-worker-shim'],
          workingDirectory: '/Users/m5pro/Documents/AI/openkit',
        },
        session: { reuse: 'never', resumeHandleRef: 'runtime://nanocore/v1' },
      },
      workspace: {
        ...(openshellPackageFixture() as { workspace: Record<string, unknown> }).workspace,
        root: '/Users/m5pro/Documents/AI/openkit',
      },
    });

    const redacted = redactAgentEnvironmentPackageSnapshot(parsed);
    const serialized = JSON.stringify(redacted);

    expect(parsed.runtime.session?.resumeHandleRef).toBe('runtime://nanocore/v1');
    expect(redacted.runtime.session?.resumeHandleRef).toBe('[redacted:runtime-ref]');
    expect(serialized).not.toContain('runtime://nanocore/v1');
    expect(serialized).not.toContain('/Users/m5pro');
    expect(redacted.control.bindings).toEqual(parsed.control.bindings);
    expect(redacted.capabilities).toEqual({
      mode: 'disabled',
      protocol: 'openkit-worker-capability-v1',
      routes: [],
    });
    expect(redacted.runtime.command.workingDirectory).toBe('[redacted:host-path]');
  });

  it('reports unsupported backend capabilities before worker launch', () => {
    const parsed = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    const backend = WorkerGovernanceBackendCapabilitiesSchema.parse({
      kind: 'openshell',
      capabilities: ['container', 'network-policy', 'audit-export'],
      dynamicCapabilities: [],
    });

    const diagnostics = validateAgentEnvironmentPackageForBackend(parsed, backend);

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'backend_missing_required_capability',
          message: expect.stringContaining('transcript-sink'),
        }),
        expect.objectContaining({
          code: 'backend_missing_required_capability',
          message: expect.stringContaining('worker-control'),
        }),
        expect.objectContaining({
          code: 'backend_missing_required_capability',
          message: expect.stringContaining('provider-attachments'),
        }),
        expect.objectContaining({
          code: 'backend_missing_required_capability',
          message: expect.stringContaining('nanocore-inference-upstream'),
        }),
      ])
    );
  });

  it('rejects retired remote Gateway backend selection', () => {
    const backend = {
      allowedKinds: ['openshell'],
      extensions: { note: 'local' },
      preferred: 'openshell',
      requiredCapabilities: ['container'],
    };
    const withBackend = (change: object) =>
      AgentEnvironmentPackageSchema.safeParse({
        ...openshellPackageFixture(),
        backend: { ...backend, ...change },
      });
    expect(withBackend({}).success).toBe(true);
    for (const change of [
      { requiredCapabilities: ['container', 'remote-gateway'] },
      { extensions: { gatewayEndpoint: 'https://gateway.example' } },
      { extensions: { gatewayName: 'primary' } },
      { extensions: { gatewayUrlRef: 'gateway-url' } },
      { extensions: { placement: 'remote' } },
    ]) {
      expect(withBackend(change).error?.issues, JSON.stringify(change)).toEqual([
        expect.objectContaining({
          message: 'Agent Environment Packages cannot select a remote Gateway or placement.',
          path: ['backend', 'extensions'],
        }),
      ]);
    }
  });
});

describe('public network grant classification', () => {
  const grant = {
    id: 'public-search',
    host: 'search.example.com',
    port: 443,
    purpose: 'Public search',
    binaries: ['/usr/local/bin/node'],
    protocol: 'rest',
    rules: [{ method: 'POST', path: '/mcp' }],
    publicAccess: { kind: 'credential-free-non-llm' },
  };

  it('preserves the closed marker on an exact REST grant', () => {
    const parsed = WorkerSandboxAccessSchema.parse({ network: [grant] });
    expect(parsed.network[0]).toMatchObject(grant);
  });

  it.each([
    { publicAccess: { kind: 'credentialed' } },
    { publicAccess: { kind: 'credential-free-non-llm', request: {} } },
    { access: 'read-only', rules: undefined },
    { rules: [] },
    { protocol: 'https' },
  ])('rejects unsupported public authority %j', (change) => {
    expect(
      WorkerSandboxAccessSchema.safeParse({ network: [{ ...grant, ...change }] }).success
    ).toBe(false);
  });

  it('rejects unknown public authority in resolved policy evidence', () => {
    const fixture = openshellPackageFixture() as { policy: { network: { rules: unknown[] } } };
    fixture.policy.network.rules = [
      { ...grant, action: 'allow', publicAccess: { kind: 'unknown' } },
    ];
    expect(AgentEnvironmentPackageSchema.safeParse(fixture).success).toBe(false);
  });
});

describe('resolved public network evidence', () => {
  const rule = {
    action: 'allow',
    id: 'public-search',
    host: 'search.example.com',
    port: 443,
    purpose: 'Public search',
    binaries: ['/usr/local/bin/node'],
    protocol: 'rest',
    scope: 'session',
    rules: [{ method: 'POST', path: '/mcp' }],
    publicAccess: { kind: 'credential-free-non-llm' },
  };

  it('retains the recognized marker in parsed immutable policy', () => {
    const fixture = openshellPackageFixture() as { policy: { network: { rules: unknown[] } } };
    fixture.policy.network.rules = [rule];
    expect(AgentEnvironmentPackageSchema.parse(fixture).policy.network?.rules).toEqual([rule]);
  });

  it.each([
    { action: 'deny' },
    { publicAccess: { kind: 'credential-free-non-llm', request: {} } },
    { access: 'read-only' },
    { rules: [] },
  ])('refuses unsupported resolved authority %j', (change) => {
    const fixture = openshellPackageFixture() as { policy: { network: { rules: unknown[] } } };
    fixture.policy.network.rules = [{ ...rule, ...change }];
    expect(AgentEnvironmentPackageSchema.safeParse(fixture).success).toBe(false);
  });
});

/** Public literal names and values do not become credential or host-reference projections. */
it('preserves admitted native settings in package validation and snapshot redaction', () => {
  const fixture = openshellPackageFixture() as { runtime: Record<string, unknown> };
  const environment = {
    imageDigest: `sha256:${'a'.repeat(64)}`,
    defaultsDigest: `sha256:${'b'.repeat(64)}`,
    values: JSON.parse(
      '{"token":"public literal","PATH":"/Users/public/tools","VENDOR":"runtime://public/literal","__proto__":"literal"}'
    ),
  };
  fixture.runtime.environment = environment;
  const parsed = AgentEnvironmentPackageSchema.parse(fixture);
  expect(parsed.runtime.environment).toEqual(environment);
  expect(redactAgentEnvironmentPackageSnapshot(parsed).runtime.environment).toEqual(environment);
});

it('preserves canonical AEP effort and levels while retaining packages without either field', () => {
  const retained = AgentEnvironmentPackageSchema.parse(trustedWorkerInferenceRelayPackageFixture());
  expect(retained.llm).not.toHaveProperty('reasoningEffort');
  expect(retained.llm.routes[0]).not.toHaveProperty('reasoningEffortLevels');
  const authored = {
    ...retained,
    llm: {
      ...retained.llm,
      reasoningEffort: 'none',
      routes: retained.llm.routes.map((route) => ({ ...route, reasoningEffortLevels: [] })),
    },
  };
  const resolved = AgentEnvironmentPackageSchema.parse(authored);
  expect(JSON.parse(JSON.stringify(resolved)).llm).toEqual(authored.llm);
  expect(
    AgentEnvironmentPackageSchema.safeParse({
      ...authored,
      llm: { ...authored.llm, reasoningEffort: 'default' },
    }).success
  ).toBe(false);
});

describe('explicit encoded-slash grant authority', () => {
  const grant = {
    id: 'package-read',
    host: 'packages.example.com',
    port: 443,
    protocol: 'rest',
    access: 'read-only',
    purpose: 'Read packages.',
    binaries: ['/usr/local/bin/node'],
  };

  it.each([undefined, false, true])(
    'preserves authored %s without inventing an omitted value',
    (allowed) => {
      const authored = {
        ...grant,
        ...(allowed === undefined ? {} : { allowEncodedSlash: allowed }),
      };
      const parsed = WorkerSandboxAccessSchema.parse({ network: [authored] }).network[0]!;
      expect(parsed).toMatchObject(authored);
      expect(Object.hasOwn(parsed, 'allowEncodedSlash')).toBe(allowed !== undefined);
      // Protocol/access defaults still resolve before checking eligibility.
      const { protocol: _protocol, access: _access, ...defaults } = authored;
      expect(WorkerSandboxAccessSchema.safeParse({ network: [defaults] }).success).toBe(true);
    }
  );

  it.each(['true', 'false', 0, 1, null, {}, []])(
    'rejects malformed authority %j',
    (allowEncodedSlash) => {
      expect(
        WorkerSandboxAccessSchema.safeParse({ network: [{ ...grant, allowEncodedSlash }] }).success
      ).toBe(false);
    }
  );

  it.each([true, false])('rejects %s on every forbidden grant shape', (allowEncodedSlash) => {
    for (const forbidden of [
      { ...grant, access: 'read-write' },
      { ...grant, protocol: 'http' },
      { ...grant, protocol: 'https' },
      { ...grant, access: undefined, rules: [{ method: 'GET', path: '/allowed' }] },
    ])
      expect(
        WorkerSandboxAccessSchema.safeParse({ network: [{ ...forbidden, allowEncodedSlash }] })
          .success
      ).toBe(false);
  });

  it('refuses mixed canonical destination settings even across executable and grant shapes', () => {
    for (const strict of [
      { ...grant, id: 'strict-read', host: 'PACKAGES.EXAMPLE.COM.', binaries: ['/usr/bin/git'] },
      { ...grant, id: 'strict-read', allowEncodedSlash: false },
      {
        ...grant,
        id: 'strict-read',
        access: undefined,
        rules: [{ method: 'GET', path: '/allowed' }],
      },
    ]) {
      const opted = { ...grant, allowEncodedSlash: true };
      for (const network of [
        [opted, strict],
        [strict, opted],
      ]) {
        const result = WorkerSandboxAccessSchema.safeParse({ network });
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues).toContainEqual(
            expect.objectContaining({
              message: 'Composed network grants disagree on encoded-slash authority.',
            })
          );
      }
    }
    expect(
      WorkerSandboxAccessSchema.safeParse({
        network: [
          { ...grant, allowEncodedSlash: true },
          { ...grant, id: 'same', allowEncodedSlash: true },
        ],
      }).success
    ).toBe(true);
    expect(
      WorkerSandboxAccessSchema.safeParse({
        network: [grant, { ...grant, id: 'same', allowEncodedSlash: false }],
      }).success
    ).toBe(true);
    expect(
      WorkerSandboxAccessSchema.safeParse({
        network: [
          { ...grant, allowEncodedSlash: true },
          { ...grant, id: 'different-port', port: 8443 },
        ],
      }).success
    ).toBe(true);
  });

  it.each([
    ['2606:4700:4700::1111', '[2606:4700:4700:0:0:0:0:1111]'],
    ['8.8.8.8', '[::ffff:8.8.8.8]'],
    ['packages.example.com', 'PACKAGES.EXAMPLE.COM.'],
  ])('compares canonical host aliases %s and %s', (left, right) => {
    expect(
      WorkerSandboxAccessSchema.safeParse({
        network: [
          { ...grant, host: left, allowEncodedSlash: true },
          { ...grant, id: 'strict', host: right },
        ],
      }).success
    ).toBe(false);
  });

  it('validates retained AEP bytes without the field and refuses malformed or forbidden retained authority', () => {
    const fixture = openshellPackageFixture() as { policy: { network: { rules: unknown[] } } };
    fixture.policy.network.rules = [{ ...grant, action: 'allow', scope: 'session' }];
    const retained = AgentEnvironmentPackageSchema.parse(fixture);
    const bytes = JSON.stringify(retained);
    expect(JSON.stringify(AgentEnvironmentPackageSchema.parse(JSON.parse(bytes)))).toBe(bytes);
    expect(bytes).not.toContain('allowEncodedSlash');
    for (const change of [
      { allowEncodedSlash: 'true' },
      { allowEncodedSlash: true, access: 'read-write' },
      { allowEncodedSlash: false, access: undefined, rules: [{ method: 'GET', path: '/allowed' }] },
      { allowEncodedSlash: true, protocol: 'http' },
    ]) {
      fixture.policy.network.rules = [{ ...grant, action: 'allow', scope: 'session', ...change }];
      expect(AgentEnvironmentPackageSchema.safeParse(fixture).success).toBe(false);
    }
    fixture.policy.network.rules = [
      { ...grant, action: 'allow', scope: 'session', allowEncodedSlash: true },
      { ...grant, action: 'allow', scope: 'session', id: 'strict', host: 'PACKAGES.EXAMPLE.COM.' },
    ];
    expect(AgentEnvironmentPackageSchema.safeParse(fixture).success).toBe(false);
  });
});

// RET §Native Transcripts And Runtime Logs; RET-2 binds the selected limit only in AEP evidence.
describe('RET-2 immutable native log authority', () => {
  it('retains checked bounds and does not invent authority for a historical package', () => {
    const historical = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    const bytes = JSON.stringify(historical);
    expect(
      RetainedAgentEnvironmentPackageSchema.parse(JSON.parse(bytes)).observability.evidence
    ).not.toHaveProperty('nativeLogMaxBytes');
    expect(JSON.stringify(historical)).toBe(bytes);
    const current = {
      ...historical,
      observability: {
        ...historical.observability,
        evidence: { ...historical.observability.evidence, nativeLogMaxBytes: 97 },
      },
    };
    expect(
      AgentEnvironmentPackageSchema.parse(current).observability.evidence?.nativeLogMaxBytes
    ).toBe(97);
    expect(
      RetainedAgentEnvironmentPackageSchema.parse(current).observability.captureCoverage
    ).toEqual({ scope: 'server', value: 'off' });
  });

  it('fails closed on malformed bound authority in live and retained AEPs', () => {
    const pkg = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    for (const nativeLogMaxBytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '97', null]) {
      const invalid = {
        ...pkg,
        observability: {
          ...pkg.observability,
          evidence: { ...pkg.observability.evidence, nativeLogMaxBytes },
        },
      };
      expect(AgentEnvironmentPackageSchema.safeParse(invalid).success).toBe(false);
      expect(RetainedAgentEnvironmentPackageSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

/** Creates the closed Codex native route; its ID remains the OpenKit logical model. */
function harnessLoginLlmFixture() {
  return {
    mode: 'harness',
    preferredLogicalModelId: 'subscription-reasoning',
    routes: [
      {
        id: 'subscription-reasoning',
        providerInstanceId: 'codex-native-metadata',
        model: 'gpt-5.1-codex',
        endpoint: {
          kind: 'openai-compatible',
          workerBaseUrl: 'https://chatgpt.com/backend-api',
        },
        credentialVisibility: 'runtime-token',
        modelParameters: {
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
      },
    ],
  };
}

/** Projects schema-only grant references; this fixture does not establish Core authorization. */
function harnessLoginPackageFixture() {
  const base = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
  const grant = base.vault.grants[0];
  if (!grant) throw new Error('The existing package fixture must contain a grant reference.');
  return {
    ...base,
    llm: harnessLoginLlmFixture(),
    policy: { snapshotId: base.policy.snapshotId },
    credentials: {
      declarations: [
        {
          id: 'codex-subscription',
          requirementId: 'codex-subscription',
          vaultGrantId: grant.id,
          visibility: 'runtime-token',
          consumer: 'codex-login',
        },
      ],
    },
    vault: {
      references: [{ id: grant.vaultRefId, kind: 'grant-ref' }],
      grants: [{ ...grant, scope: 'workspace', expiresAt: '2099-01-01T00:00:00.000Z' }],
    },
  };
}

describe('version 1 explicit Codex harness Login schema', () => {
  // The accepted #604 ruling adds only the closed harness mode to the current version 1 package.
  // worker.harness-login.v1 belongs to the resolved manifest and stored setup, not AEP roots.
  it('accepts the native endpoint while keeping logical and native model identities distinct', () => {
    const fixture = harnessLoginLlmFixture();
    const parsed = AgentEnvironmentLlmSchema.safeParse(fixture);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw parsed.error;
    expect(parsed.data).toEqual(fixture);
    expect(parsed.data.preferredLogicalModelId).toBe('subscription-reasoning');
    expect(parsed.data.routes[0]).toMatchObject({
      id: 'subscription-reasoning',
      model: 'gpt-5.1-codex',
      credentialVisibility: 'runtime-token',
      endpoint: {
        kind: 'openai-compatible',
        workerBaseUrl: 'https://chatgpt.com/backend-api',
      },
    });
    expect(parsed.data.routes[0]?.endpoint).not.toHaveProperty('upstream');
  });

  it('accepts current version 1 with a Workspace grant reference and fixed Codex consumer', () => {
    const fixture = harnessLoginPackageFixture();
    const parsed = AgentEnvironmentPackageSchema.safeParse(fixture);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw parsed.error;
    expect(parsed.data.schemaVersion).toBe(1);
    expect(parsed.data.llm).toEqual(fixture.llm);
    expect(parsed.data.credentials).toEqual(fixture.credentials);
    expect(parsed.data.vault).toEqual(fixture.vault);
    expect(parsed.data.agent.runtimeKind).toBe('codex');
    expect(parsed.data.control.adapter.targetRuntime).toBe('codex');
    expect(parsed.data).not.toHaveProperty('requiredFeatures');
    expect(parsed.data.backend.requiredCapabilities).not.toContain('worker.harness-login.v1');
  });

  it('requires the exact harness mode instead of inferring it from native route metadata', () => {
    const fixture = harnessLoginLlmFixture();
    for (const mode of [
      undefined,
      null,
      'harness-subscription',
      'direct-external',
      'backend-local',
    ]) {
      expect(AgentEnvironmentLlmSchema.safeParse({ ...fixture, mode }).success).toBe(false);
    }
    const { mode: _mode, ...withoutMode } = fixture;
    expect(AgentEnvironmentLlmSchema.safeParse(withoutMode).success).toBe(false);
  });

  it('rejects incompatible endpoints, visibility, upstreams and private native fields', () => {
    const fixture = harnessLoginLlmFixture();
    const route = fixture.routes[0];
    if (!route) throw new Error('The native route fixture must be present.');
    for (const invalid of [
      { ...route, credentialVisibility: 'none' },
      { ...route, credentialVisibility: 'placeholder' },
      { ...route, credentialVisibility: 'environment' },
      {
        ...route,
        endpoint: { kind: 'provider-compatible', workerBaseUrl: route.endpoint.workerBaseUrl },
      },
      { ...route, endpoint: { kind: 'backend-local' } },
      { ...route, endpoint: { kind: 'openai-compatible' } },
      { ...route, endpoint: { ...route.endpoint, workerBaseUrl: 'https://unrelated.invalid' } },
      { ...route, endpoint: { ...route.endpoint, upstream: { kind: 'nanocore-gateway' } } },
      { ...route, endpoint: { ...route.endpoint, upstream: { kind: 'direct-provider' } } },
      { ...route, endpoint: { ...route.endpoint, baseUrl: route.endpoint.workerBaseUrl } },
      { ...route, nativeModel: route.model },
      { ...route, accessToken: 'synthetic-forbidden-value' },
      { ...route, refreshToken: 'synthetic-forbidden-value' },
      { ...route, accountId: 'synthetic-forbidden-account' },
    ]) {
      expect(AgentEnvironmentLlmSchema.safeParse({ ...fixture, routes: [invalid] }).success).toBe(
        false
      );
    }
  });

  it('joins harness preferences to unique logical route IDs rather than native model strings', () => {
    const fixture = harnessLoginLlmFixture();
    const route = fixture.routes[0];
    if (!route) throw new Error('The native route fixture must be present.');
    expect(AgentEnvironmentLlmSchema.safeParse(fixture).success).toBe(true);
    for (const invalid of [
      { ...fixture, preferredLogicalModelId: route.model },
      { ...fixture, preferredLogicalModelId: 'missing-logical-model' },
      { ...fixture, routes: [] },
      { ...fixture, routes: [route, { ...route, model: 'another-native-model' }] },
    ]) {
      expect(AgentEnvironmentLlmSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('requires matching Codex runtime, adapter and closed runtime-token declarations', () => {
    const fixture = harnessLoginPackageFixture();
    const declaration = fixture.credentials.declarations[0];
    if (!declaration) throw new Error('The Login declaration fixture must be present.');
    for (const invalid of [
      { ...fixture, agent: { ...fixture.agent, runtimeKind: 'pi' } },
      {
        ...fixture,
        control: {
          ...fixture.control,
          adapter: { ...fixture.control.adapter, targetRuntime: 'pi' },
        },
      },
      { ...fixture, credentials: { declarations: [] } },
      ...[
        { ...declaration, consumer: 'another-consumer' },
        { ...declaration, consumer: undefined },
        { ...declaration, requirementId: undefined },
        { ...declaration, requirementId: '' },
        { ...declaration, vaultGrantId: undefined },
        { ...declaration, vaultGrantId: 'not-a-canonical-grant-id' },
        { ...declaration, targetPath: '/sandbox/auth.json' },
        { ...declaration, env: 'CODEX_ACCESS_TOKEN' },
      ].map((entry) => ({ ...fixture, credentials: { declarations: [entry] } })),
    ]) {
      expect(AgentEnvironmentPackageSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('keeps the setup feature marker out of AEP roots and backend capability declarations', () => {
    const harness = harnessLoginPackageFixture();
    const gateway = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    for (const fixture of [harness, gateway]) {
      for (const requiredFeatures of [[], ['worker.harness-login.v1']]) {
        expect(
          AgentEnvironmentPackageSchema.safeParse({ ...fixture, requiredFeatures }).success
        ).toBe(false);
      }
      expect(
        AgentEnvironmentPackageSchema.safeParse({
          ...fixture,
          backend: {
            ...fixture.backend,
            requiredCapabilities: [
              ...fixture.backend.requiredCapabilities,
              'worker.harness-login.v1',
            ],
          },
        }).success
      ).toBe(false);
    }
  });

  it('preserves Gateway model preference and exact placeholder route bytes without native fallback', () => {
    const gateway = AgentEnvironmentPackageSchema.parse(openshellPackageFixture());
    const bytes = JSON.stringify(gateway.llm);
    const parsed = AgentEnvironmentLlmSchema.parse(gateway.llm);
    expect(JSON.stringify(parsed)).toBe(bytes);
    expect(parsed.mode).toBe('gateway');
    expect(parsed.preferredLogicalModelId).toBe('gpt-5');
    expect(parsed.routes[0]).toMatchObject({
      id: 'default-openai',
      model: 'gpt-5',
      credentialVisibility: 'placeholder',
      endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
    });
    expect(parsed.routes[0]?.endpoint).not.toHaveProperty('workerBaseUrl');
    const native = harnessLoginLlmFixture();
    expect(AgentEnvironmentLlmSchema.safeParse({ ...native, mode: 'gateway' }).success).toBe(false);
    expect(AgentEnvironmentLlmSchema.safeParse({ ...gateway.llm, mode: 'harness' }).success).toBe(
      false
    );
  });

  it.each([
    ['digest null with revision set', { componentVersionDigest: null }],
    [
      'lineage set with every binding fact null',
      {
        componentVersionDigest: null,
        bindingRevision: null,
        bindingScope: null,
        lineage: { pluginMemberKey: 'mcp/x', pluginVersionDigest: null },
      },
    ],
    ['scope set with revision null', { bindingRevision: null }],
  ] as const)('refuses mixed MCP lineage state: %s', (_label, patch) => {
    const server = { ...openshellPackageFixture().supply.mcpServers[0]!, ...patch };
    expect(AgentEnvironmentMcpServerSchema.safeParse(server).success).toBe(false);
  });

  it.each([
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '100.127.255.254',
    '0.0.0.0',
    '0.1.2.3',
    '192.0.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '0x7f000001',
    '2130706433',
    '0177.0.0.1',
    '::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
    '::',
    '[::]',
    'fe80::1',
    '[febf::1]',
    'fe80::1%eth0',
    'fc00::1',
    'fd12:3456::1',
    '::ffff:127.0.0.1',
    '[::ffff:192.168.1.1]',
    '[::ffff:100.64.0.1]',
    '[::ffff:c0a8:101]',
    '64:ff9b::10.0.0.1',
    '[64:ff9b::192.168.1.1]',
    '[64:ff9b::100.64.0.1]',
    '64:ff9b:1::1',
    'localhost',
    'LOCALHOST.',
    'sub.localhost',
    'host.openshell.internal',
    'HOST.OPENSHELL.INTERNAL.',
    'host.containers.internal',
    'host.docker.internal',
    'metadata.google.internal',
  ])('Sandbox network endpoint contract classifies non-public host %s', (host) => {
    expect(isNonPublicWorkerSandboxNetworkHost(host)).toBe(true);
  });

  it.each(['api.github.com', 'registry.npmjs.org', '93.184.216.34'])(
    'Sandbox network endpoint contract accepts public host %s',
    (host) => {
      expect(isNonPublicWorkerSandboxNetworkHost(host)).toBe(false);
      const result = WorkerSandboxNetworkGrantSchema.safeParse({
        id: 'grant_check',
        host,
        port: 443,
        protocol: 'rest',
        binaries: ['/usr/bin/curl'],
        access: 'read-only',
        purpose: 'check',
        scope: 'session',
      });
      expect(result.success).toBe(true);
    }
  );

  it.each(['100.64.0.1', 'host.openshell.internal', '64:ff9b::10.0.0.1'])(
    'WorkerSandboxNetworkGrantSchema refuses non-public host %s at the host field (A-SBX-7)',
    (host) => {
      expect(isNonPublicWorkerSandboxNetworkHost(host)).toBe(true);
      const result = WorkerSandboxNetworkGrantSchema.safeParse({
        id: 'grant_retained',
        host,
        port: 443,
        protocol: 'rest',
        binaries: ['/usr/bin/curl'],
        access: 'read-only',
        purpose: 'retained check',
        scope: 'session',
      });
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues).toContainEqual(
          expect.objectContaining({ code: 'custom', path: ['host'] })
        );
    }
  );
});
