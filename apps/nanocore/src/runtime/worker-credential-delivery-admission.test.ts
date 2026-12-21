// Contract: docs/core/vault.md and docs/core/runtime-model.md: worker credential delivery
// admits backend credential shapes before resolving material, records runtime-env and
// runtime-file receipts strictly after startup and protection attestation, enforces deciding
// Policy and mid-gate rotation/revocation fences, and refuses partial session admission.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerCredentialReceipt } from '@openkit/config-schema';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { PolicyInterception } from '../policy/interception.js';
import { listExportableWorkspacePermissionDecisions } from '../policy/permission-decisions.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  admitNativeSuccessorTurn,
  launchFinalReviewWorker,
} from '../test-support/final-review-worker.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { withNanoHostObjectExchange } from '../test-support/nanohost-object-adapter.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { closeTestCoreDb, createTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { createWorkerContextExecutorFixture } from '../test-support/worker-context-executor.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant, getVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReference,
} from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import { TurnStartValidationError } from './orchestrator.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';

describe('worker credential delivery admission and receipts', () => {
  it('records Vault injection receipts only when a Turn opens its binding', async () => {
    const timestamp = '2026-07-05T00:00:00.000Z';
    const credentialValue = ['ghp', 'governance', 'token'].join('_');
    const referenceId = 'vault_00000000-0000-7d14-9747-33948cb59d1e';
    const grantId = 'grant_00000000-0000-7d98-b1e4-8d2f442e5137';
    const f = await launchFinalReviewWorker(
      'vault_reuse',
      async (coreDb, _store, _turn, launchId) => {
        const vault = createVaultUnlockState({
          backendKind: 'encrypted-file',
          storeDir: join(coreDb.dataRoot, 'server', 'vault'),
        });
        vault.unlock({ masterKey: Buffer.alloc(32, 8) });
        vault.backend().store({
          material: credentialValue,
          metadata: { ownerScope: 'server' },
          referenceId,
        });
        await createVaultReference(coreDb, {
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${referenceId}`,
          displayName: 'GitHub read token',
          ownerScope: 'server',
          referenceId,
          secretKind: 'github-token',
          now: () => timestamp,
        });
        await createVaultGrant(coreDb, {
          allowedInjectionPaths: ['runtime-file'],
          expiresAt: '2099-07-05T01:00:00.000Z',
          grantId,
          lifetime: 'launch',
          ownerScope: 'server',
          policyDecisionId: 'pd_00000000-0000-74a7-97bd-a31e71c87579',
          targetLaunchId: launchId,
          vaultReferenceId: referenceId,
          now: () => timestamp,
        });
        const agentSetup = createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
          credentialDeclarations: [
            {
              id: 'github_token_file',
              targetPath: '/sandbox/github-token',
              vaultGrantId: grantId,
              visibility: 'runtime-file' as const,
            },
          ],
        });
        await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
        const interception = new PolicyInterception();
        return {
          agentSetup,
          vaultBackend: () => vault.backend(),
          policyInterception: () => interception,
        };
      },
      { realNative: true }
    );
    const imports = () =>
      f.native.effects.filter(
        (effect) => effect.kind === 'reference.import' && effect.input.slot === 'runtime-credential'
      );
    try {
      await f.admitted.complete();
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual([
        expect.objectContaining({ launchId: f.launchId, grantId }),
      ]);
      const deliveredImports = imports();
      expect(deliveredImports).toHaveLength(1);
      const receiptsBeforeRefusal = listVaultInjectionReceipts(f.coreDb);
      let refused: unknown;
      try {
        await admitNativeSuccessorTurn(f, {
          launchId: f.launchId,
          candidateLaunchId: testEntityId('launch', 'as_vault_reuse_candidate'),
          requestId: '00000000-0000-4000-8000-000000000272',
          text: 'Vault reuse 2',
        });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(TurnStartValidationError);
      expect(refused).toMatchObject({
        code: 'credential_declaration_invalid',
        message: 'Credential declaration does not match the current grant.',
      });
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual(receiptsBeforeRefusal);
      expect(imports()).toEqual(deliveredImports);
    } finally {
      const root = f.coreDb.dataRoot;
      await f.dispose();
      await shutdownControlStoreWorkerClient();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(['fixture-runtime-file', 'nanohost-runtime-file', 'nanohost-provider'] as const)(
    'admits backend credential support before resolving material: %s',
    async (mode) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-runtime-file-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      const fileMaterial = randomUUID() + randomUUID();
      const fileTarget = `/sandbox/${randomUUID()}`;
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      const timestamp =
        mode === 'fixture-runtime-file' ? '2026-07-05T00:00:00.000Z' : new Date().toISOString();

      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 10) });
      vaultUnlockState.backend().store({
        material: fileMaterial,
        metadata: { ownerScope: 'server' },
        referenceId: 'vault_00000000-0000-72d1-b90a-e14fea8ea955',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-72d1-b90a-e14fea8ea955',
        displayName: 'Codex auth JSON',
        ownerScope: 'server',
        referenceId: 'vault_00000000-0000-72d1-b90a-e14fea8ea955',
        secretKind: 'codex-auth-json',
        now: () => timestamp,
      });
      await createVaultGrant(coreDb, {
        allowedInjectionPaths:
          mode === 'nanohost-provider'
            ? ['runtime-env', 'backend-provider']
            : ['runtime-env', 'runtime-file'],
        grantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
        lifetime: 'launch',
        ownerScope: 'server',
        targetLaunchId: testEntityId('launch', 'as_governance_runtime_file_1'),
        vaultReferenceId: 'vault_00000000-0000-72d1-b90a-e14fea8ea955',
        now: () => timestamp,
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Run Codex auth runtime file',
        undefined,
        undefined,
        '00000000-0000-4000-8000-000000000216'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const interception = new PolicyInterception();
      const supply = vi.spyOn(backend, 'deliverCredentialBinding');
      const fixtureExecutor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          backend,
          coreDb,
          policyInterception: () => interception,
          readRuntimeConfig: () => loadRuntimeConfig(dataRoot),
          createLaunchId: () => testEntityId('launch', 'as_governance_runtime_file_1'),
          environmentBackend: { kind: 'openshell' },
          now: () => timestamp,
          vaultBackend: () => vaultUnlockState.backend(),
        },
        true
      );

      const effects: NanoHostSessionEffectRequest[] = [];
      const production =
        mode === 'fixture-runtime-file'
          ? null
          : createConfiguredWorkerLifecycleRuntime({
              releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
              coreDb,
              store,
              env: {},
              fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
              vaultBackend: () => vaultUnlockState.backend(),
              nanoHostSessionDispatch: withNanoHostObjectExchange({
                async effect(connectionOrRequest, carriedRequest) {
                  const request =
                    carriedRequest ?? (connectionOrRequest as NanoHostSessionEffectRequest);
                  effects.push(request);
                  throw new Error('Unsupported credentials must refuse before Native effects.');
                },
                async poll() {
                  return null;
                },
                async result() {},
                async route() {
                  throw new Error('Unexpected semantic route.');
                },
              }),
            });
      const executor = production?.turnExecutor ?? fixtureExecutor;
      if (!(executor instanceof WorkerGovernanceTurnExecutor)) {
        throw new Error('The credential fixture requires the governed Worker executor.');
      }
      const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
      onTestFinished(async () => {
        supply.mockRestore();
        resolve.mockRestore();
        vaultUnlockState.lock();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const agentSetup = createTestAgentSetup({
        imageRef: `sha256:${'a'.repeat(64)}`,
        credentialDeclarations: [
          ...(production
            ? [
                {
                  id: 'valid_first',
                  targetEnvVarName: 'VALID_FIRST_SECRET',
                  vaultGrantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
                  visibility: 'runtime-env' as const,
                },
              ]
            : []),
          ...(mode === 'nanohost-provider'
            ? [
                {
                  id: 'unsupported_provider',
                  provider: {
                    credentialKey: 'PROVIDER_SECRET',
                    instanceId: 'provider_unsupported',
                    profileId: 'generic',
                    type: 'generic',
                  },
                  vaultGrantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
                  visibility: 'sandbox-provider' as const,
                },
              ]
            : [
                {
                  id: 'codex_auth_json',
                  targetPath: fileTarget,
                  vaultGrantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
                  visibility: 'runtime-file' as const,
                },
              ]),
        ],
      });
      await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);

      const run = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_governance_runtime_file_1'),
        timestamp,
        'Run Codex auth runtime file',
        {
          agentSetup,
          requestId: '00000000-0000-4000-8000-000000000216',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );

      if (production) {
        if (mode === 'nanohost-provider') {
          await expect(run).rejects.toBeInstanceOf(TurnStartValidationError);
          await expect(run).rejects.toMatchObject({
            code: 'credential_declaration_invalid',
            message: 'Provider access shape is unavailable.',
            status: 400,
          });
        } else {
          await expect(run).rejects.toBeInstanceOf(DeterministicAgentPreparationError);
        }
        expect(resolve).not.toHaveBeenCalled();
        expect(listVaultInjectionPlans(coreDb)).toEqual([]);
        expect(listVaultUseRecords(coreDb)).toEqual([]);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
        expect(effects).toEqual([]);
        return;
      }
      await run;

      expect(supply.mock.calls.length).toBe(1);
      const delivered = supply.mock.calls[0];
      expect(delivered?.[3] === fileMaterial && delivered?.[4] === 1).toBe(true);
      expect(backend.lastContext?.runtimeFileCredentials?.length).toBe(1);
      expect(
        backend.lastContext?.runtimeFileCredentials?.[0]?.targetPath === fileTarget &&
          !Object.hasOwn(backend.lastContext.runtimeFileCredentials[0], 'credentialValue')
      ).toBe(true);
      expect(listVaultUseRecords(coreDb)).toEqual([
        expect.objectContaining({
          grantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
          outcome: 'succeeded',
          resolvingPath: 'grant',
        }),
      ]);
      expect(listVaultInjectionReceipts(coreDb)).toEqual([
        expect.objectContaining({
          launchId: testEntityId('launch', 'as_governance_runtime_file_1'),
          grantId: 'grant_00000000-0000-79cb-b598-745f38b7a39a',
        }),
      ]);
      expect(JSON.stringify(backend.lastPackage).includes(fileMaterial)).toBe(false);
    }
  );

  it.each([false, true])(
    'records runtime-env receipts only after native startup (launch failure: %s)',
    async (launchFails) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-runtime-env-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      onTestFinished(async () => {
        vaultUnlockState.lock();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      let timestamp = '2026-07-05T00:00:00.000Z';
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 10) });
      vaultUnlockState.backend().store({
        material: 'runtime-env-receipt-canary',
        metadata: { ownerScope: 'server' },
        referenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
      });
      await createVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-718f-ad48-e0181e23673d',
        displayName: 'Codex auth JSON',
        ownerScope: 'server',
        referenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
        secretKind: 'codex-auth-json',
        now: () => timestamp,
      });
      await createVaultGrant(coreDb, {
        allowedInjectionPaths: ['runtime-env'],
        grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
        lifetime: 'launch',
        ownerScope: 'server',
        targetLaunchId: testEntityId('launch', 'as_governance_runtime_env_1'),
        vaultReferenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
        now: () => timestamp,
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Run Codex auth runtime file'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const nativeLaunch = backend.submit.bind(backend);
      vi.spyOn(backend, 'submit').mockImplementation(async (...args) => {
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
        if (launchFails) throw new Error('credential_materialization_failed');
        const credentials = backend.lastContext?.runtimeEnvCredentials ?? [];
        const environment = Object.fromEntries(
          credentials.map((entry) => [entry.targetEnvVarName, entry.credentialValue])
        );
        const observed = execFileSync(
          process.execPath,
          [
            '-e',
            "process.stdout.write(String(process.env.GITHUB_TOKEN === 'runtime-env-receipt-canary'))",
          ],
          { env: environment, encoding: 'utf8' }
        );
        expect(observed).toBe('true');
        timestamp = '2026-07-05T00:00:10.000Z';
        return nativeLaunch(...args);
      });
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          backend,
          coreDb,
          createLaunchId: () => testEntityId('launch', 'as_governance_runtime_env_1'),
          environmentBackend: { kind: 'openshell' },
          now: () => timestamp,
          vaultBackend: () => vaultUnlockState.backend(),
        },
        true
      );

      const run = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_governance_runtime_env_1'),
        timestamp,
        'Run Codex auth runtime file',
        {
          agentSetup: createTestAgentSetup({
            credentialDeclarations: [
              {
                id: 'codex_auth_json',
                targetEnvVarName: 'GITHUB_TOKEN',
                vaultGrantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
                visibility: 'runtime-env',
              },
            ],
          }),
          requestId: '00000000-0000-4000-8000-000000000216',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );

      if (launchFails) {
        await expect(run).rejects.toThrow('credential_materialization_failed');
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
        return;
      }
      await run;

      expect(backend.lastContext?.runtimeEnvCredentials).toEqual([
        {
          grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
          planId: listVaultInjectionReceipts(coreDb)[0]!.planId,
          receiptId: listVaultInjectionReceipts(coreDb)[0]!.receiptId,
          credentialValue: 'runtime-env-receipt-canary',
          materialVersion: 1,
          vaultReferenceId: 'vault_00000000-0000-718f-ad48-e0181e23673d',
          targetEnvVarName: 'GITHUB_TOKEN',
        },
      ]);
      expect(listVaultUseRecords(coreDb)).toEqual([
        expect.objectContaining({
          grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
          outcome: 'succeeded',
          resolvingPath: 'grant',
        }),
      ]);
      expect(listVaultInjectionReceipts(coreDb)).toEqual([
        expect.objectContaining({
          launchId: testEntityId('launch', 'as_governance_runtime_env_1'),
          grantId: 'grant_00000000-0000-72fc-8ecb-f139d907c974',
          injectedAt: '2026-07-05T00:00:10.000Z',
        }),
      ]);
      expect(JSON.stringify(backend.lastPackage)).not.toContain('runtime-env-receipt-canary');
    }
  );

  describe('credential carrier neutral placement acceptance', () => {
    it.each([
      'exact',
      'missing',
      'policy-deny',
      'rotated-before-deliver',
      'revoked-before-receipt',
    ] as const)(
      'accepts a static file only with exact actual-protection evidence (%s)',
      async (fault) => {
        const fixture = await createWorkerContextExecutorFixture(`carrier-neutral-${fault}`, {
          attemptAdmittedAt: '2026-07-15T00:00:01.000Z',
        });
        const timestamp = '2026-07-15T00:00:03.000Z';
        let deliveryGateCalls = 0;
        let deliveryGateSettled = false;
        let resolveCountAtGate: number | undefined;
        const interception = new PolicyInterception({
          id: 'synthetic-delivery-deny',
          version: `sha256:${'1'.repeat(64)}`,
          invoke: async ({ proposal }) => {
            deliveryGateCalls += 1;
            resolveCountAtGate = resolveMaterial.mock.calls.length;
            expect(proposal.operation === 'vault.binding-deliver').toBe(true);
            expect(JSON.stringify(proposal).includes(material)).toBe(false);
            if (fault === 'rotated-before-deliver') {
              const rotated = vault
                .backend()
                .rotate({ referenceId, material: randomUUID() + randomUUID() });
              await advanceActiveVaultReferenceVersion(fixture.coreDb, {
                expectedWriterGeneration: 0,
                referenceId,
                currentVersion: rotated.currentVersion,
                now: () => timestamp,
              });
            }
            deliveryGateSettled = true;
            return { decision: fault === 'policy-deny' ? 'deny' : 'allow' };
          },
        });
        let readConfiguration = () => loadRuntimeConfig(fixture.coreDb.dataRoot);
        const material = randomUUID() + randomUUID();
        const targetPath = `/sandbox/${randomUUID()}`;
        const referenceId = testEntityId('vault', randomUUID());
        const grantId = testEntityId('grant', randomUUID());
        const vault = createVaultUnlockState({
          backendKind: 'encrypted-file',
          storeDir: join(fixture.coreDb.dataRoot, 'vault'),
        });
        vault.unlock({
          masterKey: Buffer.from(
            (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64),
            'hex'
          ),
        });
        vault.backend().store({ referenceId, material, metadata: { ownerScope: 'server' } });
        await createVaultReference(fixture.coreDb, {
          referenceId,
          ownerScope: 'server',
          displayName: 'Synthetic static file',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${referenceId}`,
          now: () => timestamp,
        });
        await createVaultGrant(fixture.coreDb, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'server',
          lifetime: 'launch',
          targetLaunchId: fixture.launchId,
          allowedInjectionPaths: ['runtime-file'],
          now: () => timestamp,
        });
        const resolveMaterial = vi.spyOn(vault.backend(), 'resolve');
        if (fault === 'policy-deny' || fault === 'rotated-before-deliver') {
          const workspaceId = workspaceIdForOwner(fixture.turn.owner);
          const userId = LOCAL_USER_ID;
          const personal = await fixture.store.ensureQuickChatWorkspace(userId);
          const reviewThread = await fixture.store.createThread(
            personal.id,
            'Delivery Policy review',
            allocateEntityId('th'),
            'administration',
            { visibility: 'private', privateOwnerUserId: userId }
          );
          const reviewTurn = await fixture.store.createTurn(
            personal.id,
            reviewThread.id,
            'Deny this delivery before any material resolution.',
            { kind: 'user', id: userId },
            null
          );
          mkdirSync(join(fixture.coreDb.dataRoot, 'config'), { recursive: true });
          const configFile = join(fixture.coreDb.dataRoot, 'config/server.jsonc');
          if (!existsSync(configFile)) {
            writeFileSync(configFile, JSON.stringify({ schemaVersion: 1 }));
          }
          const manager = createRuntimeConfigManager({ dataRoot: fixture.coreDb.dataRoot });
          const files = new RuntimeConfigFileService({
            dataRoot: fixture.coreDb.dataRoot,
            userId,
            workspaceIds: [workspaceId, personal.id],
            runtimeConfigManager: manager,
            readRuntimeConfigStatus: () => manager.status(),
          });
          const handles: ReturnType<typeof createTestWorkspaceDb>[] = [];
          try {
            const configuration = createAdministrationConfiguration({
              actor: { kind: 'local', userId },
              coreDb: fixture.coreDb,
              store: fixture.store,
              files,
              runtimeConfig: () => manager.current(),
              reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
              repositoryWorkspaceDb: (id) => {
                const db = createTestWorkspaceDb(fixture.coreDb.dataRoot, id);
                handles.push(db);
                return db;
              },
              inflightCommands: new WeakMap(),
            });
            const principal = { kind: 'human' as const, id: userId };
            const anchor = {
              owner: { kind: 'workspace' as const, workspaceId },
              kind: 'workspace',
              id: workspaceId,
            };
            const scope = {
              subjects: [principal],
              actions: ['vault.use'],
              resources: [{ kind: 'container' as const, container: anchor }],
            };
            const proposed = await configuration.propose(
              {
                targetFamily: 'policy',
                targetId: 'server',
                expectedRevision: files.readFile('server.jsonc').file.revision!,
                changes: {
                  rationale: 'Deny default delivery before private material resolution.',
                  proposed: {
                    schemaVersion: 1,
                    statements: [
                      {
                        id: 'synthetic-delivery-deny',
                        kind: 'binding',
                        author: principal,
                        authority: { kind: 'human', userId },
                        authoredAt: new Date().toISOString(),
                        state: 'active',
                        scope,
                        lifetime: { anchor },
                        operation: 'vault.binding-deliver',
                        stage: 'decide',
                        mode: 'gate',
                        participant: {
                          kind: 'deterministic',
                          id: 'synthetic-delivery-deny',
                          version: `sha256:${'1'.repeat(64)}`,
                        },
                        inputDisclosure: scope,
                        order: 0,
                        timeoutMs: 5000,
                        failure: 'error',
                        circuit: { failures: 1, recoveryAfterMs: 60000 },
                      },
                    ],
                  },
                },
              },
              { threadId: reviewThread.id, turnId: reviewTurn.id, requestId: randomUUID() }
            );
            const applied = await configuration.apply({
              requestId: randomUUID(),
              candidate: proposed.candidate,
              confirmation: proposed.confirmation,
            });
            expect(
              applied.persisted && applied.reload === 'applied',
              'real default-delivery denial was not activated'
            ).toBe(true);
            readConfiguration = () => manager.current();
          } finally {
            for (const db of handles) closeTestCoreDb(db);
          }
        }
        let delivered = false;
        let deliveredOriginal = false;
        const backend = Object.assign(new FakeWorkerGovernanceBackend(), {
          async deliverCredentialBinding(
            packageSnapshotId: string,
            planId: string,
            receiptId: string,
            credentialValue: string,
            materialVersion: number,
            recheckAuthority: () => Promise<void>
          ) {
            await recheckAuthority();
            expect(listVaultInjectionReceipts(fixture.coreDb).length).toBe(0);
            const supplied = backend.lastContext?.runtimeFileCredentials?.[0];
            expect(
              credentialValue === material,
              'private delivery lost the exact original material'
            ).toBe(true);
            expect(
              materialVersion === supplied?.materialVersion && materialVersion === 1,
              'private delivery lost the exact admitted material generation'
            ).toBe(true);
            expect(
              supplied !== undefined && !Object.hasOwn(supplied, 'credentialValue'),
              'preparation carried material before deciding Policy'
            ).toBe(true);
            expect(
              JSON.stringify(backend.lastContext).includes(material),
              'preparation context contains material'
            ).toBe(false);
            expect(backend.lastPackage?.snapshotId === packageSnapshotId).toBe(true);
            expect(supplied?.planId === planId && supplied?.receiptId === receiptId).toBe(true);
            if (!supplied) throw new Error('Admitted private file supply missing.');
            backend.fileCredentialCheckValues.push(credentialValue);
            deliveredOriginal = credentialValue === material && materialVersion === 1;
            delivered = true;
            return {
              declarationId: supplied.declarationId,
              planId,
              receiptId,
              materialVersion: supplied.materialVersion,
              access: 'read-only' as const,
              realizedProtection: {
                ephemeral: true as const,
                outsideRetainedStorage: true as const,
                excludedFromCapture: true as const,
                excludedFromExport: true as const,
              },
            };
          },
        });
        const submit = backend.submit.bind(backend);
        let crossedSubmission = false;
        let returnedEvidence = false;
        const submission = vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
          crossedSubmission = true;
          expect(delivered, 'submission preceded ordinary Vault delivery').toBe(true);
          expect(
            listVaultInjectionReceipts(fixture.coreDb).length,
            'receipt preceded placement proof'
          ).toBe(0);
          const binding = input.credentialBindings?.[0];
          expect(input.credentialBindings?.length, 'neutral admitted supply missing').toBe(1);
          expect(binding !== undefined).toBe(true);
          if (!binding) throw new Error('Neutral binding was not submitted.');
          expect(
            binding.material.referenceId === referenceId &&
              binding.material.version === 1 &&
              binding.material.format === 'utf8'
          ).toBe(true);
          expect(
            binding.target.kind === 'file' &&
              binding.target.path === targetPath &&
              binding.access === 'read-only'
          ).toBe(true);
          expect(binding.requiredProtection).toEqual({
            ephemeral: true,
            outsideRetainedStorage: true,
            excludedFromCapture: true,
            excludedFromExport: true,
          });
          expect(
            JSON.stringify(input).includes(material),
            'material entered reference-only submission'
          ).toBe(false);
          expect(deliveredOriginal, 'private supply lost the admitted original').toBe(true);
          expect(
            /nanohost|openshell|tmpfs|mountflags|driver_?config|epochroot|epoch_root/i.test(
              JSON.stringify(binding)
            ),
            'neutral credential binding contains native realization details'
          ).toBe(false);
          const realizedProtection: Record<string, unknown> = {
            ephemeral: true,
            outsideRetainedStorage: true,
            excludedFromCapture: true,
            excludedFromExport: true,
          };
          const proof: Record<string, unknown> = {
            declarationId: binding.declarationId,
            planId: binding.planId,
            receiptId: binding.receiptId,
            materialVersion: 1,
            access: 'read-only',
            realizedProtection,
          };
          const evidence = fault === 'missing' ? undefined : [proof];
          const observation = await submit(input);
          returnedEvidence = true;
          return {
            ...observation,
            credentialReceipts: evidence as unknown as WorkerCredentialReceipt[] | undefined,
          };
        });
        const executor = await createAdmittedModeledWorkerExecutor(
          {
            fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
            backend,
            coreDb: fixture.coreDb,
            policyInterception: () => interception,
            readRuntimeConfig: () => readConfiguration(),
            createLaunchId: () => fixture.launchId,
            environmentBackend: { kind: 'openshell' },
            now: () => timestamp,
            vaultBackend: () => vault.backend(),
          },
          fault === 'exact'
        );
        const agentSetup = createTestAgentSetup({
          credentialDeclarations: [
            { id: 'static_file', vaultGrantId: grantId, visibility: 'runtime-file', targetPath },
          ],
        });
        await admitTestNativeEnvironmentForRoot(fixture.coreDb, agentSetup.manifest);
        const nativeClient = getControlStoreWorkerClient();
        const nativeVault = nativeClient.vault.bind(nativeClient);
        let revokedAtReceipt = false;
        const receiptStage =
          fault === 'revoked-before-receipt'
            ? vi.spyOn(nativeClient, 'vault').mockImplementation((async (
                db,
                kind,
                record,
                beforeSubmit
              ) => {
                if (kind === 'receipt-create' && !revokedAtReceipt) {
                  revokedAtReceipt = true;
                  expect(delivered && crossedSubmission && returnedEvidence).toBe(true);
                  expect(listVaultInjectionReceipts(fixture.coreDb)).toEqual([]);
                  await revokeVaultGrant(fixture.coreDb, { grantId });
                }
                return nativeVault(db, kind, record, beforeSubmit);
              }) as typeof nativeClient.vault)
            : undefined;
        onTestFinished(async () => {
          receiptStage?.mockRestore();
          submission.mockRestore();
          resolveMaterial.mockRestore();
          vault.lock();
          await shutdownControlStoreWorkerClient();
          await closeRetrievalServices();
          closeTestCoreDb(fixture.coreDb);
          rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
        });

        let failed = false;
        await executor
          .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
            attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
            launchId: fixture.launchId,
            agentSetup,
            requestId: fixture.requestId,
            sandboxBindingRef: fixture.sandboxBindingRef,
            triggerActor: fixture.turn.triggerActor,
            workspaceRoots: [],
          })
          .catch(() => {
            failed = true;
          });
        if (fault === 'rotated-before-deliver') {
          expect(
            deliveryGateCalls === 1 && deliveryGateSettled,
            'version changed before reaching the actual deciding gate'
          ).toBe(true);
          expect(
            failed && !delivered && !crossedSubmission && !returnedEvidence,
            'rotated initial generation reached placement'
          ).toBe(true);
          expect(resolveCountAtGate).toBe(0);
          expect(
            resolveMaterial,
            'rotated initial generation resolved material'
          ).not.toHaveBeenCalled();
          expect(listVaultInjectionReceipts(fixture.coreDb)).toEqual([]);
          expect(listVaultUseRecords(fixture.coreDb)).toEqual([]);
          const workspaceId = workspaceIdForOwner(fixture.turn.owner);
          const db = createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId);
          try {
            const decision = listExportableWorkspacePermissionDecisions(db, workspaceId).find(
              (row) =>
                row.mediation?.operation === 'vault.binding-deliver' &&
                row.mediation.role === 'final'
            );
            expect(decision).toMatchObject({ result: 'error', reasonCode: 'evaluation_error' });
            expect(decision?.mediation?.kernel).toMatchObject({ effect: 'allow' });
            expect(decision?.mediation?.consumedStatements).toEqual([]);
            expect(
              listWorkspaceAuditEvents(db, workspaceId).some(
                (event) => event.id === decision?.auditEventId
              ),
              'failed-currentness delivery lost linked Audit'
            ).toBe(true);
          } finally {
            closeTestCoreDb(db);
          }
          return;
        }
        if (fault === 'policy-deny') {
          expect(
            deliveryGateCalls === 1 && deliveryGateSettled,
            'default delivery did not settle the actual deciding participant'
          ).toBe(true);
          const workspaceId = workspaceIdForOwner(fixture.turn.owner);
          const db = createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId);
          try {
            const decision = listExportableWorkspacePermissionDecisions(db, workspaceId).find(
              (row) =>
                row.mediation?.operation === 'vault.binding-deliver' &&
                row.mediation.role === 'final'
            );
            expect(
              decision?.result === 'deny' && decision.mediation?.kernel?.effect === 'allow',
              'assessment was not combined with the actual final Kernel'
            ).toBe(true);
            expect(
              listWorkspaceAuditEvents(db, workspaceId).some(
                (event) => event.id === decision?.auditEventId
              ),
              'deciding delivery lost linked Audit'
            ).toBe(true);
          } finally {
            closeTestCoreDb(db);
          }
          expect(failed, 'refused delivery admitted launch').toBe(true);
          expect(resolveCountAtGate, 'material was resolved before deciding Policy').toBe(0);
          expect(resolveMaterial, 'refused delivery resolved material').not.toHaveBeenCalled();
          expect(
            delivered || crossedSubmission || returnedEvidence,
            'refused delivery reached placement'
          ).toBe(false);
          expect(listVaultInjectionReceipts(fixture.coreDb).length).toBe(0);
          expect(
            listVaultUseRecords(fixture.coreDb).length,
            'refused preparation used Vault material'
          ).toBe(0);
          return;
        }
        expect(crossedSubmission, 'test never reached placement protection attestation').toBe(true);
        expect(returnedEvidence, 'fixture failed before the intended protection result').toBe(true);
        const receipts = listVaultInjectionReceipts(fixture.coreDb);
        if (fault === 'revoked-before-receipt') {
          expect(
            revokedAtReceipt,
            'test did not cross the separate native session receipt stage'
          ).toBe(true);
          expect(getVaultGrant(fixture.coreDb, grantId)?.status).toBe('revoked');
          expect(
            listVaultInjectionPlans(fixture.coreDb).every((plan) => plan.status === 'revoked')
          ).toBe(true);
          expect(resolveMaterial).toHaveBeenCalledTimes(1);
          expect(backend.calls.filter((call) => call === 'submit')).toHaveLength(1);
        }
        expect(failed, 'placement protection did not control Core acceptance').toBe(
          fault !== 'exact'
        );
        expect(receipts.length).toBe(fault === 'exact' ? 1 : 0);
        if (fault === 'exact') {
          const proof: unknown = JSON.parse(receipts[0]!.backendSummary);
          expect(
            typeof proof === 'object' && proof !== null && 'realizedProtection' in proof,
            'durable receipt lost actual protection'
          ).toBe(true);
        }
        const retained = [
          backend.lastPackage?.credentials,
          listVaultInjectionPlans(fixture.coreDb),
          receipts,
          listVaultUseRecords(fixture.coreDb),
        ];
        expect(
          JSON.stringify(retained).includes(material),
          'material entered retained credential evidence'
        ).toBe(false);
        expect(
          /nanohost|openshell|tmpfs|mountflags|driver_?config|epochroot|epoch_root/i.test(
            JSON.stringify(retained)
          ),
          'retained credential contract depends on a native realization'
        ).toBe(false);
      }
    );
  });

  it.each(['unchanged', 'other-grant-revoked'] as const)(
    'retains complete session declaration admission after submit (%s)',
    async (change) => {
      const timestamp = '2026-07-15T00:00:03.000Z';
      const fixture = await createWorkerContextExecutorFixture(
        'carrier-session-complete-declarations',
        { attemptAdmittedAt: timestamp }
      );
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(fixture.coreDb.dataRoot, 'vault'),
      });
      vault.unlock({
        masterKey: Buffer.from(
          (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64),
          'hex'
        ),
      });
      const credentials = [0, 1].map((index) => ({
        declarationId: `static_${index}`,
        grantId: testEntityId('grant', randomUUID()),
        referenceId: testEntityId('vault', randomUUID()),
        material: randomUUID() + randomUUID(),
        targetPath: `/sandbox/synthetic-session-${index}`,
      }));
      const interception = new PolicyInterception();
      let submitted = false;
      let attemptedReceiptGrant: string | undefined;
      const nativeClient = getControlStoreWorkerClient();
      const nativeVault = nativeClient.vault.bind(nativeClient);
      const resolveMaterial = vi.spyOn(vault.backend(), 'resolve');
      const backend = Object.assign(new FakeWorkerGovernanceBackend(), {
        async deliverCredentialBinding(
          packageSnapshotId: string,
          planId: string,
          receiptId: string,
          credentialValue: string,
          materialVersion: number,
          recheckAuthority: () => Promise<void>
        ) {
          await recheckAuthority();
          const prepared = backend.lastContext?.runtimeFileCredentials?.find(
            (row) => row.receiptId === receiptId
          );
          const credential = credentials.find((row) => row.grantId === prepared?.grantId);
          expect(backend.lastPackage?.snapshotId).toBe(packageSnapshotId);
          expect(prepared?.planId).toBe(planId);
          expect(credential).toBeDefined();
          expect(credentialValue).toBe(credential!.material);
          expect(materialVersion).toBe(1);
          expect(listVaultInjectionReceipts(fixture.coreDb)).toEqual([]);
          backend.fileCredentialCheckValues.push(credentialValue);
          return {
            declarationId: credential!.declarationId,
            planId,
            receiptId,
            materialVersion,
            access: 'read-only' as const,
            realizedProtection: {
              ephemeral: true as const,
              outsideRetainedStorage: true as const,
              excludedFromCapture: true as const,
              excludedFromExport: true as const,
            },
          };
        },
      });
      const submit = backend.submit.bind(backend);
      const submission = vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
        expect(input.credentialBindings).toHaveLength(2);
        expect(backend.fileCredentialCheckValues).toHaveLength(2);
        const observation = await submit(input);
        submitted = true;
        return {
          ...observation,
          credentialReceipts: input.credentialBindings!.map((binding) => ({
            declarationId: binding.declarationId,
            planId: binding.planId,
            receiptId: binding.receiptId,
            materialVersion: binding.material.version,
            access: 'read-only' as const,
            realizedProtection: binding.requiredProtection,
          })),
        };
      });
      const receiptStage = vi.spyOn(nativeClient, 'vault').mockImplementation((async (
        db,
        kind,
        record,
        beforeSubmit
      ) => {
        if (kind === 'receipt-create' && attemptedReceiptGrant === undefined) {
          expect(submitted, 'fault occurred before the completed session-open effect').toBe(true);
          attemptedReceiptGrant = (record as { grantId: string }).grantId;
          expect(attemptedReceiptGrant).toBe(credentials[0]!.grantId);
          if (change === 'other-grant-revoked') {
            await revokeVaultGrant(fixture.coreDb, { grantId: credentials[1]!.grantId });
          }
        }
        return nativeVault(db, kind, record, beforeSubmit);
      }) as typeof nativeClient.vault);
      onTestFinished(async () => {
        receiptStage.mockRestore();
        submission.mockRestore();
        resolveMaterial.mockRestore();
        vault.lock();
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
      });

      for (const credential of credentials) {
        vault.backend().store({
          referenceId: credential.referenceId,
          material: credential.material,
          metadata: { ownerScope: 'server' },
        });
        await createVaultReference(fixture.coreDb, {
          referenceId: credential.referenceId,
          ownerScope: 'server',
          displayName: 'Synthetic multi-declaration file',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${credential.referenceId}`,
          now: () => timestamp,
        });
        await createVaultGrant(fixture.coreDb, {
          grantId: credential.grantId,
          vaultReferenceId: credential.referenceId,
          ownerScope: 'server',
          lifetime: 'launch',
          targetLaunchId: fixture.launchId,
          allowedInjectionPaths: ['runtime-file'],
          now: () => timestamp,
        });
      }
      const agentSetup = createTestAgentSetup({
        credentialDeclarations: credentials.map((credential) => ({
          id: credential.declarationId,
          vaultGrantId: credential.grantId,
          visibility: 'runtime-file',
          targetPath: credential.targetPath,
        })),
      });
      await admitTestNativeEnvironmentForRoot(fixture.coreDb, agentSetup.manifest);
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          backend,
          coreDb: fixture.coreDb,
          policyInterception: () => interception,
          readRuntimeConfig: () => loadRuntimeConfig(fixture.coreDb.dataRoot),
          fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
          createLaunchId: () => fixture.launchId,
          environmentBackend: { kind: 'openshell' },
          now: () => timestamp,
          vaultBackend: () => vault.backend(),
        },
        true
      );
      let refused = false;
      let launchFailure: unknown;
      await executor
        .startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup,
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        })
        .catch((error: unknown) => {
          launchFailure = error;
          refused = true;
        });
      if (attemptedReceiptGrant === undefined) {
        throw new Error('Session declaration fixture refused before the separate receipt stage.', {
          cause: launchFailure,
        });
      }
      expect(attemptedReceiptGrant).toBe(credentials[0]!.grantId);
      expect(refused).toBe(change === 'other-grant-revoked');
      expect(getVaultGrant(fixture.coreDb, credentials[0]!.grantId)?.status).toBe('active');
      expect(getVaultGrant(fixture.coreDb, credentials[1]!.grantId)?.status).toBe(
        change === 'other-grant-revoked' ? 'revoked' : 'active'
      );
      expect(listVaultInjectionReceipts(fixture.coreDb)).toHaveLength(
        change === 'other-grant-revoked' ? 0 : 2
      );
      expect(resolveMaterial).toHaveBeenCalledTimes(2);
      expect(backend.calls.filter((call) => call === 'submit')).toHaveLength(1);
      expect(
        credentials.some((credential) =>
          JSON.stringify([
            backend.lastPackage,
            listVaultInjectionPlans(fixture.coreDb),
            listVaultUseRecords(fixture.coreDb),
          ]).includes(credential.material)
        )
      ).toBe(false);
    }
  );
});
