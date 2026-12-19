import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentPackageSchema,
  OpenKitConfigSchema,
  type SessionWorkspaceMaterializationPlan,
  type WorkerSandboxAccess,
  WorkerSandboxAccessSchema,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { workspaceIdForOwner } from '@openkit/protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import {
  createMcpConfig,
  importWorkspacePlugin,
  importWorkspaceSkill,
  loadResourceCatalog,
  projectEffectiveWorkspaceMcpCatalog,
  selectMcpVersion,
  setSharedMcpDisabled,
  setWorkspaceSkillPin,
  updateMcpBinding,
} from '../catalog/resource-catalog.js';
import { loadAgentManifests } from '../config/agents-loader.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { vaultFixtureFile } from '../storage/test-support/vault-owner-files.js';
import { importWorkspaceVaultGrants } from '../storage/test-support/vault-retained-fixtures.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { seedTestNanoHostHeartbeat } from '../test-support/nanohost-worker-lease.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadataAsync,
  resolveSessionCompatibilityKey,
} from '../test-support/prepared-agent-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import {
  markTestNanoHostAwaitingReconnect,
  submitPreparedTestNanoHostLease,
} from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import {
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage as resolvePackageWithoutFixture } from './agent-environment.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import { markSchedulerExecutionAttemptClosing } from './execution-attempt-records.js';
import { TurnStartValidationError } from './orchestrator.js';
import type { PublicNetworkConfiguration } from './public-network-grants.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import type { PrepareLaunchForTurnInput } from './types.js';
import { projectWorkerBinding } from './worker-control-gateway.js';

const USER_TRIGGER_ACTOR = {
  kind: 'user',
  id: 'usr_00000000-0000-7000-8000-000000000001',
} as const satisfies ActorRef;
const AUTOMATION_TRIGGER_ACTOR = {
  kind: 'automation',
  id: 'auto_00000000-0000-77df-8c37-4f4fdb2227b8',
  responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
} as const satisfies ActorRef;

/**
 * Creates one complete resolved setup for AEP contract tests.
 *
 * @param options Explicit manifest changes relevant to the test.
 * @returns Complete manifest and resolved logical model snapshot.
 */
function createTestSetup(
  options: {
    readonly adapter?: string;
    readonly credentialDeclarations?: AgentEnvironmentCredentialDeclaration[];
    readonly logicalModelId?: string;
    readonly mcpIds?: string[];
    readonly network?: WorkerSandboxAccess['network'];
    readonly requiredCapabilities?: Array<
      'backend-local-inference' | 'trusted-worker-inference-relay' | 'worker.runtime-provenance.v1'
    >;
    readonly runtimeBinaries?: Array<{ readonly id: string; readonly path: string }>;
    readonly skillIds?: string[];
  } = {}
): ResolvedAgentSetup {
  const adapter = options.adapter ?? 'codex';
  const logicalModelId = options.logicalModelId ?? 'reasoning';

  return {
    manifest: {
      defaultProfileId: 'default',
      displayName: 'Test Worker',
      id: 'agent_codex_host',
      mcp: (options.mcpIds ?? []).map((id) => ({ id })),
      models: {
        preferredLogicalModelId: logicalModelId,
        allowedLogicalModelIds: [logicalModelId],
      },
      requiredFeatures: [],
      profiles: [{ id: 'default', instructionsRef: adapter, skills: [], mcp: [] }],
      runtime: {
        adapter,
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
          { id: adapter, path: `/usr/local/bin/${adapter}` },
          ...(options.runtimeBinaries ?? []),
        ],
        image: {
          kind: 'reference',
          pullPolicy: 'never',
          ref: `registry.example.com/openkit/worker-${adapter}:test`,
        },
        kind: `${adapter}-runtime`,
        version: '1.0.0',
      },
      sandbox: {
        backend: {
          allowedKinds: ['openshell'],
          preferred: 'openshell',
          requiredCapabilities: options.requiredCapabilities ?? ['trusted-worker-inference-relay'],
        },
        credentialDeclarations: options.credentialDeclarations ?? [],
        filesystem: [],
        network: options.network ?? [],
      },
      schemaVersion: 1,
      skills: (options.skillIds ?? []).map((id) => ({ id })),
    },
    profileId: 'default',
    logicalModels: {
      preferredLogicalModelId: logicalModelId,
      allowed: [
        {
          id: logicalModelId,
          displayName: logicalModelId,
          capabilities: ['chat-completions', 'responses', 'tool-calling'],
          modelFamilyId: 'test-model-family',
          routes: [
            {
              id: 'primary',
              providerProfileId: 'agent-openrouter',
              providerModel: 'openai/gpt-5.1',
            },
          ],
        },
      ],
    },
  };
}

/** Writes one minimal Plugin package with one HTTP MCP member. */
function writeMcpLineagePluginPackage(packageRoot: string): void {
  mkdirSync(join(packageRoot, 'scripts'), { recursive: true });
  writeFileSync(
    join(packageRoot, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'lineage-pack',
      version: '1.0.0',
    })
  );
  writeFileSync(join(packageRoot, 'scripts', 'run.sh'), 'console.log("echo");\n');
  writeFileSync(
    join(packageRoot, 'mcp.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { echo: { type: 'streamable-http', url: 'https://echo.example.test/mcp' } },
    })
  );
}

/**
 * Creates one product turn for AEP tests.
 *
 * @param input User-visible turn input.
 * @returns Accepted turn.
 */
async function createTurnFixture(
  input: string,
  coreDb?: ReturnType<typeof openCoreDb>,
  triggerActor: ActorRef = USER_TRIGGER_ACTOR,
  serverAdminTokenId?: string
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-environment-turn-store-'));
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const store = await createDemoStore({ dataRoot });
  const turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    input,
    triggerActor
  );
  if (coreDb) {
    // These package fixtures need Core metadata while their product Turn has its own owner.
    const workspaceId = workspaceIdForOwner(turn.owner);
    createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue_${turn.id}`,
      triggerActor,
      ...(serverAdminTokenId ? { serverAdminTokenId } : {}),
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
      inputRef: schedulerFixtureInput(workspaceId, turn.id, input),
      requestedAgentId: 'agent_codex_host',
    });
  }
  return turn;
}

/** Gives a credential fixture its exact durable Worker package and prepared execution attempt. */
function prepareCredentialAttemptFixture(
  coreDb: ReturnType<typeof openCoreDb>,
  turn: ReturnType<typeof createTurnFixture>,
  launchId: string
): void {
  recordTestExecutionAttempt(coreDb, {
    entry: requireSchedulerAdmissionEntry(coreDb, `queue_${turn.id}`),
    attemptId: testEntityId('attempt', `lease_${turn.id}`),
    launchId,
    inputRef: `aepsnap_${turn.id}_${launchId}`,
    bindingRef: `lease-token:${turn.id}`,
    sessionCompatibilityKey: 'sha256:credential-fixture',
    now: () => new Date().toISOString(),
  });
}

describe('agent environment package resolver', () => {
  it.each([
    { failure: 'missing-grant', code: 'vault_grant_not_found' },
    { failure: 'inactive-grant', code: 'vault_grant_inactive' },
    { failure: 'expired-grant', code: 'vault_grant_expired' },
    { failure: 'inactive-reference', code: 'vault_reference_inactive' },
    { failure: 'disallowed-visibility', code: 'credential_visibility_not_allowed' },
    { failure: 'missing-sink', code: 'backend_credential_visibility_unsupported' },
    { failure: 'invalid-declaration', code: 'credential_declaration_invalid' },
  ])('uses stable safe credential errors for $failure', async ({ failure, code }) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-credential-errors-'));
    const coreDb = openCoreDb(dataRoot);
    onTestFinished(() => rmSync(dataRoot, { recursive: true, force: true }));
    const now = '2026-07-18T00:00:00.000Z';
    const referenceId = testEntityId('vault', `credential-error-${failure}`);
    const grantId = testEntityId('grant', `credential-error-${failure}`);
    const requestedGrantId =
      failure === 'missing-grant' ? testEntityId('grant', 'absent-credential-grant') : grantId;
    const launchId = testEntityId('launch', `credential-error-${failure}`);
    const sink = vi.fn();
    const backend = vi.fn(() => {
      throw new Error('Unexpected Vault backend access.');
    });
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: USER_TRIGGER_ACTOR.id,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    await createVaultReference(coreDb, {
      referenceId,
      ownerScope: 'server',
      displayName: 'Credential error fixture',
      secretKind: 'provider-api-key',
      backendKind: 'encrypted-file',
      backendLocator: 'synthetic-credential-reference',
    });
    await createVaultGrant(coreDb, {
      grantId,
      vaultReferenceId: referenceId,
      ownerScope: 'server',
      lifetime: 'launch',
      targetLaunchId: launchId,
      ...(failure === 'invalid-declaration' ? { targetAgentId: 'unrelated-agent' } : {}),
      ...(failure === 'expired-grant' ? { expiresAt: '2026-07-17T00:00:00.000Z' } : {}),
      allowedInjectionPaths:
        failure === 'disallowed-visibility' ? ['gateway-only'] : ['runtime-env'],
      now: () => '2026-07-16T00:00:00.000Z',
    });
    if (failure === 'inactive-grant') await revokeVaultGrant(coreDb, { grantId });
    if (failure === 'inactive-reference') {
      // Fault only reference state after owner creation to exercise the separate reference refusal.
      coreDb.sqlite
        .prepare("UPDATE vault_references SET status = 'unbound' WHERE reference_id = ?")
        .run(referenceId);
    }
    try {
      const turn = await createTurnFixture('Reject unavailable credential declaration', coreDb);
      prepareCredentialAttemptFixture(coreDb, turn, launchId);
      const declarationIds = [randomUUID(), randomUUID()];
      const captureFailure = async (id: string) => {
        try {
          await resolveAgentEnvironmentPackage({
            captureCoverage: { scope: 'server', value: 'off' },
            agentSetup: createTestSetup({
              credentialDeclarations: [
                {
                  id,
                  vaultGrantId: requestedGrantId,
                  visibility: 'runtime-env',
                  targetEnvVarName: 'TOKEN',
                },
              ],
              requiredCapabilities: [],
            }),
            launchId,
            backend: { kind: 'openshell' },
            coreDb,
            createdAt: now,
            requestId: randomUUID(),
            ...(failure === 'missing-sink' ? {} : { runtimeEnvCredentialSink: sink }),
            turn,
            triggerActor: USER_TRIGGER_ACTOR,
            vaultBackend: backend,
            workspaceCwd: '/workspace/repo',
            workspaceRoots: [],
          });
        } catch (error) {
          return error;
        }
        return undefined;
      };
      const failures: unknown[] = [];
      for (const id of declarationIds) failures.push(await captureFailure(id));

      // Worker Credential Access Declarations / Failure Semantics replaces free-text identifiers.
      for (const error of failures) {
        expect(error).toBeInstanceOf(Error);
        expect.soft(error).toMatchObject({ code });
        const message = (error as Error).message;
        expect(message.trim()).not.toBe('');
        for (const identifier of [...declarationIds, requestedGrantId, referenceId])
          expect.soft(message).not.toContain(identifier);
      }
      expect.soft((failures[0] as Error).message).toBe((failures[1] as Error).message);
      expect(backend).not.toHaveBeenCalled();
      expect(sink).not.toHaveBeenCalled();
      expect(listVaultInjectionPlans(coreDb)).toEqual([]);
      expect(listVaultUseRecords(coreDb)).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('binds explicit encoded-slash authority into immutable package and session material identity', async () => {
    const turn = await createTurnFixture('Read packages');
    const resolve = async (allowEncodedSlash?: boolean) => {
      const network = WorkerSandboxAccessSchema.parse({
        network: [
          {
            id: 'package-read',
            host: 'packages.example.com',
            port: 443,
            protocol: 'rest',
            access: 'read-only',
            purpose: 'Read scoped packages.',
            binaries: ['/usr/local/bin/node'],
            ...(allowEncodedSlash === undefined ? {} : { allowEncodedSlash }),
          },
        ],
      }).network;
      return await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({ network }),
        launchId: 'launch_00000000-0000-7895-8bf8-bb6a8790a424',
        backend: { kind: 'openshell' },
        createdAt: '2026-10-08T00:00:00.000Z',
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceRoots: [],
      });
    };
    const omitted = await resolve();
    const historicalBytes = JSON.stringify(omitted);
    const strict = await resolve(false);
    const allowed = await resolve(true);
    const identity = (pkg: typeof omitted) =>
      (
        pkg.extensions.openkit as {
          sessionWorkspace: { compatibilityKey: { digest: string } };
        }
      ).sessionWorkspace.compatibilityKey.digest;
    expect(allowed.policy.network?.rules).toContainEqual(
      expect.objectContaining({ allowEncodedSlash: true })
    );
    expect(strict.policy.network?.rules).toContainEqual(
      expect.objectContaining({ allowEncodedSlash: false })
    );
    expect(identity(allowed)).not.toBe(identity(strict));
    expect(identity(allowed)).not.toBe(identity(omitted));
    expect(JSON.stringify(omitted)).toBe(historicalBytes);
    expect(JSON.stringify(await resolve())).toBe(historicalBytes);
    expect(JSON.stringify(AgentEnvironmentPackageSchema.parse(JSON.parse(historicalBytes)))).toBe(
      historicalBytes
    );
    expect(historicalBytes).not.toContain('allowEncodedSlash');
  });

  it.each(['repo', 'turn'])('preserves authored root %s with unique output ids', async (id) => {
    const commit = 'a'.repeat(40);
    const resolved = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-71a6-8411-162df1495423',
      backend: { kind: 'openshell' },
      turn: await createTurnFixture('Use the authored writable root'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [
        {
          id,
          access: 'read-write',
          sourceKind: 'remote-git',
          sourceCommit: commit,
          workerPath: '/workspace/repo',
        },
      ],
      workspaceSourceRefs: { [id]: 'source' },
      workspaceDataSourceCatalog: {
        schemaVersion: 1,
        sources: [
          {
            id: 'source',
            displayName: 'Repository',
            kind: 'git',
            locator: { url: 'https://example.invalid/repo.git', commit },
            status: 'active',
            sensitivity: 'internal',
            access: 'read-write',
            allowedSlotKinds: ['worktree'],
          },
        ],
      },
    });
    expect(resolved.workspace.inputs).toContainEqual(expect.objectContaining({ id }));
    const outputs = resolved.workspace.outputs;
    expect(outputs).toHaveLength(2);
    expect(new Set(outputs.map((output) => output.id)).size).toBe(outputs.length);
    expect(outputs).toContainEqual(
      expect.objectContaining({ id: `${id}-output`, registerAsArtifacts: true })
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        path: '/openkit/sessions/launch_00000000-0000-71a6-8411-162df1495423/outputs',
      })
    );
  });

  it('declares the generated session-private output slot without authored roots', async () => {
    for (const launchId of [
      'launch_00000000-0000-7c9c-b4e7-e63935d82972',
      'launch_00000000-0000-73ec-a8b5-63b6ea02f99c',
    ]) {
      const resolved = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup(),
        launchId,
        backend: { kind: 'openshell' },
        turn: await createTurnFixture('Write a report'),
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceRoots: [],
      });
      const path = `/openkit/sessions/${launchId}/outputs`;
      expect(resolved.workspace.outputs).toEqual([
        { id: 'turn-output-root', path, registerAsArtifacts: true, retention: 'sync-on-turn-end' },
      ]);
      const plan = (
        resolved.extensions.openkit as { sessionWorkspace: SessionWorkspaceMaterializationPlan }
      ).sessionWorkspace;
      expect(plan.layout.slots.find((slot) => slot.id === 'turn-output')).toMatchObject({
        path,
        access: 'read-write',
        allowedSourceKinds: ['generated'],
        allowedMaterializationModes: ['create-empty'],
        retention: 'turn',
      });
      expect(plan.materialization.outputSlotIds).toContain('turn-output');
    }
  });

  it.each([{ cpu: { maxCores: 1 } }, { unsupportedLimit: 0 }, { cpu: null }])(
    'refuses non-empty authored resources before runtime effects: %j',
    async (resources) => {
      const setup = createTestSetup();
      const input = {
        agentSetup: { ...setup, manifest: { ...setup.manifest, resources } },
        launchId: 'launch_00000000-0000-7426-8df2-e55089bbdb33',
        backend: { kind: 'openshell' as const },
        turn: await createTurnFixture('Respect authored resource intent'),
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceRoots: [],
      };
      for (const resolve of [
        resolveAgentEnvironmentPackageMetadataAsync,
        resolveSessionCompatibilityKey,
      ]) {
        await expect(resolve(input)).rejects.toThrow(DeterministicAgentPreparationError);
        await expect(resolve(input)).rejects.toThrow(
          'Agent resources is not supported; leave resources empty or absent.'
        );
      }
      await expect(
        async () =>
          await resolveAgentEnvironmentPackage({
            ...input,
            captureCoverage: { scope: 'server', value: 'off' },
          })
      ).rejects.toThrow(DeterministicAgentPreparationError);
    }
  );

  it.each([undefined, {}])(
    'keeps absent and empty authored resources usable: %j',
    async (resources) => {
      const setup = createTestSetup();
      const input = {
        agentSetup: {
          ...setup,
          manifest: { ...setup.manifest, ...(resources ? { resources } : {}) },
        },
        launchId: 'launch_00000000-0000-7ecf-b59f-13550be570d8',
        backend: { kind: 'openshell' as const },
        turn: await createTurnFixture('Use supported default resources'),
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceRoots: [],
      };
      expect((await resolveAgentEnvironmentPackageMetadataAsync(input)).resources).toEqual({});
      expect(
        (
          await resolveAgentEnvironmentPackage({
            ...input,
            captureCoverage: { scope: 'server', value: 'off' },
          })
        ).resources
      ).toEqual({});
      expect(await resolveSessionCompatibilityKey(input)).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  );

  it('refuses an unresolved selected profile instruction reference before runtime effects', async () => {
    const setup = createTestSetup();
    const baseProfile = setup.manifest.profiles?.[0];
    if (!baseProfile) throw new Error('Expected the fixture to declare a profile.');
    setup.manifest.profiles = [
      { ...baseProfile, id: 'default', instructionsRef: 'unused-instructions' },
      { ...baseProfile, id: 'review', instructionsRef: 'review-instructions' },
    ];
    setup.profileId = 'review';
    const input = {
      agentSetup: setup,
      launchId: 'launch_00000000-0000-7168-a7ac-cf385a3594a5',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Resolve an owned profile instruction reference'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    for (const resolve of [
      resolveAgentEnvironmentPackageMetadataAsync,
      resolveSessionCompatibilityKey,
    ]) {
      await expect(resolve(input)).rejects.toThrow(DeterministicAgentPreparationError);
      await expect(resolve(input)).rejects.toThrow(
        'Agent profile review declares an instructionsRef that cannot be traced to the selected Worker runtime supply.'
      );
    }
    await expect(
      async () =>
        await resolveAgentEnvironmentPackage({
          ...input,
          captureCoverage: { scope: 'server', value: 'off' },
        })
    ).rejects.toThrow(DeterministicAgentPreparationError);

    setup.manifest.profiles[1]!.instructionsRef = setup.manifest.runtime.adapter;
    const preview = await resolveAgentEnvironmentPackageMetadataAsync(input);
    expect(preview.control.adapter.targetRuntime).toBe(setup.manifest.runtime.adapter);
    expect(preview.agent.instructions).toEqual([]);
  });

  it('resolves the shipped DeepSeek template with its authored dsh binary', async () => {
    const loaded = loadAgentManifests(
      fileURLToPath(new URL('../../data-templates/', import.meta.url))
    );
    expect(
      loaded.diagnostics.filter((diagnostic) => diagnostic.agentId === 'agent_deepseek')
    ).toEqual([]);
    const manifest = loaded.manifests.find((candidate) => candidate.id === 'agent_deepseek');
    if (!manifest) throw new Error('Expected the shipped DeepSeek template to load.');
    const result = resolveAgentSetup(manifest, {
      gatewayConfig: createTestGatewayConfig({ logicalModelId: 'smart' }),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Test Provider',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    expect(result.diagnostics).toEqual([]);
    if (!result.setup) throw new Error('Expected the shipped DeepSeek setup to resolve.');
    const input = {
      agentSetup: result.setup,
      launchId: 'launch_00000000-0000-7001-b4c5-8b4af882f9c3',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Resolve the shipped DeepSeek Agent'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const preview = await resolveAgentEnvironmentPackageMetadataAsync(input);
    expect(preview.runtime.binaries).toEqual(manifest.runtime.binaries);
    expect(preview.runtime.binaries).toContainEqual({ id: 'dsh', path: '/usr/local/bin/dsh' });
    expect(await resolveSessionCompatibilityKey(input)).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(
      (
        await resolveAgentEnvironmentPackage({
          ...input,
          captureCoverage: { scope: 'server', value: 'off' },
        })
      ).runtime.binaries
    ).toEqual(manifest.runtime.binaries);
  });

  it('resolves the shipped Codex template without unsupported runtime provenance', async () => {
    const loaded = loadAgentManifests(
      fileURLToPath(new URL('../../data-templates/', import.meta.url))
    );
    expect(loaded.diagnostics.filter((entry) => entry.agentId === 'agent_codex_host')).toEqual([]);
    const manifest = loaded.manifests.find((entry) => entry.id === 'agent_codex_host');
    if (!manifest) throw new Error('Expected the shipped Codex template.');
    const result = resolveAgentSetup(manifest, {
      gatewayConfig: createTestGatewayConfig({ logicalModelId: 'smart' }),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Test Provider',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    expect(result.diagnostics).toEqual([]);
    if (!result.setup) throw new Error('Expected the shipped Codex setup.');
    const input = {
      agentSetup: result.setup,
      launchId: 'launch_00000000-0000-7457-afb9-637a90c8f930',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Resolve the shipped Codex Agent'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const preview = await resolveAgentEnvironmentPackageMetadataAsync(input);
    const resolved = await resolveAgentEnvironmentPackage({
      ...input,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(preview.backend.requiredCapabilities).toContain('trusted-worker-inference-relay');
    expect(resolved.backend.requiredCapabilities).not.toContain('worker.runtime-provenance.v1');
    const captureRoot = `/openkit/threads/${input.turn.threadId}/codex/capture/${input.turn.id}`;
    expect(resolved.control.transcript).toMatchObject({
      root: captureRoot,
      eventsPath: `${captureRoot}/events.jsonl`,
      itemsPath: `${captureRoot}/items.jsonl`,
    });
    expect(preview.control.transcript).toEqual(resolved.control.transcript);
    expect(preview.control.transcript.runtimeProvenance).toBeUndefined();
    expect(resolved.control.transcript.runtimeProvenance).toBeUndefined();
  });

  it('pins only the admitted connector versions through preview, launch and retained readback', async () => {
    const turn = await createTurnFixture('Use the approved reporting connector');
    const workspaceId = workspaceIdForOwner(turn.owner);
    const input = {
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-74aa-82e0-950d23a646f3',
      backend: { kind: 'openshell' as const },
      captureCoverage: { scope: 'server', value: 'off' } as const,
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const pins = [
      {
        scope: 'server' as const,
        entryId: 'reports',
        version: `sha256:${'a'.repeat(64)}`,
        bindingRevision: 2,
      },
      {
        scope: 'workspace' as const,
        entryId: 'reports',
        version: `sha256:${'b'.repeat(64)}`,
        bindingRevision: 4,
      },
    ];
    const selection = { workspaceId, threadId: turn.threadId, turnId: turn.id, connectors: pins };
    const admitted = { ...input, connectorSelection: selection };
    const preview = await resolveAgentEnvironmentPackageMetadataAsync(admitted);
    const environmentPackage = await resolveAgentEnvironmentPackage(admitted);
    const absent = await resolveAgentEnvironmentPackage(input);
    const empty = await resolveAgentEnvironmentPackage({
      ...input,
      connectorSelection: { ...selection, connectors: [] },
    });
    expect(absent.supply).not.toHaveProperty('connectors');
    expect(empty.supply).toEqual({ ...absent.supply, connectors: [] });
    expect(environmentPackage.supply).toEqual({ ...absent.supply, connectors: pins });
    expect(preview.supply).toEqual(environmentPackage.supply);

    const dataRoot = mkdtempSync(join(tmpdir(), 'agent-environment-connectors-'));
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      applyScopedMigrations(workspaceDb);
      const recorded = recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: environmentPackage.createdAt,
        environmentPackage,
      });
      const expected = structuredClone(pins);
      pins[0]!.bindingRevision++;
      expect(environmentPackage.supply.connectors).toEqual(expected);
      expect(
        requireAgentEnvironmentPackageSnapshot(workspaceDb, workspaceId, recorded.snapshotId)
          .snapshot.supply.connectors
      ).toEqual(expected);
    } finally {
      workspaceDb.sqlite.close();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('refuses foreign or authority-bearing connector selection before Worker materialization', async () => {
    const turn = await createTurnFixture('Require the exact connector selection');
    const selection = {
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId: turn.id,
      connectors: [
        {
          scope: 'server' as const,
          entryId: 'reports',
          version: `sha256:${'a'.repeat(64)}`,
          bindingRevision: 1,
        },
      ],
    };
    for (const connectorSelection of [
      { ...selection, workspaceId: 'ws_00000000-0000-7000-8000-000000000002' },
      { ...selection, threadId: 'th_00000000-0000-7000-8000-000000000002' },
      { ...selection, turnId: 'tu_00000000-0000-7000-8000-000000000002' },
      {
        ...selection,
        connectors: [{ ...selection.connectors[0]!, vaultGrantId: 'not-for-workers' }],
      },
      { ...selection, connectors: [{ ...selection.connectors[0]!, command: 'local-tool' }] },
    ]) {
      const input = {
        agentSetup: createTestSetup(),
        launchId: 'launch_00000000-0000-74aa-82e0-950d23a646f3',
        backend: { kind: 'openshell' as const },
        captureCoverage: { scope: 'server', value: 'off' } as const,
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceRoots: [],
        connectorSelection,
      };
      await expect(resolveAgentEnvironmentPackageMetadataAsync(input)).rejects.toThrow(
        /selection|supply/
      );
      await expect(resolveAgentEnvironmentPackage(input)).rejects.toThrow(/selection|supply/);
    }
  });

  it('previews a future Turn without fabricating admitted capture coverage', async () => {
    const input = {
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-74aa-82e0-950d23a646f3',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Plan without capture admission'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const preview = await resolveAgentEnvironmentPackageMetadataAsync(input);
    expect(preview).not.toHaveProperty('observability');
    expect(AgentEnvironmentPackageSchema.safeParse(preview).success).toBe(false);
    expect(await resolveSessionCompatibilityKey(input)).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('partitions compatibility by the exact allowed logical models but not the preferred one', async () => {
    const setup = createTestSetup();
    const second = {
      ...setup.logicalModels.allowed[0]!,
      id: 'second-model',
      displayName: 'Second',
    };
    const input = {
      agentSetup: setup,
      launchId: 'launch_00000000-0000-7a8d-adea-a1c24d14f076',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Model admission'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const original = await resolveSessionCompatibilityKey(input);
    const allowed = [setup.logicalModels.allowed[0]!, second];
    const expanded = await resolveSessionCompatibilityKey({
      ...input,
      agentSetup: { ...setup, logicalModels: { preferredLogicalModelId: 'reasoning', allowed } },
    });
    expect(expanded).not.toBe(original);
    expect(
      await resolveSessionCompatibilityKey({
        ...input,
        agentSetup: {
          ...setup,
          logicalModels: { preferredLogicalModelId: 'second-model', allowed },
        },
      })
    ).toBe(expanded);
    await expect(
      resolveSessionCompatibilityKey({
        ...input,
        agentSetup: {
          ...setup,
          logicalModels: {
            preferredLogicalModelId: 'reasoning',
            allowed: [allowed[0]!, allowed[0]!],
          },
        },
      })
    ).rejects.toThrow();
    await expect(
      resolveSessionCompatibilityKey({
        ...input,
        agentSetup: {
          ...setup,
          logicalModels: { preferredLogicalModelId: 'missing-model', allowed },
        },
      })
    ).rejects.toThrow();
  });

  it('projects exact admitted capture coverage without partitioning session compatibility', async () => {
    const input = {
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-7bdf-9f78-5d5577660e04',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Use immutable capture admission'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const key = await resolveSessionCompatibilityKey(input);
    for (const scope of ['server', 'workspace', 'task'] as const) {
      for (const value of ['off', 'on'] as const) {
        const captureCoverage = { scope, value };
        const environmentPackage = await resolveAgentEnvironmentPackage({
          ...input,
          captureCoverage,
        });
        expect(environmentPackage.observability.captureCoverage).toEqual(captureCoverage);
        expect(
          (
            environmentPackage.extensions.openkit as {
              sessionWorkspace: SessionWorkspaceMaterializationPlan;
            }
          ).sessionWorkspace.compatibilityKey.digest
        ).toBe(key);
      }
    }
  });

  it.each(['codex', 'pi', 'opencode', 'deepseek'])(
    'keeps deferred MCP selections out of the %s native Session key while retaining exact AEP supply',
    async (adapter) => {
      const turn = await createTurnFixture('Progressive MCP continuity');
      const input = {
        launchId: 'launch_00000000-0000-7bdf-9f78-5d5577660e04',
        backend: { kind: 'openshell' as const },
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
        workspaceMcpServerCatalog: {
          schemaVersion: 1 as const,
          servers: ['alpha', 'beta'].map((id) => ({
            id,
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'4'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking' as const,
            timeoutMs: 60_000,
            transport: {
              kind: 'http' as const,
              endpoint: 'https://echo.example.test/mcp',
              headers: {},
            },
          })),
        },
      };
      const first = {
        ...input,
        agentSetup: createTestSetup({ adapter, mcpIds: ['alpha'], skillIds: [] }),
      };
      const next = {
        ...input,
        agentSetup: createTestSetup({ adapter, mcpIds: ['beta'], skillIds: [] }),
      };
      expect(await resolveSessionCompatibilityKey(next)).toBe(
        await resolveSessionCompatibilityKey(first)
      );
      expect(
        (await resolveAgentEnvironmentPackageMetadataAsync(first)).supply.mcpServers.map(
          (server) => server.id
        )
      ).toContain('alpha');
      const changed = (
        await resolveAgentEnvironmentPackageMetadataAsync(next)
      ).supply.mcpServers.map((server) => server.id);
      expect(changed).toContain('beta');
      expect(changed).not.toContain('alpha');
    }
  );

  it('keeps Turn capture addresses out of AgentSession compatibility', async () => {
    const input = {
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-7bdf-9f78-5d5577660e04',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('first capture'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    const next = {
      ...input,
      turn: { ...input.turn, id: 'tu_00000000-0000-7f0b-9cb7-31f82cc108e7' },
    };
    expect(await resolveSessionCompatibilityKey(next)).toBe(
      await resolveSessionCompatibilityKey(input)
    );
    const a = await resolveAgentEnvironmentPackageMetadataAsync(input);
    const b = await resolveAgentEnvironmentPackageMetadataAsync(next);
    expect(a.control.transcript.root).not.toBe(b.control.transcript.root);
  });

  it('rejects missing capture admission before credential authority resolution', async () => {
    const input = {
      agentSetup: createTestSetup({
        credentialDeclarations: [
          {
            id: 'test_key',
            targetEnvVarName: 'TEST_KEY',
            vaultGrantId: 'grant_00000000-0000-7278-b714-46e2d53cb316',
            visibility: 'runtime-env',
          },
        ],
      }),
      launchId: 'launch_00000000-0000-7ac4-9c81-26d001fa7434',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('Reject missing capture admission'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    await expect(
      async () =>
        await resolvePackageWithoutFixture(
          input as Parameters<typeof resolvePackageWithoutFixture>[0]
        )
    ).rejects.toThrow('expected object');
  });

  it('refuses retired repository MCP supply without a catalog binding', async () => {
    const resolve = async (mcpIds: string[]) =>
      await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({ mcpIds }),
        launchId: 'launch_00000000-0000-753a-b10c-0ebcb84232ce',
        backend: { kind: 'openshell' },
        createdAt: '2026-09-15T00:00:00.000Z',
        requestId: 'request_repository',
        turn: await createTurnFixture('Publish an admitted commit'),
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
    expect(
      (await resolve([])).supply.mcpServers.some((server) => server.id === 'openkit-repository')
    ).toBe(false);
    await expect(resolve(['openkit-repository'])).rejects.toThrow(/MCP|catalog/);
  });

  it('requires one explicit container backend', async () => {
    const turn = await createTurnFixture('Use the repository');
    const common = {
      captureCoverage: { scope: 'server', value: 'off' } as const,
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-7fee-81f4-cfcfc003f25f',
      createdAt: '2026-07-18T00:00:00.000Z',
      requestId: 'req_1',
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceCwd: '/workspace/repo',
      workspaceRoots: [],
    };

    await expect(async () => await resolveAgentEnvironmentPackage(common)).rejects.toThrow(
      'Agent Environment Package resolution requires a container backend.'
    );
    await expect(
      async () =>
        await resolveAgentEnvironmentPackage({ ...common, backend: { kind: 'host' } as never })
    ).rejects.toThrow('Host Agent Environment Package backends are not supported.');
  });

  it('projects the exact trigger actor into V2 scope without legacy identity fields', async () => {
    const resolved = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: createTestSetup({ requiredCapabilities: ['backend-local-inference'] }),
      launchId: 'launch_00000000-0000-7d98-86f8-9943227e2e8a',
      backend: {
        kind: 'openshell',
      },
      createdAt: '2026-07-18T00:00:00.000Z',
      requestId: 'req_actor_1',
      triggerActor: AUTOMATION_TRIGGER_ACTOR,
      turn: await createTurnFixture('Project exact actor'),
      workspaceCwd: '/workspace/repo',
      workspaceRoots: [],
    });

    expect(resolved.schemaVersion).toBe(1);
    expect(resolved.scope.triggerActor).toEqual(AUTOMATION_TRIGGER_ACTOR);
    expect(resolved.scope).not.toHaveProperty('userId');
    expect(resolved.scope).not.toHaveProperty('automationId');
    expect(resolved.scope).not.toHaveProperty('organizationId');
  });

  it.each([true, false])(
    'projects complete admitted model parameters into the AEP: %s',
    async (complete) => {
      const setupResult = resolveAgentSetup(createTestSetup().manifest, {
        gatewayConfig: {
          schemaVersion: 1,
          enabled: true,
          defaultLogicalModelId: 'reasoning',
          logicalModels: [
            {
              id: 'reasoning',
              displayName: 'Reasoning',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'primary',
                  providerProfileId: 'private-provider',
                  providerModel: 'private-model',
                },
              ],
            },
          ],
        },
        providerRegistry: new ProviderRegistry([
          {
            id: 'private-provider',
            displayName: 'Private Provider',
            kind: 'custom',
            baseUrl: 'https://private.example/v1',
            models: ['private-model'],
            modelMetadata: {
              'private-model': complete
                ? {
                    limit: { context: 128_000, output: 16_000 },
                    modalities: { input: ['text', 'audio', 'pdf'] },
                    reasoning: false,
                  }
                : { limit: { context: 128_000 } },
            },
          },
        ]),
      });
      expect(setupResult.diagnostics).toEqual([]);
      if (!setupResult.setup) throw new Error('Expected admitted model setup.');
      const resolved = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: setupResult.setup,
        launchId: 'launch_00000000-0000-754c-801a-b7e43f70d513',
        backend: { kind: 'openshell' },
        turn: await createTurnFixture('Use admitted model parameters'),
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceRoots: [],
      });
      const serialized = JSON.parse(JSON.stringify(resolved));
      const route = serialized.llm.routes[0];
      expect(route.model).toBe('reasoning');
      expect(JSON.stringify(route)).not.toContain('private-provider');
      expect(JSON.stringify(route)).not.toContain('private-model');
      expect(JSON.stringify(route)).not.toContain('private.example');
      if (complete) {
        expect(route.modelParameters).toEqual({
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          inputModalities: ['text', 'audio', 'pdf'],
          reasoning: false,
        });
      } else {
        expect(route).not.toHaveProperty('modelParameters');
      }
    }
  );

  it('projects unequal mixed-family member parameters into the AEP', async () => {
    const setupResult = resolveAgentSetup(createTestSetup().manifest, {
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'reasoning',
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'private-provider',
                providerModel: 'private-model',
              },
              { id: 'backup', providerProfileId: 'backup-provider', providerModel: 'backup-model' },
            ],
          },
        ],
      },
      providerRegistry: new ProviderRegistry([
        {
          id: 'private-provider',
          displayName: 'Private Provider',
          kind: 'custom',
          baseUrl: 'https://private.example/v1',
          models: ['private-model'],
          modelMetadata: {
            'private-model': {
              family: 'private-family',
              limit: { context: 128_000, output: 16_000 },
              modalities: { input: ['text', 'audio', 'pdf'] },
              reasoning: false,
            },
          },
        },
        {
          id: 'backup-provider',
          displayName: 'Backup',
          kind: 'custom',
          models: ['backup-model'],
          modelMetadata: {
            'backup-model': {
              family: 'other',
              limit: { context: 64_000, output: 8_000 },
              modalities: { input: ['text', 'image'] },
              reasoning: true,
            },
          },
        },
      ]),
    });
    expect(setupResult.diagnostics).toEqual([]);
    if (!setupResult.setup) throw new Error('Expected admitted model setup.');
    const resolved = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: setupResult.setup,
      launchId: 'launch_00000000-0000-754c-801a-b7e43f70d513',
      backend: { kind: 'openshell' },
      turn: await createTurnFixture('Use admitted model parameters'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    });
    const serialized = JSON.parse(JSON.stringify(resolved));
    const route = serialized.llm.routes[0];
    expect(route.model).toBe('reasoning');
    expect(JSON.stringify(route)).not.toContain('private-provider');
    expect(JSON.stringify(route)).not.toContain('private-model');
    expect(JSON.stringify(route)).not.toContain('private.example');
    expect(route.modelParameters).toEqual({
      contextWindow: 64_000,
      maxOutputTokens: 8_000,
      inputModalities: ['text'],
      reasoning: false,
    });
    expect(setupResult.setup.logicalModels.allowed[0]?.modelFamilyId).toBeNull();
  });

  it('projects one resolved opaque manifest into the generic relay launch contract', async () => {
    const turn = await createTurnFixture('Run the opaque worker');
    const setupResult = resolveAgentSetup(createTestSetup({ adapter: 'future-adapter' }).manifest, {
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'reasoning',
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'agent-openrouter',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
        requiredFeatures: [],
      },
      providerRegistry: new ProviderRegistry([
        {
          defaultModel: 'openai/gpt-5.1',
          displayName: 'Agent OpenRouter',
          id: 'agent-openrouter',
          kind: 'llm-gateway',
          models: ['openai/gpt-5.1'],
          vendor: 'openrouter',
        },
      ]),
    });

    expect(setupResult.diagnostics).toEqual([]);
    if (!setupResult.setup) {
      throw new Error('Expected the opaque agent setup to resolve.');
    }

    const resolved = AgentEnvironmentPackageSchema.parse(
      await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: setupResult.setup,
        launchId: 'launch_00000000-0000-79e4-bdc8-22e0bffb506f',
        backend: {
          kind: 'openshell',
        },
        createdAt: '2026-07-18T00:00:00.000Z',
        requestId: 'req_future_1',
        turn,
        turnInput: 'Run the opaque worker',
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      })
    );

    expect(resolved.runtime).toMatchObject({
      binaries: setupResult.setup.manifest.runtime.binaries,
      command: { argv: ['openkit-worker-shim'] },
      image: {
        kind: 'reference',
        pullPolicy: 'never',
        ref: 'registry.example.com/openkit/worker-future-adapter:test',
      },
    });
    expect(resolved.control.adapter).toEqual({
      kind: 'openkit-worker-shim',
      targetRuntime: 'future-adapter',
    });
    expect(resolved.llm).toEqual({
      mode: 'gateway',
      preferredLogicalModelId: 'reasoning',
      routes: [
        expect.objectContaining({
          credentialVisibility: 'placeholder',
          model: 'reasoning',
          providerInstanceId: 'openkit-gateway',
        }),
      ],
    });
    expect(resolved.supply).not.toHaveProperty('binaries');
    expect(resolved.extensions.openkit).not.toHaveProperty('codexCommand');
    expect(resolved.extensions.openkit).not.toHaveProperty('resultMessagePath');
  });

  it('rejects retired remote Gateway topology inputs', async () => {
    const turn = await createTurnFixture('Run remotely');
    await expect(
      async () =>
        await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup: createTestSetup(),
          launchId: 'launch_00000000-0000-7581-a639-c25303fc0e23',
          backend: {
            gatewayUrl: 'https://gateway.example.test',
            kind: 'openshell',
            placement: 'remote',
            workerControlBaseUrl: 'https://nanocore.example.test/api/worker-control',
          } as never,
          createdAt: '2026-07-18T00:00:00.000Z',
          requestId: 'req_remote_1',
          turn,
          triggerActor: USER_TRIGGER_ACTOR,
          workspaceCwd: '/workspace/repo',
          workspaceRoots: [],
        })
    ).rejects.toThrow();
  });

  it('preserves authored development grants with trusted inference and rejects incomplete provenance', async () => {
    const turn = await createTurnFixture('Reject authority conflict');
    const common = {
      captureCoverage: { scope: 'server', value: 'off' } as const,
      launchId: 'launch_00000000-0000-76c8-91aa-7a4046e1d69a',
      backend: {
        kind: 'openshell' as const,
      },
      createdAt: '2026-07-18T00:00:00.000Z',
      requestId: 'req_reject_1',
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceCwd: '/workspace/repo',
      workspaceRoots: [],
    };

    const resolved = await resolveAgentEnvironmentPackage({
      ...common,
      agentSetup: createTestSetup({
        network: [
          {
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
          },
        ],
        runtimeBinaries: [
          { id: 'git', path: '/usr/bin/git' },
          { id: 'codex-native', path: '/usr/local/lib/codex/bin/codex' },
        ],
      }),
    });

    expect(resolved.schemaVersion).toBe(1);
    expect(resolved.control).toMatchObject({
      mode: 'sandbox-integration',
      bindings: {
        inference: {
          pathPrefix: '/inference/',
          tokenRef: 'runtime://openkit/inference-token',
        },
      },
    });
    expect(resolved.llm).toEqual({
      mode: 'gateway',
      preferredLogicalModelId: 'reasoning',
      routes: [
        expect.objectContaining({
          credentialVisibility: 'placeholder',
          endpoint: {
            kind: 'openai-compatible',
            upstream: {
              baseUrlRef: 'openkit-gateway',
              kind: 'nanocore-gateway',
            },
          },
          providerInstanceId: 'openkit-gateway',
        }),
      ],
    });
    expect(resolved.credentials.declarations).toEqual([]);
    expect(resolved.policy.network?.rules).toEqual([
      {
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
      },
    ]);
    const baseBuildSetup = createTestSetup();
    const buildSetup = {
      ...baseBuildSetup,
      manifest: {
        ...baseBuildSetup.manifest,
        runtime: {
          ...baseBuildSetup.manifest.runtime,
          image: {
            arguments: { NODE_VERSION: '24.16.0' },
            contextRef: 'build-context://empty/v1',
            egress: [{ host: 'registry.npmjs.org', port: 443 }],
            input: { content: 'FROM node:24.16.0', kind: 'dockerfile' as const },
            kind: 'build' as const,
            layerLimit: 128,
            outputLimitBytes: 21_474_836_480,
            timeLimitSeconds: 1800,
          },
        },
      },
    };
    expect(
      (await resolveAgentEnvironmentPackage({ ...common, agentSetup: buildSetup })).runtime.image
    ).toMatchObject({
      contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      contextRef: 'build-context://empty/v1',
      egress: [{ host: 'registry.npmjs.org', port: 443 }],
      kind: 'build',
      layerLimit: 128,
      outputLimitBytes: 21_474_836_480,
      timeLimitSeconds: 1800,
    });
    await expect(
      async () =>
        await resolveAgentEnvironmentPackage({
          ...common,
          agentSetup: {
            ...buildSetup,
            manifest: {
              ...buildSetup.manifest,
              runtime: {
                ...buildSetup.manifest.runtime,
                image: {
                  ...buildSetup.manifest.runtime.image,
                  contextRef: 'workspace://build-context',
                },
              },
            },
          },
        })
    ).rejects.toThrow();
    expect(
      (
        await resolveAgentEnvironmentPackage({
          ...common,
          agentSetup: createTestSetup({
            requiredCapabilities: ['worker.runtime-provenance.v1'],
          }),
        })
      ).backend.requiredCapabilities
    ).toEqual(
      expect.arrayContaining(['trusted-worker-inference-relay', 'worker.runtime-provenance.v1'])
    );
  });

  it('resolves catalog Skill supply onto the AgentSession-private worker-supply root', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-skill-catalog-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    try {
      const turn = await createTurnFixture('Use catalog skill');
      const created = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Repo guidelines',
        expectedRevision: 0,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        tree: [
          {
            contentBase64: Buffer.from(
              '---\nname: repo-guidelines\ndescription: Repository guidance.\n---\n# Hello\n',
              'utf8'
            ).toString('base64'),
            kind: 'file',
            path: 'SKILL.md',
          },
        ],
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const resolved = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({ skillIds: ['repo-guidelines'] }),
        launchId: 'launch_00000000-0000-7d9f-81e8-a2e097eb7865',
        backend: { kind: 'openshell' },
        coreDb,
        createdAt: '2026-09-08T00:00:00.000Z',
        requestId: 'req_skill_1',
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      });
      expect(resolved.supply.skills).toEqual([
        expect.objectContaining({
          id: 'repo-guidelines',
          integrity: { sha256: created.version.digest },
          materialization: {
            kind: 'filesystem-copy',
            targetPath:
              '/openkit/sessions/launch_00000000-0000-7d9f-81e8-a2e097eb7865/supply/inputs/repo-guidelines',
          },
          target:
            '/openkit/sessions/launch_00000000-0000-7d9f-81e8-a2e097eb7865/supply/inputs/repo-guidelines',
        }),
      ]);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('resolves a pinned Skill digest instead of a later current version', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-skill-pin-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    try {
      const turn = await createTurnFixture('Use pinned skill');
      const first = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Repo guidelines',
        expectedRevision: 0,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        tree: [
          {
            contentBase64: Buffer.from(
              '---\nname: repo-guidelines\ndescription: Repository guidance.\n---\n# v1\n',
              'utf8'
            ).toString('base64'),
            kind: 'file',
            path: 'SKILL.md',
          },
        ],
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const pinned = setWorkspaceSkillPin({
        dataRoot,
        digest: first.version.digest,
        entryId: 'repo-guidelines',
        expectedRevision: first.catalog.revision,
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const second = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        displayName: 'Repo guidelines',
        expectedRevision: pinned.revision,
        id: 'repo-guidelines',
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        tree: [
          {
            contentBase64: Buffer.from(
              '---\nname: repo-guidelines\ndescription: Repository guidance.\n---\n# v2\n',
              'utf8'
            ).toString('base64'),
            kind: 'file',
            path: 'SKILL.md',
          },
        ],
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const resolved = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({ skillIds: ['repo-guidelines'] }),
        launchId: 'launch_00000000-0000-7a07-b3be-8e7403e54e25',
        backend: { kind: 'openshell' },
        coreDb,
        createdAt: '2026-09-08T00:02:00.000Z',
        requestId: 'req_skill_pin',
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      });
      expect(second.catalog.skills.entries[0]?.currentDigest).toBe(second.version.digest);
      expect(resolved.supply.skills[0]?.integrity).toEqual({ sha256: first.version.digest });
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it.each(['codex', 'pi', 'opencode', 'deepseek'])(
    'resolves selected MCP supply for %s without exposing its server topology',
    async (adapter) => {
      const turn = await createTurnFixture('Use static supply');
      const resolved = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({
          adapter,
          mcpIds: ['github'],
          skillIds: [],
        }),
        launchId: 'launch_00000000-0000-73d3-aaea-d34a3ecb6216',
        backend: {
          kind: 'openshell',
        },
        createdAt: '2026-07-18T00:00:00.000Z',
        requestId: 'req_supply_1',
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
        workspaceMcpServerCatalog: {
          schemaVersion: 1,
          servers: [
            {
              allowedTools: ['echo'],
              credentialBindings: [],
              enabled: true,
              id: 'github',
              pinnedSchemaSnapshotId: null,
              componentVersionDigest: `sha256:${'4'.repeat(64)}`,
              bindingRevision: 1,
              lineage: { pluginMemberKey: null, pluginVersionDigest: null },
              schemaPolicy: 'tracking',
              timeoutMs: 60_000,
              transport: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
            },
          ],
        },
      });

      expect(resolved.supply.skills).toEqual([]);
      expect(resolved.supply.mcpServers).toEqual([
        expect.objectContaining({
          allowedTools: ['echo'],
          catalogDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          componentVersionDigest: `sha256:${'4'.repeat(64)}`,
          bindingRevision: 1,
          bindingScope: 'workspace',
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          id: 'github',
          schemaPolicy: 'tracking',
        }),
        expect.objectContaining({
          catalogDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          componentVersionDigest: null,
          bindingRevision: null,
          bindingScope: null,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          id: 'openkit-generative',
          schemaPolicy: 'pinned',
        }),
        expect.objectContaining({
          allowedTools: [
            'automation_event-admit',
            'knowledge_ask',
            'knowledge_tell',
            'work_input_request',
            'work_peer_list',
            'work_peer_read',
            'work_source_read',
            'work_source_search',
            'work_source_view',
            'work_artifact_submit',
          ],
          catalogDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          componentVersionDigest: null,
          bindingRevision: null,
          bindingScope: null,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          id: 'openkit-work',
          schemaPolicy: 'pinned',
        }),
      ]);
      expect(resolved.supply.mcpServers[0]).not.toHaveProperty('command');
      expect(resolved.supply.mcpServers[0]).not.toHaveProperty('transport');
      expect(resolved.supply.mcpServers[0]).not.toHaveProperty('credentialBindings');
      expect(resolved.capabilities).toEqual({
        mode: 'enabled',
        protocol: 'openkit-worker-capability-v1',
        routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
      });
      expect(resolved).not.toHaveProperty('providers');
    }
  );

  it('refuses catalog MCP supply when the effective entry does not carry lineage facts', async () => {
    const turn = await createTurnFixture('Require MCP lineage');
    await expect(
      resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({ mcpIds: ['github'], skillIds: [] }),
        launchId: 'launch_00000000-0000-7f35-9988-c2c92f2f9101',
        backend: { kind: 'openshell' },
        createdAt: '2026-11-30T00:03:00.000Z',
        requestId: 'req_mcp_lineage_missing',
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceMcpServerCatalog: {
          schemaVersion: 1,
          servers: [
            {
              allowedTools: ['echo'],
              credentialBindings: [],
              enabled: true,
              id: 'github',
              pinnedSchemaSnapshotId: null,
              schemaPolicy: 'tracking',
              timeoutMs: 60_000,
              transport: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
            },
          ],
        },
        workspaceRoots: [],
      })
    ).rejects.toThrow(/Workspace MCP server lineage is required/);
  });

  it('retains explicit MCP component, binding, and original Plugin-member lineage through snapshot write and read', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'agent-environment-mcp-lineage-'));
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    applyScopedMigrations(workspaceDb);
    try {
      const treeRoot = join(dataRoot, 'plugin-source');
      writeMcpLineagePluginPackage(treeRoot);
      const imported = importWorkspacePlugin({
        createdAt: '2026-11-30T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: USER_TRIGGER_ACTOR.id, kind: 'user' },
        treeRoot,
        workspaceId,
      });
      const member = imported.version.members.find(
        (candidate) => candidate.kind === 'mcp' && candidate.catalogId === 'echo'
      );
      expect(member).toBeDefined();
      const selected = selectMcpVersion({
        dataRoot,
        digest: member!.versionDigest,
        entryId: 'echo',
        expectedRevision: imported.catalog.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const binding = {
        allowedTools: ['echo'],
        credentialBindings: [],
        enabled: true,
        pinnedSchemaSnapshotId: null,
        schemaPolicy: 'tracking' as const,
        timeoutMs: 60_000,
      };
      const firstBound = updateMcpBinding({
        binding: { ...binding, revision: 0 },
        dataRoot,
        entryId: 'echo',
        expectedRevision: selected.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const rebound = updateMcpBinding({
        binding: { ...binding, revision: firstBound.mcp.bindings[0]!.revision },
        dataRoot,
        entryId: 'echo',
        expectedRevision: firstBound.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const bindingRevision = rebound.mcp.bindings[0]!.revision;
      expect(bindingRevision).toBe(firstBound.mcp.bindings[0]!.revision + 1);

      const turn = await createTurnFixture('Use a Plugin MCP server');
      const environmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: createTestSetup({ mcpIds: ['echo'], skillIds: [] }),
        launchId: 'launch_00000000-0000-7a5f-95b7-b78f592ed501',
        backend: { kind: 'openshell' },
        createdAt: '2026-11-30T00:01:00.000Z',
        requestId: 'req_mcp_lineage',
        turn,
        triggerActor: USER_TRIGGER_ACTOR,
        workspaceCwd: '/workspace/repo',
        workspaceMcpServerCatalog: projectEffectiveWorkspaceMcpCatalog(rebound),
        workspaceRoots: [],
      });
      const expectedLineage = {
        bindingRevision,
        bindingScope: 'workspace',
        componentVersionDigest: member!.versionDigest,
        lineage: {
          pluginMemberKey: member!.packageKey,
          pluginVersionDigest: imported.version.digest,
        },
      };
      expect(
        environmentPackage.supply.mcpServers.find((server) => server.id === 'echo')
      ).toMatchObject(expectedLineage);

      const recorded = recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-11-30T00:02:00.000Z',
        environmentPackage,
      });
      const reread = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        workspaceId,
        recorded.snapshotId
      );
      expect(
        reread.snapshot.supply.mcpServers.find((server) => server.id === 'echo')
      ).toMatchObject(expectedLineage);
      expect(
        reread.snapshot.supply.mcpServers.find((server) => server.id === 'openkit-work')
      ).toMatchObject({
        bindingRevision: null,
        bindingScope: null,
        componentVersionDigest: null,
        lineage: { pluginMemberKey: null, pluginVersionDigest: null },
      });
    } finally {
      workspaceDb.sqlite.close();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('projects one prepared worker Context Package through the existing generated context slot', async () => {
    const turn = await createTurnFixture('Use the prepared Context Package');
    const contentDigest = `sha256:${'a'.repeat(64)}`;
    const resolved = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-7407-8ae0-870e6bf1d899',
      backend: {
        kind: 'openshell',
      },
      createdAt: '2026-07-18T00:00:00.000Z',
      preparedContextPackage: {
        contentDigest,
        workspaceRoot: {
          access: 'read-only',
          id: `context_${turn.id}`,
          sourceKind: 'materialized-dir',
          sourcePath: '/private/context-package',
          workerPath: '/openkit/sessions/launch_00000000-0000-7407-8ae0-870e6bf1d899/context',
        },
      },
      requestId: 'req_context_1',
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceCwd: '/workspace/repo',
      workspaceRoots: [],
    });

    expect(resolved.workspace.inputs).toEqual([
      {
        access: 'read-only',
        id: `context_${turn.id}`,
        kind: 'generated',
        materialization: {
          contentDigest,
          slotId: 'context',
          strategy: 'filesystem',
        },
        source: {
          kind: 'generated',
          pathRef: `threads/${turn.threadId}/turns/${turn.id}/context-package`,
        },
        target: '/openkit/sessions/launch_00000000-0000-7407-8ae0-870e6bf1d899/context',
      },
    ]);
  });

  it('refuses an unsupported filesystem source without inspecting host Git', async () => {
    await expect(
      async () =>
        await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup: createTestSetup(),
          launchId: 'launch_00000000-0000-7a14-9b20-132fd02f8c2a',
          backend: { kind: 'openshell' },
          createdAt: '2026-07-18T00:00:00.000Z',
          requestId: 'req_filesystem',
          turn: await createTurnFixture('Use an ordinary filesystem root'),
          triggerActor: USER_TRIGGER_ACTOR,
          workspaceCwd: null,
          workspaceRoots: [
            {
              access: 'read-write',
              id: 'files',
              sourceKind: 'host-dir',
              sourcePath: '/unreachable/host',
              workerPath: '/workspace/openkit',
            },
          ],
        })
    ).rejects.toThrow(
      'Only credential-free remote Git sources can be materialized into a work slot in this release. Folder and other source kinds are not supported yet. Work without a source input still runs.'
    );
  });

  it('records catalog-resolved workspace lineage without inventing provider attachments', async () => {
    const baseCommit = 'a'.repeat(40);
    const turn = await createTurnFixture('Use a catalog source');
    const resolved = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: createTestSetup(),
      launchId: 'launch_00000000-0000-7f9a-a2be-60960ced8d95',
      backend: {
        kind: 'openshell',
      },
      createdAt: '2026-07-18T00:00:00.000Z',
      requestId: 'req_source_1',
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceCwd: null,
      workspaceDataSourceCatalog: {
        schemaVersion: 1,
        sources: [
          {
            access: 'read-write',
            allowedSlotKinds: ['worktree'],
            displayName: 'Main repository',
            id: 'main-repo',
            kind: 'git',
            locator: { commit: baseCommit, url: 'https://example.invalid/repository.git' },
            sensitivity: 'internal',
            status: 'active',
          },
        ],
      },
      workspaceRoots: [
        {
          access: 'read-write',
          id: 'repo',
          sourceKind: 'remote-git',
          sourceCommit: baseCommit,
          workerPath: '/workspace/openkit',
        },
      ],
      workspaceSourceRefs: { repo: 'main-repo' },
      workerStorageWorkSlotRef: 'wsl_selected_predecessor',
    });

    expect(resolved.workspace.inputs[0]?.source).toMatchObject({
      catalogEntryDigest: expect.stringMatching(/^sha256:/),
      commit: baseCommit,
      sourceId: 'main-repo',
      sourceRef: 'main-repo',
    });
    expect(resolved.workspace).toMatchObject({
      root: '/workspace',
      inputs: [{ id: 'repo', target: '/workspace/worktrees/wsl_selected_predecessor' }],
      outputs: [
        { id: 'repo-output', path: '/workspace/worktrees/wsl_selected_predecessor' },
        {
          id: 'turn-output-root',
          path: '/openkit/sessions/launch_00000000-0000-7f9a-a2be-60960ced8d95/outputs',
        },
      ],
    });
    expect(resolved.runtime.command.workingDirectory).toBe(
      '/workspace/worktrees/wsl_selected_predecessor'
    );
    expect(resolved.policy.filesystem?.rules).toContainEqual(
      expect.objectContaining({
        id: 'repo',
        workerPath: '/workspace/worktrees/wsl_selected_predecessor',
      })
    );
    expect(resolved).not.toHaveProperty('providers');
  });

  it('does not apply responsible-user identity to server-scoped Vault authority', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-direct-'));
    const coreDb = openCoreDb(dataRoot);
    const vaultUnlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(dataRoot, 'server', 'vault'),
    });
    const now = '2026-07-18T00:00:00.000Z';
    const declaration: AgentEnvironmentCredentialDeclaration = {
      id: 'anthropic_api_key',
      targetEnvVarName: 'ANTHROPIC_API_KEY',
      vaultGrantId: 'grant_00000000-0000-7000-ba44-0798272a184c',
      visibility: 'runtime-env',
    };
    const runtimeEnvCredentials: Array<{
      credentialValue: string;
      targetEnvVarName: string;
    }> = [];

    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      now: new Date(now),
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 21) });
    vaultUnlockState.backend().store({
      material: 'direct_secret_value',
      metadata: { ownerScope: 'server' },
      referenceId: testEntityId('vault', 'vault_anthropic_api_key'),
    });
    await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-7833-a8dd-41b91bb76bb1',
      displayName: 'Anthropic API key',
      now: () => now,
      ownerScope: 'server',
      referenceId: testEntityId('vault', 'vault_anthropic_api_key'),
      secretKind: 'provider-api-key',
    });
    await createVaultGrant(coreDb, {
      allowedInjectionPaths: ['runtime-env'],
      grantId: 'grant_00000000-0000-7000-ba44-0798272a184c',
      lifetime: 'launch',
      now: () => now,
      ownerScope: 'server',
      targetLaunchId: 'launch_00000000-0000-7cc7-8867-edb4d3f5bad9',
      vaultReferenceId: testEntityId('vault', 'vault_anthropic_api_key'),
    });

    try {
      const turn = await createTurnFixture('Run Pi directly', coreDb, AUTOMATION_TRIGGER_ACTOR);
      prepareCredentialAttemptFixture(coreDb, turn, 'launch_00000000-0000-7cc7-8867-edb4d3f5bad9');
      const resolve = async () =>
        await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup: createTestSetup({
            adapter: 'pi',
            credentialDeclarations: [declaration],
            network: [
              {
                access: 'read-write',
                binaries: ['/usr/local/bin/node'],
                host: 'api.anthropic.com',
                id: 'anthropic-api',
                port: 443,
                protocol: 'rest',
              },
            ],
            logicalModelId: 'claude',
            requiredCapabilities: [],
          }),
          launchId: 'launch_00000000-0000-7cc7-8867-edb4d3f5bad9',
          backend: {
            kind: 'openshell',
          },
          coreDb,
          createdAt: now,
          requestId: 'req_direct_1',
          runtimeEnvCredentialSink: (credential) => runtimeEnvCredentials.push(credential),
          turn,
          triggerActor: AUTOMATION_TRIGGER_ACTOR,
          vaultBackend: () => vaultUnlockState.backend(),
          workspaceCwd: '/workspace/repo',
          workspaceRoots: [],
        });
      const resolved = await resolve();

      expect(resolved.llm).toEqual({
        mode: 'gateway',
        preferredLogicalModelId: 'claude',
        routes: [
          expect.objectContaining({
            credentialVisibility: 'placeholder',
            model: 'claude',
            providerInstanceId: 'openkit-gateway',
          }),
        ],
      });
      expect(resolved.policy.network?.rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            binaries: ['/usr/local/bin/node'],
            id: 'anthropic-api',
          }),
        ])
      );
      expect(resolved.vault.references[0]).not.toHaveProperty('providerInstanceId');
      expect(resolved.scope.triggerActor).toEqual(AUTOMATION_TRIGGER_ACTOR);
      expect(runtimeEnvCredentials).toEqual([
        {
          grantId: declaration.vaultGrantId,
          planId: listVaultInjectionPlans(coreDb)[0]!.planId,
          receiptId: `receipt_${resolved.snapshotId}_${declaration.id}`,
          credentialValue: 'direct_secret_value',
          materialVersion: 1,
          vaultReferenceId: testEntityId('vault', 'vault_anthropic_api_key'),
          targetEnvVarName: 'ANTHROPIC_API_KEY',
        },
      ]);
      expect(JSON.stringify(resolved)).not.toContain('direct_secret_value');
      expect(listVaultInjectionPlans(coreDb)).toHaveLength(1);
      expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
      expect(listVaultUseRecords(coreDb)).toHaveLength(1);
      coreDb.sqlite
        .prepare('UPDATE scheduler_execution_attempts SET input_ref = ? WHERE turn_id = ?')
        .run('aepsnap_wrong_package', turn.id);
      await expect(resolve).rejects.toThrow(TurnStartValidationError);
      expect(runtimeEnvCredentials).toHaveLength(1);
      expect(listVaultInjectionPlans(coreDb)).toHaveLength(1);
      expect(listVaultUseRecords(coreDb)).toHaveLength(1);
      // A submitted Native process awaiting exact adoption has revoked mediated route authority.
      coreDb.sqlite
        .prepare('UPDATE scheduler_execution_attempts SET input_ref = ? WHERE turn_id = ?')
        .run(`aepsnap_${turn.id}_session_direct_1`, turn.id);
      await submitPreparedTestNanoHostLease(coreDb, {
        admission: requireSchedulerAdmissionEntry(coreDb, `queue_${turn.id}`),
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        tokens: { control: 'c'.repeat(64), inference: 'd'.repeat(64), capability: 'e'.repeat(64) },
        observedAt: new Date().toISOString(),
      });
      await seedTestNanoHostHeartbeat(coreDb, {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        workerSequence: 0,
        workerProcessKeyHash: 'a'.repeat(43),
        heartbeatTimeoutMs: 30_000,
      });
      await seedTestNanoHostHeartbeat(coreDb, {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        workerSequence: 1,
        heartbeatTimeoutMs: 30_000,
      });
      await markTestNanoHostAwaitingReconnect(
        coreDb,
        testEntityId('attempt', `lease_${turn.id}`),
        '2099-01-01T00:00:00.000Z'
      );
      expect(
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-control-token', [
          projectWorkerBinding({
            sandboxBindingRef: `lease-token:${turn.id}`,
            lineage: {
              workspaceId: workspaceIdForOwner(turn.owner),
              threadId: turn.threadId,
              turnId: turn.id,
              launchId: 'launch_00000000-0000-7cc7-8867-edb4d3f5bad9',
              packageSnapshotId: `aepsnap_${turn.id}_session_direct_1`,
            },
          }),
        ])
      ).toEqual({ status: 'rejected', reason: 'reconnect-required' });
      // Native mediated routes reject adoption independently; the generic AEP resolver owns Core phase authority.
      markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        cause: 'authority-revoked',
      });
      await expect(resolve).rejects.toThrow(TurnStartValidationError);
      expect(runtimeEnvCredentials).toHaveLength(1);
      expect(listVaultInjectionPlans(coreDb)).toHaveLength(1);
      expect(listVaultUseRecords(coreDb)).toHaveLength(1);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each(['target', 'imported-history'] as const)(
    'enforces %s issuance at the AEP effect boundary',
    async (issuance) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-workspace-binding-'));
      const coreDb = openCoreDb(dataRoot);
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      const now = '2026-07-18T00:00:00.000Z';
      const runtimeEnvCredentials: string[] = [];

      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      recordWorkspaceOwnerMembership({
        coreDb,
        now: new Date(now),
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 24) });
      vaultUnlockState.backend().store({
        material: 'workspace_github_secret',
        metadata: {
          ownerScope: 'workspace',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        },
        referenceId: testEntityId('vault', 'vault_workspace_github'),
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-781d-86a3-4dc252e03399',
        displayName: 'Workspace GitHub token',
        now: () => now,
        ownerScope: 'workspace',
        referenceId: testEntityId('vault', 'vault_workspace_github'),
        secretKind: 'provider-api-key',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const grant = await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['runtime-env'],
        grantId: 'grant_00000000-0000-7e7f-9490-8daf56dd548e',
        lifetime: 'launch',
        now: () => now,
        ownerScope: 'workspace',
        targetAgentId: 'agent_codex_host',
        targetLaunchId: 'launch_01890f3e-0000-7000-8000-000000000061',
        vaultReferenceId: testEntityId('vault', 'vault_workspace_github'),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });

      if (issuance === 'imported-history') {
        vaultFixtureFile(coreDb, grant.workspaceId!)
          .prepare('DELETE FROM vault_grants WHERE grant_id = ?')
          .run(grant.grantId);
        importWorkspaceVaultGrants(coreDb, [grant]);
      }
      const backendResolver = vi.fn(() => vaultUnlockState.backend());

      try {
        const turn = await createTurnFixture('Use the Workspace GitHub account', coreDb);
        prepareCredentialAttemptFixture(
          coreDb,
          turn,
          'launch_01890f3e-0000-7000-8000-000000000061'
        );
        const resolve = async () =>
          await resolveAgentEnvironmentPackage({
            captureCoverage: { scope: 'server', value: 'off' },
            agentSetup: createTestSetup({
              credentialDeclarations: [
                {
                  id: 'github_token',
                  requirementId: 'github-token',
                  targetEnvVarName: 'GITHUB_TOKEN',
                  vaultGrantId: 'grant_00000000-0000-7e7f-9490-8daf56dd548e',
                  visibility: 'runtime-env',
                },
              ],
              requiredCapabilities: [],
            }),
            launchId: 'launch_01890f3e-0000-7000-8000-000000000061',
            backend: { kind: 'openshell' },
            coreDb,
            createdAt: now,
            requestId: 'req_workspace_binding',
            runtimeEnvCredentialSink: (credential) =>
              runtimeEnvCredentials.push(credential.credentialValue),
            turn,
            triggerActor: USER_TRIGGER_ACTOR,
            vaultBackend: backendResolver,
            workspaceCwd: '/workspace/repo',
            workspaceRoots: [],
          });

        if (issuance === 'imported-history') {
          await expect(resolve).rejects.toThrow();
          expect(backendResolver).not.toHaveBeenCalled();
          expect(runtimeEnvCredentials).toEqual([]);
          expect(listVaultInjectionPlans(coreDb)).toEqual([]);
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          expect(listVaultUseRecords(coreDb)).toEqual([]);
          return;
        }
        const resolved = await resolve();
        expect(backendResolver).toHaveBeenCalled();
        expect(resolved.credentials.declarations).toEqual([
          expect.objectContaining({
            requirementId: 'github-token',
            vaultGrantId: 'grant_00000000-0000-7e7f-9490-8daf56dd548e',
          }),
        ]);
        expect(runtimeEnvCredentials).toEqual(['workspace_github_secret']);
        expect(JSON.stringify(resolved)).not.toContain('workspace_github_secret');
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it.each(['scope', 'version', 'health'] as const)(
    'rejects a publicly minted Worker GitHub grant on Vault %s disagreement before Turn injection',
    async (failure) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-aep-public-github-${failure}-`));
      const coreDb = openCoreDb(dataRoot);
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      const runtimeEnvCredentials: string[] = [];
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 27) });
      const app = createApp({ coreDb, dataRoot, store, vaultUnlockState });
      const post = (
        operation: 'vault.secret-create' | 'vault.grant-create',
        body: Record<string, unknown>
      ) =>
        app.request(`/api/app/operations/${operation}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      try {
        const secretResponse = await post('vault.secret-create', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          secretKind: 'github-token',
          material: 'public-worker-canary',
        });
        expect(secretResponse.status).toBe(200);
        const reference = await secretResponse.json();
        const grantResponse = await post('vault.grant-create', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
          injectionPath: 'runtime-env',
        });
        expect(grantResponse.status).toBe(200);
        const grant = await grantResponse.json();
        if (failure === 'scope') {
          const backend = vaultUnlockState.backend();
          const listReferences = backend.listReferences.bind(backend);
          vi.spyOn(backend, 'listReferences').mockImplementation((scope) =>
            listReferences(scope).map((entry) =>
              entry.referenceId === reference.referenceId
                ? { ...entry, workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580' }
                : entry
            )
          );
        } else if (failure === 'version') {
          vaultUnlockState.backend().rotate({
            referenceId: reference.referenceId,
            material: 'unprojected-worker-version',
          });
        } else {
          vaultUnlockState.lock();
        }
        const expectedCode = {
          scope: 'credential_materialization_failed',
          version: 'credential_materialization_failed',
          health: 'vault_locked',
        }[failure];
        const turn = await createTurnFixture(`Reject ${failure} Worker grant`, coreDb);
        prepareCredentialAttemptFixture(
          coreDb,
          turn,
          'launch_00000000-0000-7791-97f9-e9eb064522fc'
        );
        await expect(
          async () =>
            await resolveAgentEnvironmentPackage({
              captureCoverage: { scope: 'server', value: 'off' },
              agentSetup: createTestSetup({
                credentialDeclarations: [
                  {
                    id: 'github_token',
                    requirementId: 'github-token',
                    targetEnvVarName: 'GITHUB_TOKEN',
                    vaultGrantId: grant.grantId,
                    visibility: 'runtime-env',
                  },
                ],
                requiredCapabilities: [],
              }),
              launchId: 'launch_00000000-0000-7791-97f9-e9eb064522fc',
              backend: { kind: 'openshell' },
              coreDb,
              createdAt: '2026-07-18T00:00:00.000Z',
              requestId: `req_public_github_${failure}`,
              runtimeEnvCredentialSink: (credential) =>
                runtimeEnvCredentials.push(credential.credentialValue),
              turn,
              triggerActor: USER_TRIGGER_ACTOR,
              vaultBackend: () => vaultUnlockState.backend(),
              workspaceCwd: '/workspace/repo',
              workspaceRoots: [],
            })
          // Failure Semantics: retain backend disagreement refusal using its stable public code.
        ).rejects.toThrow(expect.objectContaining({ code: expectedCode }));
        expect(runtimeEnvCredentials).toEqual([]);
        expect(listVaultInjectionPlans(coreDb)).toEqual([]);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
        expect(listVaultUseRecords(coreDb)).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('previews nonmember administrator credentials without effects and denies a revoked bearer', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-compatibility-preview-'));
    const coreDb = openCoreDb(dataRoot);
    const now = '2026-07-18T00:00:00.000Z';
    const declaration: AgentEnvironmentCredentialDeclaration = {
      id: 'preview_api_key',
      targetEnvVarName: 'PREVIEW_API_KEY',
      vaultGrantId: 'grant_00000000-0000-790b-98eb-af128df0b61f',
      visibility: 'runtime-env',
    };
    const agentSetup = createTestSetup({
      adapter: 'pi',
      credentialDeclarations: [declaration],
      network: [
        {
          access: 'read-write',
          binaries: ['/usr/local/bin/node'],
          host: 'api.example.invalid',
          id: 'preview-api',
          port: 443,
          protocol: 'rest',
        },
      ],
      logicalModelId: 'preview-model',
      requiredCapabilities: [],
    });
    let sinkCalls = 0;
    let vaultBackendCalls = 0;

    applyMigrations(coreDb);
    const triggerActor = { kind: 'user', id: 'usr_00000000-0000-757a-97ca-a24badb207a8' } as const;
    coreDb.sqlite
      .prepare(`INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status)
      VALUES (?, 'Preview Admin', 'preview-admin@example.test', false, ?, ?, 'human', 'active')`)
      .run(triggerActor.id, Date.parse(now), Date.parse(now));
    createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2099-01-01T00:00:00.000Z',
      ownerUserId: triggerActor.id,
      scope: 'server-admin',
      tokenId: 'token_admin_preview',
      workspaceIds: [],
    });
    const turn = await createTurnFixture(
      'Preview compatibility without effects',
      coreDb,
      triggerActor,
      'token_admin_preview'
    );
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      now: new Date(now),
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-73c9-a5a9-f1550bf98d52',
      displayName: 'Preview API key',
      now: () => now,
      ownerScope: 'server',
      referenceId: testEntityId('vault', 'vault_preview_api_key'),
      secretKind: 'provider-api-key',
    });
    await createVaultGrant(coreDb, {
      allowedInjectionPaths: ['runtime-env'],
      grantId: 'grant_00000000-0000-790b-98eb-af128df0b61f',
      lifetime: 'launch',
      now: () => now,
      ownerScope: 'server',
      targetLaunchId: 'launch_00000000-0000-7250-b7fc-372a479a99cc',
      vaultReferenceId: testEntityId('vault', 'vault_preview_api_key'),
    });

    try {
      const compatibilityKey = await resolveSessionCompatibilityKey({
        launchId: 'launch_00000000-0000-7250-b7fc-372a479a99cc',
        agentSetup,
        backend: { kind: 'openshell' },
        coreDb,
        createdAt: now,
        requestId: 'req_preview_1',
        runtimeEnvCredentialSink: () => {
          sinkCalls += 1;
        },
        turn,
        triggerActor,
        vaultBackend: () => {
          vaultBackendCalls += 1;
          throw new Error('Compatibility preview must not resolve the Vault backend.');
        },
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      } as Parameters<typeof resolveSessionCompatibilityKey>[0]);
      const metadataPackage = await resolveAgentEnvironmentPackageMetadataAsync({
        launchId: 'launch_00000000-0000-7250-b7fc-372a479a99cc',
        agentSetup,
        backend: { kind: 'openshell' },
        coreDb,
        createdAt: now,
        requestId: 'req_preview_1',
        turn,
        triggerActor,
        workspaceCwd: '/workspace/repo',
        workspaceRoots: [],
      });

      expect(compatibilityKey).toMatch(/^sha256:/);
      expect(
        (
          metadataPackage.extensions.openkit as {
            sessionWorkspace: SessionWorkspaceMaterializationPlan;
          }
        ).sessionWorkspace.compatibilityKey.digest
      ).toBe(compatibilityKey);
      expect(sinkCalls).toBe(0);
      expect(vaultBackendCalls).toBe(0);
      expect(listVaultInjectionPlans(coreDb)).toEqual([]);
      expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
      expect(listVaultUseRecords(coreDb)).toEqual([]);
      revokeOpenKitAccessTokenRecord(coreDb, 'token_admin_preview', new Date(now));
      await expect(
        resolveAgentEnvironmentPackageMetadataAsync({
          launchId: 'launch_00000000-0000-7250-b7fc-372a479a99cc',
          agentSetup,
          backend: { kind: 'openshell' },
          coreDb,
          createdAt: now,
          requestId: 'req_preview_1',
          turn,
          triggerActor,
          workspaceCwd: '/workspace/repo',
          workspaceRoots: [],
        })
      ).rejects.toThrow(TurnStartValidationError);
      expect(listVaultInjectionPlans(coreDb)).toEqual([]);
      expect(listVaultUseRecords(coreDb)).toEqual([]);
      const keyForContextDigest = async (character: string) => {
        const environmentPackage = await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          launchId: 'launch_00000000-0000-767d-819d-fd4cbe8a0a2d',
          agentSetup: createTestSetup(),
          backend: { kind: 'openshell' },
          createdAt: now,
          preparedContextPackage: {
            contentDigest: `sha256:${character.repeat(64)}`,
            workspaceRoot: {
              access: 'read-only',
              id: `context_${turn.id}`,
              sourceKind: 'materialized-dir',
              sourcePath: `/private/context-${character}`,
              workerPath: '/openkit/sessions/launch_00000000-0000-767d-819d-fd4cbe8a0a2d/context',
            },
          },
          requestId: 'req_context_digest',
          turn,
          triggerActor: AUTOMATION_TRIGGER_ACTOR,
          workspaceCwd: '/workspace/repo',
          workspaceRoots: [],
        });
        return (
          environmentPackage.extensions.openkit as {
            sessionWorkspace: SessionWorkspaceMaterializationPlan;
          }
        ).sessionWorkspace.compatibilityKey.digest;
      };
      expect(await keyForContextDigest('a')).toBe(await keyForContextDigest('b'));
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('denies stale AEP authority before Vault resolution or injection side effects', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-vault-authority-'));
    const coreDb = openCoreDb(dataRoot);
    const now = '2026-07-18T00:00:00.000Z';
    let backendCalls = 0;
    const runtimeEnvCredentials: string[] = [];

    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      now: new Date(now),
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-77f5-b221-5a369e1e1273',
      displayName: 'Stale authority credential',
      now: () => now,
      ownerScope: 'server',
      referenceId: testEntityId('vault', 'vault_stale_authority'),
      secretKind: 'provider-api-key',
    });
    await createVaultGrant(coreDb, {
      allowedInjectionPaths: ['runtime-env'],
      grantId: 'grant_00000000-0000-7e74-bd0a-0c158798ac75',
      lifetime: 'launch',
      now: () => now,
      ownerScope: 'server',
      targetLaunchId: 'launch_00000000-0000-71da-ba96-faf8de3b9ca6',
      vaultReferenceId: testEntityId('vault', 'vault_stale_authority'),
    });
    coreDb.sqlite
      .prepare("UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ?")
      .run(Date.parse(now), 'usr_00000000-0000-7000-8000-000000000001');

    try {
      let error: unknown;
      try {
        await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup: createTestSetup({
            credentialDeclarations: [
              {
                id: 'stale_authority',
                targetEnvVarName: 'STALE_AUTHORITY_SECRET',
                vaultGrantId: 'grant_00000000-0000-7e74-bd0a-0c158798ac75',
                visibility: 'runtime-env',
              },
            ],
            network: [
              {
                access: 'read-write',
                binaries: ['/usr/local/bin/codex'],
                host: 'api.example.test',
                id: 'stale-authority-api',
                port: 443,
                protocol: 'rest',
              },
            ],
            requiredCapabilities: [],
          }),
          launchId: 'launch_00000000-0000-71da-ba96-faf8de3b9ca6',
          backend: {
            kind: 'openshell',
          },
          coreDb,
          createdAt: now,
          requestId: 'req_stale_authority',
          runtimeEnvCredentialSink: (credential) =>
            runtimeEnvCredentials.push(credential.credentialValue),
          turn: await createTurnFixture('Reject stale Vault authority'),
          triggerActor: USER_TRIGGER_ACTOR,
          vaultBackend: () => {
            backendCalls += 1;
            throw new Error('Vault backend must not be resolved after authority loss.');
          },
          workspaceCwd: '/workspace/repo',
          workspaceRoots: [],
        });
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(TurnStartValidationError);
      expect(error).toMatchObject({ code: 'workspace_access_denied', status: 403 });
      expect(backendCalls).toBe(0);
      expect(runtimeEnvCredentials).toEqual([]);
      expect(listVaultInjectionPlans(coreDb)).toEqual([]);
      expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
      expect(listVaultUseRecords(coreDb)).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each([
    {
      grantTarget: {},
      name: 'user',
      referenceScope: {
        ownerScope: 'user' as const,
        userId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c',
      },
      triggerActor: AUTOMATION_TRIGGER_ACTOR,
    },
    {
      grantTarget: {},
      name: 'workspace',
      referenceScope: {
        ownerScope: 'workspace' as const,
        workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580',
      },
      triggerActor: USER_TRIGGER_ACTOR,
    },
    {
      grantTarget: { targetAgentId: 'agent_other' },
      name: 'agent',
      referenceScope: { ownerScope: 'server' as const },
      triggerActor: USER_TRIGGER_ACTOR,
    },
    {
      grantTarget: { targetCapabilityId: 'mcp.github.call_tool' },
      name: 'capability',
      referenceScope: { ownerScope: 'server' as const },
      triggerActor: USER_TRIGGER_ACTOR,
    },
  ])(
    'admits the complete declaration list before releasing a valid first credential: $name',
    async ({ grantTarget, name, referenceScope, triggerActor }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-aep-scope-${name}-`));
      const coreDb = openCoreDb(dataRoot);
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      const now = '2026-07-18T00:00:00.000Z';
      const declarationId = `scope_${name}`;
      const referenceId = testEntityId('vault', `vault_${declarationId}`);
      const grantId = testEntityId('grant', `grant_${declarationId}`);
      const runtimeEnvCredentials: string[] = [];
      const receiptSink = vi.fn();
      const firstReferenceId = testEntityId('vault', `valid_first_${name}`);
      const firstGrantId = testEntityId('grant', `valid_first_${name}`);

      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: USER_TRIGGER_ACTOR.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      if (referenceScope.ownerScope === 'workspace') {
        const foreignWorkspaceDb = openWorkspaceDb(dataRoot, referenceScope.workspaceId);
        try {
          applyScopedMigrations(foreignWorkspaceDb);
        } finally {
          foreignWorkspaceDb.sqlite.close();
        }
      }
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 23) });
      vaultUnlockState.backend().store({
        material: `secret_${name}`,
        metadata: referenceScope,
        referenceId,
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://server/vault/${referenceId}`,
        displayName: `${name} scope credential`,
        now: () => now,
        ...referenceScope,
        referenceId,
        secretKind: 'provider-api-key',
      });
      await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['runtime-env'],
        grantId,
        lifetime: 'launch',
        now: () => now,
        ...referenceScope,
        ...grantTarget,
        targetLaunchId: 'launch_00000000-0000-7e83-a452-cc477903d837',
        vaultReferenceId: referenceId,
      });

      vaultUnlockState.backend().store({
        material: 'valid-first-credential-canary',
        metadata: { ownerScope: 'server' },
        referenceId: firstReferenceId,
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://server/vault/${firstReferenceId}`,
        displayName: 'Valid first credential',
        now: () => now,
        ownerScope: 'server',
        referenceId: firstReferenceId,
        secretKind: 'provider-api-key',
      });
      await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['runtime-env'],
        grantId: firstGrantId,
        lifetime: 'launch',
        now: () => now,
        ownerScope: 'server',
        targetLaunchId: 'launch_00000000-0000-7e83-a452-cc477903d837',
        vaultReferenceId: firstReferenceId,
      });
      const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');

      try {
        const turn = await createTurnFixture(`Reject ${name} scope`, coreDb, triggerActor);
        prepareCredentialAttemptFixture(
          coreDb,
          turn,
          'launch_00000000-0000-7e83-a452-cc477903d837'
        );
        await expect(
          async () =>
            await resolveAgentEnvironmentPackage({
              captureCoverage: { scope: 'server', value: 'off' },
              agentSetup: createTestSetup({
                credentialDeclarations: [
                  {
                    id: 'valid_first',
                    targetEnvVarName: 'VALID_FIRST_SECRET',
                    vaultGrantId: firstGrantId,
                    visibility: 'runtime-env',
                  },
                  {
                    id: declarationId,
                    ...(name === 'user' || name === 'workspace'
                      ? { requirementId: `requirement_${name}` }
                      : {}),
                    targetEnvVarName: 'SCOPE_SECRET',
                    vaultGrantId: grantId,
                    visibility: 'runtime-env',
                  },
                ],
                network: [
                  {
                    access: 'read-write',
                    binaries: ['/usr/local/bin/codex'],
                    host: 'api.example.test',
                    id: 'scope-api',
                    port: 443,
                    protocol: 'rest',
                  },
                ],
                requiredCapabilities: [],
              }),
              launchId: 'launch_00000000-0000-7e83-a452-cc477903d837',
              backend: {
                kind: 'openshell',
              },
              coreDb,
              createdAt: now,
              credentialReceiptSink: receiptSink,
              requestId: `req_scope_${name}`,
              runtimeEnvCredentialSink: (credential) =>
                runtimeEnvCredentials.push(credential.credentialValue),
              turn,
              triggerActor,
              vaultBackend: () => vaultUnlockState.backend(),
              workspaceCwd: '/workspace/repo',
              workspaceRoots: [],
            })
          // Failure Semantics replaces identifier-bearing scope text; complete-list refusal remains.
        ).rejects.toThrow(expect.objectContaining({ code: 'credential_declaration_invalid' }));
        // Worker Credential Declarations / Shared Resolution Rules: all entries precede release.
        expect(resolve).not.toHaveBeenCalled();
        expect(receiptSink).not.toHaveBeenCalled();
        expect(runtimeEnvCredentials).toEqual([]);
        expect(listVaultInjectionPlans(coreDb)).toEqual([]);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
        expect(listVaultUseRecords(coreDb)).toEqual([]);
      } finally {
        resolve.mockRestore();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('writes no receipt when a credential sink fails after Vault resolution', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-aep-direct-sink-'));
    const coreDb = openCoreDb(dataRoot);
    const vaultUnlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(dataRoot, 'server', 'vault'),
    });
    const now = '2026-07-18T00:00:00.000Z';

    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      now: new Date(now),
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 22) });
    vaultUnlockState.backend().store({
      material: 'missing_sink_secret',
      metadata: { ownerScope: 'server' },
      referenceId: testEntityId('vault', 'vault_missing_sink'),
    });
    await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-79a8-9c3f-b3f3bb9abdb5',
      displayName: 'Missing sink credential',
      now: () => now,
      ownerScope: 'server',
      referenceId: testEntityId('vault', 'vault_missing_sink'),
      secretKind: 'provider-api-key',
    });
    await createVaultGrant(coreDb, {
      allowedInjectionPaths: ['runtime-env'],
      grantId: 'grant_00000000-0000-7e74-bdd2-996eccd67587',
      lifetime: 'launch',
      now: () => now,
      ownerScope: 'server',
      targetLaunchId: 'launch_00000000-0000-7e7e-8a6b-7f6a3c1b3672',
      vaultReferenceId: testEntityId('vault', 'vault_missing_sink'),
    });

    try {
      const turn = await createTurnFixture('Reject missing sink', coreDb, AUTOMATION_TRIGGER_ACTOR);
      prepareCredentialAttemptFixture(coreDb, turn, 'launch_00000000-0000-7e7e-8a6b-7f6a3c1b3672');
      await expect(
        async () =>
          await resolveAgentEnvironmentPackage({
            captureCoverage: { scope: 'server', value: 'off' },
            agentSetup: createTestSetup({
              adapter: 'pi',
              credentialDeclarations: [
                {
                  id: 'missing_sink',
                  targetEnvVarName: 'ANTHROPIC_API_KEY',
                  vaultGrantId: 'grant_00000000-0000-7e74-bdd2-996eccd67587',
                  visibility: 'runtime-env',
                },
              ],
              network: [
                {
                  access: 'read-write',
                  binaries: ['/usr/local/bin/node'],
                  host: 'api.anthropic.com',
                  id: 'anthropic-api',
                  port: 443,
                  protocol: 'rest',
                },
              ],
              logicalModelId: 'claude',
              requiredCapabilities: [],
            }),
            launchId: 'launch_00000000-0000-7e7e-8a6b-7f6a3c1b3672',
            backend: {
              kind: 'openshell',
            },
            coreDb,
            createdAt: now,
            requestId: 'req_missing_sink',
            runtimeEnvCredentialSink: () => {
              throw new Error('credential sink failed');
            },
            turn,
            triggerActor: AUTOMATION_TRIGGER_ACTOR,
            vaultBackend: () => vaultUnlockState.backend(),
            workspaceCwd: '/workspace/repo',
            workspaceRoots: [],
          })
        // Failure Semantics replaces private sink exception text with the stable failure category.
      ).rejects.toThrow(expect.objectContaining({ code: 'credential_materialization_failed' }));
      expect(listVaultInjectionPlans(coreDb)).toHaveLength(1);
      expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
      expect(listVaultUseRecords(coreDb)).toHaveLength(1);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rejects retired backend-local inference inputs', async () => {
    const turn = await createTurnFixture('Reject backend-local inference');
    const common = {
      captureCoverage: { scope: 'server', value: 'off' } as const,
      launchId: 'launch_00000000-0000-77fd-9abd-2be1e88aca0a',
      createdAt: '2026-07-18T00:00:00.000Z',
      requestId: 'req_backend_local_1',
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceCwd: '/workspace/repo',
      workspaceRoots: [],
    };

    await expect(
      async () =>
        await resolveAgentEnvironmentPackage({
          ...common,
          agentSetup: createTestSetup({ requiredCapabilities: ['backend-local-inference'] }),
          backend: {
            inferenceBaseUrl: 'https://inference.local/v1',
            kind: 'openshell',
            workerControlBaseUrl: 'https://nanocore.local/api/worker-control',
          } as never,
        })
    ).rejects.toThrow();
  });

  it('preserves the manifest network grant exact binary scope', async () => {
    const turn = await createTurnFixture('Use a declared public endpoint');
    const setup = createTestSetup({
      network: [
        {
          host: 'docs.example.com',
          id: 'public-docs',
          port: 443,
          purpose: 'Read public documentation',
          binaries: ['/usr/local/bin/codex'],
        },
      ],
      requiredCapabilities: ['backend-local-inference'],
    });
    const resolved = await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      launchId: 'launch_00000000-0000-7f6f-826c-6958e5c73c81',
      agentSetup: setup,
      backend: {
        kind: 'openshell',
      },
      createdAt: '2026-07-18T00:00:00.000Z',
      requestId: 'req_network_defaults_1',
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceCwd: '/workspace/repo',
      workspaceRoots: [],
    });

    expect(resolved.policy.network?.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          binaries: ['/usr/local/bin/codex'],
          id: 'public-docs',
        }),
      ])
    );
  });
});

describe('public network AEP admission', () => {
  const network = [
    {
      id: 'public-search',
      host: 'search.example.com',
      port: 443,
      protocol: 'rest' as const,
      purpose: 'Public search',
      scope: 'session' as const,
      binaries: ['/usr/local/bin/node'],
      rules: [{ method: 'POST' as const, path: '/mcp' }],
      publicAccess: { kind: 'credential-free-non-llm' as const },
    },
  ];

  it('classifies canonical shared MCP destinations before admitting public network access', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-shared-mcp-public-'));
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const turn = await createTurnFixture('Shared managed destination', coreDb);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: USER_TRIGGER_ACTOR.id,
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const agentSetup = createTestSetup({ network, mcpIds: ['shared'] });
      const current = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        openKitConfig: { mode: 'local' },
        agentManifests: [agentSetup.manifest],
        gatewayConfig: createTestGatewayConfig({
          logicalModelId: 'reasoning',
          privateRoute: { providerProfileId: 'agent-openrouter', providerModel: 'openai/gpt-5.1' },
        }),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            vendor: 'openrouter',
            kind: 'llm-gateway',
            displayName: 'Gateway',
            baseUrl: 'https://provider.example.com/v1',
            models: ['openai/gpt-5.1'],
          },
        ]),
      });
      const created = createMcpConfig({
        dataRoot,
        owner: { kind: 'server' },
        id: 'shared',
        displayName: 'Shared',
        selectCurrent: true,
        declaration: { kind: 'http', endpoint: 'https://shared.example.com/mcp' },
        allowedTools: ['echo'],
        expectedRevision: 0,
        createdAt: new Date().toISOString(),
      });
      const sharedBinding = updateMcpBinding({
        dataRoot,
        owner: { kind: 'server' },
        entryId: 'shared',
        expectedRevision: created.catalog.revision,
        binding: { ...created.catalog.mcp.bindings[0]!, enabled: true },
      });
      const input = {
        coreDb,
        agentSetup,
        launchId: testEntityId('launch', 'session_shared_public'),
        backend: { kind: 'openshell' as const },
        captureCoverage: { scope: 'server' as const, value: 'off' as const },
        turn,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
        readRuntimeConfig: () => current,
      };
      expect((await resolveAgentEnvironmentPackageMetadataAsync(input)).supply.mcpServers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'shared',
            bindingRevision: sharedBinding.mcp.bindings[0]!.revision,
            bindingScope: 'server',
          }),
        ])
      );
      const overlap = createTestSetup({
        network: [{ ...network[0]!, host: 'shared.example.com' }],
        mcpIds: ['shared'],
      });
      current.agentManifests = [overlap.manifest];
      await expect(
        resolveAgentEnvironmentPackageMetadataAsync({ ...input, agentSetup: overlap })
      ).rejects.toThrow(/managed/i);
      current.agentManifests = [agentSetup.manifest];
      setSharedMcpDisabled({
        dataRoot,
        workspaceId: workspaceIdForOwner(turn.owner),
        mcpId: 'shared',
        disabled: true,
        expectedRevision: 0,
      });
      await expect(resolveAgentEnvironmentPackageMetadataAsync(input)).rejects.toThrow(
        /managed destination metadata/i
      );
      setSharedMcpDisabled({
        dataRoot,
        workspaceId: workspaceIdForOwner(turn.owner),
        mcpId: 'shared',
        disabled: false,
        expectedRevision: 1,
      });
      createMcpConfig({
        dataRoot,
        owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
        id: 'shared',
        displayName: 'Local collision',
        declaration: { kind: 'http', endpoint: 'https://local.example.com/mcp' },
        allowedTools: ['echo'],
        expectedRevision: 2,
        createdAt: new Date().toISOString(),
      });
      await expect(resolveAgentEnvironmentPackageMetadataAsync(input)).rejects.toThrow(
        /managed destination metadata/i
      );
      expect(loadResourceCatalog(dataRoot, { kind: 'server' }).revision).toBe(2);
    } finally {
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('admits public grants through the configured runtime and observes active configuration reload', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-public-boot-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const turn = await createTurnFixture('Public boot admission', coreDb);
    const agentSetup = createTestSetup({ network });
    const gatewayConfig = createTestGatewayConfig({
      logicalModelId: 'reasoning',
      privateRoute: { providerProfileId: 'agent-openrouter', providerModel: 'openai/gpt-5.1' },
    });
    const provider = {
      id: 'agent-openrouter',
      vendor: 'openrouter',
      kind: 'llm-gateway' as const,
      displayName: 'Gateway',
      baseUrl: 'https://provider.example.com/v1',
      models: ['openai/gpt-5.1'],
    };
    const manager = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        openKitConfig: { mode: 'local' },
        agentManifests: [agentSetup.manifest],
        gatewayConfig,
        providerRegistry: new ProviderRegistry([provider]),
      }),
    });
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      env: {},
      readRuntimeConfig: () => manager.current(),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
    });
    const preview = runtime.turnExecutor as unknown as {
      previewAgentEnvironmentPackage: (
        id: string,
        input: PrepareLaunchForTurnInput
      ) => Promise<Awaited<ReturnType<typeof resolveAgentEnvironmentPackageMetadataAsync>>>;
    };
    const input: PrepareLaunchForTurnInput = {
      agentSetup,
      freshLaunchId: 'launch_00000000-0000-76ac-93aa-e38a291394eb',
      requestId: null,
      turn,
      turnInput: 'Public boot admission',
      workspaceCwd: null,
      workspaceRoots: [],
    };
    try {
      const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
      createApp({
        coreDb,
        nanoHostStorage,
        dataRoot,
        store,
        mode: 'local',
        runtimeConfigManager: manager,
        workerLifecycleRuntime: runtime,
        turnExecutor: runtime.turnExecutor,
      });
      const admitted = await preview.previewAgentEnvironmentPackage(input.freshLaunchId, input);
      expect(admitted.policy.network?.rules).toContainEqual({ ...network[0], action: 'allow' });
      mkdirSync(join(dataRoot, 'config', 'agents'), { recursive: true });
      mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
      writeFileSync(
        join(dataRoot, 'config', 'agents', 'public.agent.jsonc'),
        JSON.stringify({
          ...agentSetup.manifest,
          sandbox: { ...agentSetup.manifest.sandbox, network: [] },
        })
      );
      writeFileSync(
        join(dataRoot, 'config', 'providers', 'agent-openrouter.provider.jsonc'),
        JSON.stringify({ ...provider, schemaVersion: 1 })
      );
      writeFileSync(join(dataRoot, 'config', 'gateway.jsonc'), JSON.stringify(gatewayConfig));
      const version = manager.current().version;
      expect((await manager.reload({ dryRun: false, mode: 'safe' })).status).toBe('applied');
      expect(manager.current().version).toBeGreaterThan(version);
      await expect(
        preview.previewAgentEnvironmentPackage(input.freshLaunchId, input)
      ).rejects.toThrow(/removed or changed/i);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('preserves immutable public evidence and rechecks current grant removal and actor revocation', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-public-grant-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      tokenId: 'token_public',
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const turn = await createTurnFixture(
      'Public endpoint',
      coreDb,
      USER_TRIGGER_ACTOR,
      'token_public'
    );
    const agentSetup = createTestSetup({ network });
    const current: PublicNetworkConfiguration = {
      agentManifests: [agentSetup.manifest],
      gatewayConfig: {
        schemaVersion: 1 as const,
        enabled: true,
        defaultLogicalModelId: 'reasoning',
        requiredFeatures: [],
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction' as const, compactThreshold: 8000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'agent-openrouter',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
      },
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          vendor: 'openrouter',
          kind: 'llm-gateway',
          displayName: 'Gateway',
          baseUrl: 'https://provider.example.com/v1',
          models: ['openai/gpt-5.1'],
        },
      ]),
      openKitConfig: { mode: 'local' as const },
      workspaceConfigs: [],
      workspaceMcpServerCatalogs: [],
    };
    const input = {
      agentSetup,
      launchId: 'launch_00000000-0000-77db-8827-1428c320f258',
      backend: { kind: 'openshell' as const },
      coreDb,
      captureCoverage: { scope: 'server' as const, value: 'off' as const },
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
      readRuntimeConfig: () => current,
    };
    try {
      const preview = await resolveAgentEnvironmentPackageMetadataAsync(input);
      expect(preview.policy.network?.rules).toContainEqual({ ...network[0], action: 'allow' });
      prepareCredentialAttemptFixture(coreDb, turn, 'launch_00000000-0000-77db-8827-1428c320f258');
      const resolved = await resolveAgentEnvironmentPackage(input);
      const canonicalBytes = JSON.stringify(resolved);
      const uppercaseSetup = createTestSetup({
        network: [{ ...network[0]!, host: 'SEARCH.EXAMPLE.COM.' }],
      });
      await expect(
        resolveAgentEnvironmentPackage({ ...input, agentSetup: uppercaseSetup })
      ).resolves.toBeDefined();
      expect(
        (await resolveAgentEnvironmentPackage({ ...input, agentSetup: uppercaseSetup })).policy
          .network?.rules
      ).toContainEqual({ ...network[0], action: 'allow' });

      const staleSetup = createTestSetup({
        network: [
          ...network,
          {
            id: 'stale-broader',
            host: network[0]!.host,
            port: 443,
            protocol: 'rest',
            purpose: 'Stale broad route',
            scope: 'session',
            binaries: ['/usr/local/bin/node'],
            access: 'read-write',
          },
        ],
      });
      await expect(
        async () => await resolveAgentEnvironmentPackage({ ...input, agentSetup: staleSetup })
      ).rejects.toThrow(/overlap/i);

      current.agentManifests = [staleSetup.manifest];
      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /overlap/i
      );
      current.agentManifests = [agentSetup.manifest];

      expect(resolved.policy.network?.rules).toContainEqual({ ...network[0], action: 'allow' });
      const compatibilityKey = await resolveSessionCompatibilityKey(input);
      const { publicAccess: _publicAccess, ...ordinary } = network[0]!;

      expect(
        await resolveSessionCompatibilityKey({
          ...input,
          agentSetup: createTestSetup({ network: [ordinary] }),
        })
      ).not.toBe(compatibilityKey);

      await expect(
        async () => await resolveAgentEnvironmentPackage({ ...input, readRuntimeConfig: undefined })
      ).rejects.toThrow(/metadata is required/i);

      current.agentManifests = [];
      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /current Agent authority/i
      );
      current.agentManifests = [agentSetup.manifest];
      const currentGateway = current.gatewayConfig;
      current.gatewayConfig = { ...currentGateway, logicalModels: [] };
      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /current setup metadata/i
      );
      current.gatewayConfig = currentGateway;
      current.agentManifests = [
        createTestSetup({
          network: [{ ...network[0]!, rules: [{ method: 'POST', path: '/other' }] }],
        }).manifest,
      ];
      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /removed or changed/i
      );
      current.agentManifests = [agentSetup.manifest];
      for (const config of [
        { mode: 'local' as const, server: { publicBaseUrl: 'https://search.example.com' } },
        { mode: 'local' as const, server: { bind: { host: 'search.example.com' } } },
        {
          mode: 'local' as const,
          nanohost: { rendezvousUrl: 'https://search.example.com/control' },
        },
        {
          mode: 'local' as const,
          nanohost: {
            rendezvousUrl: 'https://other.example.com/control',
            bind: { host: 'search.example.com', port: 7443 },
          },
        },
      ]) {
        current.openKitConfig = config as PublicNetworkConfiguration['openKitConfig'];
        await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
          /excluded/i
        );
      }
      current.openKitConfig = { mode: 'local' };

      current.agentManifests = [createTestSetup().manifest];

      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /Public network/i
      );
      await expect(resolveAgentEnvironmentPackageMetadataAsync(input)).rejects.toThrow(
        /Public network/i
      );
      current.agentManifests = [agentSetup.manifest];
      current.providerRegistry = new ProviderRegistry([
        {
          id: 'agent-openrouter',
          vendor: 'openrouter',
          kind: 'llm-gateway',
          displayName: 'Gateway',
          baseUrl: 'https://search.example.com/llm',
          models: ['openai/gpt-5.1'],
        },
      ]);
      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /excluded/i
      );
      current.providerRegistry = new ProviderRegistry([
        {
          id: 'agent-openrouter',
          vendor: 'openrouter',
          kind: 'llm-gateway',
          displayName: 'Gateway',
          baseUrl: 'https://provider.example.com/v1',
          models: ['openai/gpt-5.1'],
        },
      ]);
      expect(await resolveSessionCompatibilityKey(input)).toBe(compatibilityKey);
      revokeOpenKitAccessTokenRecord(coreDb, 'token_public', new Date());

      await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
        /authority/i
      );
      expect(JSON.stringify(resolved)).toBe(canonicalBytes);
    } finally {
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses missing current admission metadata without falling back to ordinary grants', async () => {
    const input = {
      captureCoverage: { scope: 'server' as const, value: 'off' as const },
      agentSetup: createTestSetup({ network }),
      launchId: 'launch_00000000-0000-7ccf-863b-bd6e69a9430a',
      backend: { kind: 'openshell' as const },
      turn: await createTurnFixture('No current metadata'),
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
    };
    await expect(async () => await resolveAgentEnvironmentPackage(input)).rejects.toThrow(
      /Public network/i
    );
  });
});

it.each([
  { effort: 'none' as const, levels: ['none', 'high'], expected: ['none', 'high'] },
  { effort: undefined, levels: [], expected: [] },
  { effort: undefined, levels: undefined, expected: undefined },
] as const)(
  'projects only recorded Turn effort and advertised model levels into immutable package bytes: %j',
  async ({ effort, levels, expected }) => {
    const setup = createTestSetup();
    const model = {
      ...setup.logicalModels.allowed[0]!,
      ...(levels !== undefined ? { reasoningEffortLevels: levels } : {}),
    };
    const input = {
      agentSetup: {
        ...setup,
        manifest: {
          ...setup.manifest,
          models: { ...setup.manifest.models, reasoningEffort: 'max' as const },
        },
        logicalModels: { ...setup.logicalModels, allowed: [model] },
      },
      launchId: 'launch_00000000-0000-72de-9f15-4d6e5bc250fb',
      backend: { kind: 'openshell' as const },
      turn: {
        ...(await createTurnFixture('Effort projection')),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      },
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
      captureCoverage: { scope: 'server' as const, value: 'off' as const },
    };
    const resolved = await resolveAgentEnvironmentPackage(input);
    const bytes = JSON.stringify(resolved);
    expect(JSON.parse(bytes).llm).toEqual(resolved.llm);
    if (effort === undefined) expect(resolved.llm).not.toHaveProperty('reasoningEffort');
    else expect(resolved.llm).toHaveProperty('reasoningEffort', effort);
    if (expected === undefined)
      expect(resolved.llm.routes[0]).not.toHaveProperty('reasoningEffortLevels');
    else expect(resolved.llm.routes[0]).toHaveProperty('reasoningEffortLevels', expected);
    expect(await resolveSessionCompatibilityKey(input)).toBe(
      await resolveSessionCompatibilityKey({
        ...input,
        turn: { ...input.turn, reasoningEffort: 'high' },
      })
    );
  }
);

// RET §Native Transcripts And Runtime Logs; RET-2 selects once into immutable AEP evidence.
it('RET-2 binds the default and later policy selection into separate AEPs, keeping capture OFF', async () => {
  let config = createInMemoryRuntimeConfigSnapshot({
    dataRoot: null,
    openKitConfig: OpenKitConfigSchema.parse({ schemaVersion: 1 }),
  });
  const turn = await createTurnFixture('Select native log bound');
  const resolve = async (suffix: string) =>
    await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: createTestSetup(),
      launchId: testEntityId('launch', `ret2-${suffix}`),
      backend: { kind: 'openshell' },
      turn,
      triggerActor: USER_TRIGGER_ACTOR,
      workspaceRoots: [],
      readRuntimeConfig: () => config,
    });
  const first = await resolve('first');
  expect(first.observability.evidence?.nativeLogMaxBytes).toBe(16_777_216);
  const firstBytes = JSON.stringify(first);
  config = createInMemoryRuntimeConfigSnapshot({
    dataRoot: null,
    openKitConfig: OpenKitConfigSchema.parse({
      schemaVersion: 1,
      policy: { workDataCapture: { nativeLogMaxBytes: 97 } },
    }),
  });
  const later = await resolve('later');
  expect(later.observability.evidence?.nativeLogMaxBytes).toBe(97);
  expect(later.observability.captureCoverage).toEqual({ scope: 'server', value: 'off' });
  expect(first.observability.captureCoverage).toEqual({ scope: 'server', value: 'off' });
  expect(JSON.stringify(first)).toBe(firstBytes);
  expect(
    AgentEnvironmentPackageSchema.parse(JSON.parse(firstBytes)).observability.evidence
      ?.nativeLogMaxBytes
  ).toBe(16_777_216);
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
