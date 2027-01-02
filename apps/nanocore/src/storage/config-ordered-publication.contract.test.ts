// openkit-test-platform: posix
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ConfigApplyRequestSchema,
  ConfigBundleApplyRequestSchema,
  ConfigListResponseSchema,
  ConfigReadResponseSchema,
  type ConfigReadSet,
  ConfigValidateResponseSchema,
  type OperationInput,
  type OperationOutput,
  selectReviewedWriteReadSet,
} from '@openkit/app-api-schemas';
import type { ConfigEntityKey, ConfigKindId, ConfigScopeKind } from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  revokeOpenKitAccessTokenRecordInTx,
} from '../auth/identity-tx.js';
import type { CoreServices } from '../composition/core-module.js';
import {
  createConfigOperationImplementations,
  publishActiveWorkspaceConfigFromS2Storage,
  readConfigScopeTargetGenerationOffMain,
} from '../config/config-operation-implementations.js';
import {
  type ConfigApplyTextResult,
  configStorageOperations,
} from '../config/config-storage-operations.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { createVaultReferenceOffMain } from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  executeRunnerIdempotencyReceiptDelete,
  type StorageReadTx,
  storageIdempotencyKey,
} from './core-write-operation-table.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { writeInstallationAuditIdInTx } from './installation-audit.js';
import { pruneExpiredReceiptsInTx } from './receipt-pruning.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { coreTarget } from './workspace-target.js';

const fixtures: StorageFixture[] = [];
const vaults: ReturnType<typeof createVaultUnlockState>[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const vault of vaults.splice(0)) {
    vault.lock();
  }
  for (const fixture of fixtures.splice(0)) {
    await fixture.close();
  }
  await shutdownAllCoreStorageClients();
});

interface OrderedPubHarness {
  readonly fixture: StorageFixture;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly adminTokenId: string;
  readonly actor: Actor;
  readonly vault: ReturnType<typeof createVaultUnlockState>;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly ops: ReturnType<typeof createConfigOperationImplementations>;
  readonly makeContext: (
    scope: AdmittedOperationContext['scope'],
    overrideActor?: Actor
  ) => AdmittedOperationContext;
}

async function createOrderedPubHarness(
  mode: 'server' | 'local' = 'server',
  options?: { readonly authTtlMs?: number }
): Promise<OrderedPubHarness> {
  const userId = allocateEntityId('usr');
  const sessionId = allocateEntityId('auth');
  const adminTokenId = allocateEntityId('tok');
  const fixture = createStorageFixture([userId]);
  fixtures.push(fixture);
  const { dataRoot, core, workspace, workspaceId } = fixture;

  // Mark root as an admitted S2 root so assertS2ConfigWriteAdmitted passes without legacy files.
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config', 'boot.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode }, null, 2)
  );

  const now = new Date();
  const expiresMs = now.getTime() + (options?.authTtlMs ?? 60 * 60 * 1000);
  core
    .prepare(
      `INSERT INTO users(id, display_name, email, status, kind, personal_workspace_id)
       VALUES (?, 'Admin', 'admin@example.test', 'active', ?, ?)`
    )
    .run(userId, mode === 'local' ? 'local' : 'human', workspaceId);
  if (mode === 'server') {
    core
      .prepare(
        `INSERT INTO session(id, user_id, expires_at, token, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, userId, expiresMs, randomUUID(), now.getTime(), now.getTime());
  }

  controlStoreFor(core).write((tx) => {
    if (mode === 'server') {
      insertOpenKitAccessTokenRecordInTx(tx, {
        tokenId: adminTokenId,
        ownerUserId: userId,
        tokenHash: 'a'.repeat(64),
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: now.toISOString(),
        expiresAt: new Date(expiresMs + 60_000).toISOString(),
      });
    }
    const initAuditId = allocateEntityId('aud');
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        auditEventId: initAuditId,
        action: 'core.initialize',
        actor: null,
        summary: 'Initialized Core for ordered config publication tests.',
        now,
        outcome: 'succeeded',
      })
    );
    writeInstallationAuditIdInTx(tx, { auditEventId: initAuditId, now: now.toISOString() });
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });

  // Authoritative retained control_workspaces row with name so workspace.settings runtime projection succeeds.
  const storedWorkspace = StoredWorkspaceV1Schema.parse({
    schemaVersion: 1,
    id: workspaceId,
    kind: 'general',
    name: 'Ordered Publication WS',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
  workspace
    .prepare(`UPDATE control_workspaces SET record_json = ? WHERE id = ?`)
    .run(JSON.stringify(writeRetainedV1(storedWorkspace)), workspaceId);

  controlStoreFor(workspace).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId });
  });

  addUserDatabase(fixture, userId);

  const actor: Actor =
    mode === 'server'
      ? {
          kind: 'session',
          userId,
          sessionId,
          adminTokenId,
        }
      : {
          kind: 'local',
          userId,
        };

  const vault = createVaultUnlockState({ dataRoot });
  vaults.push(vault);
  const runtimeConfig = await openRuntimeConfig({ dataRoot, hydrate: false });
  const admission = {
    dataRoot,
  } as unknown as CoreServices['admission'];
  const services = {
    dataRoot,
    mode,
    vault,
    runtimeConfig,
    admission,
  } as unknown as CoreServices;

  const ops = createConfigOperationImplementations(services);

  const makeContext = (
    scope: AdmittedOperationContext['scope'],
    overrideActor: Actor = actor
  ): AdmittedOperationContext => ({
    kind: 'public',
    actor: overrideActor,
    actorRef: { kind: 'user', id: overrideActor.userId },
    caller: {
      kind: 'user',
      userId: overrideActor.userId,
      isDeploymentAdministrator: true,
    },
    modelRole: null,
    scope,
  });

  return {
    fixture,
    dataRoot,
    workspaceId,
    userId,
    adminTokenId,
    actor,
    vault,
    runtimeConfig,
    ops,
    makeContext,
  };
}

function sampleAgentText(instanceId: string, displayName: string): string {
  return JSON.stringify(
    {
      schemaVersion: 2,
      id: instanceId,
      displayName,
      models: {
        preferredLogicalModelId: 'direct-core',
        allowedLogicalModelIds: ['direct-core'],
      },
      runtime: {
        adapter: 'codex',
        kind: 'codex',
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
        ],
        image: {
          kind: 'reference',
          ref: 'openkit/worker-runtimes:dev',
          pullPolicy: 'if-not-present',
        },
      },
      workspace: { root: '.' },
    },
    null,
    2
  );
}

async function reviewSingle(h: OrderedPubHarness, input: OperationInput<'config.apply'>) {
  const { key, text, remove, expectedReadSet } = input;
  const scope: AdmittedOperationContext['scope'] =
    key.scopeKind === 'workspace'
      ? { kind: 'workspace', workspaceId: key.ownerId }
      : { kind: key.scopeKind };
  const checked = ConfigValidateResponseSchema.parse(
    await h.ops['config.validate'](
      {
        key,
        text,
        remove,
        expectedRevisionId: expectedReadSet.expectedRevision,
      },
      h.makeContext(scope)
    )
  );
  return {
    ...input,
    expectedReadSet: { ...expectedReadSet, dependencies: checked.readSet!.dependencies },
  };
}

function bundleReview(preview: OperationOutput<'config.bundle-apply'>) {
  return {
    expectedReadSets: Object.fromEntries(
      preview.results.map(({ key, readSet }) => [key.kind + '/' + key.instanceId, readSet])
    ),
    reviewDigest: preview.reviewDigest!,
  };
}

async function reviewBundle(h: OrderedPubHarness, input: OperationInput<'config.bundle-apply'>) {
  const scope: AdmittedOperationContext['scope'] =
    input.scopeKind === 'workspace'
      ? { kind: 'workspace', workspaceId: input.ownerId }
      : { kind: input.scopeKind };
  const preview = await h.ops['config.bundle-apply'](
    { ...input, requestId: randomUUID(), dryRun: true },
    h.makeContext(scope)
  );
  return { ...input, ...bundleReview(preview) };
}

function buildBundle(
  scopeKind: ConfigScopeKind,
  members: readonly {
    readonly kind: ConfigKindId;
    readonly instanceId: string;
    readonly documentVersion?: number | undefined;
    readonly text: string;
  }[]
) {
  const files: Record<string, string> = {};
  const documents = members.map((m) => {
    const path = `documents/${m.kind}/${m.instanceId}.json`;
    files[path] = m.text;
    return {
      kind: m.kind,
      instanceId: m.instanceId,
      path,
      documentVersion: m.documentVersion ?? 2,
      byteLength: Buffer.byteLength(m.text, 'utf8'),
      digest: `sha256:${sha256Hex(m.text)}`,
    };
  });
  return {
    manifest: {
      schemaVersion: 1 as const,
      requiredFeatures: [] as string[],
      scopeKind,
      documents,
    },
    files,
  };
}

describe('Ordered configuration publication with real authority, reciprocal evidence, and runner receipts (A-EVD-7..9, S2 §4.8)', () => {
  it('binds an Agent that permits all models only to its named preferred model', async () => {
    const h = await createOrderedPubHarness();
    const ctx = h.makeContext({ kind: 'server' });
    const gatewayKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    } as const;
    const base = ConfigReadResponseSchema.parse(
      await h.ops['config.read']({ key: gatewayKey }, ctx)
    );
    await h.ops['config.apply'](
      {
        key: gatewayKey,
        expectedReadSet: base.readSet,
        remove: false,
        requestId: randomUUID(),
        reason: 'Publish two selectable model names',
        text: JSON.stringify({
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: ['smart', 'other'].map((id) => ({
            id,
            displayName: id,
            routes: [],
            contextManagement: [{ type: 'compaction', compactThreshold: 120_000 }],
          })),
        }),
      },
      ctx
    );
    const gateway = ConfigReadResponseSchema.parse(
      await h.ops['config.read']({ key: gatewayKey }, ctx)
    );
    const key = { ...gatewayKey, kind: 'agent', instanceId: 'agent_smart' } as const;
    const checked = ConfigValidateResponseSchema.parse(
      await h.ops['config.validate'](
        {
          key,
          expectedRevisionId: null,
          remove: false,
          text: JSON.stringify({
            ...JSON.parse(sampleAgentText(key.instanceId, 'Smart Agent')),
            models: { preferredLogicalModelId: 'smart', allowedLogicalModelIds: 'all' },
          }),
        },
        ctx
      )
    );
    expect(checked.valid).toBe(true);
    expect(checked.readSet?.dependencies).toEqual([
      {
        kind: 'agent-logical-model',
        target: 'smart',
        status: 'resolved',
        revisionId: gateway.currentRevisionId,
        digest: gateway.selectedRevision!.documentDigest,
      },
    ]);
  });

  it('commits real Server, Workspace, and User single applies with reciprocal permission_decisions + audit_events + runner receipt in each owner DB', async () => {
    const h = await createOrderedPubHarness('server');

    // 1. Server scope (`agent`)
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');
    const serverReqId = randomUUID();
    const agentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_ordered',
    };
    const serverApplied = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: agentKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
        text: sampleAgentText('agent_ordered', 'Ordered Agent'),
        remove: false,
        reason: 'Create ordered server agent',
        requestId: serverReqId,
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(serverApplied.replayed).toBe(false);
    expect(serverApplied.decisionId).toMatch(/^pd_/);
    expect(serverApplied.auditEventId).toMatch(/^aud_/);

    const coreEvidence = h.fixture.core
      .prepare(
        `SELECT r.revision_id, r.decision_id, r.audit_event_id, d.owner_scope, d.result,
                a.request_id, a.action, a.outcome
         FROM config_revisions r
         JOIN permission_decisions d ON d.decision_id = r.decision_id
         JOIN audit_events a ON a.audit_event_id = r.audit_event_id
           AND a.permission_decision_id = d.decision_id
           AND d.audit_event_id = a.audit_event_id
         WHERE r.revision_id = ?`
      )
      .all(serverApplied.revisionId);
    expect(coreEvidence).toEqual([
      {
        revision_id: serverApplied.revisionId,
        decision_id: serverApplied.decisionId,
        audit_event_id: serverApplied.auditEventId,
        owner_scope: 'server',
        result: 'allow',
        request_id: serverReqId,
        action: 'config.apply',
        outcome: 'succeeded',
      },
    ]);
    expect(
      h.fixture.core
        .prepare(`SELECT command_name, request_id FROM idempotency_requests WHERE request_id = ?`)
        .all(serverReqId)
    ).toEqual([{ command_name: 'config.apply.core', request_id: serverReqId }]);

    // 2. Workspace scope (`workspace.settings`)
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const wsReqId = randomUUID();
    const wsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: h.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const wsApplied = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: wsKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: wsGen, dependencies: [] },
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent_ordered' }),
        remove: false,
        reason: 'Seed workspace settings',
        requestId: wsReqId,
      }),
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(wsApplied.replayed).toBe(false);
    expect(
      h.fixture.workspace
        .prepare(
          `SELECT d.owner_scope, d.workspace_id, a.request_id
           FROM config_revisions r
           JOIN permission_decisions d ON d.decision_id = r.decision_id
           JOIN audit_events a ON a.audit_event_id = r.audit_event_id
             AND a.permission_decision_id = d.decision_id
             AND d.audit_event_id = a.audit_event_id
           WHERE r.revision_id = ?`
        )
        .all(wsApplied.revisionId)
    ).toEqual([{ owner_scope: 'workspace', workspace_id: h.workspaceId, request_id: wsReqId }]);
    // Workspace write must record its own runner receipt and must NOT write Workspace decision/audit into Core.
    expect(
      h.fixture.workspace
        .prepare(`SELECT command_name, request_id FROM idempotency_requests WHERE request_id = ?`)
        .all(wsReqId)
    ).toEqual([{ command_name: 'config.apply.workspace', request_id: wsReqId }]);
    expect(
      h.fixture.core.prepare(`SELECT 1 FROM audit_events WHERE request_id = ?`).all(wsReqId)
    ).toEqual([]);

    // 3. User scope (`user.preferences`)
    const userGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'user', h.userId);
    const userReqId = randomUUID();
    const userKey: ConfigEntityKey = {
      scopeKind: 'user',
      ownerId: h.userId,
      kind: 'user.preferences',
      instanceId: 'default',
    };
    const userApplied = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: userKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: userGen, dependencies: [] },
        text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
        remove: false,
        reason: 'Save user preferences',
        requestId: userReqId,
      }),
      h.makeContext({ kind: 'user' })
    );
    expect(userApplied.replayed).toBe(false);
    const userDb = new Database(userDbPath(h.dataRoot, h.userId), { readonly: true });
    try {
      expect(
        userDb
          .prepare(
            `SELECT d.owner_scope, a.request_id
             FROM config_revisions r
             JOIN permission_decisions d ON d.decision_id = r.decision_id
             JOIN audit_events a ON a.audit_event_id = r.audit_event_id
               AND a.permission_decision_id = d.decision_id
               AND d.audit_event_id = a.audit_event_id
             WHERE r.revision_id = ?`
          )
          .all(userApplied.revisionId)
      ).toEqual([{ owner_scope: 'user', request_id: userReqId }]);
      expect(
        userDb
          .prepare(`SELECT command_name FROM idempotency_requests WHERE request_id = ?`)
          .all(userReqId)
      ).toEqual([{ command_name: 'config.apply.user' }]);
    } finally {
      userDb.close();
    }
  });

  it('commits a two-member bundle with two distinct reciprocal decision/audit pairs + one receipt, and rolls back member #1 completely when member #2 fails', async () => {
    const h = await createOrderedPubHarness('server');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');

    const bundle = buildBundle('server', [
      {
        kind: 'gateway',
        instanceId: 'default',
        documentVersion: 1,
        text: JSON.stringify(
          {
            schemaVersion: 1,
            requiredFeatures: ['gateway.routing.v1'],
            enabled: true,
            logicalModels: [],
          },
          null,
          2
        ),
      },
      {
        kind: 'agent',
        instanceId: 'agent_bundle_a',
        text: sampleAgentText('agent_bundle_a', 'Bundle Agent A'),
      },
    ]);

    // Dry-run produces preview with zero DB effects.
    const dryRunReqId = randomUUID();
    const preview = await h.ops['config.bundle-apply'](
      {
        scopeKind: 'server',
        ownerId: 'server',
        expectedReadSets: {
          'gateway/default': {
            expectedRevision: null,
            targetGeneration: serverGen,
            dependencies: [],
          },
          'agent/agent_bundle_a': {
            expectedRevision: null,
            targetGeneration: serverGen,
            dependencies: [],
          },
        },
        manifest: bundle.manifest,
        files: bundle.files,
        bindings: { credentials: {}, principals: {}, resources: {} },
        dryRun: true,
        reason: 'Preview two-member bundle',
        requestId: dryRunReqId,
      },
      h.makeContext({ kind: 'server' })
    );
    expect(preview.dryRun).toBe(true);
    expect(preview.results).toHaveLength(2);
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toEqual([]);
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`)
        .all(dryRunReqId)
    ).toEqual([]);

    const reviewedBundle = bundleReview(preview);
    // Failure at member #2 (stale revision) rolls back member #1 completely.
    const failedReqId = randomUUID();
    await expect(
      h.ops['config.bundle-apply'](
        {
          scopeKind: 'server',
          ownerId: 'server',
          ...reviewedBundle,
          expectedReadSets: {
            ...reviewedBundle.expectedReadSets,
            'agent/agent_bundle_a': {
              ...reviewedBundle.expectedReadSets['agent/agent_bundle_a']!,
              expectedRevision: policyDigest('nonexistent'),
            },
          },
          manifest: bundle.manifest,
          files: bundle.files,
          bindings: { credentials: {}, principals: {}, resources: {} },
          dryRun: false,
          reason: 'Should roll back completely',
          requestId: failedReqId,
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toEqual([]);
    expect(
      h.fixture.core.prepare(`SELECT 1 FROM audit_events WHERE request_id = ?`).all(failedReqId)
    ).toEqual([]);
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`)
        .all(failedReqId)
    ).toEqual([]);

    // Mid-write failure on member #2 after member #1 inserts also rolls back member #1 completely.
    const midWriteFailReqId = randomUUID();
    h.fixture.core.exec(
      `CREATE TRIGGER fail_bundle_member_two BEFORE INSERT ON config_revisions
       WHEN NEW.kind = 'agent'
       BEGIN SELECT RAISE(ABORT, 'simulated-member-2-insert-failure'); END`
    );
    try {
      await expect(
        h.ops['config.bundle-apply'](
          {
            scopeKind: 'server',
            ownerId: 'server',
            ...reviewedBundle,
            manifest: bundle.manifest,
            files: bundle.files,
            bindings: { credentials: {}, principals: {}, resources: {} },
            dryRun: false,
            reason: 'Should roll back member #1 after member #2 insert aborts',
            requestId: midWriteFailReqId,
          },
          h.makeContext({ kind: 'server' })
        )
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'constraint',
        commit: 'not-committed',
      });
    } finally {
      h.fixture.core.exec(`DROP TRIGGER IF EXISTS fail_bundle_member_two`);
    }
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toEqual([]);
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM audit_events WHERE request_id = ?`)
        .all(midWriteFailReqId)
    ).toEqual([]);
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`)
        .all(midWriteFailReqId)
    ).toEqual([]);

    // Valid live apply commits both members with 2 distinct (decisionId, auditEventId) pairs + 1 receipt.
    const liveReqId = randomUUID();
    const applied = await h.ops['config.bundle-apply'](
      {
        scopeKind: 'server',
        ownerId: 'server',
        ...reviewedBundle,
        manifest: bundle.manifest,
        files: bundle.files,
        bindings: { credentials: {}, principals: {}, resources: {} },
        dryRun: false,
        reason: 'Apply two-member bundle',
        requestId: liveReqId,
      },
      h.makeContext({ kind: 'server' })
    );
    expect(applied.dryRun).toBe(false);
    expect(applied.results).toHaveLength(2);
    const linkedRows = h.fixture.core
      .prepare(
        `SELECT r.kind, r.decision_id, r.audit_event_id, a.request_id
         FROM config_revisions r
         JOIN permission_decisions d ON d.decision_id = r.decision_id
         JOIN audit_events a ON a.audit_event_id = r.audit_event_id
           AND a.permission_decision_id = d.decision_id
           AND d.audit_event_id = a.audit_event_id
         WHERE a.request_id = ?
         ORDER BY r.kind ASC`
      )
      .all(liveReqId) as Array<{
      kind: string;
      decision_id: string;
      audit_event_id: string;
      request_id: string;
    }>;
    expect(linkedRows).toHaveLength(2);
    expect(new Set(linkedRows.map((r) => r.decision_id)).size).toBe(2);
    expect(new Set(linkedRows.map((r) => r.audit_event_id)).size).toBe(2);
    expect(
      h.fixture.core
        .prepare(`SELECT command_name FROM idempotency_requests WHERE request_id = ?`)
        .all(liveReqId)
    ).toEqual([{ command_name: 'config.bundle-apply.core' }]);

    // Replaying the same bundle returns the exact committed revision IDs without writing extra rows.
    const replayed = await h.ops['config.bundle-apply'](
      {
        scopeKind: 'server',
        ownerId: 'server',
        ...reviewedBundle,
        manifest: bundle.manifest,
        files: bundle.files,
        bindings: { credentials: {}, principals: {}, resources: {} },
        dryRun: false,
        reason: 'Apply two-member bundle',
        requestId: liveReqId,
      },
      h.makeContext({ kind: 'server' })
    );
    expect(replayed.results.map((r) => r.revisionId)).toEqual(
      applied.results.map((r) => r.revisionId)
    );
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(2);
  });

  it('replaces and clears the default mount on publication and same-name Workspace refresh', async () => {
    const h = await createOrderedPubHarness('server');
    const { workspaceId, dataRoot, runtimeConfig } = h;
    const refresh = await openRuntimeConfig({ dataRoot, hydrate: false });
    const key: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const targetGeneration = await readConfigScopeTargetGenerationOffMain(
      dataRoot,
      'workspace',
      workspaceId
    );
    let expectedRevision: string | null = null;
    for (const knowledgeBaseId of [allocateEntityId('kb'), allocateEntityId('kb'), undefined]) {
      const knowledgeMounts = knowledgeBaseId
        ? [
            {
              name: 'notes',
              backend: 'local',
              root: 'knowledge/notes',
              default: true,
              knowledgeBaseId,
            },
          ]
        : undefined;
      const input = await reviewSingle(h, {
        key,
        expectedReadSet: { expectedRevision, targetGeneration, dependencies: [] },
        text: JSON.stringify({ schemaVersion: 2, knowledgeMounts }),
        remove: false,
        reason: 'Change the default mount',
        requestId: randomUUID(),
      });
      const applied = await h.ops['config.apply'](
        input,
        h.makeContext({ kind: 'workspace', workspaceId })
      );
      expectedRevision = applied.revisionId;
      await publishActiveWorkspaceConfigFromS2Storage(dataRoot, refresh, workspaceId);
      for (const manager of [runtimeConfig, refresh]) {
        const ws = manager
          .current()
          .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace;
        expect(ws?.name).toBe('Ordered Publication WS');
        expect(ws?.knowledgeMounts?.find((mount) => mount.default)?.knowledgeBaseId).toBe(
          knowledgeBaseId
        );
        expect.soft(ws?.defaultKnowledgeBaseId).toBe(knowledgeBaseId);
      }
    }
  });

  it('replays historical R1 after R2 committed without reinstalling R1 over R2 in live runtimeConfig, and survives 7-day receipt expiry/pruning while failing closed on tampered evidence', async () => {
    const h = await createOrderedPubHarness('server');
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const wsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: h.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };

    const req1 = randomUUID();
    const r1Input = await reviewSingle(h, {
      key: wsKey,
      expectedReadSet: { expectedRevision: null, targetGeneration: wsGen, dependencies: [] },
      text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-r1' }),
      remove: false,
      reason: 'Publish R1',
      requestId: req1,
    });
    const r1 = await h.ops['config.apply'](
      r1Input,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(r1.replayed).toBe(false);

    const req2 = randomUUID();
    const r2Input = await reviewSingle(h, {
      key: wsKey,
      expectedReadSet: {
        expectedRevision: r1.revisionId,
        targetGeneration: wsGen,
        dependencies: [],
      },
      text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-r2', channels: 'off' }),
      remove: false,
      reason: 'Publish R2 with channels off',
      requestId: req2,
    });
    const r2 = await h.ops['config.apply'](
      r2Input,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(r2.replayed).toBe(false);

    // Live runtime view holds R2.
    const liveBeforeReplay = h.runtimeConfig
      .current()
      .workspaceConfigs.find((w) => w.workspaceId === h.workspaceId)?.config.workspace;
    expect(liveBeforeReplay?.defaultAgentId).toBe('agent-r2');
    expect(liveBeforeReplay?.channels).toBe('off');

    // 1. Replay R1 while live receipt exists: returns R1 result, replayed=true, zero new rows,
    // AND live runtimeConfig MUST remain at R2 (channels: 'off', defaultAgentId: 'agent-r2')!
    const r1ReplayLive = await h.ops['config.apply'](
      r1Input,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(r1ReplayLive.replayed).toBe(true);
    expect(r1ReplayLive.revisionId).toBe(r1.revisionId);
    expect(r1ReplayLive.decisionId).toBe(r1.decisionId);
    expect(r1ReplayLive.auditEventId).toBe(r1.auditEventId);
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(2);
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(2);

    const liveAfterReplay = h.runtimeConfig
      .current()
      .workspaceConfigs.find((w) => w.workspaceId === h.workspaceId)?.config.workspace;
    expect(liveAfterReplay?.defaultAgentId).toBe('agent-r2');
    expect(liveAfterReplay?.channels).toBe('off');

    // 2. Aging ONLY the receipt while published_at is still fresh (< 7 days) fails closed (recovery_required)!
    const wsDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const runRawWsArrange = (fn: (db: Database.Database) => void): void => {
      const arrangeDb = new Database(wsDbPath, { fileMustExist: true });
      try {
        fn(arrangeDb);
      } finally {
        arrangeDb.close();
      }
    };
    runRawWsArrange((db) => {
      db.prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z',
             expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      ).run(req1);
    });
    await expect(
      h.ops['config.apply'](
        r1Input,
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // 2b. Deleting a FRESH receipt (< 7 days from published_at) is premature receipt loss -> recovery_required!
    runRawWsArrange((db) => {
      db.prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`).run(req1);
    });
    await expect(
      h.ops['config.apply'](
        r1Input,
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // 5b. Surviving orphan Audit row with missing config_revisions row fails closed (recovery_required)!
    const orphanReqId = randomUUID();
    runRawWsArrange((db) => {
      const orphanAudit = prepareAuditEvent({
        auditEventId: allocateEntityId('aud'),
        workspaceId: h.workspaceId,
        requestId: orphanReqId,
        actor: { kind: 'user', id: h.userId },
        category: 'approval',
        action: 'config.apply',
        severity: 'info',
        outcome: 'succeeded',
        now: new Date(),
        resource: `workspace:${h.workspaceId}:workspace.settings:default`,
        summary: 'Orphan audit without revision',
      });
      db.prepare(
        `INSERT INTO audit_events (
           audit_event_id, workspace_id, request_id, actor_json, category, action, severity,
           outcome, resource, summary, created_at, occurred_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      ).run(
        orphanAudit.id,
        h.workspaceId,
        orphanReqId,
        JSON.stringify(orphanAudit.actor),
        orphanAudit.category,
        orphanAudit.action,
        orphanAudit.severity,
        orphanAudit.outcome,
        orphanAudit.resource,
        orphanAudit.summary,
        orphanAudit.createdAt,
        orphanAudit.occurredAt
      );
    });
    await expect(
      h.ops['config.apply'](
        { ...r1Input, expectedReadSet: r2.readSet!, requestId: orphanReqId },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // 5c. Also verify tampered evidence with a LIVE receipt fails closed on projection.
    runRawWsArrange((db) => {
      db.prepare(`DELETE FROM permission_decisions WHERE decision_id = ?`).run(r2.decisionId);
    });
    await expect(
      h.ops['config.apply'](
        {
          key: wsKey,
          expectedReadSet: r2Input.expectedReadSet,
          text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-r2', channels: 'off' }),
          remove: false,
          reason: 'Publish R2 with channels off',
          requestId: req2,
        },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(2);

    // 3–5. Genuine day-7 expiry WITH real owner receipt present at deciding lookup vs actual prune
    // on the SAME aged publication using owner-controlled time (zero trigger drop, zero synthetic key).
    const t0 = Date.parse('2026-12-10T00:00:00.000Z');
    const agedAuthTtlMs = 30 * 24 * 60 * 60 * 1000;
    const configRegistry = createStorageOperationRegistry([configStorageOperations]);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(t0);
      const agedH = await createOrderedPubHarness('server', { authTtlMs: agedAuthTtlMs });

      const agedWsKey: ConfigEntityKey = {
        scopeKind: 'workspace',
        ownerId: agedH.workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      };
      const agedCoreReadTx: StorageReadTx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          agedH.fixture.core.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          agedH.fixture.core.prepare(sql).all(...params) as T[],
      };
      const agedWsGen = executeRegisteredStorageRead<{ readonly targetGeneration: string }>(
        configRegistry,
        agedH.fixture.workspace,
        `workspace:${agedH.workspaceId}`,
        'workspace',
        1,
        'config.spine.read-generation.workspace',
        { scopeKind: 'workspace', ownerId: agedH.workspaceId },
        { coreTx: agedCoreReadTx, dataRoot: agedH.dataRoot }
      ).targetGeneration;

      const agedReq1 = randomUUID();
      const agedSessionId = agedH.actor.kind === 'session' ? agedH.actor.sessionId : '';
      const makeAgedPayload = (overrides: {
        readonly expectedReadSet: ConfigReadSet;
        readonly text: string;
        readonly reason: string;
        readonly requestId: string;
      }) => ({
        actor: {
          kind: 'session' as const,
          userId: agedH.userId,
          sessionId: agedSessionId,
          adminTokenId: agedH.adminTokenId,
        },
        actorRef: { kind: 'user' as const, id: agedH.userId },
        caller: {
          kind: 'user' as const,
          userId: agedH.userId,
          isDeploymentAdministrator: true,
        },
        serverMode: true,
        requestId: overrides.requestId,
        key: agedWsKey,
        expectedReadSet: overrides.expectedReadSet,
        text: overrides.text,
        remove: false,
        reason: overrides.reason,
      });
      const agedDependencies = (target: string): ConfigReadSet['dependencies'] => [
        {
          kind: 'workspace-agent-ref',
          target,
          status: 'retained-unavailable',
          revisionId: null,
          digest: null,
        },
      ];
      const agedR1Payload = makeAgedPayload({
        expectedReadSet: {
          expectedRevision: null,
          targetGeneration: agedWsGen,
          dependencies: agedDependencies('agent-r1'),
        },
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-r1' }),
        reason: 'Publish R1',
        requestId: agedReq1,
      });
      const runAgedApply = (payload: ReturnType<typeof makeAgedPayload>) =>
        executeRegisteredStorageWrite<ConfigApplyTextResult>(
          configRegistry,
          agedH.fixture.workspace,
          `workspace:${agedH.workspaceId}`,
          'workspace',
          1,
          'config.spine.apply.workspace',
          payload,
          { coreTx: agedCoreReadTx, dataRoot: agedH.dataRoot }
        );
      const expectStorageRefusalCode = (fn: () => unknown, expectedCode: string): void => {
        let caught: unknown;
        try {
          fn();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(StorageOperationRefusalError);
        expect((caught as StorageOperationRefusalError).code).toBe(expectedCode);
      };

      const derivedAgedKey = storageIdempotencyKey('config.apply.workspace', agedReq1, {
        kind: 'config.apply',
        scopeKind: 'workspace',
        ownerId: agedH.workspaceId,
      });

      const agedR1 = runAgedApply(agedR1Payload);
      expect(agedR1.replayed).toBe(false);

      // Verify the REAL owner receipt row exists under the exact derived key with 7-day TTL.
      const realReceiptRow = agedH.fixture.workspace
        .prepare(
          `SELECT request_key, command_name, request_id, input_hash, created_at, expires_at
           FROM idempotency_requests
           WHERE request_key = ?`
        )
        .get(derivedAgedKey) as
        | {
            readonly request_key: string;
            readonly command_name: string;
            readonly request_id: string;
            readonly input_hash: string;
            readonly created_at: string;
            readonly expires_at: string;
          }
        | undefined;
      const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
      expect(realReceiptRow).toBeDefined();
      expect(realReceiptRow?.command_name).toBe('config.apply.workspace');
      expect(realReceiptRow?.request_id).toBe(agedReq1);
      expect(Date.parse(realReceiptRow!.created_at)).toBe(t0);
      expect(Date.parse(realReceiptRow!.expires_at)).toBe(t0 + SEVEN_DAYS_MS);

      vi.setSystemTime(t0 + 60_000);
      const agedReq2 = randomUUID();
      const derivedAgedR2Key = storageIdempotencyKey('config.apply.workspace', agedReq2, {
        kind: 'config.apply',
        scopeKind: 'workspace',
        ownerId: agedH.workspaceId,
      });
      const agedR2 = runAgedApply(
        makeAgedPayload({
          expectedReadSet: {
            expectedRevision: agedR1.value.revision.revisionId,
            targetGeneration: agedWsGen,
            dependencies: agedDependencies('agent-r2'),
          },
          text: JSON.stringify({
            schemaVersion: 2,
            defaultAgentId: 'agent-r2',
            channels: 'off',
          }),
          reason: 'Publish R2 with channels off',
          requestId: agedReq2,
        })
      );
      expect(agedR2.replayed).toBe(false);

      // Just before 7-day expiry: live receipt still replays exact R1 without replacing R2 head.
      vi.setSystemTime(t0 + SEVEN_DAYS_MS - 1_000);
      const agedBeforeExpiry = runAgedApply(agedR1Payload);
      expect(agedBeforeExpiry.replayed).toBe(true);
      expect(agedBeforeExpiry.value.revision.revisionId).toBe(agedR1.value.revision.revisionId);

      // At exact 7-day expiry WITH REAL OWNER RECEIPT STILL PRESENT at deciding lookup:
      const expiryIso = new Date(t0 + SEVEN_DAYS_MS).toISOString();
      vi.setSystemTime(t0 + SEVEN_DAYS_MS);
      expect(
        agedH.fixture.workspace
          .prepare(`SELECT 1 FROM idempotency_requests WHERE request_key = ?`)
          .all(derivedAgedKey)
      ).toHaveLength(1);
      const r1ReplayExpiredRetained = runAgedApply(agedR1Payload);
      expect(r1ReplayExpiredRetained.replayed).toBe(true);
      expect(r1ReplayExpiredRetained.value.revision.revisionId).toBe(
        agedR1.value.revision.revisionId
      );
      expect(r1ReplayExpiredRetained.value.revision.decisionId).toBe(
        agedR1.value.revision.decisionId
      );
      expect(r1ReplayExpiredRetained.value.revision.auditEventId).toBe(
        agedR1.value.revision.auditEventId
      );
      expectStorageRefusalCode(
        () => runAgedApply({ ...agedR1Payload, reason: 'Changed reason with expired receipt' }),
        'idempotency_key_conflict'
      );

      // Actual owner pruning (eligibility selection + runner private delete) on the SAME aged publication:
      // selects and deletes ONLY expired agedR1 while leaving still-live agedR2 (t0+60s+7d) intact.
      const prunePass = controlStoreFor(agedH.fixture.workspace).write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'workspace',
          nowIso: expiryIso,
          legalHold: false,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );
      expect(prunePass.deletedKeys).toEqual([derivedAgedKey]);
      expect(
        agedH.fixture.workspace
          .prepare(`SELECT 1 FROM idempotency_requests WHERE request_key = ?`)
          .all(derivedAgedKey)
      ).toHaveLength(0);
      expect(
        agedH.fixture.workspace
          .prepare(`SELECT 1 FROM idempotency_requests WHERE request_key = ?`)
          .all(derivedAgedR2Key)
      ).toHaveLength(1);

      const r1ReplayPruned = runAgedApply(agedR1Payload);
      expect(r1ReplayPruned.replayed).toBe(true);
      expect(r1ReplayPruned.value.revision.revisionId).toBe(agedR1.value.revision.revisionId);
      expect(r1ReplayPruned.value.revision.decisionId).toBe(agedR1.value.revision.decisionId);
      expect(r1ReplayPruned.value.revision.auditEventId).toBe(agedR1.value.revision.auditEventId);
      expect(agedH.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
        2
      );
      const selectedAfterPrune = agedH.fixture.workspace
        .prepare(
          `SELECT revision_id FROM config_heads WHERE kind = 'workspace.settings' AND instance_id = 'default'`
        )
        .get() as { readonly revision_id: string } | undefined;
      expect(selectedAfterPrune?.revision_id).toBe(agedR2.value.revision.revisionId);

      // 4. Reusing agedReq1 after genuine 7-day pruning with different input refuses idempotency_key_conflict.
      expectStorageRefusalCode(
        () => runAgedApply({ ...agedR1Payload, reason: 'Changed reason after prune' }),
        'idempotency_key_conflict'
      );

      // 5. Proof completeness precedes conflict: deleting linked permission_decisions row + CHANGED
      // reason MUST return recovery_required (NOT idempotency_key_conflict!), never re-executing!
      const deletedAgedDec = agedH.fixture.workspace
        .prepare(`DELETE FROM permission_decisions WHERE decision_id = ?`)
        .run(agedR1.value.revision.decisionId);
      expect(deletedAgedDec.changes).toBe(1);
      expectStorageRefusalCode(
        () => runAgedApply({ ...agedR1Payload, reason: 'Changed reason with damaged decision' }),
        'recovery_required'
      );
      expectStorageRefusalCode(() => runAgedApply(agedR1Payload), 'recovery_required');
      expect(agedH.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
        2
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces idempotency conflicts, credential revocation on fresh and replay, stale targetGeneration, approvedCandidateId refusal, and verified rollback', async () => {
    const h = await createOrderedPubHarness('server');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');
    const agentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_ctrl',
    };

    // Stale targetGeneration with valid document refuses with conflict and zero writes.
    await expect(
      h.ops['config.apply'](
        await reviewSingle(h, {
          key: agentKey,
          expectedReadSet: {
            expectedRevision: null,
            targetGeneration: policyDigest('stale-generation'),
            dependencies: [],
          },
          text: sampleAgentText('agent_ctrl', 'Stale Gen'),
          remove: false,
          reason: 'Stale gen',
          requestId: randomUUID(),
        }),
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'config_read_set_conflict' });
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);

    // Non-null approvedCandidateId refused cleanly.
    await expect(
      h.ops['config.apply'](
        await reviewSingle(h, {
          key: agentKey,
          expectedReadSet: {
            expectedRevision: null,
            targetGeneration: serverGen,
            dependencies: [],
          },
          text: sampleAgentText('agent_ctrl', 'Candidate Rejected'),
          remove: false,
          reason: 'Try candidate',
          requestId: randomUUID(),
          approvedCandidateId: 'cand_unsupported',
        }),
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });

    // Publish R1, then R2.
    const r1ReqId = randomUUID();
    const r1Text = sampleAgentText('agent_ctrl', 'Version One');
    const originalAgent = await reviewSingle(h, {
      key: agentKey,
      expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
      text: r1Text,
      remove: false,
      reason: 'Create v1',
      requestId: r1ReqId,
    });
    const r1 = await h.ops['config.apply'](originalAgent, h.makeContext({ kind: 'server' }));

    // Live receipt idempotency conflict on changed reason or text.
    await expect(
      h.ops['config.apply'](
        {
          key: agentKey,
          expectedReadSet: originalAgent.expectedReadSet,
          text: r1Text,
          remove: false,
          reason: 'Different reason',
          requestId: r1ReqId,
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    const r2 = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: agentKey,
        expectedReadSet: {
          expectedRevision: r1.revisionId,
          targetGeneration: serverGen,
          dependencies: [],
        },
        text: sampleAgentText('agent_ctrl', 'Version Two'),
        remove: false,
        reason: 'Update to v2',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'server' })
    );

    // Rollback with mismatched candidate text fails closed.
    await expect(
      h.ops['config.apply'](
        await reviewSingle(h, {
          key: agentKey,
          expectedReadSet: {
            expectedRevision: r2.revisionId,
            targetGeneration: serverGen,
            dependencies: [],
          },
          text: sampleAgentText('agent_ctrl', 'Not Version One'),
          remove: false,
          reason: 'Mismatched rollback',
          requestId: randomUUID(),
          rollbackSourceRevisionId: r1.revisionId,
        }),
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'conflict' });

    // Valid rollback to R1 succeeds and records action:'rollback' + rollbackSourceRevisionId in permission_decisions.
    const r3 = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: agentKey,
        expectedReadSet: {
          expectedRevision: r2.revisionId,
          targetGeneration: serverGen,
          dependencies: [],
        },
        text: r1Text,
        remove: false,
        reason: 'Rollback to v1',
        requestId: randomUUID(),
        rollbackSourceRevisionId: r1.revisionId,
      }),
      h.makeContext({ kind: 'server' })
    );
    const rollbackDecision = h.fixture.core
      .prepare(`SELECT resource_summary_json FROM permission_decisions WHERE decision_id = ?`)
      .get(r3.decisionId) as { resource_summary_json: string };
    expect(JSON.parse(rollbackDecision.resource_summary_json)).toMatchObject({
      action: 'rollback',
      rollbackSourceRevisionId: r1.revisionId,
    });

    // Revoke admin token: BOTH fresh write AND replay of r1ReqId fail closed (403 forbidden)
    // inside Storage Worker before conflict or data disclosure!
    controlStoreFor(h.fixture.core).write((tx) => {
      revokeOpenKitAccessTokenRecordInTx(tx, h.adminTokenId, new Date());
    });
    const client = getCoreStorageClient(h.dataRoot);
    await expect(
      client.write(coreTarget(h.dataRoot), configStorageOperations.ops.applyTextCore, {
        actor: {
          kind: 'session',
          userId: h.userId,
          sessionId: h.actor.kind === 'session' ? h.actor.sessionId : '',
          adminTokenId: h.adminTokenId,
        },
        actorRef: { kind: 'user', id: h.userId },
        caller: { kind: 'user', userId: h.userId, isDeploymentAdministrator: true },
        serverMode: true,
        requestId: r1ReqId,
        key: agentKey,
        expectedReadSet: originalAgent.expectedReadSet,
        text: r1Text,
        remove: false,
        reason: 'Different reason to verify auth precedes conflict',
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      client.write(coreTarget(h.dataRoot), configStorageOperations.ops.applyTextCore, {
        actor: {
          kind: 'session',
          userId: h.userId,
          sessionId: h.actor.kind === 'session' ? h.actor.sessionId : '',
          adminTokenId: h.adminTokenId,
        },
        actorRef: { kind: 'user', id: h.userId },
        caller: { kind: 'user', userId: h.userId, isDeploymentAdministrator: true },
        serverMode: true,
        requestId: randomUUID(),
        key: agentKey,
        expectedReadSet: r3.readSet!,
        text: sampleAgentText('agent_ctrl', 'After Revoke'),
        remove: false,
        reason: 'After revoke',
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('admits local-mode actor (serverMode: false) for ordered Server configuration publication', async () => {
    const h = await createOrderedPubHarness('local');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');
    const reqId = randomUUID();
    const agentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_local',
    };
    const applied = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: agentKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
        text: sampleAgentText('agent_local', 'Local Agent'),
        remove: false,
        reason: 'Local mode agent create',
        requestId: reqId,
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(applied.replayed).toBe(false);
    expect(
      h.fixture.core
        .prepare(
          `SELECT d.result, a.request_id
           FROM config_revisions r
           JOIN permission_decisions d ON d.decision_id = r.decision_id
           JOIN audit_events a ON a.audit_event_id = r.audit_event_id
             AND a.permission_decision_id = d.decision_id
             AND d.audit_event_id = a.audit_event_id
           WHERE r.revision_id = ?`
        )
        .all(applied.revisionId)
    ).toEqual([{ result: 'allow', request_id: reqId }]);
  });

  it('exposes targetGeneration on config.read/validate/list (incl. empty scopes), refuses unauthorized callers before disclosure, stays stable across edits, and goes stale on replacement incl. equal content while permitting exact replay (231f9361)', async () => {
    const h = await createOrderedPubHarness('server');

    // Create a second non-admin non-member user to verify authorization before generation disclosure.
    const outsiderId = allocateEntityId('usr');
    const outsiderSessionId = allocateEntityId('auth');
    const now = new Date();
    h.fixture.core
      .prepare(
        `INSERT INTO users(id, display_name, email, status, kind, personal_workspace_id)
         VALUES (?, 'Outsider', 'outsider@example.test', 'active', 'human', ?)`
      )
      .run(outsiderId, allocateEntityId('ws'));
    h.fixture.core
      .prepare(
        `INSERT INTO session(id, user_id, expires_at, token, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        outsiderSessionId,
        outsiderId,
        now.getTime() + 60 * 60 * 1000,
        randomUUID(),
        now.getTime(),
        now.getTime()
      );
    const outsiderActor: Actor = {
      kind: 'session',
      userId: outsiderId,
      sessionId: outsiderSessionId,
    };
    const outsiderContext = (
      scope: AdmittedOperationContext['scope']
    ): AdmittedOperationContext => ({
      kind: 'public',
      actor: outsiderActor,
      actorRef: { kind: 'user', id: outsiderId },
      caller: { kind: 'user', userId: outsiderId, isDeploymentAdministrator: false },
      modelRole: null,
      scope,
    });

    const serverKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_gen_surface',
    };
    const wsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: h.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const userKey: ConfigEntityKey = {
      scopeKind: 'user',
      ownerId: h.userId,
      kind: 'user.preferences',
      instanceId: 'default',
    };

    // 1. Unauthorized callers are refused BEFORE targetGeneration disclosure across all 3 scopes.
    await expect(
      h.ops['config.read']({ key: serverKey }, outsiderContext({ kind: 'server' }))
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      h.ops['config.list'](
        { scopeKind: 'server', ownerId: 'server', includeRemoved: false },
        outsiderContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      h.ops['config.validate'](
        {
          key: serverKey,
          expectedRevisionId: null,
          text: sampleAgentText('agent_gen_surface', 'Denied'),
          remove: false,
        },
        outsiderContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      h.ops['config.read'](
        { key: wsKey },
        outsiderContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'workspace_access_denied' });
    await expect(
      h.ops['config.read']({ key: userKey }, outsiderContext({ kind: 'user' }))
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 2. Authorized empty scopes return matching ResourceDigestSchema targetGeneration on read, list, and validate.
    const serverReadEmpty = ConfigReadResponseSchema.parse(
      await h.ops['config.read']({ key: serverKey }, h.makeContext({ kind: 'server' }))
    );
    const serverListEmpty = ConfigListResponseSchema.parse(
      await h.ops['config.list'](
        { scopeKind: 'server', ownerId: 'server', includeRemoved: false },
        h.makeContext({ kind: 'server' })
      )
    );
    const serverValidateEmpty = ConfigValidateResponseSchema.parse(
      await h.ops['config.validate'](
        {
          key: serverKey,
          expectedRevisionId: null,
          text: sampleAgentText('agent_gen_surface', 'Empty Check'),
          remove: false,
        },
        h.makeContext({ kind: 'server' })
      )
    );
    expect(serverReadEmpty.currentRevisionId).toBeNull();
    expect(serverListEmpty.items).toEqual([]);
    expect(serverReadEmpty.targetGeneration).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(serverListEmpty.targetGeneration).toBe(serverReadEmpty.targetGeneration);
    expect(serverValidateEmpty.targetGeneration).toBe(serverReadEmpty.targetGeneration);

    const wsReadEmpty = ConfigReadResponseSchema.parse(
      await h.ops['config.read'](
        { key: wsKey },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    );
    const wsListEmpty = ConfigListResponseSchema.parse(
      await h.ops['config.list'](
        { scopeKind: 'workspace', ownerId: h.workspaceId, includeRemoved: false },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    );
    const wsValidateEmpty = ConfigValidateResponseSchema.parse(
      await h.ops['config.validate'](
        {
          key: wsKey,
          expectedRevisionId: null,
          text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-gen-1' }),
          remove: false,
        },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    );
    expect(wsReadEmpty.targetGeneration).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(wsListEmpty.targetGeneration).toBe(wsReadEmpty.targetGeneration);
    expect(wsValidateEmpty.targetGeneration).toBe(wsReadEmpty.targetGeneration);
    expect(wsReadEmpty.targetGeneration).not.toBe(serverReadEmpty.targetGeneration);

    const userReadEmpty = ConfigReadResponseSchema.parse(
      await h.ops['config.read']({ key: userKey }, h.makeContext({ kind: 'user' }))
    );
    expect(userReadEmpty.targetGeneration).toBe(serverReadEmpty.targetGeneration);

    const sampleBundle = buildBundle('server', [
      {
        kind: 'agent',
        instanceId: 'agent_gen_surface',
        text: sampleAgentText('agent_gen_surface', 'Generation'),
      },
    ]);
    const generationRequest = await reviewSingle(h, {
      key: serverKey,
      text: sampleAgentText('agent_gen_surface', 'Generation'),
      remove: false,
      reason: 'Refuse a different installation',
      requestId: randomUUID(),
      expectedReadSet: serverReadEmpty.readSet,
    });
    const staleSet = {
      ...generationRequest.expectedReadSet,
      targetGeneration: policyDigest('different-installation'),
    };
    const stale = { ...generationRequest, expectedReadSet: staleSet };
    const bundleWith = (readSet: ConfigReadSet) => ({
      requestId: randomUUID(),
      scopeKind: 'server',
      ownerId: 'server',
      manifest: sampleBundle.manifest,
      files: sampleBundle.files,
      expectedReadSets: { 'agent/agent_gen_surface': readSet },
      reason: 'Check the supplied generation',
      dryRun: true,
    });
    expect(ConfigApplyRequestSchema.safeParse(stale).success).toBe(true);
    expect(ConfigBundleApplyRequestSchema.safeParse(bundleWith(staleSet)).success).toBe(true);
    const malformed = { ...staleSet, targetGeneration: 'gen_1' };
    expect(
      ConfigApplyRequestSchema.safeParse({ ...stale, expectedReadSet: malformed }).success
    ).toBe(false);
    expect(ConfigBundleApplyRequestSchema.safeParse(bundleWith(malformed)).success).toBe(false);
    await expect(
      h.ops['config.apply'](stale, h.makeContext({ kind: 'server' }))
    ).rejects.toMatchObject({ code: 'config_read_set_conflict' });

    const wsGen1 = wsReadEmpty.targetGeneration;
    const wsTextV1 = JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-gen-1' });
    const wsReq1 = randomUUID();
    const wsOriginal = await reviewSingle(h, {
      key: wsKey,
      expectedReadSet: { expectedRevision: null, targetGeneration: wsGen1, dependencies: [] },
      text: wsTextV1,
      remove: false,
      reason: 'WS edit R1',
      requestId: wsReq1,
    });
    const wsR1 = await h.ops['config.apply'](
      wsOriginal,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    const wsReadAfterR1 = await h.ops['config.read'](
      { key: wsKey },
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(wsReadAfterR1.targetGeneration).toBe(wsGen1);

    // 5. Workspace replacement (generation 1 -> 2) makes wsGen1 STALE even for equal-content apply,
    // while reading fresh targetGeneration on generation 2 succeeds.
    const wsGen1Path = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const wsGen2Path = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      2
    );
    h.fixture.workspace.close();
    h.fixture.core.close();
    await shutdownCoreStorageClient(h.dataRoot, { drain: true });
    const wsBackupSrc = new Database(wsGen1Path, { fileMustExist: true });
    try {
      await wsBackupSrc.backup(wsGen2Path);
    } finally {
      wsBackupSrc.close();
    }
    const coreArrangeDb = new Database(coreDbPath(h.dataRoot), { fileMustExist: true });
    try {
      coreArrangeDb
        .prepare(`UPDATE workspace_registry SET active_db_generation = 2 WHERE workspace_id = ?`)
        .run(h.workspaceId);
    } finally {
      coreArrangeDb.close();
    }

    const wsReadGen2 = await h.ops['config.read'](
      { key: wsKey },
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(wsReadGen2.targetGeneration).not.toBe(wsGen1);

    // Stale wsGen1 with EQUAL content refuses with conflict!
    await expect(
      h.ops['config.apply'](
        {
          key: wsKey,
          expectedReadSet: wsR1.readSet!,
          text: wsTextV1,
          remove: false,
          reason: 'Equal content on stale generation 1',
          requestId: randomUUID(),
        },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'config_read_set_conflict' });

    // Exact historical replay of wsReq1 under current authority STILL succeeds before fresh generation check!
    const wsR1ReplayAfterReplacement = await h.ops['config.apply'](
      {
        key: wsKey,
        expectedReadSet: wsOriginal.expectedReadSet,
        text: wsTextV1,
        remove: false,
        reason: 'WS edit R1',
        requestId: wsReq1,
      },
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(wsR1ReplayAfterReplacement.replayed).toBe(true);
    expect(wsR1ReplayAfterReplacement.revisionId).toBe(wsR1.revisionId);

    // Fresh targetGeneration from generation 2 succeeds cleanly.
    const wsR2OnGen2 = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: wsKey,
        expectedReadSet: {
          expectedRevision: wsR1.revisionId,
          targetGeneration: wsReadGen2.targetGeneration,
          dependencies: [],
        },
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-gen-2' }),
        remove: false,
        reason: 'WS edit on generation 2',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(wsR2OnGen2.replayed).toBe(false);

    // 6. Core installation replacement makes prior Server targetGeneration STALE even for equal content,
    // while exact historical replay STILL succeeds under current authority.
    const serverGen1 = serverReadEmpty.targetGeneration;
    const serverTextV1 = sampleAgentText('agent_gen_surface', 'Server Gen 1');
    const serverReq1 = randomUUID();
    const serverOriginal = await reviewSingle(h, {
      key: serverKey,
      expectedReadSet: { expectedRevision: null, targetGeneration: serverGen1, dependencies: [] },
      text: serverTextV1,
      remove: false,
      reason: 'Server R1',
      requestId: serverReq1,
    });
    const serverR1 = await h.ops['config.apply'](serverOriginal, h.makeContext({ kind: 'server' }));
    const coreReplaceDb = new Database(coreDbPath(h.dataRoot), { fileMustExist: true });
    try {
      controlStoreFor(coreReplaceDb).write((tx) => {
        const nextInitAuditId = allocateEntityId('aud');
        appendAuditEvent(
          tx,
          prepareAuditEvent({
            auditEventId: nextInitAuditId,
            action: 'core.initialize',
            actor: null,
            summary: 'Replaced Core installation.',
            now: new Date(),
            outcome: 'succeeded',
          })
        );
        writeInstallationAuditIdInTx(tx, {
          auditEventId: nextInitAuditId,
          now: new Date().toISOString(),
          allowReplace: true,
        });
      });
    } finally {
      coreReplaceDb.close();
    }

    const serverReadGen2 = await h.ops['config.read'](
      { key: serverKey },
      h.makeContext({ kind: 'server' })
    );
    expect(serverReadGen2.targetGeneration).not.toBe(serverGen1);

    // Stale serverGen1 with EQUAL content refuses with conflict.
    await expect(
      h.ops['config.apply'](
        {
          key: serverKey,
          expectedReadSet: serverR1.readSet!,
          text: serverTextV1,
          remove: false,
          reason: 'Equal content on stale Core installation',
          requestId: randomUUID(),
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'config_read_set_conflict' });

    // Exact replay of serverReq1 STILL succeeds under current authority!
    const serverR1Replay = await h.ops['config.apply'](
      {
        key: serverKey,
        expectedReadSet: serverOriginal.expectedReadSet,
        text: serverTextV1,
        remove: false,
        reason: 'Server R1',
        requestId: serverReq1,
      },
      h.makeContext({ kind: 'server' })
    );
    expect(serverR1Replay.replayed).toBe(true);
    expect(serverR1Replay.revisionId).toBe(serverR1.revisionId);
  });

  it('validates complete resulting-set dependencies (Gateway->Provider, Vault binding, retained removal) before writing (54147d2c Finding 1)', async () => {
    const h = await createOrderedPubHarness('server');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_bound',
    };
    const activeVaultRefId = allocateEntityId('vault');
    const activeVaultRef = `vault://${activeVaultRefId}`;
    await h.vault.unlock({ masterKey: randomBytes(32) });
    await h.vault.backend().store(
      {
        referenceId: activeVaultRefId,
        metadata: { ownerScope: 'server' },
        material: randomBytes(48),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(h.dataRoot, {
          referenceId: activeVaultRefId,
          actor: { kind: 'user', id: h.userId },
          ownerScope: 'server',
          displayName: 'Provider API Key',
          secretKind: 'provider-api-key',
          sealed,
        });
        return created.reference;
      }
    );

    const gwDocTo = (
      providerId: string,
      model: string,
      extraRoute?: { id: string; providerId: string; model: string }
    ) =>
      JSON.stringify(
        {
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: [
            {
              id: 'core',
              displayName: 'Core',
              contextManagement: [{ type: 'compaction', compactThreshold: 120_000 }],
              routes: [
                {
                  id: 'r1',
                  providerProfileId: providerId,
                  providerModel: model,
                },
                ...(extraRoute
                  ? [
                      {
                        id: extraRoute.id,
                        providerProfileId: extraRoute.providerId,
                        providerModel: extraRoute.model,
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
        null,
        2
      );

    // 1. Unresolved new Gateway -> Provider refuses BEFORE any write.
    await expect(
      h.ops['config.apply'](
        {
          key: gwKey,
          expectedReadSet: (
            await h.ops['config.read']({ key: gwKey }, h.makeContext({ kind: 'server' }))
          ).readSet,
          text: gwDocTo('prov_absent', 'gpt-5'),
          remove: false,
          reason: 'Unresolved gateway route',
          requestId: randomUUID(),
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'config_dependency_unavailable' });
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toEqual([]);

    // 2. Unresolved Provider Vault binding refuses BEFORE any write.
    await expect(
      h.ops['config.apply'](
        {
          key: provKey,
          expectedReadSet: (
            await h.ops['config.read']({ key: provKey }, h.makeContext({ kind: 'server' }))
          ).readSet,
          text: JSON.stringify({
            schemaVersion: 2,
            id: 'prov_bound',
            kind: 'direct',
            vendor: 'openai',
            displayName: 'Bound Provider',
            models: ['gpt-5'],
            credentialSource: {
              kind: 'vault-key',
              secretRef: `vault://${allocateEntityId('vault')}`,
            },
          }),
          remove: false,
          reason: 'Unresolved vault ref',
          requestId: randomUUID(),
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'config_dependency_unavailable' });
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);

    // 3. Intact bound Provider + Gateway pair in ONE bundle succeeds cleanly and hashes resolved occurrences!
    const intactBundle = buildBundle('server', [
      {
        kind: 'provider',
        instanceId: 'prov_bound',
        text: JSON.stringify(
          {
            schemaVersion: 2,
            id: 'prov_bound',
            kind: 'direct',
            vendor: 'openai',
            displayName: 'Bound Provider',
            models: ['gpt-5'],
            credentialSource: {
              kind: 'vault-key',
              secretRef: { unboundCredential: 'provider:prov_bound.credentialSource:secretRef' },
            },
          },
          null,
          2
        ),
      },
      {
        kind: 'gateway',
        instanceId: 'default',
        documentVersion: 1,
        text: gwDocTo('prov_bound', 'gpt-5'),
      },
    ]);
    const bundleReqId = randomUUID();
    const intactApplied = await h.ops['config.bundle-apply'](
      await reviewBundle(h, {
        scopeKind: 'server',
        ownerId: 'server',
        expectedReadSets: {
          'provider/prov_bound': {
            expectedRevision: null,
            targetGeneration: serverGen,
            dependencies: [],
          },
          'gateway/default': {
            expectedRevision: null,
            targetGeneration: serverGen,
            dependencies: [],
          },
        },
        manifest: intactBundle.manifest,
        files: intactBundle.files,
        bindings: {
          credentials: { 'provider:prov_bound.credentialSource:secretRef': activeVaultRef },
          principals: {},
          resources: {},
        },
        dryRun: false,
        reason: 'Apply intact Provider + Gateway pair',
        requestId: bundleReqId,
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(intactApplied.results).toHaveLength(2);
    const provRevId = intactApplied.results.find((r) => r.key.kind === 'provider')!.revisionId!;

    // 4. Replacing Provider binding with a missing Vault ref refuses BEFORE any write.
    await expect(
      h.ops['config.apply'](
        {
          key: provKey,
          expectedReadSet: (
            await h.ops['config.read']({ key: provKey }, h.makeContext({ kind: 'server' }))
          ).readSet,
          text: JSON.stringify({
            schemaVersion: 2,
            id: 'prov_bound',
            kind: 'direct',
            vendor: 'openai',
            displayName: 'Bound Provider',
            models: ['gpt-5'],
            credentialSource: {
              kind: 'vault-key',
              secretRef: `vault://${allocateEntityId('vault')}`,
            },
          }),
          remove: false,
          reason: 'Replace with absent vault ref',
          requestId: randomUUID(),
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'config_dependency_unavailable' });

    // 5. Removing Provider IS permitted per S2 §4.8 via reviewed config.read providerKeyBinding,
    // leaving Gateway's route as a retained unavailable reference.
    const readProvBeforeRemove = await h.ops['config.read'](
      { key: provKey },
      h.makeContext({ kind: 'server' })
    );
    expect(readProvBeforeRemove.currentRevisionId).toBe(provRevId);
    expect(readProvBeforeRemove.providerKeyBinding).toEqual({
      secretRef: activeVaultRef,
      state: 'active',
      materialVersion: 1,
    });
    const removedProv = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: provKey,
        expectedReadSet: {
          expectedRevision: readProvBeforeRemove.currentRevisionId,
          targetGeneration: readProvBeforeRemove.targetGeneration,
          dependencies: [],
        },
        text: null,
        remove: true,
        reason: 'Remove bound provider',
        requestId: randomUUID(),
        expectedProviderKey: readProvBeforeRemove.providerKeyBinding,
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(removedProv.removed).toBe(true);
    expect(removedProv.externalErasure).toEqual({
      status: 'confirmed',
      referenceId: activeVaultRefId,
    });

    // 6. Editing Gateway while keeping the retained unavailable reference unchanged STILL succeeds,
    // whereas introducing a NEW unresolved route refuses before any write!
    const readGwBeforeRetained = (await h.ops['config.read'](
      { key: gwKey },
      h.makeContext({ kind: 'server' })
    )) as {
      readonly currentRevisionId: string | null;
      readonly targetGeneration: string;
      readonly readSet: ConfigReadSet;
    };
    const retainedGwText = gwDocTo('prov_bound', 'gpt-5');
    const expectedRetainedReadSet = selectReviewedWriteReadSet(
      readGwBeforeRetained.readSet,
      ConfigValidateResponseSchema.parse(
        await h.ops['config.validate'](
          {
            key: gwKey,
            expectedRevisionId: readGwBeforeRetained.currentRevisionId,
            text: retainedGwText,
            remove: false,
          },
          h.makeContext({ kind: 'server' })
        )
      )
    );
    const gwKeptRetained = await h.ops['config.apply'](
      {
        key: gwKey,
        expectedReadSet: expectedRetainedReadSet,
        text: retainedGwText,
        remove: false,
        reason: 'Keep retained broken route after removal',
        requestId: randomUUID(),
      } as Parameters<(typeof h.ops)['config.apply']>[0],
      h.makeContext({ kind: 'server' })
    );
    expect(gwKeptRetained.replayed).toBe(false);

    const readGwBeforeUnresolved = (await h.ops['config.read'](
      { key: gwKey },
      h.makeContext({ kind: 'server' })
    )) as {
      readonly currentRevisionId: string | null;
      readonly targetGeneration: string;
      readonly readSet: ConfigReadSet;
    };
    await expect(
      h.ops['config.apply'](
        {
          key: gwKey,
          expectedReadSet: readGwBeforeUnresolved.readSet,
          text: gwDocTo('prov_bound', 'gpt-5', {
            id: 'r2',
            providerId: 'prov_new_missing',
            model: 'gpt-6',
          }),
          remove: false,
          reason: 'Add new unresolved route',
          requestId: randomUUID(),
        } as Parameters<(typeof h.ops)['config.apply']>[0],
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ status: 409, code: 'config_dependency_unavailable' });
  });

  it('refuses replay live and post-7d-pruned when only decision rollbackSourceRevisionId is tampered, and replays JSONC comments-only retries (54147d2c Findings 3 & 4)', async () => {
    const h = await createOrderedPubHarness('server');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');
    const agentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_sem',
    };

    const r1ReqId = randomUUID();
    const r1Text = sampleAgentText('agent_sem', 'Canonical One');
    const originalAgent = await reviewSingle(h, {
      key: agentKey,
      expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
      text: r1Text,
      remove: false,
      reason: 'Publish canonical v1',
      requestId: r1ReqId,
    });
    const r1 = await h.ops['config.apply'](originalAgent, h.makeContext({ kind: 'server' }));

    // Finding 4: JSONC comments-only & formatting-only retry with same requestId REPLAYS (not conflicts!).
    const commentedRetryText = `// JSONC retry comment\n  ${r1Text.replace(/\n/g, '\n  ')} /* trailing */\n`;
    const r1CommentReplay = await h.ops['config.apply'](
      {
        key: agentKey,
        expectedReadSet: originalAgent.expectedReadSet,
        text: commentedRetryText,
        remove: false,
        reason: 'Publish canonical v1',
        requestId: r1ReqId,
      },
      h.makeContext({ kind: 'server' })
    );
    expect(r1CommentReplay.replayed).toBe(true);
    expect(r1CommentReplay.revisionId).toBe(r1.revisionId);
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(1);

    // Genuinely different semantic content with same requestId STILL refuses idempotency_key_conflict.
    await expect(
      h.ops['config.apply'](
        {
          key: agentKey,
          expectedReadSet: originalAgent.expectedReadSet,
          text: sampleAgentText('agent_sem', 'Different Name'),
          remove: false,
          reason: 'Publish canonical v1',
          requestId: r1ReqId,
        },
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // Publish R2, then rollback R3 -> R1.
    const r2 = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: agentKey,
        expectedReadSet: {
          expectedRevision: r1.revisionId,
          targetGeneration: serverGen,
          dependencies: [],
        },
        text: sampleAgentText('agent_sem', 'Canonical Two'),
        remove: false,
        reason: 'Publish v2',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'server' })
    );
    const r3ReqId = randomUUID();
    const r3Input = await reviewSingle(h, {
      key: agentKey,
      expectedReadSet: {
        expectedRevision: r2.revisionId,
        targetGeneration: serverGen,
        dependencies: [],
      },
      text: r1Text,
      remove: false,
      reason: 'Rollback to v1',
      requestId: r3ReqId,
      rollbackSourceRevisionId: r1.revisionId,
    });
    const r3 = await h.ops['config.apply'](r3Input, h.makeContext({ kind: 'server' }));

    // Finding 3: Mutate ONLY resource_summary_json.rollbackSourceRevisionId while keeping ALL IDs
    // (decision_id, audit_event_id, revision_id) intact -> replay MUST refuse BOTH live AND pruned!
    const runRawCoreArrange = (fn: (db: Database.Database) => void): void => {
      const arrangeDb = new Database(coreDbPath(h.dataRoot), { fileMustExist: true });
      try {
        fn(arrangeDb);
      } finally {
        arrangeDb.close();
      }
    };
    runRawCoreArrange((db) => {
      const row = db
        .prepare(`SELECT resource_summary_json FROM permission_decisions WHERE decision_id = ?`)
        .get(r3.decisionId) as { resource_summary_json: string };
      const parsed = JSON.parse(row.resource_summary_json) as Record<string, unknown>;
      parsed.rollbackSourceRevisionId = r2.revisionId;
      db.prepare(
        `UPDATE permission_decisions SET resource_summary_json = ? WHERE decision_id = ?`
      ).run(JSON.stringify(parsed), r3.decisionId);
    });

    // Live receipt replay fails closed with recovery_required!
    await expect(
      h.ops['config.apply'](r3Input, h.makeContext({ kind: 'server' }))
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Genuine day-7+ pruned replay ALSO fails closed with recovery_required!
    runRawCoreArrange((db) => {
      const triggerRow = db
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'config_revisions_no_update'`
        )
        .get() as { sql: string } | undefined;
      if (triggerRow) db.exec(`DROP TRIGGER config_revisions_no_update`);
      try {
        db.prepare(
          `UPDATE config_revisions SET published_at = '2019-12-25T00:00:00.000Z' WHERE revision_id = ?`
        ).run(r3.revisionId);
      } finally {
        if (triggerRow) db.exec(triggerRow.sql);
      }
      db.prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`).run(r3ReqId);
    });
    await expect(
      h.ops['config.apply'](r3Input, h.makeContext({ kind: 'server' }))
    ).rejects.toMatchObject({ code: 'recovery_required' });
  });

  it('proves true mid-write member-2 rollback, lost-ack replay recovery, and bundle R1 replay after R2 + 7-day pruning (54147d2c Finding 5)', async () => {
    const h = await createOrderedPubHarness('server');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');

    // 1. True mid-write rollback: install SQLite trigger that aborts member #2's INSERT INTO
    // config_revisions AFTER member #1 (gateway/default) has ALREADY inserted its revision, head,
    // body, decision, and audit inside the transaction!
    const runRawCoreArrange = (fn: (db: Database.Database) => void): void => {
      const arrangeDb = new Database(coreDbPath(h.dataRoot), { fileMustExist: true });
      try {
        fn(arrangeDb);
      } finally {
        arrangeDb.close();
      }
    };
    const boomReqId = randomUUID();
    // Trigger fires ONLY when member 1 (gateway/default) ALREADY wrote its SAME-REQUEST revision,
    // head, permission_decisions, and audit_events inside the same SQLite transaction.
    runRawCoreArrange((db) => {
      db.exec(`
        CREATE TRIGGER test_fail_member2_after_member1
        BEFORE INSERT ON config_revisions
        WHEN NEW.kind = 'agent'
          AND NEW.instance_id = 'agent_bundle_boom'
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
            WHERE r.kind = 'gateway'
              AND r.instance_id = 'default'
              AND a.request_id = '${boomReqId}'
              AND a.action = 'config.bundle-apply'
          )
        BEGIN
          SELECT RAISE(ABORT, 'TEST_MEMBER2_FAULT_AFTER_MEMBER1_WRITTEN');
        END;
      `);
    });

    const boomBundle = buildBundle('server', [
      {
        kind: 'gateway',
        instanceId: 'default',
        documentVersion: 1,
        text: JSON.stringify(
          {
            schemaVersion: 1,
            requiredFeatures: ['gateway.routing.v1'],
            enabled: true,
            logicalModels: [],
          },
          null,
          2
        ),
      },
      {
        kind: 'agent',
        instanceId: 'agent_bundle_boom',
        text: sampleAgentText('agent_bundle_boom', 'Boom Agent'),
      },
    ]);
    const boomBundleInput = await reviewBundle(h, {
      scopeKind: 'server' as const,
      ownerId: 'server',
      expectedReadSets: {
        'gateway/default': {
          expectedRevision: null,
          targetGeneration: serverGen,
          dependencies: [],
        },
        'agent/agent_bundle_boom': {
          expectedRevision: null,
          targetGeneration: serverGen,
          dependencies: [],
        },
      },
      manifest: boomBundle.manifest,
      files: boomBundle.files,
      bindings: { credentials: {}, principals: {}, resources: {} },
      dryRun: false,
      reason: 'Fail mid-write on member 2',
      requestId: boomReqId,
    });
    await expect(
      h.ops['config.bundle-apply'](boomBundleInput, h.makeContext({ kind: 'server' }))
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'constraint',
      commit: 'not-committed',
    });

    // ZERO rows or heads survive from member #1 or member #2!
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toEqual([]);
    expect(h.fixture.core.prepare(`SELECT 1 FROM config_heads`).all()).toEqual([]);
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toEqual([]);
    expect(
      h.fixture.core.prepare(`SELECT 1 FROM audit_events WHERE request_id = ?`).all(boomReqId)
    ).toEqual([]);
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`)
        .all(boomReqId)
    ).toEqual([]);

    runRawCoreArrange((db) => {
      db.exec(`DROP TRIGGER test_fail_member2_after_member1;`);
    });

    // Control: with ONLY the mid-write trigger removed, the exact same bundle input (including the
    // original boomReqId) commits cleanly, proving the earlier rejection came strictly from member 2
    // faulting after member 1 wrote and left zero receipt or state residue behind.
    const cleanBundleAfterDrop = await h.ops['config.bundle-apply'](
      boomBundleInput,
      h.makeContext({ kind: 'server' })
    );
    expect(cleanBundleAfterDrop.results).toHaveLength(2);

    // 2. Lost-ack (lost reply) recovery at the Storage Client owner boundary (cf. automation-storage-contract:1923):
    // First config.apply executes the real commit in Storage Worker, then loses the reply with
    // commit-unknown before Main updates runtimeConfig; retrying the exact request proves exactly
    // one committed effect and reconciles runtimeConfig!
    const lostAckReqId = randomUUID();
    const lostAckKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_lost_ack',
    };
    const lostAckText = sampleAgentText('agent_lost_ack', 'Lost Ack Agent');
    const lostAckInput = await reviewSingle(h, {
      key: lostAckKey,
      expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
      text: lostAckText,
      remove: false,
      reason: 'Commit before lost reply',
      requestId: lostAckReqId,
    });
    const storageClient = getCoreStorageClient(h.dataRoot);
    const originalClientWrite = storageClient.write.bind(storageClient);
    let committedBeforeLostReply: ConfigApplyTextResult | undefined;
    const writeSpy = vi.spyOn(storageClient, 'write').mockImplementationOnce(async (...args) => {
      expect(args[1]).toBe(configStorageOperations.ops.applyTextCore);
      expect((args[2] as { readonly requestId?: string }).requestId).toBe(lostAckReqId);
      const committed = await originalClientWrite(...args);
      expect(committed.replayed).toBe(false);
      committedBeforeLostReply = committed.value as ConfigApplyTextResult;
      throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    });

    await expect(
      h.ops['config.apply'](lostAckInput, h.makeContext({ kind: 'server' }))
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'commit-unknown',
      commit: 'unknown',
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
    expect(committedBeforeLostReply).toBeDefined();
    // Main runtimeConfig does NOT have agent_lost_ack yet (reply was lost before Main applied it).
    expect(
      h.runtimeConfig.current().agentManifests.find((a) => a.id === 'agent_lost_ack')
    ).toBeUndefined();
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM config_revisions WHERE kind = 'agent' AND instance_id = ?`)
        .all('agent_lost_ack')
    ).toHaveLength(1);

    const recovered = await h.ops['config.apply'](lostAckInput, h.makeContext({ kind: 'server' }));
    expect(recovered.replayed).toBe(true);
    expect(recovered.revisionId).toBe(committedBeforeLostReply!.revision.revisionId);
    expect(recovered.decisionId).toBe(committedBeforeLostReply!.revision.decisionId);
    expect(recovered.auditEventId).toBe(committedBeforeLostReply!.revision.auditEventId);
    expect(
      h.fixture.core
        .prepare(`SELECT 1 FROM config_revisions WHERE kind = 'agent' AND instance_id = ?`)
        .all('agent_lost_ack')
    ).toHaveLength(1);
    expect(
      h.fixture.core.prepare(`SELECT 1 FROM audit_events WHERE request_id = ?`).all(lostAckReqId)
    ).toHaveLength(1);
    expect(
      h.runtimeConfig.current().agentManifests.find((a) => a.id === 'agent_lost_ack')?.displayName
    ).toBe('Lost Ack Agent');

    // 3. Bundle R1 replay AFTER later R2 committed AND AFTER genuine 7-day pruning keeps live
    // runtimeConfig at R2 (channels: 'off', defaultAgentId: 'agent-b2')!
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const wsBundle1 = buildBundle('workspace', [
      {
        kind: 'workspace.settings',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-b1' }, null, 2),
      },
      {
        kind: 'workspace.data-sources',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, sources: [] }, null, 2),
      },
    ]);
    const b1ReqId = randomUUID();
    const b1Input = await reviewBundle(h, {
      scopeKind: 'workspace' as const,
      ownerId: h.workspaceId,
      expectedReadSets: {
        'workspace.settings/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
        'workspace.data-sources/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
      },
      manifest: wsBundle1.manifest,
      files: wsBundle1.files,
      bindings: { credentials: {}, principals: {}, resources: {} },
      dryRun: false,
      reason: 'Apply Workspace Bundle B1',
      requestId: b1ReqId,
    });
    const b1 = await h.ops['config.bundle-apply'](
      b1Input,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    const b1SettingsRev = b1.results.find((r) => r.key.kind === 'workspace.settings')!.revisionId!;

    // Commit newer R2 updating workspace.settings to agent-b2 with channels: 'off'.
    await h.ops['config.apply'](
      await reviewSingle(h, {
        key: {
          scopeKind: 'workspace',
          ownerId: h.workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
        expectedReadSet: {
          expectedRevision: b1SettingsRev,
          targetGeneration: wsGen,
          dependencies: [],
        },
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-b2', channels: 'off' }),
        remove: false,
        reason: 'Advance workspace settings to R2',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );

    // Replay B1 while live receipt exists: returns B1 IDs, zero new rows, runtimeConfig stays at R2!
    const b1ReplayLive = await h.ops['config.bundle-apply'](
      b1Input,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(b1ReplayLive.results.map((r) => r.revisionId)).toEqual(
      b1.results.map((r) => r.revisionId)
    );
    expect(
      h.runtimeConfig.current().workspaceConfigs.find((w) => w.workspaceId === h.workspaceId)
        ?.config.workspace
    ).toMatchObject({ defaultAgentId: 'agent-b2', channels: 'off' });

    // Age B1 published_at > 7 days and prune receipt: replay STILL returns B1 IDs and keeps R2 live!
    const wsDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const arrangeWsDb = new Database(wsDbPath, { fileMustExist: true });
    try {
      const triggerRow = arrangeWsDb
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'config_revisions_no_update'`
        )
        .get() as { sql: string } | undefined;
      if (triggerRow) arrangeWsDb.exec(`DROP TRIGGER config_revisions_no_update`);
      try {
        arrangeWsDb
          .prepare(
            `UPDATE config_revisions SET published_at = '2019-12-25T00:00:00.000Z' WHERE revision_id IN (?, ?)`
          )
          .run(b1.results[0]!.revisionId, b1.results[1]!.revisionId);
      } finally {
        if (triggerRow) arrangeWsDb.exec(triggerRow.sql);
      }
      arrangeWsDb.prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`).run(b1ReqId);
    } finally {
      arrangeWsDb.close();
    }

    const b1ReplayPruned = await h.ops['config.bundle-apply'](
      b1Input,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(b1ReplayPruned.results.map((r) => r.revisionId)).toEqual(
      b1.results.map((r) => r.revisionId)
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(3);
    expect(
      h.runtimeConfig.current().workspaceConfigs.find((w) => w.workspaceId === h.workspaceId)
        ?.config.workspace
    ).toMatchObject({ defaultAgentId: 'agent-b2', channels: 'off' });
  });

  it('refuses adding a new Gateway logical-model route to an already-removed Provider/model pair while permitting the unchanged retained route (90e00f5c Finding 1)', async () => {
    const h = await createOrderedPubHarness('server');
    const serverGen = await readConfigScopeTargetGenerationOffMain(h.dataRoot, 'server', 'server');
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'prov_route_occ',
    };
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };

    const provCreated = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: provKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
        text: JSON.stringify(
          {
            schemaVersion: 2,
            id: 'prov_route_occ',
            kind: 'direct',
            vendor: 'openai',
            displayName: 'Route Occurrence Provider',
            models: ['gpt-5'],
            credentialSource: { kind: 'none' },
          },
          null,
          2
        ),
        remove: false,
        reason: 'Create provider for route occurrence check',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(provCreated.replayed).toBe(false);

    const buildGatewayDoc = (includeExtraLogicalModel: boolean, coreDisplayName: string): string =>
      JSON.stringify(
        {
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: [
            {
              id: 'core',
              displayName: coreDisplayName,
              contextManagement: [{ type: 'compaction', compactThreshold: 120_000 }],
              routes: [
                {
                  id: 'r1',
                  providerProfileId: 'prov_route_occ',
                  providerModel: 'gpt-5',
                },
              ],
            },
            ...(includeExtraLogicalModel
              ? [
                  {
                    id: 'secondary',
                    displayName: 'Secondary',
                    contextManagement: [{ type: 'compaction', compactThreshold: 120_000 }],
                    routes: [
                      {
                        id: 'r2',
                        providerProfileId: 'prov_route_occ',
                        providerModel: 'gpt-5',
                      },
                    ],
                  },
                ]
              : []),
          ],
        },
        null,
        2
      );

    const gwCreated = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: gwKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: serverGen, dependencies: [] },
        text: buildGatewayDoc(false, 'Core Initial'),
        remove: false,
        reason: 'Create initial gateway route r1',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(gwCreated.replayed).toBe(false);

    const provRemoved = await h.ops['config.apply'](
      await reviewSingle(h, {
        key: provKey,
        expectedReadSet: {
          expectedRevision: provCreated.revisionId,
          targetGeneration: serverGen,
          dependencies: [],
        },
        text: null,
        remove: true,
        reason: 'Remove provider leaving retained unavailable route r1',
        requestId: randomUUID(),
      }),
      h.makeContext({ kind: 'server' })
    );
    expect(provRemoved.removed).toBe(true);

    // Control: keeping the original retained route r1 unchanged still succeeds (S2 §4.8).
    const readGwBeforeKeep = (await h.ops['config.read'](
      { key: gwKey },
      h.makeContext({ kind: 'server' })
    )) as {
      readonly currentRevisionId: string | null;
      readonly targetGeneration: string;
      readonly readSet: ConfigReadSet;
    };
    const keepRetainedText = buildGatewayDoc(false, 'Core Retained');
    const expectedKeepReadSet = selectReviewedWriteReadSet(
      readGwBeforeKeep.readSet,
      ConfigValidateResponseSchema.parse(
        await h.ops['config.validate'](
          {
            key: gwKey,
            expectedRevisionId: readGwBeforeKeep.currentRevisionId,
            text: keepRetainedText,
            remove: false,
          },
          h.makeContext({ kind: 'server' })
        )
      )
    );
    const gwRetainedOnly = await h.ops['config.apply'](
      {
        key: gwKey,
        expectedReadSet: expectedKeepReadSet,
        text: keepRetainedText,
        remove: false,
        reason: 'Keep unchanged retained route r1 after provider removal',
        requestId: randomUUID(),
      } as Parameters<(typeof h.ops)['config.apply']>[0],
      h.makeContext({ kind: 'server' })
    );
    expect(gwRetainedOnly.replayed).toBe(false);

    const readGwBeforeNewUnavailable = (await h.ops['config.read'](
      { key: gwKey },
      h.makeContext({ kind: 'server' })
    )) as {
      readonly currentRevisionId: string | null;
      readonly targetGeneration: string;
      readonly readSet: ConfigReadSet;
    };
    const revCountBefore = h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all().length;
    const decCountBefore = h.fixture.core
      .prepare(`SELECT 1 FROM permission_decisions`)
      .all().length;
    const auditCountBefore = h.fixture.core.prepare(`SELECT 1 FROM audit_events`).all().length;

    // Discriminator: retaining r1 while adding a NEW logical model route pointing to the SAME
    // unavailable provider/model pair MUST refuse without writing any revision, decision, or Audit.
    await expect(
      h.ops['config.apply'](
        {
          key: gwKey,
          expectedReadSet: readGwBeforeNewUnavailable.readSet,
          text: buildGatewayDoc(true, 'Core Retained'),
          remove: false,
          reason: 'Introduce new logical model route to already-removed provider/model pair',
          requestId: randomUUID(),
        } as Parameters<(typeof h.ops)['config.apply']>[0],
        h.makeContext({ kind: 'server' })
      )
    ).rejects.toMatchObject({ status: 409, code: 'config_dependency_unavailable' });

    expect(h.fixture.core.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
      revCountBefore
    );
    expect(h.fixture.core.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(
      decCountBefore
    );
    expect(h.fixture.core.prepare(`SELECT 1 FROM audit_events`).all()).toHaveLength(
      auditCountBefore
    );
  });

  it('refuses recovery_required on exact bundle retry when a fresh receipt is lost and only one member has an aged published_at (90e00f5c Finding 2a exact)', async () => {
    const h = await createOrderedPubHarness('server');
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const bundle = buildBundle('workspace', [
      {
        kind: 'workspace.settings',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-mixed-1' }, null, 2),
      },
      {
        kind: 'workspace.data-sources',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, sources: [] }, null, 2),
      },
    ]);
    const reqId = randomUUID();
    const bundleInput = await reviewBundle(h, {
      scopeKind: 'workspace' as const,
      ownerId: h.workspaceId,
      expectedReadSets: {
        'workspace.settings/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
        'workspace.data-sources/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
      },
      manifest: bundle.manifest,
      files: bundle.files,
      bindings: { credentials: {}, principals: {}, resources: {} },
      dryRun: false,
      reason: 'Initial mixed-age exact check',
      requestId: reqId,
    });

    const committed = await h.ops['config.bundle-apply'](
      bundleInput,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(committed.results).toHaveLength(2);

    // Private damage copy: lose the fresh required receipt and age ONLY member 1's published_at,
    // leaving member 2 from the same commit at its fresh timestamp (inconsistent durable time).
    const wsDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const derivedBundleKey = storageIdempotencyKey('config.bundle-apply.workspace', reqId, {
      kind: 'config.bundle-apply',
      scopeKind: 'workspace',
      ownerId: h.workspaceId,
    });
    const damageDb = new Database(wsDbPath, { fileMustExist: true });
    let member2OriginalPublishedAt: string;
    try {
      const member1Before = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[0]!.revisionId) as { readonly published_at: string } | undefined;
      const member2Before = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[1]!.revisionId) as { readonly published_at: string } | undefined;
      expect(member1Before?.published_at).toBeTruthy();
      expect(member2Before?.published_at).toBe(member1Before?.published_at);
      member2OriginalPublishedAt = member2Before!.published_at;

      const triggerRow = damageDb
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'config_revisions_no_update'`
        )
        .get() as { sql: string } | undefined;
      if (triggerRow) damageDb.exec(`DROP TRIGGER config_revisions_no_update`);
      try {
        const agedUpdate = damageDb
          .prepare(`UPDATE config_revisions SET published_at = ? WHERE revision_id = ?`)
          .run('2019-12-25T00:00:00.000Z', committed.results[0]!.revisionId);
        expect(agedUpdate.changes).toBe(1);
      } finally {
        if (triggerRow) damageDb.exec(triggerRow.sql);
      }
      const deletedReceipt = damageDb
        .prepare(`DELETE FROM idempotency_requests WHERE request_key = ?`)
        .run(derivedBundleKey);
      expect(deletedReceipt.changes).toBe(1);

      const member1After = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[0]!.revisionId) as { readonly published_at: string } | undefined;
      const member2After = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[1]!.revisionId) as { readonly published_at: string } | undefined;
      expect(member1After?.published_at).toBe('2019-12-25T00:00:00.000Z');
      expect(member2After?.published_at).toBe(member2OriginalPublishedAt);
      expect(
        damageDb.prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`).all(reqId)
      ).toHaveLength(0);
    } finally {
      damageDb.close();
    }

    const revCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM config_revisions`)
      .all().length;
    const decCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM permission_decisions`)
      .all().length;
    const auditCountBefore = h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all().length;

    await expect(
      h.ops['config.bundle-apply'](
        bundleInput,
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
      revCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(
      decCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all()).toHaveLength(
      auditCountBefore
    );
  });

  it('refuses recovery_required on changed bundle retry when a fresh receipt is lost and only one member has an aged published_at (90e00f5c Finding 2a changed)', async () => {
    const h = await createOrderedPubHarness('server');
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const bundle = buildBundle('workspace', [
      {
        kind: 'workspace.settings',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-mixed-2' }, null, 2),
      },
      {
        kind: 'workspace.data-sources',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, sources: [] }, null, 2),
      },
    ]);
    const reqId = randomUUID();
    const bundleInput = await reviewBundle(h, {
      scopeKind: 'workspace' as const,
      ownerId: h.workspaceId,
      expectedReadSets: {
        'workspace.settings/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
        'workspace.data-sources/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
      },
      manifest: bundle.manifest,
      files: bundle.files,
      bindings: { credentials: {}, principals: {}, resources: {} },
      dryRun: false,
      reason: 'Initial mixed-age changed check',
      requestId: reqId,
    });

    const committed = await h.ops['config.bundle-apply'](
      bundleInput,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(committed.results).toHaveLength(2);

    const wsDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const derivedBundleKey = storageIdempotencyKey('config.bundle-apply.workspace', reqId, {
      kind: 'config.bundle-apply',
      scopeKind: 'workspace',
      ownerId: h.workspaceId,
    });
    const damageDb = new Database(wsDbPath, { fileMustExist: true });
    let member2OriginalPublishedAt: string;
    try {
      const member1Before = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[0]!.revisionId) as { readonly published_at: string } | undefined;
      const member2Before = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[1]!.revisionId) as { readonly published_at: string } | undefined;
      expect(member1Before?.published_at).toBeTruthy();
      expect(member2Before?.published_at).toBe(member1Before?.published_at);
      member2OriginalPublishedAt = member2Before!.published_at;

      const triggerRow = damageDb
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'config_revisions_no_update'`
        )
        .get() as { sql: string } | undefined;
      if (triggerRow) damageDb.exec(`DROP TRIGGER config_revisions_no_update`);
      try {
        const agedUpdate = damageDb
          .prepare(`UPDATE config_revisions SET published_at = ? WHERE revision_id = ?`)
          .run('2019-12-25T00:00:00.000Z', committed.results[0]!.revisionId);
        expect(agedUpdate.changes).toBe(1);
      } finally {
        if (triggerRow) damageDb.exec(triggerRow.sql);
      }
      const deletedReceipt = damageDb
        .prepare(`DELETE FROM idempotency_requests WHERE request_key = ?`)
        .run(derivedBundleKey);
      expect(deletedReceipt.changes).toBe(1);

      const member1After = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[0]!.revisionId) as { readonly published_at: string } | undefined;
      const member2After = damageDb
        .prepare(`SELECT published_at FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[1]!.revisionId) as { readonly published_at: string } | undefined;
      expect(member1After?.published_at).toBe('2019-12-25T00:00:00.000Z');
      expect(member2After?.published_at).toBe(member2OriginalPublishedAt);
      expect(
        damageDb.prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`).all(reqId)
      ).toHaveLength(0);
    } finally {
      damageDb.close();
    }

    const revCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM config_revisions`)
      .all().length;
    const decCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM permission_decisions`)
      .all().length;
    const auditCountBefore = h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all().length;

    await expect(
      h.ops['config.bundle-apply'](
        { ...bundleInput, reason: 'Changed reason on mixed-age damaged commit' },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
      revCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(
      decCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all()).toHaveLength(
      auditCountBefore
    );
  });

  it('verifies durable proof before returning idempotency_key_conflict on a live-receipt changed-reason single apply retry (90e00f5c Finding 2b single)', async () => {
    const h = await createOrderedPubHarness('server');
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const key: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: h.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const reqId = randomUUID();
    const applyInput = await reviewSingle(h, {
      key,
      expectedReadSet: { expectedRevision: null, targetGeneration: wsGen, dependencies: [] },
      text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-live-proof' }, null, 2),
      remove: false,
      reason: 'Original single apply reason',
      requestId: reqId,
    });

    const committed = await h.ops['config.apply'](
      applyInput,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(committed.replayed).toBe(false);

    // Intact control: live receipt + changed reason returns idempotency_key_conflict with zero writes.
    await expect(
      h.ops['config.apply'](
        { ...applyInput, reason: 'Different single reason while proof intact' },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // Damage durable proof while leaving the live receipt, revision, and Audit intact.
    const wsDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const damageDb = new Database(wsDbPath, { fileMustExist: true });
    try {
      const deleted = damageDb
        .prepare(`DELETE FROM permission_decisions WHERE decision_id = ?`)
        .run(committed.decisionId);
      expect(deleted.changes).toBe(1);
    } finally {
      damageDb.close();
    }

    const revCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM config_revisions`)
      .all().length;
    const decCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM permission_decisions`)
      .all().length;
    const auditCountBefore = h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all().length;
    expect(
      h.fixture.workspace
        .prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`)
        .all(reqId)
    ).toHaveLength(1);

    // Discriminator: live receipt + missing decision + changed reason MUST refuse recovery_required.
    await expect(
      h.ops['config.apply'](
        { ...applyInput, reason: 'Different single reason after decision deleted' },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
      revCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(
      decCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all()).toHaveLength(
      auditCountBefore
    );
  });

  it('verifies durable proof before returning idempotency_key_conflict on a live-receipt changed-reason bundle retry (90e00f5c Finding 2b bundle)', async () => {
    const h = await createOrderedPubHarness('server');
    const wsGen = await readConfigScopeTargetGenerationOffMain(
      h.dataRoot,
      'workspace',
      h.workspaceId
    );
    const bundle = buildBundle('workspace', [
      {
        kind: 'workspace.settings',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, defaultAgentId: 'agent-live-bundle' }, null, 2),
      },
      {
        kind: 'workspace.data-sources',
        instanceId: 'default',
        text: JSON.stringify({ schemaVersion: 2, sources: [] }, null, 2),
      },
    ]);
    const reqId = randomUUID();
    const bundleInput = await reviewBundle(h, {
      scopeKind: 'workspace' as const,
      ownerId: h.workspaceId,
      expectedReadSets: {
        'workspace.settings/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
        'workspace.data-sources/default': {
          expectedRevision: null,
          targetGeneration: wsGen,
          dependencies: [],
        },
      },
      manifest: bundle.manifest,
      files: bundle.files,
      bindings: { credentials: {}, principals: {}, resources: {} },
      dryRun: false,
      reason: 'Original bundle apply reason',
      requestId: reqId,
    });

    const committed = await h.ops['config.bundle-apply'](
      bundleInput,
      h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
    );
    expect(committed.results).toHaveLength(2);

    // Intact control: live receipt + changed reason returns idempotency_key_conflict with zero writes.
    await expect(
      h.ops['config.bundle-apply'](
        { ...bundleInput, reason: 'Different bundle reason while proof intact' },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // Damage member 1's durable decision while keeping the live receipt, revisions, and Audits intact.
    const wsDbPath = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.workspaceId),
      h.workspaceId,
      1
    );
    const damageDb = new Database(wsDbPath, { fileMustExist: true });
    try {
      const member1Rev = damageDb
        .prepare(`SELECT decision_id FROM config_revisions WHERE revision_id = ?`)
        .get(committed.results[0]!.revisionId) as { readonly decision_id: string } | undefined;
      expect(member1Rev?.decision_id).toBeTruthy();
      const deleted = damageDb
        .prepare(`DELETE FROM permission_decisions WHERE decision_id = ?`)
        .run(member1Rev!.decision_id);
      expect(deleted.changes).toBe(1);
    } finally {
      damageDb.close();
    }

    const revCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM config_revisions`)
      .all().length;
    const decCountBefore = h.fixture.workspace
      .prepare(`SELECT 1 FROM permission_decisions`)
      .all().length;
    const auditCountBefore = h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all().length;
    expect(
      h.fixture.workspace
        .prepare(`SELECT 1 FROM idempotency_requests WHERE request_id = ?`)
        .all(reqId)
    ).toHaveLength(1);

    // Discriminator: live receipt + missing decision + changed reason MUST refuse recovery_required.
    await expect(
      h.ops['config.bundle-apply'](
        { ...bundleInput, reason: 'Different bundle reason after decision deleted' },
        h.makeContext({ kind: 'workspace', workspaceId: h.workspaceId })
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    expect(h.fixture.workspace.prepare(`SELECT 1 FROM config_revisions`).all()).toHaveLength(
      revCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM permission_decisions`).all()).toHaveLength(
      decCountBefore
    );
    expect(h.fixture.workspace.prepare(`SELECT 1 FROM audit_events`).all()).toHaveLength(
      auditCountBefore
    );
  });
});
