// openkit-test-platform: posix

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_OPERATION_DEFINITIONS,
  ConfigApplyRequestSchema,
  ConfigApplyResponseSchema,
  ConfigProviderKeyBindingSchema,
  ConfigReadResponseSchema,
  selectReviewedWriteReadSet,
} from '@openkit/app-api-schemas';
import { type ConfigEntityKey, formatSubscriptionInstanceId } from '@openkit/config-schema';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createBetterAuth } from '../auth/better-auth.js';
import { ensureServerBootstrapTokenForStartup } from '../auth/bootstrap-ensure.js';
import { ensureLocalUserOffMain } from '../auth/identity-storage.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { providerKindDescriptor } from '../config/config-kind-descriptors.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  createSubscriptionAccountOffMain,
  readSubscriptionAccountOffMain,
} from '../llm/provider-subscription-sql.js';
import {
  readSubscriptionBase,
  reviewConfigSet,
  reviewConfigWrite,
} from '../test-support/runtime-config.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import {
  advanceVaultReferenceOffMain,
  checkProviderKeyForRemoval,
  checkServerProviderVaultEligibilityOffMain,
  createVaultReferenceOffMain,
  inspectServerProviderKeyBindingInTx,
  readVaultItem,
  revokeVaultReferenceOffMain,
  withdrawServerProviderKeyInTx,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients, shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { coreDbPath, ensureLayout, ensureUserLayout } from './fs-layout.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

// Decision 9022 (SUP-PROVIDER-KEY-REMOVAL-1228); S2 §§4.7, 4.8; A-VLT-1; A-VLT-2; A-VLT-7; A-PRT-103..109.
// Covers:
// 1. Strict wire schema for ConfigProviderKeyBinding on config.read and config.apply.
// 2. Synchronous Core-tx Vault owner helpers (inspectServerProviderKeyBindingInTx, withdrawServerProviderKeyInTx).
// 3. Real composed CoreClient end-to-end controls (admitDataRootForBoot -> prepareDatabases -> composeCore -> createApp -> createCoreClient) with zero copied harness and zero partial CoreServices cast.

const tempRoots: string[] = [];
const storageFixtures: StorageFixture[] = [];
const activeVaults: ReturnType<typeof createVaultUnlockState>[] = [];

afterEach(async () => {
  for (const vault of activeVaults.splice(0)) {
    vault.lock();
  }
  for (const fixture of storageFixtures.splice(0)) {
    await fixture.close();
  }
  for (const root of tempRoots.splice(0)) {
    await shutdownCoreStorageClient(root, { drain: true }).catch(() => undefined);
    await shutdownFileWorker(500).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
  await shutdownAllCoreStorageClients();
});

async function bootRealComposedCore(mode: 'local' | 'server' = 'local') {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-provider-key-removal-'));
  tempRoots.push(dataRoot);
  const freshInitialization = await admitDataRootForBoot(dataRoot);
  ensureLayout(dataRoot);
  await prepareDatabases(dataRoot, {
    freshInitialization,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const localUserId =
    mode === 'local'
      ? await ensureLocalUserOffMain(dataRoot, { freshInitialization })
      : allocateEntityId('usr');
  if (mode === 'local') {
    ensureUserLayout(dataRoot, localUserId);
  }

  const bootId = createBootId();
  const stopping = new AbortController();
  const masterKey = randomBytes(32);
  const vault = createVaultUnlockState({ dataRoot });
  activeVaults.push(vault);
  await vault.unlock({ masterKey });

  const startup = loadStartupBootAndConfig({
    dataRoot,
    env: {
      OPENKIT_CORE_MODE: mode,
      ...(mode === 'server' ? { BETTER_AUTH_SECRET: '0'.repeat(32) } : {}),
    },
  });
  const { runtimeConfig } = startup;

  const composition = composeCore(
    {
      dataRoot,
      deploymentId: 'dep_0195f000-0000-7000-8000-000000000922',
      mode,
      bootId,
      releaseIdentity: readBootReleaseIdentity().build,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      runtimeConfig,
      vault,
      fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
      readiness: () => computeBootReadinessSnapshot({ bootId }),
      listenerPosture: () => ({
        app: {
          bindHost: '127.0.0.1',
          port: 0,
          loopback: true,
          tlsEnabled: false,
          certificateNotAfter: null,
        },
        nanoHost: null,
      }),
      shutdown: stopping.signal,
    },
    {}
  );

  const betterAuth =
    mode === 'server'
      ? createBetterAuth(
          { dataRoot },
          {
            mode: 'server',
            env: { BETTER_AUTH_SECRET: '0'.repeat(32) },
            openKitConfig: runtimeConfig.current().openKitConfig,
            currentOpenKitConfig: () => runtimeConfig.current().openKitConfig,
          }
        )
      : undefined;
  const app = createApp(
    mode === 'local' ? { composition, localUserId } : { composition, betterAuth }
  );
  const client = createCoreClient({
    baseUrl: 'http://localhost',
    fetch: async (input, init) => app.fetch(new Request(input, init)),
  });

  return {
    dataRoot,
    localUserId,
    actorRef: { kind: 'user' as const, id: localUserId },
    masterKey,
    runtimeConfig,
    vault,
    app,
    client,
  };
}

async function storeServerKeyThroughOwner(args: {
  readonly dataRoot: string;
  readonly vault: ReturnType<typeof createVaultUnlockState>;
  readonly actorRef: { readonly kind: 'user'; readonly id: string };
  readonly secretKind?: 'provider-api-key' | 'api-key' | undefined;
  readonly displayName?: string | undefined;
}): Promise<{ readonly referenceId: string; readonly secretRef: string }> {
  const referenceId = allocateEntityId('vault');
  await args.vault.backend().store(
    {
      referenceId,
      metadata: { ownerScope: 'server' },
      material: randomBytes(48),
    },
    async (_version, sealed) => {
      const created = await createVaultReferenceOffMain(args.dataRoot, {
        referenceId,
        actor: args.actorRef,
        ownerScope: 'server',
        displayName: args.displayName ?? 'Provider API key',
        secretKind: args.secretKind ?? 'provider-api-key',
        sealed,
      });
      return created.reference;
    }
  );
  return { referenceId, secretRef: `vault://${referenceId}` };
}

async function rotateServerKeyThroughOwner(args: {
  readonly dataRoot: string;
  readonly vault: ReturnType<typeof createVaultUnlockState>;
  readonly actorRef: { readonly kind: 'user'; readonly id: string };
  readonly referenceId: string;
}): Promise<number> {
  const existing = await readVaultItem(args.dataRoot, { ownerScope: 'server' }, args.referenceId);
  if (!existing) throw new Error('Expected existing server Vault reference before rotation.');
  const updated = await args.vault
    .backend()
    .rotate(
      { reference: existing.reference, material: randomBytes(48) },
      (currentVersion, sealed) =>
        advanceVaultReferenceOffMain(args.dataRoot, {
          referenceId: args.referenceId,
          owner: { ownerScope: 'server' },
          actor: args.actorRef,
          currentVersion,
          expectedWriterGeneration: existing.reference.credentialWriter?.generation ?? 0,
          sealed,
        })
    );
  return updated.currentVersion;
}

async function canOpenServerKey(
  vault: ReturnType<typeof createVaultUnlockState>,
  referenceId: string
): Promise<boolean> {
  try {
    await vault.backend().resolve({ referenceId, owner: { ownerScope: 'server' } });
    return true;
  } catch {
    return false;
  }
}

function vaultKeyProviderText(id: string, displayName: string, secretRef: string): string {
  return JSON.stringify(
    {
      schemaVersion: 2,
      id,
      kind: 'direct',
      vendor: 'openai',
      displayName,
      models: ['gpt-5'],
      credentialSource: {
        kind: 'vault-key',
        secretRef,
      },
    },
    null,
    2
  );
}

/**
 * Shared targeted SQLite damage helper for `config_revisions.document_digest` on one selected head
 * revision. Drops/restores immutability triggers around the exact selected-row update and proves
 * `changes === 1` plus persisted digest and head identity before calling production owners.
 */
function tamperConfigRevisionDigest(
  dataRoot: string,
  key: ConfigEntityKey,
  revisionId: string,
  newDigest: string
): { readonly previousDigest: string; readonly persistedDigest: string } {
  const db = new Database(coreDbPath(dataRoot));
  try {
    const headRow = db
      .prepare(
        `SELECT revision_id FROM config_heads
         WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?`
      )
      .get(key.scopeKind, key.ownerId, key.kind, key.instanceId) as
      | { readonly revision_id: string }
      | undefined;
    expect(headRow?.revision_id).toBe(revisionId);
    const beforeRow = db
      .prepare(
        `SELECT document_digest FROM config_revisions
         WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`
      )
      .get(key.scopeKind, key.ownerId, key.kind, key.instanceId, revisionId) as
      | { readonly document_digest: string }
      | undefined;
    expect(beforeRow?.document_digest).toBeTruthy();

    const updateTriggers = db
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'trigger' AND tbl_name = 'config_revisions' AND sql IS NOT NULL`
      )
      .all() as { readonly name: string; readonly sql: string }[];
    for (const trigger of updateTriggers) {
      db.exec(`DROP TRIGGER "${trigger.name}"`);
    }
    try {
      const updated = db
        .prepare(
          `UPDATE config_revisions
           SET document_digest = ?
           WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`
        )
        .run(newDigest, key.scopeKind, key.ownerId, key.kind, key.instanceId, revisionId);
      expect(updated.changes).toBe(1);
    } finally {
      for (const trigger of updateTriggers) {
        db.exec(trigger.sql);
      }
    }

    const afterRow = db
      .prepare(
        `SELECT document_digest FROM config_revisions
         WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`
      )
      .get(key.scopeKind, key.ownerId, key.kind, key.instanceId, revisionId) as
      | { readonly document_digest: string }
      | undefined;
    expect(afterRow?.document_digest).toBe(newDigest);
    expect(afterRow?.document_digest).not.toBe(beforeRow!.document_digest);
    return {
      previousDigest: beforeRow!.document_digest,
      persistedDigest: afterRow!.document_digest,
    };
  } finally {
    db.close();
  }
}

/**
 * Shared targeted SQLite damage helper that rewrites `config_provider_bodies.provider_id` on one
 * selected revision to a mismatched ID AND updates `config_revisions.document_digest` to the exact
 * matching recomputed digest so digest verification passes and body-identity refusal is proved
 * independently.
 */
function tamperProviderBodyIdWithMatchingDigest(
  dataRoot: string,
  key: ConfigEntityKey,
  revisionId: string,
  wrongProviderId: string,
  displayName: string,
  secretRef: string
): { readonly matchingDigest: string } {
  const wrongDoc = providerKindDescriptor.parseDocument(
    JSON.parse(vaultKeyProviderText(wrongProviderId, displayName, secretRef)),
    { ...key, instanceId: wrongProviderId }
  ).document;
  const matchingDigest = providerKindDescriptor.computeDocumentDigest(wrongDoc);

  const db = new Database(coreDbPath(dataRoot));
  try {
    const bodyUpdate = db
      .prepare(
        `UPDATE config_provider_bodies
         SET provider_id = ?
         WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`
      )
      .run(wrongProviderId, key.scopeKind, key.ownerId, key.kind, key.instanceId, revisionId);
    expect(bodyUpdate.changes).toBe(1);
  } finally {
    db.close();
  }

  const { persistedDigest } = tamperConfigRevisionDigest(dataRoot, key, revisionId, matchingDigest);

  const verifyDb = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const storedBody = verifyDb
      .prepare(
        `SELECT provider_id FROM config_provider_bodies
         WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`
      )
      .get(key.scopeKind, key.ownerId, key.kind, key.instanceId, revisionId) as
      | { readonly provider_id: string }
      | undefined;
    expect(storedBody?.provider_id).toBe(wrongProviderId);
    expect(storedBody?.provider_id).not.toBe(key.instanceId);
    expect(persistedDigest).toBe(matchingDigest);
  } finally {
    verifyDb.close();
  }
  return { matchingDigest };
}

describe('Decision 9022 strict wire schema for ConfigProviderKeyBinding', () => {
  it('accepts exact non-secret active, revoked, and absent bindings and refuses unknown or secret fields', () => {
    const refId = allocateEntityId('vault');
    const secretRef = `vault://${refId}`;

    expect(
      ConfigProviderKeyBindingSchema.parse({
        secretRef,
        state: 'active',
        materialVersion: 2,
      })
    ).toEqual({ secretRef, state: 'active', materialVersion: 2 });
    expect(ConfigProviderKeyBindingSchema.parse({ secretRef, state: 'revoked' })).toEqual({
      secretRef,
      state: 'revoked',
    });
    expect(ConfigProviderKeyBindingSchema.parse({ secretRef, state: 'absent' })).toEqual({
      secretRef,
      state: 'absent',
    });

    // Strict refusals: unknown fields, secret/digest fields, invalid state/version combinations.
    expect(
      ConfigProviderKeyBindingSchema.safeParse({
        secretRef,
        state: 'active',
        materialVersion: 1,
        digest: `sha256:${'a'.repeat(64)}`,
      }).success
    ).toBe(false);
    expect(
      ConfigProviderKeyBindingSchema.safeParse({
        secretRef,
        state: 'active',
      }).success
    ).toBe(false);
    expect(
      ConfigProviderKeyBindingSchema.safeParse({
        secretRef,
        state: 'active',
        materialVersion: 0,
      }).success
    ).toBe(false);
    expect(
      ConfigProviderKeyBindingSchema.safeParse({
        secretRef,
        state: 'revoked',
        materialVersion: 1,
      }).success
    ).toBe(false);
    expect(
      ConfigProviderKeyBindingSchema.safeParse({
        secretRef,
        state: 'absent',
        materialVersion: 1,
      }).success
    ).toBe(false);
    expect(
      ConfigProviderKeyBindingSchema.safeParse({
        secretRef: 'plain-ref',
        state: 'absent',
      }).success
    ).toBe(false);

    // ConfigApplyRequestSchema accepts expectedProviderKey strictly and keeps targetGeneration untouched.
    const validApply = ConfigApplyRequestSchema.safeParse({
      requestId: randomUUID(),
      key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'prov_1' },
      expectedReadSet: {
        expectedRevision: `sha256:${'c'.repeat(64)}`,
        targetGeneration: `sha256:${'b'.repeat(64)}`,
        dependencies: [],
      },
      text: null,
      remove: true,
      reason: 'Remove provider with reviewed key binding',
      expectedProviderKey: { secretRef, state: 'active', materialVersion: 1 },
    });
    expect(validApply.success).toBe(true);
    expect(
      ConfigApplyRequestSchema.safeParse({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'prov_1' },
        expectedReadSet: {
          expectedRevision: `sha256:${'c'.repeat(64)}`,
          targetGeneration: `sha256:${'b'.repeat(64)}`,
          dependencies: [],
        },
        text: null,
        remove: true,
        reason: 'Unknown field on apply',
        expectedProviderKey: { secretRef, state: 'active', materialVersion: 1, extra: true },
      }).success
    ).toBe(false);

    // ConfigReadResponseSchema accepts optional providerKeyBinding and rejects unknown fields.
    expect(
      ConfigReadResponseSchema.safeParse({
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'prov_1' },
        targetGeneration: `sha256:${'b'.repeat(64)}`,
        currentRevisionId: `sha256:${'c'.repeat(64)}`,
        readSet: {
          expectedRevision: `sha256:${'c'.repeat(64)}`,
          targetGeneration: `sha256:${'b'.repeat(64)}`,
          dependencies: [],
        },
        selectedRevision: null,
        document: null,
        providerKeyBinding: { secretRef, state: 'revoked' },
      }).success
    ).toBe(true);
    expect(
      ConfigReadResponseSchema.safeParse({
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'prov_1' },
        targetGeneration: `sha256:${'b'.repeat(64)}`,
        currentRevisionId: null,
        readSet: {
          expectedRevision: null,
          targetGeneration: `sha256:${'b'.repeat(64)}`,
          dependencies: [],
        },
        selectedRevision: null,
        document: null,
        providerKeyBinding: { secretRef, state: 'revoked', extra: 1 },
      }).success
    ).toBe(false);
  });
});

describe('Decision 9022 synchronous Core-tx Vault owner helpers', () => {
  it('inspects active key, refuses completed rotation without effects, rolls back atomically, and withdraws exact key refusing actual use', async () => {
    const userId = allocateEntityId('usr');
    const actorRef = { kind: 'user' as const, id: userId };
    const fixture = createStorageFixture([userId]);
    storageFixtures.push(fixture);
    const vault = createVaultUnlockState(fixture);
    activeVaults.push(vault);
    await vault.unlock({ masterKey: randomBytes(32) });

    const { referenceId, secretRef } = await storeServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
    });

    // 1. Inspect v1 and verify actual eligibility/open succeed before withdrawal.
    const inspectedV1 = controlStoreFor(fixture.core).read((tx) =>
      inspectServerProviderKeyBindingInTx(tx, secretRef)
    );
    expect(inspectedV1).toEqual({ secretRef, state: 'active', materialVersion: 1 });
    expect(await canOpenServerKey(vault, referenceId)).toBe(true);
    expect(
      await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, { referenceId })
    ).toEqual({ authorized: true });

    // 2. Rollback atomicity: withdrawal inside an aborted Core write leaves Vault untouched.
    expect(() =>
      controlStoreFor(fixture.core).write((tx) => {
        withdrawServerProviderKeyInTx(tx, {
          secretRef,
          expectedBinding: inspectedV1,
          actor: actorRef,
          now: new Date().toISOString(),
        });
        throw new Error('simulated-tx-abort');
      })
    ).toThrow('simulated-tx-abort');
    expect(
      controlStoreFor(fixture.core).read((tx) => inspectServerProviderKeyBindingInTx(tx, secretRef))
    ).toEqual({ secretRef, state: 'active', materialVersion: 1 });
    expect(await canOpenServerKey(vault, referenceId)).toBe(true);

    // 3. Completed rotation v1 -> v2: stale reviewed v1 binding MUST refuse conflict with zero effects.
    const versionAfterRotate = await rotateServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
      referenceId,
    });
    expect(versionAfterRotate).toBe(2);
    expect(
      controlStoreFor(fixture.core).read((tx) => inspectServerProviderKeyBindingInTx(tx, secretRef))
    ).toEqual({ secretRef, state: 'active', materialVersion: 2 });

    expect(() =>
      controlStoreFor(fixture.core).write((tx) =>
        withdrawServerProviderKeyInTx(tx, {
          secretRef,
          expectedBinding: inspectedV1,
          actor: actorRef,
          now: new Date().toISOString(),
        })
      )
    ).toThrowError(expect.objectContaining({ code: 'conflict' }));
    expect(await canOpenServerKey(vault, referenceId)).toBe(true);
    expect(
      await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, { referenceId })
    ).toEqual({ authorized: true });

    // 4. Exact winning withdrawal at v2 revokes reference, deletes material, refuses actual use, and confirms erasure.
    const withdrawn = controlStoreFor(fixture.core).write((tx) =>
      withdrawServerProviderKeyInTx(tx, {
        secretRef,
        expectedBinding: { secretRef, state: 'active', materialVersion: 2 },
        actor: actorRef,
        now: new Date().toISOString(),
      })
    );
    expect(withdrawn).toEqual({
      referenceId,
      secretRef,
      previousState: 'active',
      previousMaterialVersion: 2,
      withdrewActiveKey: true,
      revokedGrantIds: [],
    });

    const afterItem = await readVaultItem(fixture.dataRoot, { ownerScope: 'server' }, referenceId);
    expect(afterItem?.reference.status).toBe('revoked');
    expect(afterItem?.reference.endedAt).not.toBeNull();
    expect(afterItem?.reference.endedReason).toBe('withdrawn');
    expect(afterItem?.materialVersion).toBeNull();
    expect(await canOpenServerKey(vault, referenceId)).toBe(false);
    expect(
      await checkServerProviderVaultEligibilityOffMain(fixture.dataRoot, { referenceId })
    ).toEqual({ authorized: false, code: 'reference-revoked' });
    expect(await vault.backend().erase({ referenceId, owner: { ownerScope: 'server' } })).toBe(
      true
    );
    expect(
      controlStoreFor(fixture.core).read((tx) => inspectServerProviderKeyBindingInTx(tx, secretRef))
    ).toEqual({ secretRef, state: 'revoked' });
  });

  it('handles proved absent and revoked states separately from malformed, damaged, subscription, and missing-table owners', async () => {
    const userId = allocateEntityId('usr');
    const actorRef = { kind: 'user' as const, id: userId };
    const fixture = createStorageFixture([userId]);
    storageFixtures.push(fixture);
    seedFixtureUsers(fixture);
    initializeFixturePolicy(fixture);
    const vault = createVaultUnlockState(fixture);
    activeVaults.push(vault);
    await vault.unlock({ masterKey: randomBytes(32) });

    // 1. Proved absence.
    const absentRef = `vault://${allocateEntityId('vault')}`;
    expect(
      controlStoreFor(fixture.core).read((tx) => inspectServerProviderKeyBindingInTx(tx, absentRef))
    ).toEqual({ secretRef: absentRef, state: 'absent' });
    expect(
      controlStoreFor(fixture.core).write((tx) =>
        withdrawServerProviderKeyInTx(tx, {
          secretRef: absentRef,
          expectedBinding: { secretRef: absentRef, state: 'absent' },
          actor: actorRef,
          now: new Date().toISOString(),
        })
      )
    ).toMatchObject({ previousState: 'absent', withdrewActiveKey: false });
    expect(() =>
      controlStoreFor(fixture.core).write((tx) =>
        withdrawServerProviderKeyInTx(tx, {
          secretRef: absentRef,
          expectedBinding: { secretRef: absentRef, state: 'active', materialVersion: 1 },
          actor: actorRef,
          now: new Date().toISOString(),
        })
      )
    ).toThrowError(expect.objectContaining({ code: 'conflict' }));

    // 2. Proved revocation without material.
    const revoked = await storeServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
    });
    await revokeVaultReferenceOffMain(fixture.dataRoot, {
      referenceId: revoked.referenceId,
      owner: { ownerScope: 'server' },
      actor: actorRef,
    });
    expect(
      controlStoreFor(fixture.core).read((tx) =>
        inspectServerProviderKeyBindingInTx(tx, revoked.secretRef)
      )
    ).toEqual({ secretRef: revoked.secretRef, state: 'revoked' });
    expect(
      controlStoreFor(fixture.core).write((tx) =>
        withdrawServerProviderKeyInTx(tx, {
          secretRef: revoked.secretRef,
          expectedBinding: { secretRef: revoked.secretRef, state: 'revoked' },
          actor: actorRef,
          now: new Date().toISOString(),
        })
      )
    ).toMatchObject({ previousState: 'revoked', withdrewActiveKey: false });

    // 3. Mismatched secretRef binding refuses conflict without touching target key.
    const active = await storeServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
    });
    expect(() =>
      controlStoreFor(fixture.core).write((tx) =>
        withdrawServerProviderKeyInTx(tx, {
          secretRef: active.secretRef,
          expectedBinding: { secretRef: absentRef, state: 'active', materialVersion: 1 },
          actor: actorRef,
          now: new Date().toISOString(),
        })
      )
    ).toThrowError(expect.objectContaining({ code: 'conflict' }));
    expect(await canOpenServerKey(vault, active.referenceId)).toBe(true);

    // 4. Wrong secret_kind ('api-key') refuses recovery_required.
    const wrongKind = await storeServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
      secretKind: 'api-key',
      displayName: 'Non-provider server key',
    });
    expect(() =>
      controlStoreFor(fixture.core).read((tx) =>
        inspectServerProviderKeyBindingInTx(tx, wrongKind.secretRef)
      )
    ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));

    // 5. Subscription OAuth reference refuses recovery_required and stays active/resolvable.
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'owner-guard' };
    const subNowIso = new Date().toISOString();
    await createSubscriptionAccountOffMain(fixture.dataRoot, {
      expectedReadSet: await readSubscriptionBase(fixture.dataRoot, pair),
      subscriptionProviderId: pair.subscriptionProviderId,
      accountSlotId: pair.accountSlotId,
      nowIso: subNowIso,
      displayName: 'Owner Guard Sub',
      actor: actorRef,
    });
    const subRefId = allocateEntityId('vault');
    await vault.backend().store(
      {
        referenceId: subRefId,
        metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
        material: randomBytes(48),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(fixture.dataRoot, {
          actor: actorRef,
          ownerScope: 'server',
          referenceId: subRefId,
          displayName: 'Provider subscription credential',
          secretKind: 'provider-subscription-oauth',
          sealed,
          subscriptionObservation: {
            pair,
            status: 'logged_in',
            nowIso: subNowIso,
          },
        });
        return created.reference;
      }
    );
    expect(() =>
      controlStoreFor(fixture.core).read((tx) =>
        inspectServerProviderKeyBindingInTx(tx, `vault://${subRefId}`)
      )
    ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));
    expect(await canOpenServerKey(vault, subRefId)).toBe(true);

    // 6. Active provider-api-key missing vault_material refuses recovery_required.
    const missingMaterial = await storeServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
    });
    fixture.core
      .prepare(`DELETE FROM vault_material WHERE reference_id = ?`)
      .run(missingMaterial.referenceId);
    expect(() =>
      controlStoreFor(fixture.core).read((tx) =>
        inspectServerProviderKeyBindingInTx(tx, missingMaterial.secretRef)
      )
    ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));

    // 7. Orphan vault_material without vault_references refuses recovery_required (not absent).
    const orphan = await storeServerKeyThroughOwner({
      dataRoot: fixture.dataRoot,
      vault,
      actorRef,
    });
    fixture.core
      .prepare(`DELETE FROM vault_references WHERE reference_id = ?`)
      .run(orphan.referenceId);
    expect(() =>
      controlStoreFor(fixture.core).read((tx) =>
        inspectServerProviderKeyBindingInTx(tx, orphan.secretRef)
      )
    ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));

    // 8. Missing Vault tables refuses recovery_required (never silently skipped).
    const emptyDb = new Database(':memory:');
    try {
      expect(() =>
        controlStoreFor(emptyDb).read((tx) => inspectServerProviderKeyBindingInTx(tx, absentRef))
      ).toThrowError(expect.objectContaining({ code: 'recovery_required' }));
    } finally {
      emptyDb.close();
    }
  });
});

describe('Decision 9022 real composed CoreClient end-to-end controls', () => {
  it('refuses unauthenticated config.read and config.apply on server mode without disclosing providerKeyBinding or mutating state', async () => {
    const serverBoot = await bootRealComposedCore('server');
    const bootstrap = await ensureServerBootstrapTokenForStartup({ dataRoot: serverBoot.dataRoot });
    expect(bootstrap).not.toBeNull();
    await serverBoot.client.operations['bootstrap.consume']({
      token: bootstrap!.token,
      ownerUserId: allocateEntityId('usr'),
      email: 'unauth-check-admin@example.invalid',
      password: 'ServerAdminPassword123!',
      displayName: 'Server Admin',
      tokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const signInRes = await serverBoot.app.fetch(
      new Request('http://localhost/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'unauth-check-admin@example.invalid',
          password: 'ServerAdminPassword123!',
        }),
      })
    );
    expect(signInRes.status).toBe(200);
    const sessionCookie = (signInRes.headers.get('set-cookie') ?? '')
      .split(',')
      .map((part) => part.split(';')[0]?.trim())
      .filter((pair): pair is string => Boolean(pair && pair.includes('=')))
      .join('; ');
    const adminClient = createCoreClient({
      baseUrl: 'http://localhost',
      headers: { cookie: sessionCookie },
      fetch: async (input, init) => serverBoot.app.fetch(new Request(input, init)),
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_unauth',
    };
    const refId = allocateEntityId('vault');
    const secretRef = `vault://${refId}`;
    const providerText = vaultKeyProviderText('prov_unauth', 'Server Bound Provider', secretRef);
    const initialRead = await adminClient.operations['config.read']({ key: providerKey });
    const createSet = await reviewConfigSet(adminClient.operations, {
      key: providerKey,
      text: providerText,
      remove: false,
      expectedReadSet: initialRead.readSet,
    });
    await adminClient.operations['config.apply']({
      requestId: randomUUID(),
      key: providerKey,
      expectedReadSet: createSet,
      text: providerText,
      remove: false,
      reason: 'Seed key-backed provider before unauthenticated probes',
      initialProviderApiKey: `unauth-probe-secret-${randomUUID()}`,
    });
    const beforeUnauth = ConfigReadResponseSchema.parse(
      await adminClient.operations['config.read']({ key: providerKey })
    );
    expect(beforeUnauth.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });

    const readRes = await serverBoot.app.fetch(
      new Request('http://localhost/api/app/operations/config.read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: providerKey }),
      })
    );
    expect(readRes.status).toBe(401);
    const readText = await readRes.text();
    expect(readText).not.toContain('providerKeyBinding');
    expect(readText).not.toContain(secretRef);

    const applyRes = await serverBoot.app.fetch(
      new Request('http://localhost/api/app/operations/config.apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: randomUUID(),
          key: providerKey,
          expectedReadSet: beforeUnauth.readSet,
          text: null,
          remove: true,
          reason: 'Unauthorized removal attempt',
        }),
      })
    );
    expect(applyRes.status).toBe(401);

    const afterUnauth = ConfigReadResponseSchema.parse(
      await adminClient.operations['config.read']({ key: providerKey })
    );
    expect(afterUnauth.currentRevisionId).toBe(beforeUnauth.currentRevisionId);
    expect(afterUnauth.providerKeyBinding).toEqual(beforeUnauth.providerKeyBinding);
  });

  it('rejects unknown fields on expectedProviderKey at the real HTTP wire boundary with zero effects', async () => {
    const boot = await bootRealComposedCore('local');
    const { secretRef } = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_wire_strict',
    };

    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    const created = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_wire_strict', 'Strict Wire Provider', secretRef),
        remove: false,
        reason: 'Create provider for strict wire test',
        requestId: randomUUID(),
      })
    );
    const postCreateRead = await boot.client.operations['config.read']({ key: providerKey });
    const badWireReqId = randomUUID();
    expect(postCreateRead.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });

    const badRes = await boot.app.fetch(
      new Request('http://localhost/api/app/operations/config.apply', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': badWireReqId,
        },
        body: JSON.stringify({
          key: providerKey,
          expectedReadSet: postCreateRead.readSet,
          text: null,
          remove: true,
          reason: 'Send unknown field in expectedProviderKey',
          expectedProviderKey: {
            ...postCreateRead.providerKeyBinding,
            unexpectedField: 'nope',
          },
        }),
      })
    );
    expect(badRes.status).toBe(400);

    const readAfter = await boot.client.operations['config.read']({ key: providerKey });
    expect(readAfter.currentRevisionId).toBe(created.revisionId);
    expect(readAfter.selectedRevision?.removed).toBe(false);
    const wireDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const receiptCount = (
        wireDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(badWireReqId) as { readonly c: number }
      ).c;
      const auditCount = (
        wireDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(badWireReqId) as { readonly c: number }
      ).c;
      const decisionCount = (
        wireDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${badWireReqId}%`) as { readonly c: number }
      ).c;
      expect(receiptCount).toBe(0);
      expect(auditCount).toBe(0);
      expect(decisionCount).toBe(0);
    } finally {
      wireDb.close();
    }
  });

  it('saves on a fileless S2 provider via SQLite head and refuses stale saves on profile change, removal, and mixed roots at the write boundary', async () => {
    const boot = await bootRealComposedCore('local');
    const firstKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const secondKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_fileless',
    };

    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    const created = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_fileless', 'Fileless Provider', firstKey.secretRef),
        remove: false,
        reason: 'Create fileless S2 provider profile',
        requestId: randomUUID(),
      })
    );

    const providersDir = join(boot.dataRoot, 'config', 'providers');
    const providerFilesOnDisk = existsSync(providersDir) ? readdirSync(providersDir) : [];
    expect(providerFilesOnDisk).toEqual([]);

    // 1. Real fileless save succeeds through SQLite provider/<id> head and rotates key v1 -> v2.
    const saved = await boot.client.operations['vault.provider-api-key-set']({
      providerId: 'prov_fileless',
      expectedSecretRef: firstKey.secretRef,
      apiKey: 'fixture-nonsecret-placeholder-v2',
    });
    expect(saved).toEqual({ configured: true, providerId: 'prov_fileless' });
    const firstAfterSave = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      firstKey.referenceId
    );
    expect(firstAfterSave?.reference.currentVersion).toBe(2);
    expect(firstAfterSave?.materialVersion).toBe(2);
    expect(await canOpenServerKey(boot.vault, firstKey.referenceId)).toBe(true);

    // 2. Profile switches to secondKey: stale save for firstKey refuses at both public and write boundaries.
    const readBeforeSwitch = await boot.client.operations['config.read']({ key: providerKey });
    const switched = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: readBeforeSwitch.readSet,
        text: vaultKeyProviderText(
          'prov_fileless',
          'Fileless Provider Switched',
          secondKey.secretRef
        ),
        remove: false,
        reason: 'Switch provider secretRef to second key',
        requestId: randomUUID(),
      })
    );

    await expect(
      boot.client.operations['vault.provider-api-key-set']({
        providerId: 'prov_fileless',
        expectedSecretRef: firstKey.secretRef,
        apiKey: 'fixture-nonsecret-stale-switch',
      })
    ).rejects.toMatchObject({ status: 409, code: 'provider_api_key_reference_changed' });

    // Write-boundary stale advance refusal when profile switched away from firstKey.
    const firstBeforeStaleWrite = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      firstKey.referenceId
    );
    await expect(
      boot.vault
        .backend()
        .rotate(
          { reference: firstBeforeStaleWrite!.reference, material: randomBytes(48) },
          (currentVersion, sealed) =>
            advanceVaultReferenceOffMain(boot.dataRoot, {
              referenceId: firstKey.referenceId,
              owner: { ownerScope: 'server' },
              actor: boot.actorRef,
              currentVersion,
              expectedWriterGeneration:
                firstBeforeStaleWrite!.reference.credentialWriter?.generation ?? 0,
              sealed,
              providerKeyBinding: {
                providerId: 'prov_fileless',
                expectedRevisionId: created.revisionId,
                expectedSecretRef: firstKey.secretRef,
              },
            })
        )
    ).rejects.toMatchObject({
      status: 409,
      code: 'vault_reference_conflict',
      storageCheck: 'provider-key-profile-changed',
    });

    // Write-boundary stale create refusal when profile does not bind an uncreated reference.
    const staleCreateRefId = allocateEntityId('vault');
    await expect(
      boot.vault.backend().store(
        {
          referenceId: staleCreateRefId,
          metadata: { ownerScope: 'server' },
          material: randomBytes(48),
        },
        async (_version, sealed) => {
          const createdRef = await createVaultReferenceOffMain(boot.dataRoot, {
            referenceId: staleCreateRefId,
            actor: boot.actorRef,
            ownerScope: 'server',
            displayName: 'Provider API key',
            secretKind: 'provider-api-key',
            sealed,
            providerKeyBinding: {
              providerId: 'prov_fileless',
              expectedRevisionId: switched.revisionId,
              expectedSecretRef: `vault://${staleCreateRefId}`,
            },
          });
          return createdRef.reference;
        }
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'vault_reference_conflict',
      storageCheck: 'provider-key-profile-changed',
    });
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, staleCreateRefId)
    ).toBeUndefined();
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, firstKey.referenceId))
        ?.reference.currentVersion
    ).toBe(2);

    // 3. Profile removed (with required reviewed binding): secondKey is withdrawn atomically,
    //    and stale save refuses at both public and worker write boundaries (create & advance).
    const readBeforeRemove = await boot.client.operations['config.read']({ key: providerKey });
    expect(readBeforeRemove.providerKeyBinding).toEqual({
      secretRef: secondKey.secretRef,
      state: 'active',
      materialVersion: 1,
    });
    const removedProfile = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: readBeforeRemove.readSet,
        text: null,
        remove: true,
        reason: 'Remove provider before stale save',
        requestId: randomUUID(),
        expectedProviderKey: readBeforeRemove.providerKeyBinding,
      })
    );
    expect(removedProfile.removed).toBe(true);
    expect(removedProfile.externalErasure).toEqual({
      status: 'confirmed',
      referenceId: secondKey.referenceId,
    });
    const secondAfterRemove = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      secondKey.referenceId
    );
    expect(secondAfterRemove?.reference.status).toBe('revoked');
    expect(secondAfterRemove?.materialVersion).toBeNull();

    await expect(
      boot.client.operations['vault.provider-api-key-set']({
        providerId: 'prov_fileless',
        expectedSecretRef: secondKey.secretRef,
        apiKey: 'fixture-nonsecret-stale-removed',
      })
    ).rejects.toMatchObject({ status: 404, code: 'provider_not_found' });

    // Worker write-boundary create refusal on removed profile (reaches Storage Worker tx).
    const removedCreateRefId = allocateEntityId('vault');
    await expect(
      boot.vault.backend().store(
        {
          referenceId: removedCreateRefId,
          metadata: { ownerScope: 'server' },
          material: randomBytes(48),
        },
        async (_version, sealed) => {
          const createdRef = await createVaultReferenceOffMain(boot.dataRoot, {
            referenceId: removedCreateRefId,
            actor: boot.actorRef,
            ownerScope: 'server',
            displayName: 'Provider API key',
            secretKind: 'provider-api-key',
            sealed,
            providerKeyBinding: {
              providerId: 'prov_fileless',
              expectedRevisionId: switched.revisionId,
              expectedSecretRef: `vault://${removedCreateRefId}`,
            },
          });
          return createdRef.reference;
        }
      )
    ).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
      storageCheck: 'provider-key-profile-removed',
    });
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, removedCreateRefId)
    ).toBeUndefined();

    // Worker write-boundary advance refusal on removed profile using still-active firstKey so
    // backend.rotate seals and genuinely invokes advanceVaultReferenceOffMain in the Storage Worker.
    const firstBeforeRemovedAdvance = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      firstKey.referenceId
    );
    await expect(
      boot.vault
        .backend()
        .rotate(
          { reference: firstBeforeRemovedAdvance!.reference, material: randomBytes(48) },
          (currentVersion, sealed) =>
            advanceVaultReferenceOffMain(boot.dataRoot, {
              referenceId: firstKey.referenceId,
              owner: { ownerScope: 'server' },
              actor: boot.actorRef,
              currentVersion,
              expectedWriterGeneration:
                firstBeforeRemovedAdvance!.reference.credentialWriter?.generation ?? 0,
              sealed,
              providerKeyBinding: {
                providerId: 'prov_fileless',
                expectedRevisionId: created.revisionId,
                expectedSecretRef: firstKey.secretRef,
              },
            })
        )
    ).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
      storageCheck: 'provider-key-profile-removed',
    });
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, firstKey.referenceId))
        ?.reference.currentVersion
    ).toBe(2);

    // 4. Mixed root refusal: planting legacy config/server.jsonc fails closed without reading legacy files.
    writeFileSync(join(boot.dataRoot, 'config', 'server.jsonc'), '{}\n');
    await expect(
      boot.client.operations['vault.provider-api-key-set']({
        providerId: 'prov_fileless',
        expectedSecretRef: secondKey.secretRef,
        apiKey: 'fixture-nonsecret-mixed-root',
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'unconverted_root_requires_stopped_conversion',
    });
    expect(Boolean(created.revisionId)).toBe(true);
  });

  it('refuses stale selected revision across A->B->A replacement and tampered provider body identity or digest with zero Vault mutation', async () => {
    const boot = await bootRealComposedCore('local');
    const firstKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const secondKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const thirdKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const fourthKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });

    // 1. A -> B -> A replacement: same secretRef returns at rev3, but stale rev1 must refuse at the write boundary while current rev3 succeeds.
    const abaKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_aba',
    };
    const abaInit = await boot.client.operations['config.read']({ key: abaKey });
    const rev1 = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: abaKey,
        expectedReadSet: abaInit.readSet,
        text: vaultKeyProviderText('prov_aba', 'ABA v1', firstKey.secretRef),
        remove: false,
        reason: 'Create ABA provider rev 1 (A)',
        requestId: randomUUID(),
      })
    );
    const rev2 = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: abaKey,
        expectedReadSet: rev1.readSet!,
        text: vaultKeyProviderText('prov_aba', 'ABA v2', secondKey.secretRef),
        remove: false,
        reason: 'Replace ABA provider rev 2 (B)',
        requestId: randomUUID(),
      })
    );
    const rev3 = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: abaKey,
        expectedReadSet: rev2.readSet!,
        text: vaultKeyProviderText('prov_aba', 'ABA v3', firstKey.secretRef),
        remove: false,
        reason: 'Replace ABA provider rev 3 (back to A)',
        requestId: randomUUID(),
      })
    );

    const firstBeforeStaleAba = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      firstKey.referenceId
    );
    await expect(
      boot.vault
        .backend()
        .rotate(
          { reference: firstBeforeStaleAba!.reference, material: randomBytes(48) },
          (currentVersion, sealed) =>
            advanceVaultReferenceOffMain(boot.dataRoot, {
              referenceId: firstKey.referenceId,
              owner: { ownerScope: 'server' },
              actor: boot.actorRef,
              currentVersion,
              expectedWriterGeneration:
                firstBeforeStaleAba!.reference.credentialWriter?.generation ?? 0,
              sealed,
              providerKeyBinding: {
                providerId: 'prov_aba',
                expectedRevisionId: rev1.revisionId,
                expectedSecretRef: firstKey.secretRef,
              },
            })
        )
    ).rejects.toMatchObject({
      status: 409,
      code: 'vault_reference_conflict',
      storageCheck: 'provider-key-profile-changed',
    });
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, firstKey.referenceId))
        ?.reference.currentVersion
    ).toBe(1);

    // Current selected revision rev3 succeeds (v1 -> v2).
    await boot.vault
      .backend()
      .rotate(
        { reference: firstBeforeStaleAba!.reference, material: randomBytes(48) },
        (currentVersion, sealed) =>
          advanceVaultReferenceOffMain(boot.dataRoot, {
            referenceId: firstKey.referenceId,
            owner: { ownerScope: 'server' },
            actor: boot.actorRef,
            currentVersion,
            expectedWriterGeneration:
              firstBeforeStaleAba!.reference.credentialWriter?.generation ?? 0,
            sealed,
            providerKeyBinding: {
              providerId: 'prov_aba',
              expectedRevisionId: rev3.revisionId,
              expectedSecretRef: firstKey.secretRef,
            },
          })
      );
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, firstKey.referenceId))
        ?.reference.currentVersion
    ).toBe(2);

    // 2. Tampered config_provider_bodies.provider_id (even with matching recomputed digest) refuses at both public and write boundaries.
    const badIdKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_bad_id',
    };
    const badIdInit = await boot.client.operations['config.read']({ key: badIdKey });
    const badIdRev = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: badIdKey,
        expectedReadSet: badIdInit.readSet,
        text: vaultKeyProviderText('prov_bad_id', 'Bad ID Provider', thirdKey.secretRef),
        remove: false,
        reason: 'Create provider for provider_id mismatch check',
        requestId: randomUUID(),
      })
    );
    tamperProviderBodyIdWithMatchingDigest(
      boot.dataRoot,
      badIdKey,
      badIdRev.revisionId,
      'prov_other_id',
      'Bad ID Provider',
      thirdKey.secretRef
    );

    await expect(
      boot.client.operations['vault.provider-api-key-set']({
        providerId: 'prov_bad_id',
        expectedSecretRef: thirdKey.secretRef,
        apiKey: 'fixture-nonsecret-bad-id',
      })
    ).rejects.toMatchObject({ status: 409, code: 'provider_configuration_invalid' });

    const thirdBeforeTamper = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      thirdKey.referenceId
    );
    await expect(
      boot.vault
        .backend()
        .rotate(
          { reference: thirdBeforeTamper!.reference, material: randomBytes(48) },
          (currentVersion, sealed) =>
            advanceVaultReferenceOffMain(boot.dataRoot, {
              referenceId: thirdKey.referenceId,
              owner: { ownerScope: 'server' },
              actor: boot.actorRef,
              currentVersion,
              expectedWriterGeneration:
                thirdBeforeTamper!.reference.credentialWriter?.generation ?? 0,
              sealed,
              providerKeyBinding: {
                providerId: 'prov_bad_id',
                expectedRevisionId: badIdRev.revisionId,
                expectedSecretRef: thirdKey.secretRef,
              },
            })
        )
    ).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
      storageCheck: 'provider-config-body-invalid',
    });
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, thirdKey.referenceId))
        ?.reference.currentVersion
    ).toBe(1);

    // 3. Tampered config_revisions.document_digest (with intact provider_id) refuses at both public and write boundaries.
    const badDigestKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_bad_digest',
    };
    const badDigestInit = await boot.client.operations['config.read']({ key: badDigestKey });
    const badDigestRev = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: badDigestKey,
        expectedReadSet: badDigestInit.readSet,
        text: vaultKeyProviderText('prov_bad_digest', 'Bad Digest Provider', fourthKey.secretRef),
        remove: false,
        reason: 'Create provider for digest mismatch check',
        requestId: randomUUID(),
      })
    );
    const intentionalBadDigest =
      'sha256:0000000000000000000000000000000000000000000000000000000000000000';
    tamperConfigRevisionDigest(
      boot.dataRoot,
      badDigestKey,
      badDigestRev.revisionId,
      intentionalBadDigest
    );
    const verifyDigestOnlyDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const intactBody = verifyDigestOnlyDb
        .prepare(
          `SELECT provider_id FROM config_provider_bodies
           WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider'
             AND instance_id = ? AND revision_id = ?`
        )
        .get('prov_bad_digest', badDigestRev.revisionId) as
        | { readonly provider_id: string }
        | undefined;
      expect(intactBody?.provider_id).toBe('prov_bad_digest');
    } finally {
      verifyDigestOnlyDb.close();
    }

    await expect(
      boot.client.operations['vault.provider-api-key-set']({
        providerId: 'prov_bad_digest',
        expectedSecretRef: fourthKey.secretRef,
        apiKey: 'fixture-nonsecret-bad-digest',
      })
    ).rejects.toMatchObject({ status: 409, code: 'provider_configuration_invalid' });

    const fourthBeforeTamper = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      fourthKey.referenceId
    );
    await expect(
      boot.vault
        .backend()
        .rotate(
          { reference: fourthBeforeTamper!.reference, material: randomBytes(48) },
          (currentVersion, sealed) =>
            advanceVaultReferenceOffMain(boot.dataRoot, {
              referenceId: fourthKey.referenceId,
              owner: { ownerScope: 'server' },
              actor: boot.actorRef,
              currentVersion,
              expectedWriterGeneration:
                fourthBeforeTamper!.reference.credentialWriter?.generation ?? 0,
              sealed,
              providerKeyBinding: {
                providerId: 'prov_bad_digest',
                expectedRevisionId: badDigestRev.revisionId,
                expectedSecretRef: fourthKey.secretRef,
              },
            })
        )
    ).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
      storageCheck: 'provider-config-body-invalid',
    });
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, fourthKey.referenceId))
        ?.reference.currentVersion
    ).toBe(1);

    // Tampered digest also blocks uncreated createVaultReferenceOffMain at write boundary.
    const tamperCreateRefId = allocateEntityId('vault');
    await expect(
      boot.vault.backend().store(
        {
          referenceId: tamperCreateRefId,
          metadata: { ownerScope: 'server' },
          material: randomBytes(48),
        },
        async (_version, sealed) => {
          const createdRef = await createVaultReferenceOffMain(boot.dataRoot, {
            referenceId: tamperCreateRefId,
            actor: boot.actorRef,
            ownerScope: 'server',
            displayName: 'Provider API key',
            secretKind: 'provider-api-key',
            sealed,
            providerKeyBinding: {
              providerId: 'prov_bad_digest',
              expectedRevisionId: badDigestRev.revisionId,
              expectedSecretRef: `vault://${tamperCreateRefId}`,
            },
          });
          return createdRef.reference;
        }
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
      storageCheck: 'provider-config-body-invalid',
    });
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, tamperCreateRefId)
    ).toBeUndefined();
  });

  it('refuses public config.read and config.apply removal independently on matching-digest wrong provider_id damage with zero effects vs intact control', async () => {
    const boot = await bootRealComposedCore('local');
    const readDamagedKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const removeDamagedKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const intactKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });

    const readDamagedProviderKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_bad_id_read',
    };
    const removeDamagedProviderKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_bad_id_remove',
    };
    const intactProviderKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_intact_id',
    };

    const createAndRead = async (key: ConfigEntityKey, displayName: string, secretRef: string) => {
      const init = await boot.client.operations['config.read']({ key });
      const created = await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key,
          expectedReadSet: init.readSet,
          text: vaultKeyProviderText(key.instanceId, displayName, secretRef),
          remove: false,
          reason: `Create ${key.instanceId}`,
          requestId: randomUUID(),
        })
      );
      const authorizedRead = await boot.client.operations['config.read']({ key });
      expect(authorizedRead.providerKeyBinding).toEqual({
        secretRef,
        state: 'active',
        materialVersion: 1,
      });
      return { created, authorizedRead };
    };

    const readDamaged = await createAndRead(
      readDamagedProviderKey,
      'Bad ID Read Provider',
      readDamagedKey.secretRef
    );
    const removeDamaged = await createAndRead(
      removeDamagedProviderKey,
      'Bad ID Remove Provider',
      removeDamagedKey.secretRef
    );
    const intact = await createAndRead(
      intactProviderKey,
      'Intact ID Provider',
      intactKey.secretRef
    );

    tamperProviderBodyIdWithMatchingDigest(
      boot.dataRoot,
      readDamagedProviderKey,
      readDamaged.created.revisionId,
      'prov_other_id',
      'Bad ID Read Provider',
      readDamagedKey.secretRef
    );
    tamperProviderBodyIdWithMatchingDigest(
      boot.dataRoot,
      removeDamagedProviderKey,
      removeDamaged.created.revisionId,
      'prov_other_id',
      'Bad ID Remove Provider',
      removeDamagedKey.secretRef
    );

    // 1. Public config.read refuses matching-digest wrong provider_id with 409 recovery_required and no returned binding.
    let readOutcome:
      | { readonly accepted: true; readonly bindingPresent: boolean }
      | { readonly accepted: false; readonly status?: unknown; readonly code?: unknown };
    try {
      const res = await boot.client.operations['config.read']({ key: readDamagedProviderKey });
      readOutcome = { accepted: true, bindingPresent: Boolean(res.providerKeyBinding) };
    } catch (error) {
      readOutcome = {
        accepted: false,
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }

    // 2. Public config.apply removal using pre-damage authorized read binding refuses 409 recovery_required with zero effects.
    const badIdRemoveReqId = randomUUID();
    let removeOutcome:
      | { readonly removed: true; readonly externalErasure?: unknown }
      | { readonly removed: false; readonly status?: unknown; readonly code?: unknown };
    try {
      const res = await boot.client.operations['config.apply']({
        key: removeDamagedProviderKey,
        expectedReadSet: removeDamaged.authorizedRead.readSet,
        text: null,
        remove: true,
        reason: 'Attempt removal of matching-digest wrong provider_id body',
        requestId: badIdRemoveReqId,
        expectedProviderKey: removeDamaged.authorizedRead.providerKeyBinding,
      });
      removeOutcome = { removed: true, externalErasure: res.externalErasure };
    } catch (error) {
      removeOutcome = {
        removed: false,
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }

    console.info(
      JSON.stringify({
        probe: '9022-matching-digest-wrong-provider-id-read-and-remove',
        readOutcome,
        removeOutcome,
      })
    );

    expect(readOutcome).toEqual({
      accepted: false,
      status: 409,
      code: 'recovery_required',
    });
    expect(removeOutcome).toEqual({
      removed: false,
      status: 409,
      code: 'recovery_required',
    });

    // Verify zero head, Vault, decision, Audit, receipt, or external-erasure effects on the damaged remove target.
    const vaultAfterBadIdRemove = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      removeDamagedKey.referenceId
    );
    expect(vaultAfterBadIdRemove?.reference.status).toBe('active');
    expect(vaultAfterBadIdRemove?.reference.endedAt).toBeNull();
    expect(vaultAfterBadIdRemove?.reference.currentVersion).toBe(1);
    expect(vaultAfterBadIdRemove?.materialVersion).toBe(1);
    expect(await canOpenServerKey(boot.vault, removeDamagedKey.referenceId)).toBe(true);
    expect(await canOpenServerKey(boot.vault, readDamagedKey.referenceId)).toBe(true);

    const verifyDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const headRow = verifyDb
        .prepare(
          `SELECT revision_id FROM config_heads
           WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider' AND instance_id = ?`
        )
        .get('prov_bad_id_remove') as { readonly revision_id: string } | undefined;
      const tombstones = (
        verifyDb
          .prepare(
            `SELECT COUNT(*) AS c FROM config_revisions
             WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider'
               AND instance_id = 'prov_bad_id_remove' AND removed = 1`
          )
          .get() as { readonly c: number }
      ).c;
      const receipts = (
        verifyDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(badIdRemoveReqId) as { readonly c: number }
      ).c;
      const audits = (
        verifyDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(badIdRemoveReqId) as { readonly c: number }
      ).c;
      const decisions = (
        verifyDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${badIdRemoveReqId}%`) as { readonly c: number }
      ).c;
      const materialRows = (
        verifyDb
          .prepare(`SELECT COUNT(*) AS c FROM vault_material WHERE reference_id = ?`)
          .get(removeDamagedKey.referenceId) as { readonly c: number }
      ).c;
      expect(headRow?.revision_id).toBe(removeDamaged.created.revisionId);
      expect(tombstones).toBe(0);
      expect(receipts).toBe(0);
      expect(audits).toBe(0);
      expect(decisions).toBe(0);
      expect(materialRows).toBe(1);
    } finally {
      verifyDb.close();
    }

    // 3. Intact control: config.read returns active binding and config.apply removes + erases cleanly.
    const intactReadAfter = await boot.client.operations['config.read']({
      key: intactProviderKey,
    });
    expect(intactReadAfter.providerKeyBinding).toEqual({
      secretRef: intactKey.secretRef,
      state: 'active',
      materialVersion: 1,
    });
    const intactRemoved = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key: intactProviderKey,
          expectedReadSet: intact.authorizedRead.readSet,
          text: null,
          remove: true,
          reason: 'Remove intact control provider',
          requestId: randomUUID(),
          expectedProviderKey: intact.authorizedRead.providerKeyBinding,
        })
      )
    );
    expect(intactRemoved.removed).toBe(true);
    expect(intactRemoved.externalErasure).toEqual({
      status: 'confirmed',
      referenceId: intactKey.referenceId,
    });
    expect(await canOpenServerKey(boot.vault, intactKey.referenceId)).toBe(false);
  });

  it('keeps the authored route and withdraws the Provider key when external erasure is unknown', async () => {
    const boot = await bootRealComposedCore('local');
    const { referenceId, secretRef } = await storeServerKeyThroughOwner(boot);
    const ops = boot.client.operations;
    const key: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_erasure',
    };
    const initial = await ops['config.read']({ key });
    await ops['config.apply'](
      await reviewConfigWrite(ops, {
        key,
        expectedReadSet: initial.readSet,
        text: vaultKeyProviderText(key.instanceId, 'Route Provider', secretRef),
        remove: false,
        reason: 'Bind the route Provider to its key.',
        requestId: randomUUID(),
      })
    );
    const gateway: ConfigEntityKey = { ...key, kind: 'gateway', instanceId: 'default' };
    const base = await ops['config.read']({ key: gateway });
    const route = { id: 'r1', providerProfileId: key.instanceId, providerModel: 'gpt-5' };
    const candidate = {
      key: gateway,
      expectedRevisionId: base.currentRevisionId,
      text: JSON.stringify({
        schemaVersion: 1,
        requiredFeatures: ['gateway.routing.v1'],
        enabled: true,
        logicalModels: [
          {
            id: 'core',
            displayName: 'Core',
            contextManagement: [{ type: 'compaction', compactThreshold: 120_000 }],
            routes: [route],
          },
        ],
      }),
      remove: false,
    };
    const preview = await ops['config.validate'](candidate);
    expect(preview.valid).toBe(true);
    const published = await ops['config.apply']({
      key: gateway,
      text: candidate.text,
      remove: false,
      expectedReadSet: selectReviewedWriteReadSet(base.readSet, preview),
      reason: 'Route Core through the bound Provider.',
      requestId: randomUUID(),
    });
    const before = await ops['config.read']({ key });
    expect(await canOpenServerKey(boot.vault, referenceId)).toBe(true);
    const removal = await ops['config.validate']({
      key,
      expectedRevisionId: before.currentRevisionId,
      text: null,
      remove: true,
    });
    expect(removal.valid).toBe(true);
    expect(removal.unavailableDependents).toEqual(['gateway.logicalModels.core.routes.r1']);
    const erase = vi
      .spyOn(boot.vault.backend(), 'erase')
      .mockRejectedValueOnce(new Error('timeout'));
    try {
      const removed = await ops['config.apply']({
        key,
        expectedReadSet: selectReviewedWriteReadSet(before.readSet, removal),
        expectedProviderKey: before.providerKeyBinding,
        text: null,
        remove: true,
        reason: 'Retire the bound Provider.',
        requestId: randomUUID(),
      });
      expect(removed.externalErasure).toEqual({ status: 'unknown', referenceId });
      expect(await ops['config.read']({ key })).toMatchObject({
        currentRevisionId: removed.revisionId,
        selectedRevision: { removed: true },
      });
      expect(await canOpenServerKey(boot.vault, referenceId)).toBe(false);
      expect(await ops['config.read']({ key: gateway })).toMatchObject({
        currentRevisionId: published.revisionId,
        document: { logicalModels: [{ id: 'core', routes: [route] }] },
        readSet: {
          dependencies: [{ kind: 'gateway-provider-route', status: 'retained-unavailable' }],
        },
      });
    } finally {
      erase.mockRestore();
    }
  });

  it('binds config.read key version through real config.apply removal, refusing stale revision and completed rotation while withdrawing exact key once', async () => {
    const boot = await bootRealComposedCore('local');
    const { referenceId, secretRef } = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_key_e2e',
    };

    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    const rev1 = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_key_e2e', 'Bound Provider v1', secretRef),
        remove: false,
        reason: 'Create bound key provider rev 1',
        requestId: randomUUID(),
      })
    );
    const readRev1 = await boot.client.operations['config.read']({ key: providerKey });

    const firstRemovalSet = await reviewConfigSet(boot.client.operations, {
      key: providerKey,
      text: null,
      remove: true,
      expectedReadSet: readRev1.readSet,
    });
    const rev2 = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: readRev1.readSet,
        text: vaultKeyProviderText('prov_key_e2e', 'Bound Provider v2', secretRef),
        remove: false,
        reason: 'Advance bound key provider to rev 2',
        requestId: randomUUID(),
      })
    );
    const readRev2V1 = await boot.client.operations['config.read']({ key: providerKey });

    const secondRemovalSet = await reviewConfigSet(boot.client.operations, {
      key: providerKey,
      text: null,
      remove: true,
      expectedReadSet: readRev2V1.readSet,
    });
    // 1. Stale revision (rev1) refusal using reviewed readRev1 pair+binding leaves head, Vault key, access, and receipt state intact.
    const staleRevReqId = randomUUID();
    let staleRevisionError: { readonly status?: unknown; readonly code?: unknown } | null = null;
    try {
      await boot.client.operations['config.apply']({
        key: providerKey,
        expectedReadSet: firstRemovalSet,
        text: null,
        remove: true,
        reason: 'Stale revision removal',
        requestId: staleRevReqId,
        ...(readRev1.providerKeyBinding
          ? { expectedProviderKey: readRev1.providerKeyBinding }
          : {}),
      });
    } catch (error) {
      staleRevisionError = {
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }

    const headAfterStaleRev = await boot.client.operations['config.read']({ key: providerKey });
    const vaultAfterStaleRev = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      referenceId
    );
    const resolveAfterStaleRev = await canOpenServerKey(boot.vault, referenceId);

    // 2. Completed rotation v1 -> v2 via real fileless vault.provider-api-key-set leaves provider head unchanged;
    //    removal using reviewed readRev2V1 pair+binding MUST refuse conflict with zero effects.
    const rotated = await boot.client.operations['vault.provider-api-key-set']({
      providerId: 'prov_key_e2e',
      expectedSecretRef: secretRef,
      apiKey: 'fixture-nonsecret-rotated-v2',
    });
    expect(rotated).toEqual({ configured: true, providerId: 'prov_key_e2e' });
    const headAfterRotate = await boot.client.operations['config.read']({ key: providerKey });
    expect(headAfterRotate.currentRevisionId).toBe(rev2.revisionId);
    expect(headAfterRotate.selectedRevision?.removed).toBe(false);

    // Record observations BEFORE deciding assertions (explicitly tracks absent read binding until S2 handoff).
    console.info(
      JSON.stringify({
        probe: '9022-real-client-removal-awaiting-s2-call-sites',
        readRev1ProviderKeyBinding: readRev1.providerKeyBinding ?? null,
        readRev2V1ProviderKeyBinding: readRev2V1.providerKeyBinding ?? null,
        headAfterRotateMatchesRev2: headAfterRotate.currentRevisionId === rev2.revisionId,
        staleRevisionError,
        vaultVersionAfterStaleRev: vaultAfterStaleRev?.reference.currentVersion ?? null,
        resolveAfterStaleRev,
      })
    );

    expect(staleRevisionError).toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect(headAfterStaleRev.currentRevisionId).toBe(rev2.revisionId);
    expect(headAfterStaleRev.selectedRevision?.removed).toBe(false);
    expect(vaultAfterStaleRev?.reference.status).toBe('active');
    expect(vaultAfterStaleRev?.materialVersion).toBe(1);
    expect(resolveAfterStaleRev).toBe(true);
    const checkDbBeforeWin = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const staleRevReceipts = (
        checkDbBeforeWin
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(staleRevReqId) as { readonly c: number }
      ).c;
      const staleRevAudits = (
        checkDbBeforeWin
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(staleRevReqId) as { readonly c: number }
      ).c;
      const staleRevDecisions = (
        checkDbBeforeWin
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${staleRevReqId}%`) as { readonly c: number }
      ).c;
      expect(staleRevReceipts).toBe(0);
      expect(staleRevAudits).toBe(0);
      expect(staleRevDecisions).toBe(0);
    } finally {
      checkDbBeforeWin.close();
    }

    // Deciding 9022 assertions: config.read binds exact key version, missing binding refuses 400,
    // stale reviewed materialVersion refuses 409 with zero decision/Audit/receipt effects.
    expect(readRev1.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });
    expect(readRev2V1.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });

    const missingBindingReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply']({
        key: providerKey,
        expectedReadSet: secondRemovalSet,
        text: null,
        remove: true,
        reason: 'Omit mandatory expectedProviderKey on vault-key removal',
        requestId: missingBindingReqId,
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    const staleMatReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply']({
        key: providerKey,
        expectedReadSet: secondRemovalSet,
        text: null,
        remove: true,
        reason: 'Removal with stale reviewed materialVersion v1 after rotation to v2',
        requestId: staleMatReqId,
        expectedProviderKey: readRev2V1.providerKeyBinding,
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    const headAfterStaleMat = await boot.client.operations['config.read']({ key: providerKey });
    expect(headAfterStaleMat.currentRevisionId).toBe(rev2.revisionId);
    expect(headAfterStaleMat.selectedRevision?.removed).toBe(false);
    const vaultAfterStaleMaterial = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      referenceId
    );
    expect(vaultAfterStaleMaterial?.reference.status).toBe('active');
    expect(vaultAfterStaleMaterial?.materialVersion).toBe(2);
    expect(await canOpenServerKey(boot.vault, referenceId)).toBe(true);

    // 3. Re-read after rotation returns reviewed v2; winning removal withdraws v2 atomically and confirms externalErasure + decision/Audit/receipt.
    const readRev2V2 = await boot.client.operations['config.read']({ key: providerKey });
    expect(readRev2V2.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 2,
    });
    const winningRemovalSet = await reviewConfigSet(boot.client.operations, {
      key: providerKey,
      text: null,
      remove: true,
      expectedReadSet: readRev2V2.readSet,
    });
    const winningReqId = randomUUID();
    const removed = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply']({
        key: providerKey,
        expectedReadSet: winningRemovalSet,
        text: null,
        remove: true,
        reason: 'Winning removal with reviewed v2 key binding',
        requestId: winningReqId,
        expectedProviderKey: readRev2V2.providerKeyBinding,
      })
    );
    expect(removed.removed).toBe(true);
    expect(removed.predecessorId).toBe(rev2.revisionId);
    expect(removed.externalErasure).toEqual({ status: 'confirmed', referenceId });

    const headAfterWin = await boot.client.operations['config.read']({ key: providerKey });
    expect(headAfterWin.currentRevisionId).toBe(removed.revisionId);
    expect(headAfterWin.selectedRevision?.removed).toBe(true);
    expect(headAfterWin.providerKeyBinding).toBeUndefined();

    const winDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const missingBindingReceipts = (
        winDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(missingBindingReqId) as { readonly c: number }
      ).c;
      const missingBindingAudits = (
        winDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(missingBindingReqId) as { readonly c: number }
      ).c;
      const missingBindingDecisions = (
        winDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${missingBindingReqId}%`) as { readonly c: number }
      ).c;
      const staleMatReceipts = (
        winDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(staleMatReqId) as { readonly c: number }
      ).c;
      const staleMatAudits = (
        winDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(staleMatReqId) as { readonly c: number }
      ).c;
      const staleMatDecisions = (
        winDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${staleMatReqId}%`) as { readonly c: number }
      ).c;
      const decisionRow = winDb
        .prepare(`SELECT decision_id, result FROM permission_decisions WHERE decision_id = ?`)
        .get(removed.decisionId) as
        | { readonly decision_id: string; readonly result: string }
        | undefined;
      const auditRow = winDb
        .prepare(
          `SELECT audit_event_id, action, outcome FROM audit_events WHERE audit_event_id = ?`
        )
        .get(removed.auditEventId) as
        | { readonly audit_event_id: string; readonly action: string; readonly outcome: string }
        | undefined;
      const receiptRow = winDb
        .prepare(`SELECT request_id, command_name FROM idempotency_requests WHERE request_id = ?`)
        .get(winningReqId) as
        | { readonly request_id: string; readonly command_name: string }
        | undefined;
      const materialRows = (
        winDb
          .prepare(`SELECT COUNT(*) AS c FROM vault_material WHERE reference_id = ?`)
          .get(referenceId) as { readonly c: number }
      ).c;
      expect(missingBindingReceipts).toBe(0);
      expect(missingBindingAudits).toBe(0);
      expect(missingBindingDecisions).toBe(0);
      expect(staleMatReceipts).toBe(0);
      expect(staleMatAudits).toBe(0);
      expect(staleMatDecisions).toBe(0);
      expect(decisionRow?.result).toBe('allow');
      expect(auditRow?.action).toBe('config.apply');
      expect(auditRow?.outcome).toBe('succeeded');
      expect(receiptRow?.command_name).toBe('config.apply.core');
      expect(materialRows).toBe(0);
    } finally {
      winDb.close();
    }

    const vaultAfterWin = await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, referenceId);
    expect(vaultAfterWin?.reference.status).toBe('revoked');
    expect(vaultAfterWin?.reference.endedAt).not.toBeNull();
    expect(vaultAfterWin?.materialVersion).toBeNull();
    expect(await canOpenServerKey(boot.vault, referenceId)).toBe(false);
    expect(
      await checkServerProviderVaultEligibilityOffMain(boot.dataRoot, { referenceId })
    ).toEqual({ authorized: false, code: 'reference-revoked' });

    // 4. Exact replay of the winning removal NEVER withdraws a later recreated provider key.
    const laterKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const readTombstone = await boot.client.operations['config.read']({ key: providerKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: readTombstone.readSet,
        text: vaultKeyProviderText('prov_key_e2e', 'Recreated Provider', laterKey.secretRef),
        remove: false,
        reason: 'Recreate provider with fresh key',
        requestId: randomUUID(),
      })
    );
    const replayed = await boot.client.operations['config.apply']({
      key: providerKey,
      expectedReadSet: winningRemovalSet,
      text: null,
      remove: true,
      reason: 'Winning removal with reviewed v2 key binding',
      requestId: winningReqId,
      expectedProviderKey: readRev2V2.providerKeyBinding,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.revisionId).toBe(removed.revisionId);
    expect(replayed.externalErasure).toBeUndefined();
    expect(await canOpenServerKey(boot.vault, laterKey.referenceId)).toBe(true);
    expect(rev1.revisionId).not.toBe(rev2.revisionId);
  });

  it('rolls back provider tombstone, decision, Audit, receipt, and Vault withdrawal together on joined Core tx abort', async () => {
    const boot = await bootRealComposedCore('local');
    const { referenceId, secretRef } = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_joined_rollback',
    };
    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    const created = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_joined_rollback', 'Joined Rollback Provider', secretRef),
        remove: false,
        reason: 'Create provider for joined Core tx rollback witness',
        requestId: randomUUID(),
      })
    );
    const readActive = await boot.client.operations['config.read']({ key: providerKey });
    expect(readActive.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });

    const abortReqId = randomUUID();
    const removeInput = await reviewConfigWrite(boot.client.operations, {
      key: providerKey,
      expectedReadSet: readActive.readSet,
      text: null,
      remove: true,
      reason: 'Remove provider with simulated receipt insert abort',
      requestId: abortReqId,
      expectedProviderKey: readActive.providerKeyBinding,
    });
    const triggerDb = new Database(coreDbPath(boot.dataRoot));
    try {
      // Trigger fires ONLY when tombstone revision, head, decision, Audit, Vault revocation,
      // and vault_material deletion ALL already ran inside the SAME SQLite write transaction.
      triggerDb.exec(
        `CREATE TRIGGER test_abort_joined_provider_removal_receipt
         BEFORE INSERT ON idempotency_requests
         WHEN NEW.request_id = '${abortReqId}'
           AND EXISTS (
             SELECT 1
             FROM config_revisions r
             JOIN config_heads h
               ON h.scope_kind = r.scope_kind
              AND h.owner_id = r.owner_id
              AND h.kind = r.kind
              AND h.instance_id = r.instance_id
              AND h.revision_id = r.revision_id
             JOIN permission_decisions d
               ON d.decision_id = r.decision_id
             JOIN audit_events a
               ON a.audit_event_id = r.audit_event_id
             JOIN vault_references v
               ON v.reference_id = '${referenceId}'
             WHERE r.scope_kind = 'server'
               AND r.owner_id = 'server'
               AND r.kind = 'provider'
               AND r.instance_id = 'prov_joined_rollback'
               AND r.removed = 1
               AND r.predecessor_id = '${created.revisionId}'
               AND a.request_id = '${abortReqId}'
               AND a.action = 'config.apply'
               AND v.status = 'revoked'
               AND NOT EXISTS (
                 SELECT 1 FROM vault_material vm WHERE vm.reference_id = '${referenceId}'
               )
           )
         BEGIN
           SELECT RAISE(ABORT, 'simulated-joined-provider-removal-abort');
         END;`
      );
    } finally {
      triggerDb.close();
    }

    let abortError: { readonly status?: unknown; readonly code?: unknown } | null = null;
    try {
      await boot.client.operations['config.apply'](removeInput);
    } catch (error) {
      abortError = {
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }
    expect(abortError).toMatchObject({ status: 500 });

    // Verify full joined rollback: head still active at created revision, zero tombstone/decision/Audit/receipt,
    // and Vault reference + material remain active and openable.
    const headAfterAbort = await boot.client.operations['config.read']({ key: providerKey });
    expect(headAfterAbort.currentRevisionId).toBe(created.revisionId);
    expect(headAfterAbort.selectedRevision?.removed).toBe(false);
    expect(headAfterAbort.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });
    const vaultAfterAbort = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      referenceId
    );
    expect(vaultAfterAbort?.reference.status).toBe('active');
    expect(vaultAfterAbort?.reference.endedAt).toBeNull();
    expect(vaultAfterAbort?.materialVersion).toBe(1);
    expect(await canOpenServerKey(boot.vault, referenceId)).toBe(true);

    const checkDb = new Database(coreDbPath(boot.dataRoot));
    try {
      const tombstones = (
        checkDb
          .prepare(
            `SELECT COUNT(*) AS c FROM config_revisions
             WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider'
               AND instance_id = 'prov_joined_rollback' AND removed = 1`
          )
          .get() as { readonly c: number }
      ).c;
      const receipts = (
        checkDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(abortReqId) as { readonly c: number }
      ).c;
      const audits = (
        checkDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(abortReqId) as { readonly c: number }
      ).c;
      const decisions = (
        checkDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${abortReqId}%`) as { readonly c: number }
      ).c;
      const materialRows = (
        checkDb
          .prepare(`SELECT COUNT(*) AS c FROM vault_material WHERE reference_id = ?`)
          .get(referenceId) as { readonly c: number }
      ).c;
      expect(tombstones).toBe(0);
      expect(receipts).toBe(0);
      expect(audits).toBe(0);
      expect(decisions).toBe(0);
      expect(materialRows).toBe(1);
      checkDb.exec(`DROP TRIGGER test_abort_joined_provider_removal_receipt`);
    } finally {
      checkDb.close();
    }

    // With ONLY the receipt-stage trigger dropped, the IDENTICAL command (exact same requestId
    // and reason) commits cleanly as a fresh non-replayed write, proving the prior failure was
    // strictly the late receipt-stage abort after prior in-tx writes and left zero residue.
    const cleanRemove = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](removeInput)
    );
    expect(cleanRemove.removed).toBe(true);
    expect(cleanRemove.replayed).toBe(false);
    expect(cleanRemove.externalErasure).toEqual({ status: 'confirmed', referenceId });
    expect(await canOpenServerKey(boot.vault, referenceId)).toBe(false);
  });

  it('removes a selected already-revoked provider profile via read->apply without repeating Vault withdrawal (independent control)', async () => {
    const boot = await bootRealComposedCore('local');
    const revokedBound = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_already_revoked',
    };
    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText(
          'prov_already_revoked',
          'Already Revoked Key Provider',
          revokedBound.secretRef
        ),
        remove: false,
        reason: 'Create provider before key revocation',
        requestId: randomUUID(),
      })
    );

    await revokeVaultReferenceOffMain(boot.dataRoot, {
      referenceId: revokedBound.referenceId,
      owner: { ownerScope: 'server' },
      actor: boot.actorRef,
    });
    const vaultBeforeRemove = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      revokedBound.referenceId
    );
    expect(vaultBeforeRemove?.reference.status).toBe('revoked');
    expect(vaultBeforeRemove?.reference.endedAt).not.toBeNull();
    expect(vaultBeforeRemove?.materialVersion).toBeNull();

    const readRevoked = await boot.client.operations['config.read']({ key: providerKey });
    console.info(
      JSON.stringify({
        probe: '9022-independent-already-revoked-read-to-remove',
        readRevokedProviderKeyBinding: readRevoked.providerKeyBinding ?? null,
        originalEndedAtPresent: Boolean(vaultBeforeRemove?.reference.endedAt),
      })
    );

    // Awaiting S2 handoff of config/config-storage-operations.ts & config-operation-implementations.ts.
    expect(readRevoked.providerKeyBinding).toEqual({
      secretRef: revokedBound.secretRef,
      state: 'revoked',
    });

    const removeReqId = randomUUID();
    const removed = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key: providerKey,
          expectedReadSet: readRevoked.readSet,
          text: null,
          remove: true,
          reason: 'Remove selected already-revoked provider profile',
          requestId: removeReqId,
          expectedProviderKey: readRevoked.providerKeyBinding,
        })
      )
    );
    expect(removed.removed).toBe(true);
    expect(removed.externalErasure).toBeUndefined();

    const vaultAfterRemove = await readVaultItem(
      boot.dataRoot,
      { ownerScope: 'server' },
      revokedBound.referenceId
    );
    expect(vaultAfterRemove?.reference.status).toBe('revoked');
    expect(vaultAfterRemove?.reference.endedAt).toBe(vaultBeforeRemove?.reference.endedAt);
    expect(vaultAfterRemove?.materialVersion).toBeNull();
    const headAfterRevokedRemove = await boot.client.operations['config.read']({
      key: providerKey,
    });
    expect(headAfterRevokedRemove.selectedRevision?.removed).toBe(true);
    expect(headAfterRevokedRemove.providerKeyBinding).toBeUndefined();
  });

  it('removes a selected proved-absent provider profile via read->apply without creating Vault rows and refuses stale active binding (independent control)', async () => {
    const boot = await bootRealComposedCore('local');
    const initiallyBound = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_proved_absent',
    };
    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText(
          'prov_proved_absent',
          'Proved Absent Key Provider',
          initiallyBound.secretRef
        ),
        remove: false,
        reason: 'Create provider before simulating clean Vault absence',
        requestId: randomUUID(),
      })
    );

    // Cleanly remove both Vault rows and backend material to prove absent state.
    const cleanAbsentDb = new Database(coreDbPath(boot.dataRoot));
    try {
      cleanAbsentDb
        .prepare(`DELETE FROM vault_material WHERE reference_id = ?`)
        .run(initiallyBound.referenceId);
      cleanAbsentDb
        .prepare(`DELETE FROM vault_references WHERE reference_id = ?`)
        .run(initiallyBound.referenceId);
    } finally {
      cleanAbsentDb.close();
    }
    await boot.vault.backend().erase({
      referenceId: initiallyBound.referenceId,
      owner: { ownerScope: 'server' },
    });

    const readAbsent = await boot.client.operations['config.read']({ key: providerKey });
    expect(readAbsent.providerKeyBinding).toEqual({
      secretRef: initiallyBound.secretRef,
      state: 'absent',
    });

    // Stale active binding refuses 409 conflict with zero effects.
    const staleAbsentReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key: providerKey,
          expectedReadSet: readAbsent.readSet,
          text: null,
          remove: true,
          reason: 'Refuse stale active binding against proved-absent key',
          requestId: staleAbsentReqId,
          expectedProviderKey: {
            secretRef: initiallyBound.secretRef,
            state: 'active',
            materialVersion: 1,
          },
        })
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    const removeReqId = randomUUID();
    const removed = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key: providerKey,
          expectedReadSet: readAbsent.readSet,
          text: null,
          remove: true,
          reason: 'Remove selected proved-absent provider profile',
          requestId: removeReqId,
          expectedProviderKey: readAbsent.providerKeyBinding,
        })
      )
    );
    expect(removed.removed).toBe(true);
    expect(removed.externalErasure).toBeUndefined();
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, initiallyBound.referenceId)
    ).toBeUndefined();

    const verifyAbsentDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const staleReceipts = (
        verifyAbsentDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(staleAbsentReqId) as { readonly c: number }
      ).c;
      const staleAudits = (
        verifyAbsentDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(staleAbsentReqId) as { readonly c: number }
      ).c;
      const staleDecisions = (
        verifyAbsentDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${staleAbsentReqId}%`) as { readonly c: number }
      ).c;
      expect(staleReceipts).toBe(0);
      expect(staleAudits).toBe(0);
      expect(staleDecisions).toBe(0);
    } finally {
      verifyAbsentDb.close();
    }
  });

  it('refuses binding a wrong Vault secret_kind (api-key) on provider creation with exact owner refusal and zero effects (independent control)', async () => {
    const boot = await bootRealComposedCore('local');
    const wrongKind = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
      secretKind: 'api-key',
      displayName: 'Wrong Kind Key',
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_wrong_kind',
    };
    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    const wrongKindReqId = randomUUID();

    let createOutcome:
      | { readonly accepted: true; readonly revisionPresent: boolean }
      | { readonly accepted: false; readonly status?: unknown; readonly code?: unknown };
    try {
      const created = await boot.client.operations['config.apply']({
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_wrong_kind', 'Wrong Kind Provider', wrongKind.secretRef),
        remove: false,
        reason: 'Attempt binding non-provider api-key reference',
        requestId: wrongKindReqId,
      });
      createOutcome = { accepted: true, revisionPresent: Boolean(created.revisionId) };
    } catch (error) {
      createOutcome = {
        accepted: false,
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }

    const readAfter = await boot.client.operations['config.read']({ key: providerKey });
    console.info(
      JSON.stringify({
        probe: '9022-independent-wrong-secret-kind-create',
        createOutcome,
        headPresentAfter: readAfter.currentRevisionId !== null,
      })
    );
    // Awaiting S2 call-site integration of inspectServerProviderKeyBindingInTx in config/config-storage-operations.ts.
    expect(createOutcome).toEqual({
      accepted: false,
      status: 409,
      code: 'recovery_required',
    });
    expect(readAfter.currentRevisionId).toBeNull();
    const checkDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const revCount = (
        checkDb
          .prepare(
            `SELECT COUNT(*) AS c FROM config_revisions
             WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider' AND instance_id = ?`
          )
          .get('prov_wrong_kind') as { readonly c: number }
      ).c;
      const receiptCount = (
        checkDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(wrongKindReqId) as { readonly c: number }
      ).c;
      const auditCount = (
        checkDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(wrongKindReqId) as { readonly c: number }
      ).c;
      const decisionCount = (
        checkDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${wrongKindReqId}%`) as { readonly c: number }
      ).c;
      expect(revCount).toBe(0);
      expect(receiptCount).toBe(0);
      expect(auditCount).toBe(0);
      expect(decisionCount).toBe(0);
    } finally {
      checkDb.close();
    }
  });

  it('refuses removing a provider whose active provider-api-key is missing vault_material using pre-damage authorized read (independent control)', async () => {
    const boot = await bootRealComposedCore('local');
    const damaged = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_damaged_material',
    };
    const initialRead = await boot.client.operations['config.read']({ key: providerKey });
    const created = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: providerKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText(
          'prov_damaged_material',
          'Damaged Material Provider',
          damaged.secretRef
        ),
        remove: false,
        reason: 'Create provider before simulating missing vault_material',
        requestId: randomUUID(),
      })
    );

    // Capture authorized post-create read BEFORE simulating Vault damage and prove active binding.
    const readBeforeDamage = await boot.client.operations['config.read']({ key: providerKey });
    expect(readBeforeDamage.providerKeyBinding).toEqual({
      secretRef: damaged.secretRef,
      state: 'active',
      materialVersion: 1,
    });

    // Simulate damaged Vault state by removing vault_material while leaving vault_references active.
    const coreDb = new Database(coreDbPath(boot.dataRoot));
    try {
      coreDb.prepare(`DELETE FROM vault_material WHERE reference_id = ?`).run(damaged.referenceId);
    } finally {
      coreDb.close();
    }

    // Post-damage config.read fails closed with 409 recovery_required instead of inventing absent/revoked.
    await expect(boot.client.operations['config.read']({ key: providerKey })).rejects.toMatchObject(
      { status: 409, code: 'recovery_required' }
    );

    let ownerCheck: { readonly status?: unknown; readonly code?: unknown } | 'present' | 'absent';
    try {
      ownerCheck = await checkProviderKeyForRemoval(boot.dataRoot, damaged.referenceId);
    } catch (error) {
      ownerCheck = {
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }

    const damagedRemoveReqId = randomUUID();
    let removeOutcome:
      | { readonly removed: true; readonly revisionPresent: boolean }
      | { readonly removed: false; readonly status?: unknown; readonly code?: unknown };
    try {
      const removed = await boot.client.operations['config.apply']({
        key: providerKey,
        expectedReadSet: readBeforeDamage.readSet,
        text: null,
        remove: true,
        reason: 'Attempt removal with damaged active Vault state',
        requestId: damagedRemoveReqId,
        expectedProviderKey: readBeforeDamage.providerKeyBinding,
      });
      removeOutcome = { removed: true, revisionPresent: Boolean(removed.revisionId) };
    } catch (error) {
      removeOutcome = {
        removed: false,
        status: (error as { status?: unknown }).status,
        code: (error as { code?: unknown }).code,
      };
    }

    console.info(
      JSON.stringify({
        probe: '9022-independent-damaged-missing-material-remove',
        readBeforeDamageBinding: readBeforeDamage.providerKeyBinding ?? null,
        ownerCheck,
        removeOutcome,
      })
    );
    expect(ownerCheck).toMatchObject({ status: 409, code: 'recovery_required' });
    expect(removeOutcome).toMatchObject({
      removed: false,
      status: 409,
      code: 'recovery_required',
    });

    // Verify unchanged head and zero decision/Audit/receipt effects via storage owner (post-damage
    // config.read rightly refuses recovery_required).
    const verifyDamageDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const sqlHandle = {
        get: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
          verifyDamageDb.prepare(query).get(...params) as T | undefined,
        all: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
          verifyDamageDb.prepare(query).all(...params) as T[],
        run: () => {
          throw new Error('readonly');
        },
      };
      const headAfterRefusal = readConfigHeadInTx(sqlHandle, providerKindDescriptor, providerKey);
      expect(headAfterRefusal?.revisionId).toBe(created.revisionId);
      expect(headAfterRefusal?.removed).toBe(false);
      const receipts = (
        verifyDamageDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(damagedRemoveReqId) as { readonly c: number }
      ).c;
      const audits = (
        verifyDamageDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(damagedRemoveReqId) as { readonly c: number }
      ).c;
      const decisions = (
        verifyDamageDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${damagedRemoveReqId}%`) as { readonly c: number }
      ).c;
      expect(receipts).toBe(0);
      expect(audits).toBe(0);
      expect(decisions).toBe(0);
    } finally {
      verifyDamageDb.close();
    }
  });

  it('requires account deletion to remove a subscription with a live observation', async () => {
    const boot = await bootRealComposedCore();
    const ops = boot.client.operations;
    const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'managed' } as const;
    const key = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'subscription',
      instanceId: formatSubscriptionInstanceId(pair.subscriptionProviderId, pair.accountSlotId),
    } as const;
    const expectedReadSet = (await ops['config.read']({ key })).readSet;
    await ops['provider-subscription.account-create']({ ...pair, expectedReadSet });
    const { readSet } = await ops['config.read']({ key });
    const removal = { key, remove: true, text: null } as const;
    await expect(
      ops['config.apply']({
        ...removal,
        expectedReadSet: readSet,
        requestId: randomUUID(),
        reason: 'Remove account outside the account owner',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(
      (await ops['config.validate']({ ...removal, expectedRevisionId: readSet.expectedRevision }))
        .valid
    ).toBe(false);
    const provider = { subscriptionProviderId: pair.subscriptionProviderId };
    const { accounts } = await ops['provider-subscription.account-list'](provider);
    const account = accounts.find((item) => item.accountSlotId === pair.accountSlotId);
    expect(account?.readSet).toEqual(readSet);
    await ops['provider-subscription.account-delete']({
      ...pair,
      expectedReadSet: account!.readSet,
    });
    expect((await ops['config.read']({ key })).selectedRevision?.removed).toBe(true);
  });

  it('refuses a held Provider edit after a removed local backend is recreated and removed again', async () => {
    const {
      client: { operations: ops },
    } = await bootRealComposedCore();
    const scope = { scopeKind: 'server', ownerId: 'server' } as const;
    const backend = { ...scope, kind: 'local-ai', instanceId: 'llama-cpp' } as const;
    const provider = { ...scope, kind: 'provider', instanceId: 'local_review' } as const;
    const backendText = JSON.stringify({
      schemaVersion: 1,
      backendId: backend.instanceId,
      enabled: true,
      selectedModelId: 'qwen-local',
      threads: 4,
      licenseAcceptance: { acceptedAt: new Date().toISOString(), modelId: 'qwen-local' },
    });
    const profile = {
      schemaVersion: 2,
      id: provider.instanceId,
      kind: 'local',
      displayName: 'Local',
      models: ['qwen-local'],
      credentialSource: { kind: 'local-backend', backendId: backend.instanceId },
    };
    async function review(key: typeof provider | typeof backend, text: string | null) {
      return reviewConfigWrite(ops, {
        key,
        text,
        remove: text === null,
        expectedReadSet: (await ops['config.read']({ key })).readSet,
        requestId: randomUUID(),
        reason: 'Review local backend dependency',
      });
    }
    await ops['config.apply'](await review(backend, backendText));
    await ops['config.apply'](await review(provider, JSON.stringify(profile)));
    await ops['config.apply'](await review(backend, null));
    const held = await review(provider, JSON.stringify({ ...profile, displayName: 'Renamed' }));
    await ops['config.apply'](await review(backend, backendText));
    await ops['config.apply'](await review(backend, null));
    await expect(ops['config.apply'](held)).rejects.toMatchObject({
      status: 409,
      code: 'config_read_set_conflict',
    });
    expect((await ops['config.read']({ key: provider })).readSet.expectedRevision).toBe(
      held.expectedReadSet.expectedRevision
    );
  });

  it('refuses absent key on create and leaves subscription and local-backend profiles separate', async () => {
    const boot = await bootRealComposedCore('local');

    // 1. Proved absence on create refuses 409 conflict with zero revisions or receipts.
    const absentRefId = allocateEntityId('vault');
    const absentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_absent_create',
    };
    const absentRead = await boot.client.operations['config.read']({ key: absentKey });
    expect(absentRead.providerKeyBinding).toBeUndefined();
    const absentReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply']({
        key: absentKey,
        expectedReadSet: absentRead.readSet,
        text: vaultKeyProviderText('prov_absent_create', 'Absent Key', `vault://${absentRefId}`),
        remove: false,
        reason: 'Refuse absent key on create',
        requestId: absentReqId,
      })
    ).rejects.toMatchObject({ status: 409, code: 'config_dependency_unavailable' });
    const absentAfter = await boot.client.operations['config.read']({ key: absentKey });
    expect(absentAfter.currentRevisionId).toBeNull();
    const absentCheckDb = new Database(coreDbPath(boot.dataRoot), { readonly: true });
    try {
      const absentRevs = (
        absentCheckDb
          .prepare(
            `SELECT COUNT(*) AS c FROM config_revisions
             WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider' AND instance_id = ?`
          )
          .get('prov_absent_create') as { readonly c: number }
      ).c;
      const absentReceipts = (
        absentCheckDb
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(absentReqId) as { readonly c: number }
      ).c;
      const absentAudits = (
        absentCheckDb
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(absentReqId) as { readonly c: number }
      ).c;
      const absentDecisions = (
        absentCheckDb
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${absentReqId}%`) as { readonly c: number }
      ).c;
      expect(absentRevs).toBe(0);
      expect(absentReceipts).toBe(0);
      expect(absentAudits).toBe(0);
      expect(absentDecisions).toBe(0);
    } finally {
      absentCheckDb.close();
    }

    // 2. Subscription profile removal leaves Server provider-subscription-oauth Vault item, standing config, and observation intact.
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'work' };
    const subInstanceId = formatSubscriptionInstanceId(
      pair.subscriptionProviderId,
      pair.accountSlotId
    );
    const subNowIso = new Date().toISOString();
    await createSubscriptionAccountOffMain(boot.dataRoot, {
      expectedReadSet: await readSubscriptionBase(boot.dataRoot, pair),
      subscriptionProviderId: pair.subscriptionProviderId,
      accountSlotId: pair.accountSlotId,
      nowIso: subNowIso,
      displayName: 'Work Sub',
      actor: boot.actorRef,
    });
    const subRefId = allocateEntityId('vault');
    await boot.vault.backend().store(
      {
        referenceId: subRefId,
        metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
        material: randomBytes(64),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(boot.dataRoot, {
          actor: boot.actorRef,
          ownerScope: 'server',
          referenceId: subRefId,
          displayName: 'Provider subscription credential',
          secretKind: 'provider-subscription-oauth',
          sealed,
          subscriptionObservation: {
            pair,
            status: 'logged_in',
            nowIso: subNowIso,
            accountLabel: 'work@example.invalid',
            planLabel: 'team',
          },
        });
        return created.reference;
      }
    );

    const subProvKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_sub_separate',
    };
    const subProvInitial = await boot.client.operations['config.read']({ key: subProvKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: subProvKey,
        expectedReadSet: subProvInitial.readSet,
        text: JSON.stringify(
          {
            schemaVersion: 2,
            id: 'prov_sub_separate',
            kind: 'oauth',
            vendor: 'openai-codex',
            displayName: 'Subscription Provider',
            models: ['gpt-5-codex'],
            credentialSource: {
              kind: 'subscription',
              subscriptionProviderId: pair.subscriptionProviderId,
              accountSlotId: pair.accountSlotId,
            },
          },
          null,
          2
        ),
        remove: false,
        reason: 'Create subscription provider',
        requestId: randomUUID(),
      })
    );
    const subProvRead = await boot.client.operations['config.read']({ key: subProvKey });
    expect(subProvRead.providerKeyBinding).toBeUndefined();

    const subProvRemoved = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key: subProvKey,
          expectedReadSet: subProvRead.readSet,
          text: null,
          remove: true,
          reason: 'Remove subscription provider',
          requestId: randomUUID(),
        })
      )
    );
    expect(subProvRemoved.removed).toBe(true);
    expect(subProvRemoved.externalErasure).toBeUndefined();

    const subVaultAfter = await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, subRefId);
    expect(subVaultAfter?.reference.status).toBe('active');
    expect(subVaultAfter?.materialVersion).toBe(1);
    expect(await canOpenServerKey(boot.vault, subRefId)).toBe(true);
    const subStandingAfter = await boot.client.operations['config.read']({
      key: {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'subscription',
        instanceId: subInstanceId,
      },
    });
    expect(subStandingAfter.selectedRevision?.removed).toBe(false);
    const subObsAfter = await readSubscriptionAccountOffMain(boot.dataRoot, pair);
    expect(subObsAfter?.record.status).toBe('logged_in');

    // 3. Local-backend profile removal leaves local-ai/llama-cpp intact with zero Vault side effects.
    const localAiKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'local-ai',
      instanceId: 'llama-cpp',
    };
    const localAiInitial = await boot.client.operations['config.read']({ key: localAiKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: localAiKey,
        expectedReadSet: localAiInitial.readSet,
        text: JSON.stringify(
          {
            schemaVersion: 1,
            backendId: 'llama-cpp',
            enabled: true,
            selectedModelId: 'qwen-local',
            threads: 4,
            licenseAcceptance: {
              acceptedAt: new Date().toISOString(),
              modelId: 'qwen-local',
            },
          },
          null,
          2
        ),
        remove: false,
        reason: 'Create local-ai backend',
        requestId: randomUUID(),
      })
    );

    const localProvKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_local_separate',
    };
    const localProvInitial = await boot.client.operations['config.read']({ key: localProvKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        key: localProvKey,
        expectedReadSet: localProvInitial.readSet,
        text: JSON.stringify(
          {
            schemaVersion: 2,
            id: 'prov_local_separate',
            kind: 'local',
            displayName: 'Local Backend Provider',
            models: ['qwen-local'],
            credentialSource: {
              kind: 'local-backend',
              backendId: 'llama-cpp',
            },
          },
          null,
          2
        ),
        remove: false,
        reason: 'Create local-backend provider',
        requestId: randomUUID(),
      })
    );
    const localProvRead = await boot.client.operations['config.read']({ key: localProvKey });
    expect(localProvRead.providerKeyBinding).toBeUndefined();

    const localProvRemoved = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          key: localProvKey,
          expectedReadSet: localProvRead.readSet,
          text: null,
          remove: true,
          reason: 'Remove local-backend provider',
          requestId: randomUUID(),
        })
      )
    );
    expect(localProvRemoved.removed).toBe(true);
    expect(localProvRemoved.externalErasure).toBeUndefined();
    const localAiAfter = await boot.client.operations['config.read']({ key: localAiKey });
    expect(localAiAfter.selectedRevision?.removed).toBe(false);
  });
});

describe('Atomic initial provider creation with Vault API key', () => {
  function countSideEffects(
    dataRoot: string,
    providerId: string,
    referenceId: string,
    requestId: string
  ) {
    const db = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const revisions = (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM config_revisions
             WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider' AND instance_id = ?`
          )
          .get(providerId) as { readonly c: number }
      ).c;
      const heads = (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM config_heads
             WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider' AND instance_id = ?`
          )
          .get(providerId) as { readonly c: number }
      ).c;
      const vaultRefs = (
        db
          .prepare(`SELECT COUNT(*) AS c FROM vault_references WHERE reference_id = ?`)
          .get(referenceId) as { readonly c: number }
      ).c;
      const vaultMaterial = (
        db
          .prepare(`SELECT COUNT(*) AS c FROM vault_material WHERE reference_id = ?`)
          .get(referenceId) as { readonly c: number }
      ).c;
      const receipts = (
        db
          .prepare(`SELECT COUNT(*) AS c FROM idempotency_requests WHERE request_id = ?`)
          .get(requestId) as { readonly c: number }
      ).c;
      const audits = (
        db
          .prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE request_id = ?`)
          .get(requestId) as { readonly c: number }
      ).c;
      const decisions = (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM permission_decisions WHERE context_summary_json LIKE ?`
          )
          .get(`%${requestId}%`) as { readonly c: number }
      ).c;
      return { revisions, heads, vaultRefs, vaultMaterial, receipts, audits, decisions };
    } finally {
      db.close();
    }
  }

  async function observeEmittedLogs<T>(fn: () => Promise<T>): Promise<{
    readonly result: T;
    readonly output: string;
    readonly entries: readonly string[];
  }> {
    const entries: string[] = [];
    const renderArg = (arg: unknown): string => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) {
        let extra = '';
        try {
          extra = JSON.stringify(arg, Object.getOwnPropertyNames(arg));
        } catch {
          extra = '';
        }
        return `${arg.name}: ${arg.message}\n${arg.stack ?? ''}\n${extra}`;
      }
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    };
    const record = (args: readonly unknown[]): void => {
      entries.push(args.map(renderArg).join(' '));
    };
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    const spies = [
      vi.spyOn(console, 'log').mockImplementation((...args) => record(args)),
      vi.spyOn(console, 'info').mockImplementation((...args) => record(args)),
      vi.spyOn(console, 'warn').mockImplementation((...args) => record(args)),
      vi.spyOn(console, 'error').mockImplementation((...args) => record(args)),
      vi.spyOn(console, 'debug').mockImplementation((...args) => record(args)),
      vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: string | Uint8Array,
        encoding?: BufferEncoding | ((err?: Error | null) => void),
        cb?: (err?: Error | null) => void
      ) => {
        entries.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return origStdoutWrite(chunk, encoding as BufferEncoding, cb);
      }) as typeof process.stdout.write),
      vi.spyOn(process.stderr, 'write').mockImplementation(((
        chunk: string | Uint8Array,
        encoding?: BufferEncoding | ((err?: Error | null) => void),
        cb?: (err?: Error | null) => void
      ) => {
        entries.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return origStderrWrite(chunk, encoding as BufferEncoding, cb);
      }) as typeof process.stderr.write),
    ];
    try {
      const result = await fn();
      return { result, output: entries.join('\n'), entries };
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  }

  /** Non-vacuous persisted-row secret check: requires exact revision, body, decision, Audit, and receipt rows before checking negative substrings. */
  function expectNonVacuousPersistedSecretFree(
    dataRoot: string,
    args: {
      readonly providerId: string;
      readonly revisionId: string;
      readonly decisionId: string;
      readonly auditEventId: string;
      readonly requestId: string;
      readonly secret: string;
      readonly secretSha256: string;
    }
  ): void {
    const checkDb = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const revisions = checkDb
        .prepare(`SELECT * FROM config_revisions WHERE instance_id = ? AND revision_id = ?`)
        .all(args.providerId, args.revisionId);
      const bodies = checkDb
        .prepare(`SELECT * FROM config_provider_bodies WHERE provider_id = ? AND revision_id = ?`)
        .all(args.providerId, args.revisionId);
      const decisions = checkDb
        .prepare(`SELECT * FROM permission_decisions WHERE decision_id = ?`)
        .all(args.decisionId);
      const audits = checkDb
        .prepare(`SELECT * FROM audit_events WHERE audit_event_id = ?`)
        .all(args.auditEventId);
      const receipts = checkDb
        .prepare(`SELECT * FROM idempotency_requests WHERE request_id = ?`)
        .all(args.requestId);
      expect(revisions).toHaveLength(1);
      expect(bodies).toHaveLength(1);
      expect(decisions).toHaveLength(1);
      expect(audits).toHaveLength(1);
      expect(receipts).toHaveLength(1);
      const persistedDump = JSON.stringify({ revisions, bodies, decisions, audits, receipts });
      expect(persistedDump).not.toContain(args.secret);
      expect(persistedDump).not.toContain(args.secretSha256);
    } finally {
      checkDb.close();
    }
  }

  interface ZeroWriteEffectSnapshot {
    readonly headRevisionId: string | null;
    readonly revisionCount: number;
    readonly decisionCount: number;
    readonly auditCount: number;
    readonly receiptCount: number;
  }

  function snapshotConfigWriteCounts(
    dataRoot: string,
    providerId: string
  ): ZeroWriteEffectSnapshot {
    const checkDb = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const head = checkDb
        .prepare(
          `SELECT revision_id FROM config_heads WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'provider' AND instance_id = ?`
        )
        .get(providerId) as { revision_id: string | null } | undefined;
      const rev = checkDb
        .prepare(`SELECT COUNT(*) AS count FROM config_revisions WHERE instance_id = ?`)
        .get(providerId) as { count: number };
      const dec = checkDb.prepare(`SELECT COUNT(*) AS count FROM permission_decisions`).get() as {
        count: number;
      };
      const aud = checkDb.prepare(`SELECT COUNT(*) AS count FROM audit_events`).get() as {
        count: number;
      };
      const rec = checkDb.prepare(`SELECT COUNT(*) AS count FROM idempotency_requests`).get() as {
        count: number;
      };
      return {
        headRevisionId: head?.revision_id ?? null,
        revisionCount: rev.count,
        decisionCount: dec.count,
        auditCount: aud.count,
        receiptCount: rec.count,
      };
    } finally {
      checkDb.close();
    }
  }

  async function expectZeroConfigWriteEffects(
    dataRoot: string,
    providerId: string,
    before: ZeroWriteEffectSnapshot,
    args: { readonly requestId: string; readonly candidateVaultRefId?: string }
  ): Promise<void> {
    expect(snapshotConfigWriteCounts(dataRoot, providerId)).toEqual(before);
    const checkDb = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const receipts = checkDb
        .prepare(`SELECT * FROM idempotency_requests WHERE request_id = ?`)
        .all(args.requestId);
      expect(receipts).toHaveLength(0);
    } finally {
      checkDb.close();
    }
    if (args.candidateVaultRefId !== undefined) {
      expect(
        await readVaultItem(dataRoot, { ownerScope: 'server' }, args.candidateVaultRefId)
      ).toBeUndefined();
    }
  }

  it('creates a new key-backed provider and its Vault API key atomically on a fresh Server, proves usable and secret-free evidence, and supports rotation and removal', async () => {
    const boot = await bootRealComposedCore('server');
    const bootstrap = await ensureServerBootstrapTokenForStartup({ dataRoot: boot.dataRoot });
    expect(bootstrap).not.toBeNull();
    const consumed = await boot.client.operations['bootstrap.consume']({
      token: bootstrap!.token,
      ownerUserId: allocateEntityId('usr'),
      email: 'admin@example.invalid',
      password: 'ServerAdminPassword123!',
      displayName: 'Server Admin',
      tokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const rawAdminTokenClient = createCoreClient({
      baseUrl: 'http://localhost',
      headers: { authorization: `Bearer ${consumed.token}` },
      fetch: async (input, init) => boot.app.fetch(new Request(input, init)),
    });
    const signInRes = await boot.app.fetch(
      new Request('http://localhost/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'admin@example.invalid',
          password: 'ServerAdminPassword123!',
        }),
      })
    );
    expect(signInRes.status).toBe(200);
    const sessionCookie = (signInRes.headers.get('set-cookie') ?? '')
      .split(',')
      .map((part) => part.split(';')[0]?.trim())
      .filter((pair): pair is string => Boolean(pair && pair.includes('=')))
      .join('; ');
    expect(sessionCookie.length).toBeGreaterThan(0);
    const adminClient = createCoreClient({
      baseUrl: 'http://localhost',
      headers: { cookie: sessionCookie },
      fetch: async (input, init) => boot.app.fetch(new Request(input, init)),
    });

    const referenceId = allocateEntityId('vault');
    const secretRef = `vault://${referenceId}`;
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_fresh_server',
    };
    const initialApiKey = `prov-initial-material-${randomUUID()}`;
    const initialKeySha256 = createHash('sha256').update(initialApiKey).digest('hex');

    // Unauthenticated call with initialProviderApiKey must fail closed 401 without echoing secret in response or logs or mutating state.
    const unauthReqId = randomUUID();
    const unauthObserved = await observeEmittedLogs(async () => {
      const res = await boot.app.fetch(
        new Request('http://localhost/api/app/operations/config.apply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: unauthReqId,
            key: providerKey,
            expectedReadSet: {
              expectedRevision: null,
              targetGeneration: `sha256:${'a'.repeat(64)}`,
              dependencies: [],
            },
            text: vaultKeyProviderText('prov_fresh_server', 'Fresh OpenAI', secretRef),
            remove: false,
            reason: 'Unauthenticated initial provider create',
            initialProviderApiKey: initialApiKey,
          }),
        })
      );
      return { status: res.status, body: await res.text() };
    });
    expect(unauthObserved.result.status).toBe(401);
    expect(unauthObserved.result.body).not.toContain(initialApiKey);
    expect(unauthObserved.result.body).not.toContain(initialKeySha256);
    expect(unauthObserved.output).not.toContain(initialApiKey);
    expect(unauthObserved.output).not.toContain(initialKeySha256);
    expect(countSideEffects(boot.dataRoot, 'prov_fresh_server', referenceId, unauthReqId)).toEqual({
      revisions: 0,
      heads: 0,
      vaultRefs: 0,
      vaultMaterial: 0,
      receipts: 0,
      audits: 0,
      decisions: 0,
    });

    // Non-delegated server-admin bearer token must also be refused 403 by the supply entry class with zero effects or log leaks.
    const bearerReqId = randomUUID();
    const bearerObserved = await observeEmittedLogs(async () => {
      try {
        await rawAdminTokenClient.operations['config.apply']({
          requestId: bearerReqId,
          key: providerKey,
          expectedReadSet: {
            expectedRevision: null,
            targetGeneration: `sha256:${'a'.repeat(64)}`,
            dependencies: [],
          },
          text: vaultKeyProviderText('prov_fresh_server', 'Fresh OpenAI', secretRef),
          remove: false,
          reason: 'Raw server-admin token cannot publish provider supply',
          initialProviderApiKey: initialApiKey,
        });
        return null;
      } catch (error) {
        return error;
      }
    });
    expect(bearerObserved.result).toMatchObject({ status: 403 });
    expect(JSON.stringify(bearerObserved.result)).not.toContain(initialApiKey);
    expect(JSON.stringify(bearerObserved.result)).not.toContain(initialKeySha256);
    expect(bearerObserved.output).not.toContain(initialApiKey);
    expect(bearerObserved.output).not.toContain(initialKeySha256);
    expect(countSideEffects(boot.dataRoot, 'prov_fresh_server', referenceId, bearerReqId)).toEqual({
      revisions: 0,
      heads: 0,
      vaultRefs: 0,
      vaultMaterial: 0,
      receipts: 0,
      audits: 0,
      decisions: 0,
    });

    // Authorized fresh Server human administrator session read -> single atomic config.apply with initialProviderApiKey.
    const beforeRead = ConfigReadResponseSchema.parse(
      await adminClient.operations['config.read']({ key: providerKey })
    );
    expect(beforeRead.currentRevisionId).toBeNull();
    expect(beforeRead.providerKeyBinding).toBeUndefined();

    const createReqId = randomUUID();
    const appliedObserved = await observeEmittedLogs(async () =>
      ConfigApplyResponseSchema.parse(
        await adminClient.operations['config.apply'](
          await reviewConfigWrite(adminClient.operations, {
            requestId: createReqId,
            key: providerKey,
            expectedReadSet: beforeRead.readSet,
            text: vaultKeyProviderText('prov_fresh_server', 'Fresh OpenAI', secretRef),
            remove: false,
            reason: 'Add initial OpenAI provider with API key',
            initialProviderApiKey: initialApiKey,
          })
        )
      )
    );
    const applied = appliedObserved.result;
    expect(applied.replayed).toBe(false);
    expect(applied.removed).toBe(false);
    expect(applied.predecessorId).toBeNull();
    expect(applied.externalErasure).toBeUndefined();
    const appliedJson = JSON.stringify(applied);
    expect(appliedJson).not.toContain(initialApiKey);
    expect(appliedJson).not.toContain(initialKeySha256);
    expect(appliedObserved.output).not.toContain(initialApiKey);
    expect(appliedObserved.output).not.toContain(initialKeySha256);

    // Live runtime snapshot and authorized config.read reflect the saved Provider + non-secret v1 binding.
    const snapshot = boot.runtimeConfig.current();
    const liveProvider = snapshot.providerRegistry.get('prov_fresh_server');
    expect(liveProvider?.id).toBe('prov_fresh_server');
    expect(liveProvider?.secretRef).toBe(secretRef);
    expect(JSON.stringify(snapshot.providerRegistry.list())).not.toContain(initialApiKey);

    const afterRead = ConfigReadResponseSchema.parse(
      await adminClient.operations['config.read']({ key: providerKey })
    );
    expect(afterRead.currentRevisionId).toBe(applied.revisionId);
    expect(afterRead.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });
    const afterReadJson = JSON.stringify(afterRead);
    expect(afterReadJson).not.toContain(initialApiKey);
    expect(afterReadJson).not.toContain(initialKeySha256);

    // Vault material is immediately resolvable and known to the Server Vault backend.
    const opened = await boot.vault.backend().resolve({
      referenceId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(opened)).toBe(initialApiKey);
    if (opened instanceof Uint8Array) opened.fill(0);
    expect(boot.vault.backend().knownSecrets().get(referenceId)?.refusal).toBeNull();

    // Persisted config, decision, Audit, and receipt records carry zero secret material or key digest.
    expectNonVacuousPersistedSecretFree(boot.dataRoot, {
      providerId: 'prov_fresh_server',
      revisionId: applied.revisionId,
      decisionId: applied.decisionId,
      auditEventId: applied.auditEventId,
      requestId: createReqId,
      secret: initialApiKey,
      secretSha256: initialKeySha256,
    });

    // Normal rotation through vault.provider-api-key-set and atomic removal through config.apply keep working.
    const rotatedKey = `prov-rotated-material-${randomUUID()}`;
    const rotated = await adminClient.operations['vault.provider-api-key-set']({
      providerId: 'prov_fresh_server',
      expectedSecretRef: secretRef,
      apiKey: rotatedKey,
    });
    expect(rotated).toEqual({ configured: true, providerId: 'prov_fresh_server' });

    const postRotateRead = ConfigReadResponseSchema.parse(
      await adminClient.operations['config.read']({ key: providerKey })
    );
    expect(postRotateRead.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 2,
    });
    const openedV2 = await boot.vault.backend().resolve({
      referenceId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(openedV2)).toBe(rotatedKey);
    if (openedV2 instanceof Uint8Array) openedV2.fill(0);

    const removed = ConfigApplyResponseSchema.parse(
      await adminClient.operations['config.apply'](
        await reviewConfigWrite(adminClient.operations, {
          requestId: randomUUID(),
          key: providerKey,
          expectedReadSet: postRotateRead.readSet,
          text: null,
          remove: true,
          reason: 'Remove freshly provisioned provider after rotation',
          expectedProviderKey: postRotateRead.providerKeyBinding,
        })
      )
    );
    expect(removed.removed).toBe(true);
    expect(removed.externalErasure).toEqual({ status: 'confirmed', referenceId });
    expect(await canOpenServerKey(boot.vault, referenceId)).toBe(false);
  });

  it('enforces strict wire validation, creation-only scope guards, and locked-Vault refusal with zero side effects', async () => {
    expect(CONFIG_OPERATION_DEFINITIONS['config.apply'].inputSensitivity).toBe('secret stdin');
    expect(
      ConfigApplyRequestSchema.safeParse({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'p1' },
        expectedReadSet: {
          expectedRevision: null,
          targetGeneration: `sha256:${'a'.repeat(64)}`,
          dependencies: [],
        },
        text: '{}',
        remove: false,
        reason: 'Empty key rejected',
        initialProviderApiKey: '',
      }).success
    ).toBe(false);
    expect(
      ConfigApplyRequestSchema.safeParse({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'p1' },
        expectedReadSet: {
          expectedRevision: null,
          targetGeneration: `sha256:${'a'.repeat(64)}`,
          dependencies: [],
        },
        text: '{}',
        remove: false,
        reason: 'Oversized key rejected',
        initialProviderApiKey: 'x'.repeat(65_537),
      }).success
    ).toBe(false);
    expect(
      ConfigApplyResponseSchema.safeParse({
        outcome: 'active',
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'p1' },
        revisionId: `sha256:${'1'.repeat(64)}`,
        predecessorId: null,
        documentDigest: `sha256:${'2'.repeat(64)}`,
        removed: false,
        decisionId: 'dec_1',
        auditEventId: 'aud_1',
        publishedAt: new Date().toISOString(),
        horizons: [],
        warnings: [],
        replayed: false,
        initialProviderApiKey: 'must-never-appear',
      }).success
    ).toBe(false);

    const boot = await bootRealComposedCore('local');
    const refId = allocateEntityId('vault');
    const secretRef = `vault://${refId}`;
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_guard_target',
    };
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const gwRead = await boot.client.operations['config.read']({ key: gwKey });
    const provRead = await boot.client.operations['config.read']({ key: provKey });

    // Non-provider kind with initialProviderApiKey refuses 400 invalid_request.
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: gwKey,
        expectedReadSet: gwRead.readSet,
        text: JSON.stringify(gwRead.document),
        remove: false,
        reason: 'Reject non-provider kind',
        initialProviderApiKey: 'reject-me-secret',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    // Local-backend provider with initialProviderApiKey refuses 400 invalid_request.
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: provRead.readSet,
        text: JSON.stringify({
          schemaVersion: 2,
          id: 'prov_guard_target',
          kind: 'local',
          displayName: 'Local Provider',
          models: ['qwen-local'],
          credentialSource: { kind: 'local-backend', backendId: 'llama-cpp' },
        }),
        remove: false,
        reason: 'Reject non-vault-key provider',
        initialProviderApiKey: 'reject-me-secret',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    // remove: true with initialProviderApiKey refuses 400 invalid_request.
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: provRead.readSet,
        text: null,
        remove: true,
        reason: 'Reject remove with initial key',
        initialProviderApiKey: 'reject-me-secret',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    // Locked Vault refuses 423 vault_backend_not_available with zero committed rows.
    boot.vault.lock();
    const lockedReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply']({
        requestId: lockedReqId,
        key: provKey,
        expectedReadSet: provRead.readSet,
        text: vaultKeyProviderText('prov_guard_target', 'Locked Vault', secretRef),
        remove: false,
        reason: 'Locked vault must refuse',
        initialProviderApiKey: 'locked-vault-secret',
      })
    ).rejects.toMatchObject({ status: 423, code: 'vault_backend_not_available' });
    expect(countSideEffects(boot.dataRoot, 'prov_guard_target', refId, lockedReqId)).toEqual({
      revisions: 0,
      heads: 0,
      vaultRefs: 0,
      vaultMaterial: 0,
      receipts: 0,
      audits: 0,
      decisions: 0,
    });

    // Unlock, create once, then prove non-null expectedRevisionId replace refuses 400 invalid_request.
    await boot.vault.unlock({ masterKey: boot.masterKey });
    const created = await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: provRead.readSet,
        text: vaultKeyProviderText('prov_guard_target', 'Created Once', secretRef),
        remove: false,
        reason: 'Create once',
        initialProviderApiKey: 'first-valid-secret',
      })
    );
    const nextRefId = allocateEntityId('vault');
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: created.readSet!,
        text: vaultKeyProviderText('prov_guard_target', 'Attempt Replace', `vault://${nextRefId}`),
        remove: false,
        reason: 'Reject update with initialProviderApiKey',
        initialProviderApiKey: 'second-rejected-secret',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect((await boot.client.operations['config.read']({ key: provKey })).currentRevisionId).toBe(
      created.revisionId
    );
    expect(await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, nextRefId)).toBeUndefined();
  });

  it('leaves neither provider nor Vault material on conflicts, existing/revoked/wrong-kind keys, or mid-tx abort, and preserves keyless refusal', async () => {
    const boot = await bootRealComposedCore('local');
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_atomic_conflict',
    };
    const initialRead = await boot.client.operations['config.read']({ key: provKey });

    // 1. Keyless create still refuses 409 conflict with zero effects.
    const keylessRefId = allocateEntityId('vault');
    const keylessReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply']({
        requestId: keylessReqId,
        key: provKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_atomic_conflict', 'Keyless', `vault://${keylessRefId}`),
        remove: false,
        reason: 'Keyless create stays refused',
      })
    ).rejects.toMatchObject({ status: 409, code: 'config_dependency_unavailable' });
    expect(
      countSideEffects(boot.dataRoot, 'prov_atomic_conflict', keylessRefId, keylessReqId)
    ).toEqual({
      revisions: 0,
      heads: 0,
      vaultRefs: 0,
      vaultMaterial: 0,
      receipts: 0,
      audits: 0,
      decisions: 0,
    });

    // 2. Stale targetGeneration refuses 409 conflict with zero effects.
    const staleGenRefId = allocateEntityId('vault');
    const staleGenReqId = randomUUID();
    const staleText = vaultKeyProviderText(
      'prov_atomic_conflict',
      'Stale Gen',
      `vault://${staleGenRefId}`
    );
    const held = await reviewConfigSet(boot.client.operations, {
      key: provKey,
      text: staleText,
      remove: false,
      expectedReadSet: initialRead.readSet,
    });
    expect(held.dependencies).toEqual([
      {
        kind: 'provider-vault-key',
        target: `vault://${staleGenRefId}`,
        status: 'initial-provision',
        detail: 'v1',
      },
    ]);
    await expect(
      boot.client.operations['config.apply']({
        requestId: staleGenReqId,
        key: provKey,
        expectedReadSet: { ...held, targetGeneration: `sha256:${'f'.repeat(64)}` },
        text: staleText,
        remove: false,
        reason: 'Stale generation conflict',
        initialProviderApiKey: 'stale-gen-secret',
      })
    ).rejects.toMatchObject({ status: 409, code: 'config_read_set_conflict' });
    expect(
      countSideEffects(boot.dataRoot, 'prov_atomic_conflict', staleGenRefId, staleGenReqId)
    ).toEqual({
      revisions: 0,
      heads: 0,
      vaultRefs: 0,
      vaultMaterial: 0,
      receipts: 0,
      audits: 0,
      decisions: 0,
    });

    // 3. Existing active Vault ref refuses 409 conflict without creating provider or overwriting key.
    const activeKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    const activeReqId = randomUUID();
    await expect(
      boot.client.operations['config.apply']({
        requestId: activeReqId,
        key: provKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_atomic_conflict', 'Active Ref', activeKey.secretRef),
        remove: false,
        reason: 'Refuse overwriting active Vault reference',
        initialProviderApiKey: 'must-not-overwrite-active',
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(
      (await boot.client.operations['config.read']({ key: provKey })).currentRevisionId
    ).toBeNull();
    expect(
      (await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, activeKey.referenceId))
        ?.materialVersion
    ).toBe(1);

    // 4. Existing revoked Vault ref refuses 409 conflict without creating provider.
    const revokedKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
    });
    await revokeVaultReferenceOffMain(boot.dataRoot, {
      referenceId: revokedKey.referenceId,
      owner: { ownerScope: 'server' },
      actor: boot.actorRef,
    });
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_atomic_conflict', 'Revoked Ref', revokedKey.secretRef),
        remove: false,
        reason: 'Refuse reusing revoked Vault reference',
        initialProviderApiKey: 'must-not-reuse-revoked',
      })
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(
      (await boot.client.operations['config.read']({ key: provKey })).currentRevisionId
    ).toBeNull();

    // 5. Wrong secret_kind Vault ref refuses 409 recovery_required without creating provider.
    const wrongKindKey = await storeServerKeyThroughOwner({
      dataRoot: boot.dataRoot,
      vault: boot.vault,
      actorRef: boot.actorRef,
      secretKind: 'api-key',
      displayName: 'Wrong Kind Key',
    });
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: initialRead.readSet,
        text: vaultKeyProviderText('prov_atomic_conflict', 'Wrong Kind', wrongKindKey.secretRef),
        remove: false,
        reason: 'Refuse wrong secret_kind',
        initialProviderApiKey: 'must-not-overwrite-wrong-kind',
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(
      (await boot.client.operations['config.read']({ key: provKey })).currentRevisionId
    ).toBeNull();

    // 6. Late receipt-stage abort fires ONLY after config_revisions, config_heads, config_provider_bodies,
    //    permission_decisions, audit_events, vault_references, and vault_material v1 ALL wrote inside the
    //    SAME Core SQLite transaction, rolling back every table together with zero secret escape in logs.
    const abortRefId = allocateEntityId('vault');
    const loserRefId = allocateEntityId('vault');
    const loserReqId = randomUUID();
    const loserInput = await reviewConfigWrite(boot.client.operations, {
      requestId: loserReqId,
      key: provKey,
      expectedReadSet: initialRead.readSet,
      text: vaultKeyProviderText(
        'prov_atomic_conflict',
        'Competing Create',
        `vault://${loserRefId}`
      ),
      remove: false,
      reason: 'Competing create after existing head must conflict',
      initialProviderApiKey: 'competing-loser-secret',
    });
    const abortSecretRef = `vault://${abortRefId}`;
    const abortReqId = randomUUID();
    const abortApiKey = `aborted-tx-secret-${randomUUID()}`;
    const abortApiKeySha256 = createHash('sha256').update(abortApiKey).digest('hex');
    const abortInput = await reviewConfigWrite(boot.client.operations, {
      requestId: abortReqId,
      key: provKey,
      expectedReadSet: initialRead.readSet,
      text: vaultKeyProviderText('prov_atomic_conflict', 'Abort Atomic', abortSecretRef),
      remove: false,
      reason: 'Mid-tx abort must roll back all tables',
      initialProviderApiKey: abortApiKey,
    });
    const triggerDb = new Database(coreDbPath(boot.dataRoot));
    try {
      triggerDb.exec(
        `CREATE TRIGGER fail_initial_provider_material
         BEFORE INSERT ON idempotency_requests
         WHEN NEW.request_id = '${abortReqId}'
           AND EXISTS (
             SELECT 1
             FROM config_revisions r
             JOIN config_heads h
               ON h.scope_kind = r.scope_kind
              AND h.owner_id = r.owner_id
              AND h.kind = r.kind
              AND h.instance_id = r.instance_id
              AND h.revision_id = r.revision_id
             JOIN config_provider_bodies b
               ON b.revision_id = r.revision_id
             JOIN permission_decisions d
               ON d.decision_id = r.decision_id
             JOIN audit_events a
               ON a.audit_event_id = r.audit_event_id
             JOIN vault_references v
               ON v.reference_id = '${abortRefId}'
             JOIN vault_material vm
               ON vm.reference_id = v.reference_id
              AND vm.material_version = 1
             WHERE r.scope_kind = 'server'
               AND r.owner_id = 'server'
               AND r.kind = 'provider'
               AND r.instance_id = 'prov_atomic_conflict'
               AND r.removed = 0
               AND b.provider_id = 'prov_atomic_conflict'
               AND b.secret_ref = '${abortSecretRef}'
               AND a.request_id = '${abortReqId}'
               AND a.action = 'config.apply'
               AND v.status = 'active'
               AND v.current_version = 1
           )
         BEGIN
           SELECT RAISE(ABORT, 'simulated_initial_provider_material_abort');
         END;`
      );
    } finally {
      triggerDb.close();
    }

    const abortObserved = await observeEmittedLogs(async () => {
      try {
        await boot.client.operations['config.apply'](abortInput);
        return null;
      } catch (error) {
        return {
          status: (error as { status?: unknown }).status,
          code: (error as { code?: unknown }).code,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    });
    expect(abortObserved.result).toMatchObject({ status: 500 });
    expect(abortObserved.entries.length).toBeGreaterThan(0);
    expect(abortObserved.output).not.toContain(abortApiKey);
    expect(abortObserved.output).not.toContain(abortApiKeySha256);

    const dropDb = new Database(coreDbPath(boot.dataRoot));
    try {
      dropDb.exec(`DROP TRIGGER IF EXISTS fail_initial_provider_material;`);
    } finally {
      dropDb.close();
    }

    expect(countSideEffects(boot.dataRoot, 'prov_atomic_conflict', abortRefId, abortReqId)).toEqual(
      {
        revisions: 0,
        heads: 0,
        vaultRefs: 0,
        vaultMaterial: 0,
        receipts: 0,
        audits: 0,
        decisions: 0,
      }
    );
    expect(await canOpenServerKey(boot.vault, abortRefId)).toBe(false);
    expect(
      (await boot.client.operations['config.read']({ key: provKey })).currentRevisionId
    ).toBeNull();

    // With ONLY the receipt-stage trigger removed, the IDENTICAL request (exact same requestId,
    // text, reason, and initialProviderApiKey) commits cleanly as a fresh non-replayed write.
    const committed = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](abortInput)
    );
    expect(committed.replayed).toBe(false);
    expect(committed.removed).toBe(false);
    expect(committed.predecessorId).toBeNull();
    const afterRetryRead = ConfigReadResponseSchema.parse(
      await boot.client.operations['config.read']({ key: provKey })
    );
    expect(afterRetryRead.currentRevisionId).toBe(committed.revisionId);
    expect(afterRetryRead.providerKeyBinding).toEqual({
      secretRef: abortSecretRef,
      state: 'active',
      materialVersion: 1,
    });
    const openedAfterRetry = await boot.vault.backend().resolve({
      referenceId: abortRefId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(openedAfterRetry)).toBe(abortApiKey);
    if (openedAfterRetry instanceof Uint8Array) openedAfterRetry.fill(0);

    await expect(boot.client.operations['config.apply'](loserInput)).rejects.toMatchObject({
      status: 409,
      code: 'config_revision_conflict',
    });
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, loserRefId)
    ).toBeUndefined();
  });

  it('verifies idempotent replay privately against v1 without persisting secret or digest and refuses mismatched or post-rotation retries', async () => {
    const boot = await bootRealComposedCore('local');
    const refId = allocateEntityId('vault');
    const secretRef = `vault://${refId}`;
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_replay_check',
    };
    const before = await boot.client.operations['config.read']({ key: provKey });
    const reqId = randomUUID();
    const providerText = vaultKeyProviderText('prov_replay_check', 'Replay Provider', secretRef);
    const initialCreateSet = await reviewConfigSet(boot.client.operations, {
      key: provKey,
      text: providerText,
      remove: false,
      expectedReadSet: before.readSet,
    });
    const originalSecret = `replay-secret-a-${randomUUID()}`;
    const originalSecretSha256 = createHash('sha256').update(originalSecret).digest('hex');

    const first = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply']({
        requestId: reqId,
        key: provKey,
        expectedReadSet: initialCreateSet,
        text: providerText,
        remove: false,
        reason: 'Initial create for replay proof',
        initialProviderApiKey: originalSecret,
      })
    );
    expect(first.replayed).toBe(false);

    // Exact replay with identical key returns replayed: true with identical revision/decision/audit IDs.
    const replayed = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply']({
        requestId: reqId,
        key: provKey,
        expectedReadSet: initialCreateSet,
        text: providerText,
        remove: false,
        reason: 'Initial create for replay proof',
        initialProviderApiKey: originalSecret,
      })
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.revisionId).toBe(first.revisionId);
    expect(replayed.decisionId).toBe(first.decisionId);
    expect(replayed.auditEventId).toBe(first.auditEventId);
    expect(countSideEffects(boot.dataRoot, 'prov_replay_check', refId, reqId)).toEqual({
      revisions: 1,
      heads: 1,
      vaultRefs: 1,
      vaultMaterial: 1,
      receipts: 1,
      audits: 1,
      decisions: 1,
    });
    expectNonVacuousPersistedSecretFree(boot.dataRoot, {
      providerId: 'prov_replay_check',
      revisionId: first.revisionId,
      decisionId: first.decisionId,
      auditEventId: first.auditEventId,
      requestId: reqId,
      secret: originalSecret,
      secretSha256: originalSecretSha256,
    });

    // Same requestId with different key material refuses 409 idempotency_key_conflict without overwriting v1.
    await expect(
      boot.client.operations['config.apply']({
        requestId: reqId,
        key: provKey,
        expectedReadSet: initialCreateSet,
        text: providerText,
        remove: false,
        reason: 'Initial create for replay proof',
        initialProviderApiKey: `replay-secret-b-${randomUUID()}`,
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // Same requestId omitting initialProviderApiKey refuses 409 idempotency_key_conflict.
    await expect(
      boot.client.operations['config.apply']({
        requestId: reqId,
        key: provKey,
        expectedReadSet: initialCreateSet,
        text: providerText,
        remove: false,
        reason: 'Initial create for replay proof',
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    const stillV1 = await boot.vault.backend().resolve({
      referenceId: refId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(stillV1)).toBe(originalSecret);
    if (stillV1 instanceof Uint8Array) stillV1.fill(0);

    // After rotation to v2, replaying the original creation request fails closed recovery_required and preserves v2.
    const rotatedSecret = `replay-secret-v2-${randomUUID()}`;
    await boot.client.operations['vault.provider-api-key-set']({
      providerId: 'prov_replay_check',
      expectedSecretRef: secretRef,
      apiKey: rotatedSecret,
    });
    await expect(
      boot.client.operations['config.apply']({
        requestId: reqId,
        key: provKey,
        expectedReadSet: initialCreateSet,
        text: providerText,
        remove: false,
        reason: 'Initial create for replay proof',
        initialProviderApiKey: originalSecret,
      })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });

    const stillV2 = await boot.vault.backend().resolve({
      referenceId: refId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(stillV2)).toBe(rotatedSecret);
    if (stillV2 instanceof Uint8Array) stillV2.fill(0);
  });

  it('gives an active keyless API-key provider its first Vault key atomically without changing models, metadata, or routes, and refuses stale revisions and non-API-key profiles', async () => {
    const boot = await bootRealComposedCore('local');
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_keyless_later',
    };
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const initialProvRead = await boot.client.operations['config.read']({ key: provKey });
    const keylessDocument = {
      schemaVersion: 2,
      id: 'prov_keyless_later',
      kind: 'custom',
      vendor: 'openrouter',
      displayName: 'Keyless First Provider',
      baseUrl: 'https://openrouter.example/v1',
      models: ['custom/model-a', 'custom/model-b'],
      defaultModel: 'custom/model-a',
      modelMetadata: {
        'custom/model-a': {
          limit: { context: 131_072, output: 8_192 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
      credentialSource: { kind: 'none' },
    } as const;
    const keylessApply = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          requestId: randomUUID(),
          key: provKey,
          expectedReadSet: initialProvRead.readSet,
          text: JSON.stringify(keylessDocument),
          remove: false,
          reason: 'Save keyless provider before adding key',
        })
      )
    );
    expect(keylessApply.warnings).toContainEqual(
      expect.objectContaining({
        path: 'credentialSource',
        key: 'credentialSource',
        message: expect.stringMatching(/config\.apply/i),
      })
    );

    // Attach a Gateway route pointing at this keyless provider and record both documents before adding the key.
    const gwBefore = await boot.client.operations['config.read']({ key: gwKey });
    const gwDocWithRoute = {
      ...(gwBefore.document as Record<string, unknown>),
      logicalModels: [
        ...((gwBefore.document as { logicalModels?: unknown[] }).logicalModels ?? []),
        {
          id: 'keyless-route-tier',
          displayName: 'Keyless Route Tier',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary-keyless',
              providerProfileId: 'prov_keyless_later',
              providerModel: 'custom/model-a',
            },
          ],
        },
      ],
    };
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        requestId: randomUUID(),
        key: gwKey,
        expectedReadSet: gwBefore.readSet,
        text: JSON.stringify(gwDocWithRoute),
        remove: false,
        reason: 'Route logical model to keyless provider',
      })
    );
    const gwPinnedBefore = await boot.client.operations['config.read']({ key: gwKey });
    const keylessRead = ConfigReadResponseSchema.parse(
      await boot.client.operations['config.read']({ key: provKey })
    );
    expect(keylessRead.currentRevisionId).toBe(keylessApply.revisionId);
    expect(keylessRead.providerKeyBinding).toBeUndefined();

    // Give the keyless provider its first key atomically through config.validate + config.apply.
    const refId = allocateEntityId('vault');
    const secretRef = `vault://${refId}`;
    const firstKeyText = JSON.stringify({
      ...(keylessRead.document as Record<string, unknown>),
      credentialSource: { kind: 'vault-key', secretRef },
    });
    const reviewed = await reviewConfigSet(boot.client.operations, {
      key: provKey,
      text: firstKeyText,
      remove: false,
      expectedReadSet: keylessRead.readSet,
    });
    expect(reviewed.expectedRevision).toBe(keylessApply.revisionId);
    expect(reviewed.dependencies).toContainEqual({
      kind: 'provider-vault-key',
      target: secretRef,
      status: 'initial-provision',
      detail: 'v1',
    });
    expect(reviewed.dependencies).toContainEqual(
      expect.objectContaining({
        kind: 'provider-gateway-route-bound',
        status: 'resolved',
      })
    );

    const firstApiKey = `prov-first-key-after-keyless-${randomUUID()}`;
    const firstKeySha256 = createHash('sha256').update(firstApiKey).digest('hex');
    const firstKeyReqId = randomUUID();
    const appliedObserved = await observeEmittedLogs(async () =>
      ConfigApplyResponseSchema.parse(
        await boot.client.operations['config.apply']({
          requestId: firstKeyReqId,
          key: provKey,
          expectedReadSet: reviewed,
          text: firstKeyText,
          remove: false,
          reason: 'Add first Vault API key to keyless provider',
          initialProviderApiKey: firstApiKey,
        })
      )
    );
    const applied = appliedObserved.result;
    expect(applied.replayed).toBe(false);
    expect(applied.predecessorId).toBe(keylessApply.revisionId);
    expect(JSON.stringify(applied)).not.toContain(firstApiKey);
    expect(JSON.stringify(applied)).not.toContain(firstKeySha256);
    expect(appliedObserved.output).not.toContain(firstApiKey);
    expect(appliedObserved.output).not.toContain(firstKeySha256);

    // Every non-credential field and the Gateway document/revision stay byte-identical.
    const afterRead = ConfigReadResponseSchema.parse(
      await boot.client.operations['config.read']({ key: provKey })
    );
    const { credentialSource: _beforeCred, ...beforeOtherFields } = keylessRead.document as Record<
      string,
      unknown
    >;
    const { credentialSource: afterCred, ...afterOtherFields } = afterRead.document as Record<
      string,
      unknown
    >;
    expect(afterOtherFields).toEqual(beforeOtherFields);
    expect(afterCred).toEqual({ kind: 'vault-key', secretRef });
    expect(afterRead.providerKeyBinding).toEqual({
      secretRef,
      state: 'active',
      materialVersion: 1,
    });
    const gwAfter = await boot.client.operations['config.read']({ key: gwKey });
    expect(gwAfter.currentRevisionId).toBe(gwPinnedBefore.currentRevisionId);
    expect(gwAfter.document).toEqual(gwPinnedBefore.document);

    // Live runtime snapshot and Vault material are active together; persisted rows hold no secret or digest.
    expect(boot.runtimeConfig.current().providerRegistry.get('prov_keyless_later')?.secretRef).toBe(
      secretRef
    );
    const opened = await boot.vault.backend().resolve({
      referenceId: refId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(opened)).toBe(firstApiKey);
    if (opened instanceof Uint8Array) opened.fill(0);
    expect(boot.vault.backend().knownSecrets().get(refId)?.refusal).toBeNull();

    expectNonVacuousPersistedSecretFree(boot.dataRoot, {
      providerId: 'prov_keyless_later',
      revisionId: applied.revisionId,
      decisionId: applied.decisionId,
      auditEventId: applied.auditEventId,
      requestId: firstKeyReqId,
      secret: firstApiKey,
      secretSha256: firstKeySha256,
    });

    // Stale pre-key revision on the keyless path conflicts 409 with zero new Vault rows.
    const staleRefId = allocateEntityId('vault');
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: reviewed,
        text: JSON.stringify({
          ...(keylessRead.document as Record<string, unknown>),
          credentialSource: { kind: 'vault-key', secretRef: `vault://${staleRefId}` },
        }),
        remove: false,
        reason: 'Stale revision on keyless first-key path',
        initialProviderApiKey: 'stale-keyless-secret',
      })
    ).rejects.toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, staleRefId)
    ).toBeUndefined();

    // Non-API-key local predecessor refuses atomic first-key provisioning in preview and apply with zero Vault rows.
    const localKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_local_non_api',
    };
    const localInit = await boot.client.operations['config.read']({ key: localKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        requestId: randomUUID(),
        key: localKey,
        expectedReadSet: localInit.readSet,
        text: JSON.stringify({
          schemaVersion: 2,
          id: 'prov_local_non_api',
          kind: 'local',
          displayName: 'Local Non-API Predecessor',
          models: ['local-chat'],
          credentialSource: { kind: 'none' },
        }),
        remove: false,
        reason: 'Seed local provider predecessor',
      })
    );
    const localAfter = await boot.client.operations['config.read']({ key: localKey });
    const localKeyRefId = allocateEntityId('vault');
    const localCandidateText = vaultKeyProviderText(
      'prov_local_non_api',
      'Disallowed Local Key Upgrade',
      `vault://${localKeyRefId}`
    );
    const localPreview = await boot.client.operations['config.validate']({
      key: localKey,
      expectedRevisionId: localAfter.currentRevisionId,
      text: localCandidateText,
      remove: false,
    });
    expect(localPreview.valid).toBe(false);
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: localKey,
        expectedReadSet: localAfter.readSet,
        text: localCandidateText,
        remove: false,
        reason: 'Refuse first key on non-API-key local predecessor',
        initialProviderApiKey: `local-refused-secret-${randomUUID()}`,
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(
      await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, localKeyRefId)
    ).toBeUndefined();
  });

  it('recreates a previously removed provider with its removal revision as predecessor and a fresh Vault API key atomically', async () => {
    const boot = await bootRealComposedCore('local');
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_removed_recreate',
    };
    const before = await boot.client.operations['config.read']({ key: provKey });
    await boot.client.operations['config.apply'](
      await reviewConfigWrite(boot.client.operations, {
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: before.readSet,
        text: JSON.stringify({
          schemaVersion: 2,
          id: 'prov_removed_recreate',
          kind: 'custom',
          displayName: 'Initial Keyless',
          models: ['gpt-5.1'],
          credentialSource: { kind: 'none' },
        }),
        remove: false,
        reason: 'Create provider before removal',
      })
    );
    const activeRead = await boot.client.operations['config.read']({ key: provKey });
    const removed = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          requestId: randomUUID(),
          key: provKey,
          expectedReadSet: activeRead.readSet,
          text: null,
          remove: true,
          reason: 'Remove provider before recreating with key',
        })
      )
    );
    expect(removed.removed).toBe(true);

    const removedRead = ConfigReadResponseSchema.parse(
      await boot.client.operations['config.read']({ key: provKey })
    );
    expect(removedRead.currentRevisionId).toBe(removed.revisionId);
    expect(removedRead.selectedRevision?.removed).toBe(true);

    const refId = allocateEntityId('vault');
    const secretRef = `vault://${refId}`;
    const recreateText = vaultKeyProviderText(
      'prov_removed_recreate',
      'Recreated With Key',
      secretRef
    );

    // Omitting the observed removal revision (expectedRevision: null) conflicts 409.
    await expect(
      boot.client.operations['config.apply']({
        requestId: randomUUID(),
        key: provKey,
        expectedReadSet: {
          expectedRevision: null,
          targetGeneration: removedRead.targetGeneration,
          dependencies: [
            {
              kind: 'provider-vault-key',
              target: secretRef,
              status: 'initial-provision',
              detail: 'v1',
            },
          ],
        },
        text: recreateText,
        remove: false,
        reason: 'Null expected revision must fail on removal tombstone',
        initialProviderApiKey: 'stale-null-secret',
      })
    ).rejects.toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect(await readVaultItem(boot.dataRoot, { ownerScope: 'server' }, refId)).toBeUndefined();

    const reviewed = await reviewConfigSet(boot.client.operations, {
      key: provKey,
      text: recreateText,
      remove: false,
      expectedReadSet: removedRead.readSet,
    });
    expect(reviewed.expectedRevision).toBe(removed.revisionId);

    const recreatedKey = `prov-recreated-key-${randomUUID()}`;
    const recreatedKeySha256 = createHash('sha256').update(recreatedKey).digest('hex');
    const recreateReqId = randomUUID();
    const recreated = ConfigApplyResponseSchema.parse(
      await boot.client.operations['config.apply']({
        requestId: recreateReqId,
        key: provKey,
        expectedReadSet: reviewed,
        text: recreateText,
        remove: false,
        reason: 'Recreate previously removed provider with first API key',
        initialProviderApiKey: recreatedKey,
      })
    );
    expect(recreated.removed).toBe(false);
    expect(recreated.predecessorId).toBe(removed.revisionId);
    expectNonVacuousPersistedSecretFree(boot.dataRoot, {
      providerId: 'prov_removed_recreate',
      revisionId: recreated.revisionId,
      decisionId: recreated.decisionId,
      auditEventId: recreated.auditEventId,
      requestId: recreateReqId,
      secret: recreatedKey,
      secretSha256: recreatedKeySha256,
    });
    expect(
      boot.runtimeConfig.current().providerRegistry.get('prov_removed_recreate')?.secretRef
    ).toBe(secretRef);
    const opened = await boot.vault.backend().resolve({
      referenceId: refId,
      owner: { ownerScope: 'server' },
    });
    expect(vaultSecretMaterialToString(opened)).toBe(recreatedKey);
    if (opened instanceof Uint8Array) opened.fill(0);
    expect(boot.vault.backend().knownSecrets().get(refId)?.refusal).toBeNull();
  });

  it.each([
    'fresh create',
    'live keyless',
    'tombstone',
    'unassigned reference positive and exact replay',
  ] as const)(
    'enforces unused reference ownership across first-key provisioning (%s)',
    async (scenario) => {
      const boot = await bootRealComposedCore('local');
      const openaiKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: 'openai',
      };
      const openaiBefore = ConfigReadResponseSchema.parse(
        await boot.client.operations['config.read']({ key: openaiKey })
      );
      const assignedSecretRef = (
        openaiBefore.document as { credentialSource: { kind: string; secretRef: string } }
      ).credentialSource.secretRef;
      const assignedRefId = assignedSecretRef.slice('vault://'.length);
      expect(openaiBefore.providerKeyBinding).toEqual({
        secretRef: assignedSecretRef,
        state: 'absent',
      });

      const targetId = `prov_unused_${scenario.replaceAll(' ', '_')}`;
      const targetKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: targetId,
      };
      const makeKeylessTarget = async () => {
        const init = await boot.client.operations['config.read']({ key: targetKey });
        await boot.client.operations['config.apply'](
          await reviewConfigWrite(boot.client.operations, {
            requestId: randomUUID(),
            key: targetKey,
            expectedReadSet: init.readSet,
            text: JSON.stringify({
              schemaVersion: 2,
              id: targetId,
              kind: 'custom',
              displayName: 'Target Provider',
              models: ['gpt-5.1'],
              credentialSource: { kind: 'none' },
            }),
            remove: false,
            reason: 'Create keyless target for unused-ref scenario',
          })
        );
      };

      if (
        scenario === 'live keyless' ||
        scenario === 'unassigned reference positive and exact replay'
      ) {
        await makeKeylessTarget();
      } else if (scenario === 'tombstone') {
        await makeKeylessTarget();
        const active = await boot.client.operations['config.read']({ key: targetKey });
        await boot.client.operations['config.apply'](
          await reviewConfigWrite(boot.client.operations, {
            requestId: randomUUID(),
            key: targetKey,
            expectedReadSet: active.readSet,
            text: null,
            remove: true,
            reason: 'Remove target before tombstone unused-ref check',
          })
        );
      }

      const targetBefore = ConfigReadResponseSchema.parse(
        await boot.client.operations['config.read']({ key: targetKey })
      );

      if (scenario === 'unassigned reference positive and exact replay') {
        const ownRefId = allocateEntityId('vault');
        const ownSecretRef = `vault://${ownRefId}`;
        const ownText = vaultKeyProviderText(targetId, 'Target With Own Key', ownSecretRef);
        const preview = await boot.client.operations['config.validate']({
          key: targetKey,
          expectedRevisionId: targetBefore.currentRevisionId,
          text: ownText,
          remove: false,
        });
        expect(preview.valid).toBe(true);
        expect(preview.readSet?.dependencies).toContainEqual({
          kind: 'provider-vault-key',
          target: ownSecretRef,
          status: 'initial-provision',
          detail: 'v1',
        });
        const expectedReadSet = preview.readSet ?? preview.currentReadSet;
        expect(expectedReadSet).toBeDefined();
        const ownReqId = randomUUID();
        const ownSecret = `own-first-key-${randomUUID()}`;
        const committed = ConfigApplyResponseSchema.parse(
          await boot.client.operations['config.apply']({
            requestId: ownReqId,
            key: targetKey,
            expectedReadSet: expectedReadSet!,
            text: ownText,
            remove: false,
            reason: 'Commit unassigned reference',
            initialProviderApiKey: ownSecret,
          })
        );
        expect(committed.replayed).toBe(false);
        const replayed = ConfigApplyResponseSchema.parse(
          await boot.client.operations['config.apply']({
            requestId: ownReqId,
            key: targetKey,
            expectedReadSet: expectedReadSet!,
            text: ownText,
            remove: false,
            reason: 'Commit unassigned reference',
            initialProviderApiKey: ownSecret,
          })
        );
        expect(replayed.replayed).toBe(true);
        expect(replayed.revisionId).toBe(committed.revisionId);
        await expect(
          boot.client.operations['vault.provider-api-key-set']({
            providerId: 'openai',
            expectedSecretRef: assignedSecretRef,
            apiKey: 'openai-normal-save-after-first-key',
          })
        ).resolves.toEqual({ configured: true, providerId: 'openai' });
        return;
      }

      const borrowText = vaultKeyProviderText(targetId, 'Borrow Assigned Ref', assignedSecretRef);
      const preview = await boot.client.operations['config.validate']({
        key: targetKey,
        expectedRevisionId: targetBefore.currentRevisionId,
        text: borrowText,
        remove: false,
      });
      expect(preview.valid).toBe(false);
      expect(preview.errors.join('\n')).toContain('config-initial-provider-key-already-exists');
      expect(
        preview.readSet?.dependencies.some((dep) => dep.status === 'initial-provision') ?? false
      ).toBe(false);
      const expectedReadSet = preview.readSet ?? preview.currentReadSet;
      expect(expectedReadSet).toBeDefined();

      const beforeApplyCounts = snapshotConfigWriteCounts(boot.dataRoot, targetId);
      const refusedReqId = randomUUID();
      await expect(
        boot.client.operations['config.apply']({
          requestId: refusedReqId,
          key: targetKey,
          expectedReadSet: expectedReadSet!,
          text: borrowText,
          remove: false,
          reason: 'Refuse reusing another live Server provider reference',
          initialProviderApiKey: 'stolen-ref-secret',
        })
      ).rejects.toMatchObject({ status: 409, code: 'conflict' });

      await expectZeroConfigWriteEffects(boot.dataRoot, targetId, beforeApplyCounts, {
        requestId: refusedReqId,
        candidateVaultRefId: assignedRefId,
      });
      expect(
        ConfigReadResponseSchema.parse(
          await boot.client.operations['config.read']({ key: openaiKey })
        ).providerKeyBinding
      ).toEqual(openaiBefore.providerKeyBinding);
    }
  );

  it.each([
    'tombstone recreated as local',
    'tombstone recreated as oauth/subscription',
    'keyless API-key predecessor changed to local',
    'active local predecessor given direct candidate with first key',
    'OAuth-like predecessor given direct candidate with first key',
    'API-key candidate without a valid vault-key',
    'keyless API-key predecessor with valid vault-key positive control',
  ] as const)(
    'enforces widened first-key kind limits in preview and apply (%s)',
    async (scenario) => {
      const boot = await bootRealComposedCore('local');
      const targetId = `prov_kind_${scenario.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`;
      const targetKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: targetId,
      };
      const init = await boot.client.operations['config.read']({ key: targetKey });
      const initialKind =
        scenario === 'OAuth-like predecessor given direct candidate with first key'
          ? 'oauth'
          : scenario === 'active local predecessor given direct candidate with first key'
            ? 'local'
            : 'custom';
      await boot.client.operations['config.apply'](
        await reviewConfigWrite(boot.client.operations, {
          requestId: randomUUID(),
          key: targetKey,
          expectedReadSet: init.readSet,
          text: JSON.stringify({
            schemaVersion: 2,
            id: targetId,
            kind: initialKind,
            displayName: 'Initial Predecessor',
            models: ['gpt-5.1'],
            credentialSource: { kind: 'none' },
          }),
          remove: false,
          reason: 'Create predecessor for kind-limit check',
        })
      );
      if (scenario.startsWith('tombstone')) {
        const active = await boot.client.operations['config.read']({ key: targetKey });
        await boot.client.operations['config.apply'](
          await reviewConfigWrite(boot.client.operations, {
            requestId: randomUUID(),
            key: targetKey,
            expectedReadSet: active.readSet,
            text: null,
            remove: true,
            reason: 'Remove predecessor for tombstone kind-limit check',
          })
        );
      }

      const before = ConfigReadResponseSchema.parse(
        await boot.client.operations['config.read']({ key: targetKey })
      );
      const freshRefId = allocateEntityId('vault');
      const freshSecretRef = `vault://${freshRefId}`;

      if (scenario === 'keyless API-key predecessor with valid vault-key positive control') {
        const validText = vaultKeyProviderText(targetId, 'Valid Key Candidate', freshSecretRef);
        const preview = await boot.client.operations['config.validate']({
          key: targetKey,
          expectedRevisionId: before.currentRevisionId,
          text: validText,
          remove: false,
        });
        expect(preview.valid).toBe(true);
        expect(preview.readSet?.dependencies).toContainEqual({
          kind: 'provider-vault-key',
          target: freshSecretRef,
          status: 'initial-provision',
          detail: 'v1',
        });
        const expectedReadSet = preview.readSet ?? preview.currentReadSet;
        expect(expectedReadSet).toBeDefined();
        const committed = ConfigApplyResponseSchema.parse(
          await boot.client.operations['config.apply']({
            requestId: randomUUID(),
            key: targetKey,
            expectedReadSet: expectedReadSet!,
            text: validText,
            remove: false,
            reason: 'Positive control through validate-then-apply flow',
            initialProviderApiKey: `valid-kind-control-${randomUUID()}`,
          })
        );
        expect(committed.replayed).toBe(false);
        expect(committed.predecessorId).toBe(before.currentRevisionId);
        return;
      }

      const candidates: readonly {
        readonly text: string;
        readonly expectInvalidPreview: boolean;
        readonly expectedPreviewErrorPattern?: RegExp;
      }[] =
        scenario === 'tombstone recreated as local' ||
        scenario === 'keyless API-key predecessor changed to local'
          ? [
              {
                text: JSON.stringify({
                  schemaVersion: 2,
                  id: targetId,
                  kind: 'local',
                  displayName: 'Local Candidate',
                  models: ['local-chat'],
                  credentialSource: { kind: 'vault-key', secretRef: freshSecretRef },
                }),
                expectInvalidPreview: true,
                expectedPreviewErrorPattern: /config-dependency-unavailable/,
              },
            ]
          : scenario === 'tombstone recreated as oauth/subscription'
            ? [
                {
                  text: JSON.stringify({
                    schemaVersion: 2,
                    id: targetId,
                    kind: 'oauth',
                    vendor: 'openai_codex',
                    displayName: 'OAuth Candidate',
                    models: ['gpt-5.1'],
                    credentialSource: {
                      kind: 'subscription',
                      subscriptionProviderId: 'openai-codex',
                      accountSlotId: 'primary',
                    },
                  }),
                  expectInvalidPreview: true,
                  expectedPreviewErrorPattern: /config-dependency-unavailable/,
                },
              ]
            : scenario === 'active local predecessor given direct candidate with first key' ||
                scenario === 'OAuth-like predecessor given direct candidate with first key'
              ? [
                  {
                    text: vaultKeyProviderText(targetId, 'Direct Candidate', freshSecretRef),
                    expectInvalidPreview: true,
                    expectedPreviewErrorPattern: /config-dependency-unavailable/,
                  },
                ]
              : [
                  {
                    text: JSON.stringify({
                      schemaVersion: 2,
                      id: targetId,
                      kind: 'custom',
                      displayName: 'No Vault Key',
                      models: ['gpt-5.1'],
                      credentialSource: { kind: 'none' },
                    }),
                    expectInvalidPreview: false,
                  },
                  {
                    text: JSON.stringify({
                      schemaVersion: 2,
                      id: targetId,
                      kind: 'custom',
                      displayName: 'Malformed Vault Key',
                      models: ['gpt-5.1'],
                      credentialSource: { kind: 'vault-key', secretRef: 'not-a-vault-ref' },
                    }),
                    expectInvalidPreview: true,
                    expectedPreviewErrorPattern: /provider-key-secret-ref-invalid/,
                  },
                ];

      for (const candidate of candidates) {
        const preview = await boot.client.operations['config.validate']({
          key: targetKey,
          expectedRevisionId: before.currentRevisionId,
          text: candidate.text,
          remove: false,
        });
        expect(preview.valid).toBe(!candidate.expectInvalidPreview);
        if (candidate.expectedPreviewErrorPattern) {
          expect(preview.errors.join('\n')).toMatch(candidate.expectedPreviewErrorPattern);
        }
        expect(
          preview.readSet?.dependencies.some((dep) => dep.status === 'initial-provision') ?? false
        ).toBe(false);
        const expectedReadSet = preview.readSet ?? preview.currentReadSet ?? before.readSet;

        const beforeApplyCounts = snapshotConfigWriteCounts(boot.dataRoot, targetId);
        const refusedReqId = randomUUID();
        await expect(
          boot.client.operations['config.apply']({
            requestId: refusedReqId,
            key: targetKey,
            expectedReadSet,
            text: candidate.text,
            remove: false,
            reason: `Refuse widened first-key kind limit (${scenario})`,
            initialProviderApiKey: 'refused-kind-limit-secret',
          })
        ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

        await expectZeroConfigWriteEffects(boot.dataRoot, targetId, beforeApplyCounts, {
          requestId: refusedReqId,
          candidateVaultRefId: freshRefId,
        });
      }
    }
  );

  it.each(['active Vault reference', 'shipped-absent Vault reference'] as const)(
    'refuses initialProviderApiKey on a provider that already has an %s (409 stale first, then 400 naming vault.provider-api-key-set with zero effects)',
    async (mode) => {
      const boot = await bootRealComposedCore('local');
      let provKey: ConfigEntityKey;
      let existingSecretRef: string;
      let currentRead: ReturnType<typeof ConfigReadResponseSchema.parse>;

      if (mode === 'active Vault reference') {
        provKey = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'provider',
          instanceId: 'prov_already_active_ref',
        };
        const before = await boot.client.operations['config.read']({ key: provKey });
        const initRefId = allocateEntityId('vault');
        existingSecretRef = `vault://${initRefId}`;
        await boot.client.operations['config.apply'](
          await reviewConfigWrite(boot.client.operations, {
            requestId: randomUUID(),
            key: provKey,
            expectedReadSet: before.readSet,
            text: vaultKeyProviderText('prov_already_active_ref', 'Active Ref', existingSecretRef),
            remove: false,
            reason: 'Create active key-backed provider',
            initialProviderApiKey: 'existing-active-secret',
          })
        );
        currentRead = ConfigReadResponseSchema.parse(
          await boot.client.operations['config.read']({ key: provKey })
        );
        expect(currentRead.providerKeyBinding?.state).toBe('active');
      } else {
        provKey = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'provider',
          instanceId: 'openai',
        };
        currentRead = ConfigReadResponseSchema.parse(
          await boot.client.operations['config.read']({ key: provKey })
        );
        existingSecretRef = (
          currentRead.document as { credentialSource: { kind: string; secretRef: string } }
        ).credentialSource.secretRef;
        expect(currentRead.providerKeyBinding?.state).toBe('absent');
      }

      const freshRefId = allocateEntityId('vault');
      const freshSecretRef = `vault://${freshRefId}`;
      const candidateWithFreshRef = JSON.stringify({
        ...(currentRead.document as Record<string, unknown>),
        credentialSource: { kind: 'vault-key', secretRef: freshSecretRef },
      });

      // Stale revision check runs BEFORE the already-has-key-reference 400 refusal.
      const beforeStaleCounts = snapshotConfigWriteCounts(boot.dataRoot, provKey.instanceId);
      const staleReqId = randomUUID();
      await expect(
        boot.client.operations['config.apply']({
          requestId: staleReqId,
          key: provKey,
          expectedReadSet: {
            ...currentRead.readSet,
            expectedRevision: `sha256:${'d'.repeat(64)}`,
          },
          text: candidateWithFreshRef,
          remove: false,
          reason: 'Stale revision must conflict before key-reference refusal',
          initialProviderApiKey: 'stale-refused-secret',
        })
      ).rejects.toMatchObject({ status: 409, code: 'config_revision_conflict' });
      await expectZeroConfigWriteEffects(boot.dataRoot, provKey.instanceId, beforeStaleCounts, {
        requestId: staleReqId,
        candidateVaultRefId: freshRefId,
      });

      // Exact current revision refuses 400 invalid_request naming vault.provider-api-key-set
      // both with a fresh secretRef and with the profile's existing secretRef, with zero effects.
      for (const candidateSecretRef of [freshSecretRef, existingSecretRef]) {
        const candidateText = JSON.stringify({
          ...(currentRead.document as Record<string, unknown>),
          credentialSource: { kind: 'vault-key', secretRef: candidateSecretRef },
        });
        const preview = await boot.client.operations['config.validate']({
          key: provKey,
          expectedRevisionId: currentRead.currentRevisionId,
          text: candidateText,
          remove: false,
        });
        expect(
          preview.readSet?.dependencies.some((dep) => dep.status === 'initial-provision') ?? false
        ).toBe(false);
        const beforeRefusedCounts = snapshotConfigWriteCounts(boot.dataRoot, provKey.instanceId);
        const refusedReqId = randomUUID();
        await expect(
          boot.client.operations['config.apply']({
            requestId: refusedReqId,
            key: provKey,
            expectedReadSet: preview.readSet ?? preview.currentReadSet ?? currentRead.readSet,
            text: candidateText,
            remove: false,
            reason: 'Refuse initialProviderApiKey on profile that already has a key reference',
            initialProviderApiKey: 'refused-second-key-secret',
          })
        ).rejects.toMatchObject({
          status: 400,
          code: 'invalid_request',
          message: expect.stringMatching(/vault\.provider-api-key-set/i),
        });
        await expectZeroConfigWriteEffects(boot.dataRoot, provKey.instanceId, beforeRefusedCounts, {
          requestId: refusedReqId,
          ...(candidateSecretRef === freshSecretRef ? { candidateVaultRefId: freshRefId } : {}),
        });
      }

      const afterRead = ConfigReadResponseSchema.parse(
        await boot.client.operations['config.read']({ key: provKey })
      );
      expect(afterRead.currentRevisionId).toBe(currentRead.currentRevisionId);
      expect(afterRead.providerKeyBinding).toEqual(currentRead.providerKeyBinding);
    }
  );
});
