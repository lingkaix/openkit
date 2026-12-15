// openkit-test-platform: posix

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished } from 'vitest';
import { refuseScope } from '../bootstrap/readiness.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { OperationError } from '../operation-error-core.js';
import { createProviderCredentialConfigured } from '../providers/vault-credential-resolver.js';
import {
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createVaultGrant,
  getVaultGrant,
  listVaultGrants,
  revokeVaultGrant,
} from '../vault/vault-grants.js';
import {
  createVaultReference,
  getVaultReference,
  listVaultReferences,
} from '../vault/vault-references.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { ControlProductPreconditionError } from './control-product-writer.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  type CoreDb,
  openCoreDb,
  openUserDb,
  readWorkspaceLifecycle,
  workspaceDbPath,
} from './db.js';
import { userDbPath } from './fs-layout.js';
import { closeWorkspaceProductReadHandles } from './main-read-handles.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { openInitializedUserReadDb } from './server-owner-bindings.js';
import { moveVaultFixtureRow, vaultFixtureFile } from './test-support/vault-owner-files.js';
import { provisionVaultWorkspace } from './test-support/vault-retained-fixtures.js';
import { prepareVaultHomes } from './vault-home-boot.js';

function fixture(...workspaces: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'vault-census-'));
  const core = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    closeWorkspaceProductReadHandles(root);
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(core);
  for (const id of workspaces) provisionVaultWorkspace(core, id);
  return core;
}

async function warm(core: CoreDb) {
  const writer = getControlStoreWorkerClient();
  const pool = await prepareVaultHomes(core, {
    closed: (id) => writer.isWorkspaceLifecycleClosed(core.dataRoot, id),
    unavailable: () =>
      new OperationError('vault_storage_unavailable', 'Vault storage is unavailable.', 503),
  });
  onTestFinished(() => pool.close());
  return writer;
}

const unavailable = expect.objectContaining({ code: 'vault_storage_unavailable', status: 503 });
const a = allocateEntityId('ws');
const b = allocateEntityId('ws');
const metadata = {
  backendKind: 'encrypted-file',
  secretKind: 'opaque',
  displayName: 'Census reference',
} as const;

function publish(core: CoreDb, workspaceId: string, referenceId = allocateEntityId('vault')) {
  return createVaultReference(core, {
    ...metadata,
    ownerScope: 'workspace',
    workspaceId,
    referenceId,
  });
}

function issue(
  core: CoreDb,
  workspaceId: string,
  vaultReferenceId: string,
  grantId = allocateEntityId('grant')
) {
  return createVaultGrant(core, {
    ownerScope: 'workspace',
    workspaceId,
    vaultReferenceId,
    grantId,
    lifetime: 'workspace',
    allowedInjectionPaths: ['gateway-only'],
  });
}

it.each(['live', 'restarted'])(
  'uses only the generation selected by Workspace restore with a %s Worker',
  async (worker) => {
    const core = fixture();
    const { dataRoot } = core;
    const workspaceId = DEMO_WORKSPACE_ID;
    const store = await createDemoStore({ dataRoot });
    const nanoHostStorage = await openAdmittedTestNanoHost(core);
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId,
      ownerUserId: ensureLocalUser(core),
    });
    const app = createAppWithLocalIdentity({
      mode: 'local',
      dataRoot,
      store,
      coreDb: core,
      turnExecutor: new SimulatedTurnExecutor({ coreDb: core }),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      nanoHostStorage,
      releaseIdentity: { releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) },
    });
    const request = async (operation: string, fields: Record<string, unknown>) => {
      const response = await app.request(`/api/app/operations/workspace.${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
        body: JSON.stringify({ workspaceId, ...fields }),
      });
      expect(response.status, operation).toBe(200);
    };
    const backupId = allocateEntityId('wsbak');
    await request('backup-capture', { backupId, purpose: 'backup' });
    const original = readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation;
    if (!original) throw new Error('Missing active Workspace generation.');
    const old = await publish(core, workspaceId);
    if (worker === 'restarted') {
      await shutdownControlStoreWorkerClient();
      await reopenAdmittedTestNanoHost(core);
    }
    await warm(core);
    expect(getVaultReference(core, old.referenceId)).toEqual(old);
    await request('archive', {});
    expect(readWorkspaceLifecycle(core.sqlite, workspaceId)?.state).toBe('archived');
    await request('backup-restore', { backupId, acknowledgeLostSafety: false });
    expect(readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation).toBeGreaterThan(original);
    expect(getVaultReference(core, old.referenceId)).toBeNull();
    const current = await publish(core, workspaceId);
    expect(getVaultReference(core, current.referenceId)).toEqual(current);
    expect(listVaultReferences(core, { ownerScope: 'workspace', workspaceId })).toEqual([current]);
  },
  120_000
);

it('closes Vault User readers before both a resident writer and a cold final close', async () => {
  const core = fixture();
  const cold = ensureLocalUser(core);
  const resident = allocateEntityId('usr');
  for (const id of [cold, resident]) {
    const user = openUserDb(core.dataRoot, id);
    try {
      applyScopedMigrations(user);
    } finally {
      user.sqlite.close();
    }
  }
  const writer = getControlStoreWorkerClient();
  const reader = await openInitializedUserReadDb(writer, core.dataRoot, resident);
  reader.sqlite.close();
  await writer.vault(core, 'supply-repair', {});
  await warm(core);
  for (const id of [cold, resident]) {
    expect(existsSync(`${userDbPath(core.dataRoot, id)}-wal`)).toBe(true);
  }
  await shutdownControlStoreWorkerClient();
  for (const id of [cold, resident]) {
    const path = userDbPath(core.dataRoot, id);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
  }
});

it('reopens the same Workspace path after its database directory is replaced', async () => {
  const core = fixture(a);
  const incoming = fixture(a);
  const prior = await publish(core, a);
  const replacement = await createVaultReference(incoming, {
    ...metadata,
    ownerScope: 'workspace',
    workspaceId: a,
    referenceId: prior.referenceId,
    displayName: 'Replacement',
  });
  await shutdownControlStoreWorkerClient();
  await warm(core);
  expect(getVaultReference(core, prior.referenceId)).toEqual(prior);
  // Move the whole stopped database, including its sidecars. Keep the Main reader warm.
  const directory = dirname(workspaceDbPath(core.dataRoot, a));
  renameSync(directory, `${directory}.old`);
  renameSync(dirname(workspaceDbPath(incoming.dataRoot, a)), directory);
  expect(getVaultReference(core, prior.referenceId)).toEqual(replacement);
  expect(listVaultReferences(core)).toEqual([replacement]);
});

it('relocates a warm reference without transferring its grant or falling back to Core', async () => {
  const core = fixture(a, b);
  const ref = await publish(core, a);
  const grant = await issue(core, a, ref.referenceId);
  await warm(core);
  expect(getVaultGrant(core, grant.grantId)).toEqual(grant);
  expect(getVaultReference(core, ref.referenceId)).toEqual(ref);
  moveVaultFixtureRow(core, a, b, ref.referenceId);
  expect(getVaultReference(core, ref.referenceId)).toEqual({ ...ref, workspaceId: b });
  expect(() => getVaultGrant(core, grant.grantId)).toThrow(/origin changed/);
  expect(() => listVaultGrants(core)).toThrow(/origin changed/);

  // Remove the moved row after a successful read, then reuse its ID at a different scope.
  vaultFixtureFile(core, b)
    .prepare('DELETE FROM vault_references WHERE reference_id = ?')
    .run(ref.referenceId);
  await createVaultReference(core, {
    ...metadata,
    ownerScope: 'server',
    referenceId: ref.referenceId,
  });
  expect(() => getVaultReference(core, ref.referenceId)).toThrow(ControlProductPreconditionError);
});

it('checks Provider presence only in the server Vault while a Workspace is held', async () => {
  const core = fixture(a, b);
  const server = await createVaultReference(core, {
    ...metadata,
    ownerScope: 'server',
    referenceId: allocateEntityId('vault'),
  });
  const tenant = await publish(core, a);
  await warm(core);
  refuseScope(core.dataRoot, { scope: 'workspace', id: b, check: 'database' });
  const absent = allocateEntityId('vault');
  const configured = createProviderCredentialConfigured({ coreDb: core, fallback: () => null });
  expect(() => getVaultReference(core, absent)).toThrow(unavailable);
  expect(() => listVaultReferences(core)).toThrow(unavailable);
  expect(configured(`vault://${server.referenceId}`)).toBe(true);
  expect(configured(`vault://${tenant.referenceId}`)).toBe(false);
  expect(configured(`vault://${absent}`)).toBe(false);
});

it('refuses a cold ambiguous reference instead of choosing the first available owner', async () => {
  const core = fixture(a);
  const incoming = fixture(b);
  const ref = await publish(core, a);
  await publish(incoming, b, ref.referenceId);
  await shutdownControlStoreWorkerClient();
  renameSync(join(incoming.dataRoot, 'workspaces', b), join(core.dataRoot, 'workspaces', b));
  await warm(core);
  expect(() => getVaultReference(core, ref.referenceId)).toThrow(ControlProductPreconditionError);
});

it.each(['closed', 'refused', 'missing'] as const)(
  'distinguishes absence from a skipped %s Workspace without losing unrelated authority',
  async (fault) => {
    const core = fixture(a, b);
    const active = await publish(core, a);
    const grant = await issue(core, a, active.referenceId);
    const hidden = await publish(core, b);
    const other = await issue(core, b, hidden.referenceId);
    const absent = allocateEntityId('vault');
    const absentGrant = allocateEntityId('grant');
    if (fault === 'missing') await shutdownControlStoreWorkerClient();
    const writer = await warm(core);
    expect(getVaultReference(core, absent)).toBeNull();
    expect(getVaultGrant(core, absentGrant)).toBeNull();
    expect(getVaultReference(core, hidden.referenceId)).toEqual(hidden);
    expect(getVaultGrant(core, other.grantId)).toEqual(other);

    const directory = join(core.dataRoot, 'workspaces', b);
    if (fault === 'closed') writer.restoreWorkspaceMutationsClosed(core.dataRoot, b);
    if (fault === 'refused')
      refuseScope(core.dataRoot, { scope: 'workspace', id: b, check: 'database' });
    if (fault === 'missing') renameSync(directory, `${directory}.held`);
    try {
      for (const _pass of ['cold', 'warm']) {
        expect(getVaultReference(core, active.referenceId)).toEqual(active);
        expect(getVaultGrant(core, grant.grantId)).toEqual(grant);
      }
      expect(() => getVaultReference(core, hidden.referenceId)).toThrow(unavailable);
      expect(() => getVaultGrant(core, other.grantId)).toThrow(unavailable);
      expect(() => getVaultReference(core, absent)).toThrow(unavailable);
      expect(() => getVaultGrant(core, absentGrant)).toThrow(unavailable);
      expect(() => listVaultReferences(core)).toThrow(unavailable);
      expect(() => listVaultGrants(core)).toThrow(unavailable);
      const only = { ownerScope: 'workspace', workspaceId: a } as const;
      expect(listVaultReferences(core, only)).toEqual([active]);
      expect(listVaultGrants(core, only)).toEqual([grant]);
    } finally {
      if (fault === 'closed') writer.reopenWorkspaceMutations(core.dataRoot, b);
      if (fault === 'missing') renameSync(`${directory}.held`, directory);
    }
    if (fault !== 'refused') {
      expect(getVaultReference(core, absent)).toBeNull();
      expect(getVaultGrant(core, absentGrant)).toBeNull();
      expect(getVaultReference(core, hidden.referenceId)).toEqual(hidden);
      expect(getVaultGrant(core, other.grantId)).toEqual(other);
      expect(listVaultReferences(core)).toContainEqual(hidden);
      expect(listVaultGrants(core)).toContainEqual(other);
    }
  }
);

it.each(['directory', 'pristine file'])(
  'distinguishes a new User %s from loss after publication',
  async (state) => {
    const core = fixture(a);
    const userId = ensureLocalUser(core);
    const directory = dirname(userDbPath(core.dataRoot, userId));
    mkdirSync(directory, { recursive: true });
    if (state === 'pristine file') openUserDb(core.dataRoot, userId).sqlite.close();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    await warm(core);
    expect(getVaultReference(core, referenceId)).toBeNull();
    expect(getVaultGrant(core, grantId)).toBeNull();
    const ref = await createVaultReference(core, {
      ...metadata,
      ownerScope: 'user',
      userId,
      referenceId,
    });
    expect(getVaultReference(core, referenceId)).toEqual(ref);
    const grant = await issue(core, a, referenceId, grantId);
    expect(getVaultGrant(core, grantId)).toEqual(grant);
    await revokeVaultGrant(core, { grantId });
    expect(getVaultGrant(core, grantId)).toEqual({ ...grant, status: 'revoked' });
    await shutdownControlStoreWorkerClient();
    renameSync(directory, `${directory}.held`);
    try {
      expect(() => getVaultReference(core, referenceId)).toThrow(unavailable);
      expect(() => listVaultReferences(core)).toThrow(unavailable);
    } finally {
      renameSync(`${directory}.held`, directory);
    }
    expect(getVaultReference(core, referenceId)).toEqual(ref);
  }
);

it.runIf(process.platform === 'linux')(
  'bounds retained descriptors and preserves full ordered inventory above the pool limit',
  async () => {
    const ids = Array.from({ length: 14 }, () => allocateEntityId('ws'));
    const core = fixture(...ids);
    const userId = ensureLocalUser(core);
    const reference = await createVaultReference(core, {
      ...metadata,
      ownerScope: 'user',
      userId,
      referenceId: allocateEntityId('vault'),
    });
    const references = [reference];
    const grants = [];
    for (const id of ids) {
      references.push(await publish(core, id));
      grants.push(await issue(core, id, reference.referenceId));
    }
    // Derive order from publication facts, not from the inventory being checked.
    references.sort(
      (x, y) => x.createdAt.localeCompare(y.createdAt) || x.referenceId.localeCompare(y.referenceId)
    );
    grants.sort(
      (x, y) => x.createdAt.localeCompare(y.createdAt) || x.grantId.localeCompare(y.grantId)
    );
    await shutdownControlStoreWorkerClient();
    await warm(core);
    expect(listVaultReferences(core)).toEqual(references);
    expect(listVaultGrants(core)).toEqual(grants);
    const targetPoolSize = '4';
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./test-support/vault-census-child.ts', import.meta.url)),
        core.dataRoot,
        targetPoolSize,
        userId,
        ...ids,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ references, grants });
  },
  60_000
);
