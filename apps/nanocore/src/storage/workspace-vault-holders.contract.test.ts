import { existsSync, renameSync } from 'node:fs';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import { recordUnavailableWorkerFiles } from '../files/workspace-snapshot-chain.js';
import { PolicyInterception } from '../policy/interception.js';
import { fixtureMaterial, installWorkspaceMoveCopy } from '../test-support/vault-values.js';
import { listOpenConnectionProgramHoldersOffMain } from '../vault/connection-secrets.js';
import { buildWithdrawalPreview, findCredentialHolders } from '../vault/credential-holders.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import {
  createVaultReferenceOffMain,
  createVaultUseRecordOffMain,
  listVaultUseRecordsOffMain,
  markReferenceStopRequestedOffMain,
  markUseIdsStopRequestedOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import { createStagingReadTx } from './migrate.js';
import { createStorageFixture, initializeFixturePolicy } from './test-support/storage-fixture.js';

/** Publishes the current layout marker on a fixture root that already holds a Core database. */
function publishFixtureLayoutMarker(dataRoot: string): void {
  const db = coreDbPath(dataRoot);
  const parked = `${db}.parked-for-marker`;
  renameSync(db, parked);
  for (const suffix of ['-wal', '-shm'] as const) {
    if (existsSync(`${db}${suffix}`)) renameSync(`${db}${suffix}`, `${parked}${suffix}`);
  }
  try {
    ensureLayout(dataRoot);
  } finally {
    renameSync(parked, db);
    for (const suffix of ['-wal', '-shm'] as const) {
      if (existsSync(`${parked}${suffix}`)) renameSync(`${parked}${suffix}`, `${db}${suffix}`);
    }
  }
}

it('keeps Workspace use history after a move without waiting for holders at the source', async () => {
  // A-VLT-5, A-VLT-13, A-VLT-30
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  const { dataRoot, workspaceId } = fixture;
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  const referenceId = allocateEntityId('vault');
  const target = { owner, referenceId };
  const actorRef = { kind: 'user', id: userId } as const;
  const actor = { kind: 'local', userId } as const;
  try {
    publishFixtureLayoutMarker(dataRoot);
    initializeFixturePolicy(fixture);
    await createVaultReferenceOffMain(dataRoot, {
      ...owner,
      referenceId,
      actor: actorRef,
      displayName: 'Reports',
      secretKind: 'api-key',
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    const launchId = allocateEntityId('launch');
    const ids = [allocateEntityId('vu'), allocateEntityId('vu')];
    const common = {
      ...owner,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      resolvingPath: 'grant',
      grantId: allocateEntityId('grant'),
      outcome: 'succeeded',
      usedAt: new Date().toISOString(),
    } as const;
    await createVaultUseRecordOffMain(dataRoot, {
      ...common,
      useId: ids[0]!,
      holderKind: 'worker',
      launchId,
      holderId: launchId,
      injectionPath: 'runtime-file',
    });
    await createVaultUseRecordOffMain(dataRoot, {
      ...common,
      useId: ids[1]!,
      holderKind: 'program',
      connectionId: 'reports',
      holderId: 'reports-session',
      injectionPath: 'core-connection',
    });
    const open = () =>
      listVaultUseRecordsOffMain(dataRoot, owner, {
        vaultReferenceId: referenceId,
        openHolderOnly: true,
      });
    const programs = () => listOpenConnectionProgramHoldersOffMain(dataRoot, target);
    expect(await open()).toHaveLength(2);
    expect(await programs()).toHaveLength(1);
    expect((await findCredentialHolders(dataRoot, target)).withValueLaunchIds.has(launchId)).toBe(
      true
    );
    fixture.workspace.close();
    fixture.core.close();
    await shutdownCoreStorageClient(dataRoot);
    installWorkspaceMoveCopy(dataRoot, workspaceId);
    expect(await open()).toEqual([]);
    expect(await programs()).toEqual([]);
    const holders = await findCredentialHolders(dataRoot, target);
    expect(holders.withValueLaunchIds.size).toBe(0);
    expect(holders.withValuePrograms.size).toBe(0);
    expect(await markUseIdsStopRequestedOffMain(dataRoot, owner, ids)).toEqual({ markedCount: 0 });
    expect(await markReferenceStopRequestedOffMain(dataRoot, owner, { referenceId })).toEqual({
      markedCount: 0,
    });
    const stopped: string[] = [];
    const startup = loadStartupBootAndConfig({ dataRoot, env: { OPENKIT_CORE_MODE: 'local' } });
    const ops = createVaultOperationImplementations({
      runtimeConfigManager: createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: startup.s2ConfigActive,
      }),
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: createVaultUnlockState({ dataRoot }),
      policyInterception: new PolicyInterception(),
      readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
      stopWorkersOf: async (launches) => {
        stopped.push(...launches);
        return new Map();
      },
      closeMcpCredentialGrants: async () => {},
    });
    const answer = await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor },
      async () =>
        ops['vault.secret-emergency-revoke'](
          { workspaceId, referenceId },
          {
            kind: 'public',
            modelRole: null,
            actor,
            actorRef,
            caller: { kind: 'user', userId, isDeploymentAdministrator: true },
            scope: { kind: 'workspace', workspaceId },
          }
        )
    );
    expect(answer).toMatchObject({
      status: 'revoked',
      stillMayHave: { turns: [], hiddenCount: 0, complete: true },
    });
    expect(stopped).toEqual([]);
    const history = await listVaultUseRecordsOffMain(dataRoot, owner, {
      vaultReferenceId: referenceId,
    });
    expect(history.map((row) => row.useId).sort()).toEqual(ids.sort());
    for (const row of history)
      expect(row).toMatchObject({
        holderEndProof: 'not-followed',
        holderEndedAt: null,
        stopRequestedAt: null,
      });
  } finally {
    await shutdownFileWorker();
    await fixture.close();
  }
});

it('shows uncollected files from a stopped local Worker alongside imported use history', async () => {
  // A-VLT-13, A-VLT-30. A proved end and collection of the files are separate facts.
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  const { dataRoot, workspaceId, workspace } = fixture;
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  const actor = { kind: 'user', id: userId } as const;
  const referenceId = allocateEntityId('vault');
  const local = allocateEntityId('launch');
  const imported = allocateEntityId('launch');
  const now = new Date().toISOString();
  try {
    publishFixtureLayoutMarker(dataRoot);
    const startup = loadStartupBootAndConfig({ dataRoot, env: { OPENKIT_CORE_MODE: 'local' } });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    const { reference } = await createVaultReferenceOffMain(dataRoot, {
      ...owner,
      referenceId,
      actor,
      displayName: 'Reports',
      secretKind: 'api-key',
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    for (const launchId of [imported, local]) {
      await createVaultUseRecordOffMain(dataRoot, {
        ...owner,
        useId: allocateEntityId('vu'),
        vaultReferenceId: referenceId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId: allocateEntityId('grant'),
        outcome: 'succeeded',
        usedAt: now,
        holderKind: 'worker',
        launchId,
        holderId: launchId,
        injectionPath: 'runtime-file',
        holderEndedAt: launchId === local ? now : null,
        holderEndProof: launchId === local ? 'release' : 'not-followed',
      });
    }
    const preview = () =>
      buildWithdrawalPreview({
        dataRoot,
        workspaceId,
        targetKind: 'secret',
        reference,
        grantId: null,
        status: 'active',
        viewer: {
          runtimeConfig,
          context: {
            kind: 'public',
            modelRole: null,
            actor: { kind: 'local', userId },
            actorRef: actor,
            caller: { kind: 'user', userId, isDeploymentAdministrator: true },
            scope: { kind: 'workspace', workspaceId },
          },
        },
      });
    const holders = await findCredentialHolders(dataRoot, { owner, referenceId });
    expect([...holders.withValueLaunchIds]).toEqual([local]);
    expect(holders.openWithValueLaunchIds.size).toBe(0);
    expect((await preview()).filesImpact.hasUncollectedOrActiveValueHolders).toBe(false);
    recordUnavailableWorkerFiles(
      {
        ...createStagingReadTx(workspace),
        run: (sql, ...params) => workspace.prepare(sql).run(...params),
      },
      {
        workspaceId,
        storageRef: allocateEntityId('wst'),
        workSlot: 'main',
        scopeDigest: `sha256:${'a'.repeat(64)}`,
        attachmentGeneration: 1,
        sandboxId: allocateEntityId('sbxi'),
        collectionId: 'col_reports',
        launchId: local,
        threadId: allocateEntityId('th'),
        turnId: allocateEntityId('tu'),
        packageSnapshotId: 'pkg_reports',
      },
      'host_could_not_read',
      now
    );
    expect(await preview()).toMatchObject({
      workersWithValue: { complete: true, turns: [], hiddenCount: 0 },
      filesImpact: { hasUncollectedOrActiveValueHolders: true },
    });
  } finally {
    await fixture.close();
  }
});
