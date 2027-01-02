import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type PrepareWorkerEnvironmentRequest,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  WorkerEnvironmentAuthoredCandidateArtifactSchema,
  type WorkerEnvironmentCandidateRef,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { type AgentConfigV2, AgentConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { DeploymentAdminRequiredError } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { disableCanonicalUserOffMain } from '../auth/identity-storage.js';
import { createExecutionModule } from '../composition/execution.js';
import {
  agentKindDescriptor,
  serverRuntimeKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { initializeConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/configuration-revisions.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { getTurn, listThreadTurns, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import {
  mutateNanoHostDesiredObjectsOffMain,
  recordWorkerImageSettlementOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import { NanoHostEffectNotEnqueuedError } from '../hosts/nanohost-effect-identity.js';
import { NanoHostObjectExchangeError } from '../hosts/nanohost-object-exchange.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import {
  ensureInitialPolicyRevisionInTx,
  policyRevisionKind,
} from '../policy/policy-revision-kind.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  claimWorkerTurnOffMain,
  listOpenWorkerAttemptsOffMain,
  mutateExecutionSandboxLifecycleOffMain,
  updateWorkerAttemptOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import type { PreparedWorkerEnvironmentImage } from '../runtime/worker-environment-runtime-effects.js';
import { prepareWorkerStorageContributor } from '../runtime/worker-storage-binding-records.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { createTurnAdmission } from '../turns/turn-admission.js';
import { admitStartedTurn, recordTurnInterruption } from '../turns/turn-commands.js';
import { imagePreparationInterrupted } from '../turns/turn-error-presentation.js';
import {
  createWorkerEnvironmentActivation,
  planWorkerImageSelection,
  publishSelectedAgentConfigurationOffMain,
} from '../worker-environments/worker-environment-activation.js';
import {
  type CreateWorkerEnvironmentPreparationInput,
  createWorkerEnvironmentPreparation,
  materializeRuntimeImage,
  readSelectedAgentConfigurationOffMain,
  readWorkerEnvironmentTargetManifest,
  type SelectedAgentConfigurationSnapshot,
} from '../worker-environments/worker-environment-preparation.js';
import {
  acceptWorkerEnvironmentPrepareOffMain,
  checkWorkerEnvironmentPrepareOffMain,
  closeInterruptedWorkerEnvironmentActivationsOffMain,
  completeWorkerEnvironmentPrepareOffMain,
  listPendingWorkerEnvironmentPreparationsOffMain,
  readWorkerEnvironmentPreparationOffMain,
  verifyPendingWorkerEnvironmentPrepareOffMain,
} from '../worker-environments/worker-environment-storage-ops.js';
import { controlStoreFor } from './control-store.js';
import { commandInputHash } from './control-store-input.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import {
  readRevisionGenerationContextInTx,
  writeInstallationAuditIdInTx,
} from './installation-audit.js';
import { CORE_CALLER } from './storage-caller.js';
import { seedFixtureSession } from './test-support/storage-fixture.js';
import {
  bringHostOnline,
  closeWorkerEnvironmentFixtures,
  DEFAULTS_DIGEST,
  IMAGE_DIGEST,
  SAMPLE_LAYOUT,
  STORE_ID,
  sampleAgentManifestJson,
  setupAdminFixture,
} from './test-support/worker-environment-fixture.js';
import { coreTarget } from './workspace-target.js';

const DEFAULT_TARGET_GENERATION = `sha256:${'f'.repeat(64)}`;

function sampleAgentV2(
  imageRef = 'openkit/codex:latest',
  agentId = 'agent_codex_host'
): AgentConfigV2 {
  const { extensions: _legacyExtensions, ...parsed } = JSON.parse(
    sampleAgentManifestJson(imageRef)
  ) as Record<string, unknown>;
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent' as const,
    instanceId: agentId,
  };
  return agentKindDescriptor.parseDocument(
    AgentConfigV2Schema.parse({
      ...parsed,
      id: agentId,
      schemaVersion: 2,
    }),
    key
  ).document;
}

async function selectedAgentSet(
  dataRoot: string,
  expectedRevision: string,
  targetGeneration: string
) {
  const selected = await readSelectedAgentConfigurationOffMain(dataRoot, 'agent_codex_host');
  if (
    !selected ||
    selected.readSet.expectedRevision !== expectedRevision ||
    selected.readSet.targetGeneration !== targetGeneration
  ) {
    throw new Error('The selected test Agent changed before review.');
  }
  return selected.readSet;
}

function makeSelectedAgentSnapshot(
  expectedRevision: string,
  imageRef = 'openkit/codex:latest',
  agentId = 'agent_codex_host',
  targetGeneration = DEFAULT_TARGET_GENERATION
): SelectedAgentConfigurationSnapshot {
  const doc = sampleAgentV2(imageRef, agentId);
  return {
    agentId,
    readSet: { expectedRevision, targetGeneration, dependencies: [] },
    documentDigest: agentKindDescriptor.computeDocumentDigest(doc),
    document: doc,
    text: agentKindDescriptor.formatExportText(doc),
  };
}

/** Records one real Host-settled image through the Hosts desired-object and settlement owners (zero raw SQL). */
async function recordSettledImageViaHostOwner(input: {
  readonly dataRoot: string;
  readonly targetId?: string | undefined;
  readonly deploymentId?: string | undefined;
  readonly physicalEpoch?: string | undefined;
  readonly receiptStoreId?: string | undefined;
  readonly bringOnline?: boolean | undefined;
  readonly objectId: string;
  readonly imageReference: string;
  readonly authoredArtifactId: string;
  readonly authoredContentDigest: string;
  readonly inputDigest: string;
  readonly imageDigest?: string | undefined;
}): Promise<void> {
  const targetId = input.targetId ?? `nh_settle_${input.objectId.slice(0, 8)}`;
  const deploymentId = input.deploymentId ?? allocateEntityId('dep');
  const physicalEpoch = input.physicalEpoch ?? allocateEntityId('hepoch');
  const receiptStoreId = input.receiptStoreId ?? STORE_ID;
  const imageDigest = input.imageDigest ?? IMAGE_DIGEST;
  if (input.bringOnline ?? true) {
    await bringHostOnline(input.dataRoot, targetId, deploymentId, physicalEpoch, receiptStoreId);
  }
  const pinnedReady = {
    targetId,
    identityId: targetId,
    deploymentId,
    physicalEpoch,
    connectionGeneration: 1,
    connectionId: `conn_${targetId}`,
    receiptStoreId,
  };
  const settlementMeta = {
    operation: 'image.acquire' as const,
    authoredArtifactId: input.authoredArtifactId,
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: input.authoredContentDigest,
    inputDigest: input.inputDigest,
  };
  const nowBase = Date.now();
  await mutateNanoHostDesiredObjectsOffMain(input.dataRoot, {
    mutation: {
      kind: 'upsert',
      targetId,
      object: {
        id: input.objectId,
        kind: 'image',
        want: 'run',
        spec: { operation: 'acquire', imageReference: input.imageReference },
      },
      settlementMeta,
    },
    pinnedReady,
    observedAt: new Date(nowBase).toISOString(),
  });
  await mutateNanoHostDesiredObjectsOffMain(input.dataRoot, {
    mutation: {
      kind: 'apply-sync',
      targetId,
      inventory: {
        schemaVersion: 1,
        session: { physicalEpoch, connectionGeneration: 1, receiptStoreId },
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      },
      observer: { identityId: targetId, deploymentId, receiptStoreId },
    },
    pinnedReady,
    observedAt: new Date(nowBase + 10).toISOString(),
  });
  await mutateNanoHostDesiredObjectsOffMain(input.dataRoot, {
    mutation: {
      kind: 'apply-sync',
      targetId,
      inventory: {
        schemaVersion: 1,
        session: { physicalEpoch, connectionGeneration: 1, receiptStoreId },
        seq: 2,
        appliedRevision: 1,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: input.objectId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { requestId: input.objectId, digest: imageDigest },
          },
        ],
      },
      observer: { identityId: targetId, deploymentId, receiptStoreId },
    },
    pinnedReady,
    observedAt: new Date(nowBase + 20).toISOString(),
  });
  await recordWorkerImageSettlementOffMain(input.dataRoot, {
    targetId,
    settlement: {
      requestId: input.objectId,
      ...settlementMeta,
      outcome: { kind: 'success', imageDigest },
    },
  });
}

function seedCoreAgentInSqlite(
  fixture: { readonly dataRoot: string; readonly core: Database.Database },
  agentDoc: AgentConfigV2
): {
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly targetGeneration: string;
} {
  let seeded!: { readonly revisionId: string; readonly documentDigest: string };
  let targetGeneration!: string;
  controlStoreFor(fixture.core).write((tx) => {
    const now = new Date();
    const nowIso = now.toISOString();
    const initAuditId = allocateEntityId('aud');
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        auditEventId: initAuditId,
        action: 'core.initialize',
        actor: null,
        summary: 'Initialized Core for worker environment tests.',
        now,
        outcome: 'succeeded',
      })
    );
    writeInstallationAuditIdInTx(tx, { auditEventId: initAuditId, now: nowIso });
    targetGeneration = readRevisionGenerationContextInTx(tx, []).generationDigest;
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
    const runtimeKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'server.runtime' as const,
      instanceId: 'default',
    };
    if (!readConfigHeadInTx(tx, serverRuntimeKindDescriptor, runtimeKey)) {
      initializeConfigRevisionInTx(tx, serverRuntimeKindDescriptor, {
        key: runtimeKey,
        origin: 'shipped-defaults',
        document: serverRuntimeKindDescriptor.parseDocument({ schemaVersion: 1 }, runtimeKey)
          .document,
        auditEventId: initAuditId,
        publishedAt: nowIso,
        targetGeneration,
      });
    }
    const key = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent' as const,
      instanceId: agentDoc.id,
    };
    const existing = readConfigHeadInTx(tx, agentKindDescriptor, key);
    if (!existing) {
      const initialized = initializeConfigRevisionInTx(tx, agentKindDescriptor, {
        key,
        origin: 'shipped-defaults',
        document: agentDoc,
        auditEventId: initAuditId,
        publishedAt: nowIso,
        targetGeneration,
      });
      seeded = {
        revisionId: initialized.revisionId,
        documentDigest: initialized.documentDigest,
      };
    } else {
      seeded = {
        revisionId: existing.revisionId,
        documentDigest: existing.documentDigest,
      };
    }
  });
  return { ...seeded, targetGeneration };
}

afterEach(closeWorkerEnvironmentFixtures);

describe('The preparation of a Worker environment', () => {
  it('finds an admission again that it could not confirm, and asks for recovery when the receipt is gone (A-PRT-115)', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, adminThreadId } = env;
    const expectedRevision = `sha256:${'1'.repeat(64)}`;
    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null
    );

    const storedDesires = new Map<
      string,
      {
        readonly targetId: string;
        readonly objectId: string;
        readonly kind: string;
        readonly spec: Record<string, unknown>;
        readonly settlementMeta: Record<string, unknown> | null;
        readonly lastStatus: {
          readonly id: string;
          readonly kind: 'image';
          readonly phase: 'succeeded';
          readonly attempt: number;
          readonly result: { readonly digest: string };
        };
        readonly settledAt: string;
      }
    >();
    let admitCalls = 0;
    let savedBinding: {
      readonly objectId: string;
      readonly spec: Record<string, unknown>;
      readonly settlementMeta: Record<string, unknown>;
    } | null = null;
    const imageObjects = {
      waitForReady: vi.fn(async () => {}),
      ...{ withdraw: async () => {} },
      describe: vi.fn((_op: 'image.acquire' | 'image.build') => ({
        spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
      })),
      read: vi.fn(async (objectId: string) => storedDesires.get(objectId) ?? null),
      admit: vi.fn(
        async (binding: {
          readonly objectId: string;
          readonly spec: Record<string, unknown>;
          readonly settlementMeta: Record<string, unknown>;
        }) => {
          admitCalls += 1;
          savedBinding = binding;
          // Simulate lost/unconfirmed admission reply on first attempt: desire not visible yet.
          throw new Error('admission reply lost');
        }
      ),
      result: vi.fn(async () => ({ digest: IMAGE_DIGEST })),
    };

    const inspectImage = vi.fn(
      async (): Promise<PreparedWorkerEnvironmentImage> => ({
        imageDigest: IMAGE_DIGEST,
        layout: SAMPLE_LAYOUT,
        layoutDigest: `sha256:${'c'.repeat(64)}`,
        environmentDefaults: {
          defaultsDigest: DEFAULTS_DIGEST,
          values: { NODE_ENV: 'test' },
        },
      })
    );

    const shutdown = new AbortController();
    const preparation = createWorkerEnvironmentPreparation({
      dataRoot: fixture.dataRoot,
      imageObjects,
      shutdown: shutdown.signal,
      requireCurrentAdministrator: async () => {},
      resumeActor: async (_ws, _uid, originalAuth) =>
        originalAuth.kind === 'session' && originalAuth.id === env.sessionId
          ? { actor, caller }
          : null,
      resolvePersonalWorkspaceId: async () => fixture.workspaceId,
      deriveAffectedStorage: async () => [],
      readSelectedAgentConfig,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage,
        recoverImageEffect: vi.fn(),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });

    const requestId = randomUUID();
    const request: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }> = {
      mode: 'prepare',
      administrationThreadId: adminThreadId,
      configuration: makeSelectedAgentSnapshot(expectedRevision).readSet,
      declaration: {
        kind: 'reference',
        pullPolicy: 'if-not-present',
        ref: 'openkit/codex:latest',
      },
      replaceNow: null,
      requestId,
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    };

    const accepted = await preparation.accept({ actor, caller }, request);
    // Wait for the first continuation to call admit() and record its binding before hitting ImageAdmissionPending.
    await vi.waitFor(() => {
      expect(admitCalls).toBe(1);
      expect(savedBinding).not.toBeNull();
    });

    // A-PRT-116: the receipt itself says who asked, and keeps nothing else.
    const keptFacts = () =>
      fixture.workspace
        .prepare(`SELECT response_json AS kept FROM idempotency_requests WHERE request_id = ?`)
        .get(requestId) as { readonly kept: string | null };
    expect(JSON.parse(keptFacts().kept!)).toEqual({
      credentialRef: { kind: 'session', id: env.sessionId },
    });

    // Nonterminal retention exception: expire the receipt while the Turn is still Running.
    fixture.workspace
      .prepare(`UPDATE idempotency_requests SET expires_at = '2020-01-01T00:00:00.000Z'`)
      .run();

    const checked = await checkWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      requestId,
      semanticInput: request,
    });
    expect(checked.status).toBe('replayed');
    expect(checked.status === 'replayed' ? checked.pending?.originalAuth : null).toEqual({
      kind: 'session',
      id: env.sessionId,
    });

    const listed = await listPendingWorkerEnvironmentPreparationsOffMain(
      fixture.dataRoot,
      fixture.workspaceId
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.originalAuth).toEqual({ kind: 'session', id: env.sessionId });

    // Without that fact, or with a different one, nobody can say who asked. No image is admitted.
    const kept = keptFacts().kept;
    for (const damaged of [null, '{}', '{"credentialRef":{"kind":"session","id":"another"}}']) {
      fixture.workspace
        .prepare(`UPDATE idempotency_requests SET response_json = ? WHERE request_id = ?`)
        .run(damaged, requestId);
      await expect(preparation.accept({ actor, caller }, request)).rejects.toMatchObject({
        code: 'recovery_required',
      });
    }
    expect(admitCalls).toBe(1);
    fixture.workspace
      .prepare(`UPDATE idempotency_requests SET response_json = ? WHERE request_id = ?`)
      .run(kept, requestId);

    // Now the original desire IS present on the Host (proving it had been admitted before the lost reply).
    storedDesires.set(savedBinding!.objectId, {
      targetId: 'nh_1',
      objectId: savedBinding!.objectId,
      kind: 'image',
      spec: savedBinding!.spec,
      settlementMeta: savedBinding!.settlementMeta,
      lastStatus: {
        id: savedBinding!.objectId,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: { digest: IMAGE_DIGEST },
      },
      settledAt: new Date().toISOString(),
    });

    // Retry with the same requestId: must locate the existing desire under A-PRT-115 WITHOUT calling admit() again.
    const retried = await preparation.accept({ actor, caller }, request);
    expect(retried).toEqual(accepted);
    for (let i = 0; i < 40; i += 1) {
      const view = await preparation.observe(
        { actor, caller },
        { ...accepted, threadId: adminThreadId }
      );
      // A preparation has a result exactly when its Turn, as the same answer shows it, is over.
      expect(view?.turn.completedAt === null).toBe(view?.preparation.state === 'pending');
      if (view?.preparation.state === 'resolved') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const finalView = await preparation.observe(
      { actor, caller },
      { ...accepted, threadId: adminThreadId }
    );
    expect(finalView).toMatchObject({
      preparation: { state: 'resolved' },
      turn: { id: accepted.turnId, status: 'completed' },
    });
    expect(finalView?.turn.items).toEqual(
      (
        await getTurn(
          workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller),
          accepted.turnId
        )
      ).items
    );
    expect(admitCalls).toBe(1);
    expect(inspectImage).toHaveBeenCalledTimes(1);

    // On a Running Turn, a receipt that is gone, or that lost its facts, fails closed: nothing is admitted
    // on boot or observe, and the Turn does not stay open.
    let admitted = 1;
    for (const damage of [
      `DELETE FROM idempotency_requests WHERE request_id = ?`,
      `UPDATE idempotency_requests SET response_json = NULL WHERE request_id = ?`,
      `UPDATE idempotency_requests SET schema_version = 2 WHERE request_id = ?`,
    ]) {
      admitted += 1;
      const request2Id = randomUUID();
      const request2: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }> = {
        ...request,
        requestId: request2Id,
      };
      const accepted2 = await preparation.accept({ actor, caller }, request2);
      await vi.waitFor(() => expect(admitCalls).toBe(admitted));

      fixture.workspace.prepare(damage).run(request2Id);

      const observedWithoutReceipt = await readWorkerEnvironmentPreparationOffMain(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          caller,
          threadId: adminThreadId,
          turnId: accepted2.turnId,
        }
      );
      expect(observedWithoutReceipt?.state).toBe('recovery-required');

      const pendingWithoutReceipt = await listPendingWorkerEnvironmentPreparationsOffMain(
        fixture.dataRoot,
        fixture.workspaceId
      );
      expect(pendingWithoutReceipt).toHaveLength(1);
      expect(pendingWithoutReceipt[0]?.originalAuth).toBeNull();

      const verifiedWithoutReceipt = await verifyPendingWorkerEnvironmentPrepareOffMain(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          userId: env.adminUserId,
          threadId: adminThreadId,
          turnId: accepted2.turnId,
          requestId: request2Id,
          authoredCandidate: pendingWithoutReceipt[0]!.authoredCandidate,
          originalAuth: { kind: 'session', id: env.sessionId },
        }
      );
      expect(verifiedWithoutReceipt.valid).toBe(false);

      // Boot recovery closes the receipt-less Turn as recovery_required without calling imageObjects.admit.
      await preparation.resumePendingInWorkspaces([fixture.workspaceId]);
      await vi.waitFor(async () => {
        const afterBoot = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
          workspaceId: fixture.workspaceId,
          caller,
          threadId: adminThreadId,
          turnId: accepted2.turnId,
        });
        expect(afterBoot?.state).toBe('recovery-required');
      });
      expect(admitCalls).toBe(admitted);
    }
  });

  it('reads and changes the selected Agent revision only outside the main thread', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId, workThreadId } = env;
    const expectedRevision = `sha256:${'2'.repeat(64)}`;
    const updatedRevision = `sha256:${'3'.repeat(64)}`;

    // Exercise the real off-Main selected Agent reader and publisher while forbidding Main-thread SQLite prepare.
    const liveEnv = await setupAdminFixture();
    const liveAgentId = 'agent_codex_host';
    const liveInitialDoc = sampleAgentV2('openkit/codex:latest', liveAgentId);
    const liveInitial = seedCoreAgentInSqlite(liveEnv.fixture, liveInitialDoc);
    const liveRuntimeConfig = await openRuntimeConfig({
      dataRoot: liveEnv.fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    liveRuntimeConfig.publishCommittedConfigRevision(
      { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: liveAgentId },
      liveInitialDoc,
      false,
      { revisionId: liveInitial.revisionId, documentDigest: liveInitial.documentDigest }
    );
    const origPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function mainThreadSqliteForbidden() {
      throw new Error('MAIN_THREAD_SQLITE_PREPARE_FORBIDDEN');
    };
    try {
      const liveSnapshot = await readSelectedAgentConfigurationOffMain(
        liveEnv.fixture.dataRoot,
        liveAgentId
      );
      expect(liveSnapshot?.readSet.expectedRevision).toBe(liveInitial.revisionId);
      const liveRead = await readWorkerEnvironmentTargetManifest(
        (agentId, signal) =>
          readSelectedAgentConfigurationOffMain(liveEnv.fixture.dataRoot, agentId, signal),
        {
          configuration: liveSnapshot!.readSet,
          target: { kind: 'agent', agentId: liveAgentId },
        }
      );
      expect(liveRead.agentId).toBe(liveAgentId);
      expect(liveRead.readSet.expectedRevision).toBe(liveInitial.revisionId);

      const liveNextDoc: AgentConfigV2 = {
        ...liveRead.document,
        runtime: {
          ...liveRead.document.runtime,
          image: { kind: 'reference', pullPolicy: 'never', ref: IMAGE_DIGEST },
        },
      };
      const livePublished = await publishSelectedAgentConfigurationOffMain(
        { dataRoot: liveEnv.fixture.dataRoot, mode: 'server', runtimeConfig: liveRuntimeConfig },
        {
          actor: liveEnv.actor,
          actorRef: { kind: 'user', id: liveEnv.adminUserId },
          caller: liveEnv.caller,
          requestId: randomUUID(),
          agentId: liveAgentId,
          text: agentKindDescriptor.formatExportText(liveNextDoc),
          expectedReadSet: liveRead.readSet,
          reason: 'Verify off-Main Agent revision publication without Main SQLite',
        }
      );
      expect(livePublished.revisionId).not.toBe(liveInitial.revisionId);
      expect(livePublished.publishedRevisionActive).toBe(true);
      const rereadAfterPublish = await readSelectedAgentConfigurationOffMain(
        liveEnv.fixture.dataRoot,
        liveAgentId
      );
      expect(rereadAfterPublish?.readSet.expectedRevision).toBe(livePublished.revisionId);
      expect(rereadAfterPublish?.document.runtime.image).toEqual({
        kind: 'reference',
        pullPolicy: 'never',
        ref: IMAGE_DIGEST,
      });
    } finally {
      Database.prototype.prepare = origPrepare;
    }

    const selectedAgent = makeSelectedAgentSnapshot(expectedRevision);
    selectedAgent.document.models.allowedLogicalModelIds = ['smart'];
    const reviewed = {
      expectedRevision,
      targetGeneration: DEFAULT_TARGET_GENERATION,
      dependencies: [
        {
          kind: 'agent-logical-model',
          target: 'smart',
          status: 'resolved' as const,
          revisionId: `sha256:${'6'.repeat(64)}`,
          digest: `sha256:${'7'.repeat(64)}`,
        },
      ],
    };
    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host'
        ? {
            ...selectedAgent,
            readSet: structuredClone(reviewed),
            documentDigest: agentKindDescriptor.computeDocumentDigest(selectedAgent.document),
            text: agentKindDescriptor.formatExportText(selectedAgent.document),
          }
        : null
    );
    const publishAgentConfig = vi.fn(async () => ({
      revisionId: updatedRevision,
      reconciled: true,
      publishedRevisionActive: true,
    }));

    const selected = await readWorkerEnvironmentTargetManifest(readSelectedAgentConfig, {
      configuration: structuredClone(reviewed),
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    });
    expect(selected.agentId).toBe('agent_codex_host');
    expect(readSelectedAgentConfig).toHaveBeenCalledTimes(1);

    const authoredCandidate = {
      artifactId: allocateEntityId('ar'),
      artifactVersion: 1 as const,
      contentDigest: `sha256:${'4'.repeat(64)}`,
    };
    const resolvedCandidate = {
      artifactId: allocateEntityId('ar'),
      artifactVersion: 1 as const,
      contentDigest: `sha256:${'5'.repeat(64)}`,
    };
    const authored: WorkerEnvironmentAuthoredCandidateArtifact = {
      affectedStorage: [],
      configuration: structuredClone(reviewed),
      declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:latest' },
      kind: 'worker-environment-authored-candidate',
      replaceNow: null,
      schemaVersion: 1,
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    };
    const image = {
      digest: IMAGE_DIGEST,
      environmentDefaults: {
        classification: 'unadmitted' as const,
        defaultsDigest: DEFAULTS_DIGEST,
        names: ['NODE_ENV'],
      },
      platform: SAMPLE_LAYOUT.platform,
      storageLayout: {
        family: SAMPLE_LAYOUT.family,
        gid: SAMPLE_LAYOUT.gid,
        targets: SAMPLE_LAYOUT.targets.map((target) => ({ ...target })),
        uid: SAMPLE_LAYOUT.uid,
        version: SAMPLE_LAYOUT.version,
        workingDirectory: SAMPLE_LAYOUT.workingDirectory,
      },
    };
    await recordSettledImageViaHostOwner({
      dataRoot: fixture.dataRoot,
      objectId: 'f'.repeat(64),
      imageReference: 'openkit/codex:latest',
      authoredArtifactId: authoredCandidate.artifactId,
      authoredContentDigest: authoredCandidate.contentDigest,
      inputDigest: commandInputHash(materializeRuntimeImage(authored.declaration)),
    });
    const replaceResidentWork = vi.fn(async () => []);
    const activation = createWorkerEnvironmentActivation({
      dataRoot: fixture.dataRoot,
      release: null,
      admission,
      runtimeEffects: {
        inspectImage: vi.fn(async () => ({
          imageDigest: IMAGE_DIGEST,
          layout: SAMPLE_LAYOUT,
          layoutDigest: `sha256:${'c'.repeat(64)}`,
          environmentDefaults: {
            defaultsDigest: DEFAULTS_DIGEST,
            values: { NODE_ENV: 'test' },
          },
        })),
      },
      readSelectedAgentConfig,
      publishAgentConfig,
      replaceResidentWork,
      preparation: {
        readResolved: async () => ({
          authored,
          authoredCandidate,
          resolved: {
            affectedStorage: [],
            authoredCandidate,
            configuration: authored.configuration,
            image,
            kind: 'worker-environment-resolved-candidate',
            replaceNow: null,
            schemaVersion: 1,
            target: authored.target,
          },
          resolvedCandidate,
          threadId: adminThreadId,
          workspaceId: fixture.workspaceId,
        }),
      },
      requireCurrentAdministrator: async () => {},
    });

    const activationRequest = {
      affectedStorage: [],
      configuration: authored.configuration,
      confirmation: workerEnvironmentActivationConfirmation({
        affectedStorage: [],
        configuration: authored.configuration,
        image,
        replaceNow: null,
        resolvedCandidate,
        target: authored.target,
      }),
      replaceNow: null,
      requestId: randomUUID(),
      resolvedCandidate,
      target: authored.target,
    };
    const activated = await activation.activate({ actor, caller }, activationRequest);
    expect(activated.configuration).toEqual({
      revision: updatedRevision,
    });
    expect(readSelectedAgentConfig).toHaveBeenCalledTimes(3);
    expect(publishAgentConfig).toHaveBeenCalledTimes(1);
    expect(publishAgentConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedReadSet: {
          expectedRevision,
          targetGeneration: DEFAULT_TARGET_GENERATION,
          dependencies: [
            {
              kind: 'agent-logical-model',
              target: 'smart',
              status: 'resolved',
              revisionId: `sha256:${'6'.repeat(64)}`,
              digest: `sha256:${'7'.repeat(64)}`,
            },
          ],
        },
      })
    );

    // A new confirmation of the live dependency cannot change the prepared Artifact's review.
    const preparedDependency = reviewed.dependencies[0]!;
    reviewed.dependencies = [{ ...preparedDependency, revisionId: `sha256:${'8'.repeat(64)}` }];
    const substituted = { ...activationRequest, configuration: reviewed, requestId: randomUUID() };
    await expect(
      activation.activate(
        { actor, caller },
        {
          ...substituted,
          confirmation: workerEnvironmentActivationConfirmation({ ...substituted, image }),
        }
      )
    ).rejects.toMatchObject({ code: 'candidate_conflict' });
    expect(publishAgentConfig).toHaveBeenCalledTimes(1);
    reviewed.dependencies = [preparedDependency];

    // A later superseding or removed head during reconciliation never authorizes resident replacement.
    seedCoreAgentInSqlite(fixture, sampleAgentV2());
    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );
    const supTargetId = 'nh_superseded';
    const supDeploymentId = allocateEntityId('dep');
    const supEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, supTargetId, supDeploymentId, supEpoch, STORE_ID);
    const supStorageRef = allocateEntityId('wst');
    const supSandboxBindingRef = `sbx_${randomUUID()}`;
    const supSandboxRuntimeId = allocateEntityId('sbxi');
    const supLaunchId = allocateEntityId('launch');
    const supCreateReqId = randomUUID();
    const supNow = new Date().toISOString();
    const supContributor = prepareWorkerStorageContributor(
      { storageRef: supStorageRef, workspaceId: fixture.workspaceId, contributors: [] },
      {
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        responsibleUserId: env.adminUserId,
        layout: SAMPLE_LAYOUT,
        purpose: 'work',
      },
      supNow,
      1
    );
    const supAttached = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create-and-reserve',
      storageRef: supStorageRef,
      expectedRevision: 1,
      deploymentId: supDeploymentId,
      runtimeTargetId: supTargetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
      responsibleUserId: env.adminUserId,
      threadId: workThreadId,
      purpose: 'work',
      launchId: supLaunchId,
      sandboxBindingRef: supSandboxBindingRef,
      authorizedContributorRefs: [supContributor.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId: supSandboxRuntimeId,
        sandboxBindingRef: supSandboxBindingRef,
        sandboxIntegrationBindingRef: `sbxint_${randomUUID()}`,
        sandboxCompatibilityKey: 'compat-superseded',
        originPhysicalEpoch: supEpoch,
        imageDigest: `sha256:${'1'.repeat(64)}`,
        createRequestId: supCreateReqId,
        allocDeadlineAt: new Date(Date.now() + 600_000).toISOString(),
        maxActiveTurns: 2,
      },
      hostStoreId: STORE_ID,
    });
    const supVol = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'activate',
      storageRef: supStorageRef,
      expectedRevision: supAttached.revision,
      attachmentGeneration: supAttached.attachmentGeneration,
      sandboxBindingRef: supSandboxBindingRef,
      targets: supAttached.targets.map((t) => ({ ...t, initialized: true })),
      createOriginPhysicalEpoch: supEpoch,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId: supSandboxRuntimeId,
      physicalEpoch: supEpoch,
      receiptStoreId: STORE_ID,
      createRequestId: supCreateReqId,
    });
    const supHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const supTurn = await createTurn(supHistory, {
      turn: {
        id: allocateEntityId('tu'),
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: workThreadId,
        triggerActor: { kind: 'user', id: env.adminUserId },
        agentId: 'agent_codex_host',
        configVersion: 1,
        startedAt: supNow,
        completedAt: null,
        durationMs: null,
        error: null,
      },
      preview: 'Prior resident work for superseded test',
      start: true,
      requestId: randomUUID(),
    });
    await endTurn(supHistory, supTurn.id, { outcome: 'completed', completedAt: supNow });
    const supClaim = await claimWorkerTurnOffMain(fixture.dataRoot, {
      backendId: 'nanohost',
      requestId: randomUUID(),
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      turnId: supTurn.id,
      inputId: `in_${supTurn.id}`,
      inputDigest: 'd'.repeat(64),
      triggerActor: { kind: 'user', id: env.adminUserId },
      requestedAgentId: 'agent_codex_host',
      workspaceRoots: [],
      credentialRef: null,
      launchId: supLaunchId,
      othersWaiting: 0,
    });
    expect(supClaim.status).toBe('claimed');
    if (supClaim.status !== 'claimed') throw new Error('Expected claimed Turn.');
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: supSandboxRuntimeId,
      sandboxBindingRef: supSandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      turnId: supTurn.id,
      attemptId: supClaim.attemptId,
      launchId: supLaunchId,
      agentId: 'agent_codex_host',
      principalId: env.adminUserId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: `sha256:${'1'.repeat(64)}`,
      storageRef: supStorageRef,
      attachmentGeneration: supVol.attachmentGeneration,
      workSlotRef: supVol.currentWorkSlotRef!,
      harnessInstanceId: `hinst_${randomUUID()}`,
      harnessHandleId: `hhandle_${randomUUID()}`,
      participantId: `sp_${randomUUID()}`,
    });
    const supersededAffected = [{ storageRef: supStorageRef, expectedRevision: supVol.revision }];
    const supersededReplaceNow = {
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      prompt: 'Do not run when superseded.',
    };
    const supersededActivation = createWorkerEnvironmentActivation({
      dataRoot: fixture.dataRoot,
      release: null,
      admission,
      runtimeEffects: {
        inspectImage: vi.fn(async () => ({
          imageDigest: IMAGE_DIGEST,
          layout: SAMPLE_LAYOUT,
          layoutDigest: `sha256:${'c'.repeat(64)}`,
          environmentDefaults: {
            defaultsDigest: DEFAULTS_DIGEST,
            values: { NODE_ENV: 'test' },
          },
        })),
      },
      readSelectedAgentConfig,
      publishAgentConfig: vi.fn(async () => ({
        revisionId: updatedRevision,
        reconciled: true,
        publishedRevisionActive: false,
      })),
      replaceResidentWork,
      preparation: {
        readResolved: async () => ({
          authored: {
            ...authored,
            affectedStorage: supersededAffected,
            replaceNow: supersededReplaceNow,
          },
          authoredCandidate,
          resolved: {
            affectedStorage: supersededAffected,
            authoredCandidate,
            configuration: authored.configuration,
            image,
            kind: 'worker-environment-resolved-candidate',
            replaceNow: supersededReplaceNow,
            schemaVersion: 1,
            target: authored.target,
          },
          resolvedCandidate,
          threadId: adminThreadId,
          workspaceId: fixture.workspaceId,
        }),
      },
      requireCurrentAdministrator: async () => {},
    });
    const supersededResult = await supersededActivation.activate(
      { actor, caller },
      {
        affectedStorage: supersededAffected,
        configuration: authored.configuration,
        confirmation: workerEnvironmentActivationConfirmation({
          affectedStorage: supersededAffected,
          configuration: authored.configuration,
          image,
          replaceNow: supersededReplaceNow,
          resolvedCandidate,
          target: authored.target,
        }),
        replaceNow: supersededReplaceNow,
        requestId: randomUUID(),
        resolvedCandidate,
        target: authored.target,
      }
    );
    expect(replaceResidentWork).not.toHaveBeenCalled();
    expect(supersededResult.affected).toEqual([
      {
        storageRef: supStorageRef,
        expectedRevision: supVol.revision,
        disposition: 'unchanged',
      },
    ]);

    // Uncertain storage commit stays explicit rather than claiming configuration: null
    // (both raw ControlStoreWorkerError and core-write-entry mapped OperationError('recovery_required')).
    publishAgentConfig.mockRejectedValueOnce(
      new ControlStoreWorkerError('commit-unknown', 'unknown')
    );
    await expect(
      activation.activate({ actor, caller }, { ...activationRequest, requestId: randomUUID() })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    await closeInterruptedWorkerEnvironmentActivationsOffMain(
      fixture.dataRoot,
      fixture.workspaceId
    );
    publishAgentConfig.mockRejectedValueOnce(
      new OperationError('recovery_required', 'Core storage commit outcome is unknown.', 409)
    );
    await expect(
      activation.activate({ actor, caller }, { ...activationRequest, requestId: randomUUID() })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    await closeInterruptedWorkerEnvironmentActivationsOffMain(
      fixture.dataRoot,
      fixture.workspaceId
    );
    publishAgentConfig.mockRejectedValueOnce(new Error('transport dropped during commit'));
    await expect(
      activation.activate({ actor, caller }, { ...activationRequest, requestId: randomUUID() })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(replaceResidentWork).not.toHaveBeenCalled();
  });

  it('replaces a running environment with the supply that the Gateway observed outside the main thread', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId, workThreadId } = env;
    const targetId = 'nh_replace_supply';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Seed an attached resident Volume & open Sandbox with a joined participant on workThreadId.
    const storageRef = allocateEntityId('wst');
    const sandboxBindingRef = `sbx_${randomUUID()}`;
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const launchId = allocateEntityId('launch');
    const createReqId = randomUUID();
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId: fixture.workspaceId, contributors: [] },
      {
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        responsibleUserId: env.adminUserId,
        layout: SAMPLE_LAYOUT,
        purpose: 'work',
      },
      new Date().toISOString(),
      1
    );
    const attached = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
      responsibleUserId: env.adminUserId,
      threadId: workThreadId,
      purpose: 'work',
      launchId,
      sandboxBindingRef,
      authorizedContributorRefs: [contributor.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: `sbxint_${randomUUID()}`,
        sandboxCompatibilityKey: 'compat-replace-supply',
        originPhysicalEpoch: physicalEpoch,
        imageDigest: `sha256:${'1'.repeat(64)}`,
        createRequestId: createReqId,
        allocDeadlineAt: new Date(Date.now() + 600_000).toISOString(),
        maxActiveTurns: 2,
      },
      hostStoreId: STORE_ID,
    });
    const activatedVol = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'activate',
      storageRef,
      expectedRevision: attached.revision,
      attachmentGeneration: attached.attachmentGeneration,
      sandboxBindingRef,
      targets: attached.targets.map((t) => ({ ...t, initialized: true })),
      createOriginPhysicalEpoch: physicalEpoch,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
      createRequestId: createReqId,
    });
    const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const priorTurnId = allocateEntityId('tu');
    const priorTurn = await createTurn(history, {
      turn: {
        id: priorTurnId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: workThreadId,
        triggerActor: { kind: 'user', id: env.adminUserId },
        agentId: 'agent_codex_host',
        configVersion: 1,
        startedAt: new Date().toISOString(),
        completedAt: null,
        durationMs: null,
        error: null,
      },
      preview: 'Prior resident work',
      start: true,
      requestId: randomUUID(),
    });
    const priorClaim = await claimWorkerTurnOffMain(fixture.dataRoot, {
      backendId: 'nanohost',
      requestId: randomUUID(),
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      turnId: priorTurn.id,
      inputId: `in_${priorTurn.id}`,
      inputDigest: 'b'.repeat(64),
      triggerActor: { kind: 'user', id: env.adminUserId },
      requestedAgentId: 'agent_codex_host',
      workspaceRoots: [],
      credentialRef: null,
      launchId,
      othersWaiting: 0,
    });
    expect(priorClaim.status).toBe('claimed');
    if (priorClaim.status !== 'claimed') throw new Error('Expected claimed Turn.');
    const priorAttemptId = priorClaim.attemptId;
    const priorParticipantId = `sp_${randomUUID()}`;
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId,
      sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      turnId: priorTurn.id,
      attemptId: priorAttemptId,
      launchId,
      agentId: 'agent_codex_host',
      principalId: env.adminUserId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: `sha256:${'1'.repeat(64)}`,
      storageRef,
      attachmentGeneration: activatedVol.attachmentGeneration,
      workSlotRef: activatedVol.currentWorkSlotRef!,
      harnessInstanceId: `hinst_${randomUUID()}`,
      harnessHandleId: `hhandle_${randomUUID()}`,
      participantId: priorParticipantId,
    });

    const baseAgentV2 = sampleAgentV2();
    const initialAgentV2: AgentConfigV2 = {
      ...baseAgentV2,
      runtime: {
        ...baseAgentV2.runtime,
        binaries: [...baseAgentV2.runtime.binaries, { id: 'node', path: '/usr/local/bin/node' }],
      },
    };
    const seededAgent = seedCoreAgentInSqlite(fixture, initialAgentV2);
    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );
    // Fileless S2 root: zero disk config/agents/*.agent.jsonc file exists.
    expect(existsSync(join(fixture.dataRoot, 'config', 'agents', 'codex.agent.jsonc'))).toBe(false);

    const parsedManifest = {
      ...JSON.parse(sampleAgentManifestJson()),
      runtime: {
        ...JSON.parse(sampleAgentManifestJson()).runtime,
        binaries: initialAgentV2.runtime.binaries,
      },
    };
    const subscriptionProviders = new ProviderRegistry([
      {
        id: 'codex-sub',
        displayName: 'Codex Subscription',
        kind: 'oauth',
        vendor: 'openai-codex',
        defaultModel: 'openai/gpt-5.1',
        models: ['openai/gpt-5.1'],
        extensions: {
          openkit: { subscriptionAccount: { accountSlotId: 'primary-slot' } },
        },
      },
    ]);
    let runtimeSnapshot = {
      version: 1,
      openKitConfig: { security: {} },
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: 'smart',
            displayName: 'Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'codex-sub',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
        defaultLogicalModelId: 'smart',
      },
      providerRegistry: subscriptionProviders,
      modelCatalog: { schemaVersion: 1, providers: {} },
      modelPresets: { schemaVersion: 1, presets: [] },
      agentManifests: [parsedManifest],
      workspaceConfigs: [],
      workspaceDataSourceCatalogs: [],
      workspaceMcpServerCatalogs: [],
      userConfigs: [],
      committedConfigRefs: new Map(),
    };
    const runtimeConfigMock = {
      current: () => runtimeSnapshot,
      hasActiveS2Config: () => true,
      publishCommittedConfigRevision: (
        key: { readonly kind: string; readonly instanceId: string },
        document: unknown,
        removed: boolean
      ) => {
        if (key.kind !== 'agent') return;
        const nextAgents = runtimeSnapshot.agentManifests.filter((a) => a.id !== key.instanceId);
        if (!removed && document) {
          nextAgents.push({ ...(document as Record<string, unknown>), schemaVersion: 1 });
        }
        runtimeSnapshot = {
          ...runtimeSnapshot,
          version: runtimeSnapshot.version + 1,
          agentManifests: nextAgents,
        };
      },
      status: () => ({
        version: runtimeSnapshot.version,
        loadedAt: new Date().toISOString(),
        files: [],
        diagnostics: [],
        restartRequired: false,
      }),
      reload: async () => {
        throw new Error('LEGACY_FILE_RELOAD_FORBIDDEN');
      },
    };
    const expectedRevision = seededAgent.revisionId;

    const syncCredentialSpy = vi.fn(() => {
      throw new Error('SYNC_CREDENTIAL_READ_ON_MAIN_FORBIDDEN');
    });
    const syncSubscriptionSpy = vi.fn(() => {
      throw new Error('SYNC_SUBSCRIPTION_READ_ON_MAIN_FORBIDDEN');
    });
    const observedSubscriptionSpy = vi.fn(() => null);
    const observeSupply = vi.fn(async () => ({
      providerCredentialConfigured: () => true,
      subscriptionAccounts: { gatewayUnavailableReason: observedSubscriptionSpy },
      modelsAvailable: true,
    }));

    const admissionWithPersonal = {
      ...admission,
      readers: {
        ...admission.readers,
        personalWorkspace: async () => fixture.workspaceId,
      },
    } as OperationAdmissionOwner;

    const interruptedTurnIds: string[] = [];
    const storedImageObjects = new Map<string, Record<string, unknown>>();
    const shutdown = new AbortController();
    const execution = createExecutionModule(
      {
        admission: admissionWithPersonal,
        dataRoot: fixture.dataRoot,
        mode: 'server',
        releaseIdentity: { releaseTag: null, sourceCommit: 'a'.repeat(40) },
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig: runtimeConfigMock,
        shutdown: shutdown.signal,
        invoke: vi.fn(async (op: string, payload: Record<string, unknown>) => {
          if (op === 'turn.interrupt') {
            const turnId = String(payload.turnId);
            interruptedTurnIds.push(turnId);
            const nowDone = new Date().toISOString();
            const stopRequestId = `stop_${randomUUID()}`;
            const futureIso = new Date(Date.now() + 60_000).toISOString();
            await endTurn(history, turnId, {
              outcome: 'interrupted',
              completedAt: nowDone,
            });
            await updateWorkerAttemptOffMain(fixture.dataRoot, {
              kind: 'closing',
              attemptId: priorAttemptId,
              disposition: 'not_accepted',
            });
            await updateWorkerAttemptOffMain(fixture.dataRoot, {
              kind: 'close',
              attemptId: priorAttemptId,
            });
            await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
              kind: 'begin-stop',
              sandboxRuntimeId,
              stopRequestId,
              stopDeadlineAt: futureIso,
            });
            // Missing owner seam (TA-7 FINDING): mutateNanoHostDesiredObjectsOffMain has no standalone
            // sandbox exact_stop settlement entry without a live NanoHost runtime spec; matches
            // storage/test-support/worker-environment-fixture.ts:280.
            fixture.core
              .prepare(
                `INSERT INTO host_desired_objects (
                   target_id, object_id, kind, want, spec_json, spec_digest,
                   desired_revision, ever_contacted, origin_epoch_id,
                   last_status_json, settlement_meta_json,
                   created_at, updated_at, settled_at, forgotten_at, schema_version
                 ) VALUES (?, ?, 'sandbox', 'forget', ?, ?, 2, 2, ?, ?, ?, ?, ?, ?, ?, 1)`
              )
              .run(
                targetId,
                sandboxRuntimeId,
                JSON.stringify({
                  sandboxId: sandboxRuntimeId,
                  incarnationId: sandboxRuntimeId,
                  deleteRequestId: stopRequestId,
                }),
                `sha256:${'a'.repeat(64)}`,
                physicalEpoch,
                JSON.stringify({
                  id: sandboxRuntimeId,
                  kind: 'sandbox',
                  phase: 'absent',
                  proof: {
                    kind: 'exact_stop',
                    incarnationId: sandboxRuntimeId,
                    sandboxId: sandboxRuntimeId,
                    originPhysicalEpoch: physicalEpoch,
                    observingPhysicalEpoch: physicalEpoch,
                    writerObservation: {},
                  },
                }),
                JSON.stringify({ stopRequestId }),
                nowDone,
                nowDone,
                nowDone,
                nowDone
              );
            await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
              kind: 'complete-stop',
              sandboxRuntimeId,
              physicalEpoch,
              receiptStoreId: STORE_ID,
              stopProof: {
                kind: 'exact-stop',
                stopRequestId,
              },
            });
          }
          return {};
        }),
      } as never,
      {
        objectExchange: {
          waitForSessionReady: async () => {},
          readImageObjectStatus: async (objectId: string) =>
            storedImageObjects.get(objectId) ?? null,
          admitImageObject: async (req: {
            readonly objectId: string;
            readonly spec: Record<string, unknown>;
            readonly settlementMeta?: Record<string, unknown>;
          }) => {
            storedImageObjects.set(req.objectId, {
              targetId,
              objectId: req.objectId,
              kind: 'image',
              spec: req.spec,
              settlementMeta: req.settlementMeta ?? null,
              lastStatus: {
                id: req.objectId,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: IMAGE_DIGEST },
              },
              settledAt: new Date().toISOString(),
            });
            return {
              targetId,
              objectId: req.objectId,
              revision: 1,
              status: { phase: 'succeeded', attempt: 1, result: { digest: IMAGE_DIGEST } },
            };
          },
          waitForImageObject: async () => ({ digest: IMAGE_DIGEST }),
          runImageObject: async () => ({
            digest: IMAGE_DIGEST,
            platform: SAMPLE_LAYOUT.platform,
            storageLayout: {
              family: SAMPLE_LAYOUT.family,
              version: SAMPLE_LAYOUT.version,
              uid: SAMPLE_LAYOUT.uid,
              gid: SAMPLE_LAYOUT.gid,
              workingDirectory: SAMPLE_LAYOUT.workingDirectory,
              targets: SAMPLE_LAYOUT.targets,
            },
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readCurrentReadiness: () => null,
      } as never,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: syncCredentialSpy,
        providerSubscriptionAccountManager: {
          gatewayUnavailableReason: syncSubscriptionSpy,
        },
        observeSupply,
        workerMcpGateway: {
          listServersForWorkspace: async () => [],
        },
      } as never
    );

    // Prepare a real candidate with replaceNow through the composed Execution module.
    const prepOp = execution.operations!['worker-environment.prepare']!;
    const actOp = execution.operations!['worker-environment.activate']!;
    const replaceNow = {
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      prompt: 'Resume work on subscription model off Main.',
    };
    const prepAccepted = (await prepOp(
      {
        administrationThreadId: adminThreadId,
        configuration: await selectedAgentSet(
          fixture.dataRoot,
          expectedRevision,
          seededAgent.targetGeneration
        ),
        declaration: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'openkit/codex:latest',
        },
        replaceNow,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      },
      { kind: 'public', actor, actorRef: { kind: 'user', id: env.adminUserId }, caller } as never
    )) as { workspaceId: string; turnId: string };

    // Wait for preparation to resolve using the mocked objectExchange.
    let resolvedPrep: Awaited<ReturnType<typeof readWorkerEnvironmentPreparationOffMain>> = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      resolvedPrep = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
        workspaceId: prepAccepted.workspaceId,
        caller,
        threadId: adminThreadId,
        turnId: prepAccepted.turnId,
      });
      if (resolvedPrep && resolvedPrep.state !== 'pending') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(resolvedPrep?.state).toBe('resolved');
    if (!resolvedPrep || resolvedPrep.state !== 'resolved') {
      throw new Error('Expected resolved worker environment preparation.');
    }
    const { resolvedBody, resolvedCandidate, authoredCandidate } = resolvedPrep.pair;
    const resolved = JSON.parse(resolvedBody);
    expect(resolved.affectedStorage).toEqual([
      { storageRef, expectedRevision: activatedVol.revision },
    ]);

    // Record exact worker image settlement through the real Hosts desired-object & settlement owners.
    await recordSettledImageViaHostOwner({
      dataRoot: fixture.dataRoot,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
      bringOnline: false,
      objectId: '9'.repeat(64),
      imageReference: 'openkit/codex:latest',
      authoredArtifactId: authoredCandidate.artifactId,
      authoredContentDigest: authoredCandidate.contentDigest,
      inputDigest: commandInputHash(
        materializeRuntimeImage({
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'openkit/codex:latest',
        })
      ),
    });

    // Activate with replaceNow: MUST resolve subscription supply exclusively via async gateway.observeSupply,
    // interrupt the named running Turn, prove storage fencing, admit the ordinary successor, and replay effect-free.
    const activateRequest = {
      affectedStorage: resolved.affectedStorage,
      configuration: resolved.configuration,
      confirmation: workerEnvironmentActivationConfirmation({
        affectedStorage: resolved.affectedStorage,
        configuration: resolved.configuration,
        image: resolved.image,
        replaceNow: resolved.replaceNow,
        resolvedCandidate,
        target: resolved.target,
      }),
      replaceNow: resolved.replaceNow,
      requestId: randomUUID(),
      resolvedCandidate,
      target: resolved.target,
    };
    const activateContext = {
      kind: 'public',
      actor,
      actorRef: { kind: 'user', id: env.adminUserId },
      caller,
    } as never;
    const activated = (await actOp(activateRequest, activateContext)) as {
      affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      configuration: { readonly revision: string } | null;
    };
    const replayedActivated = (await actOp(activateRequest, activateContext)) as {
      affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      configuration: { readonly revision: string } | null;
    };
    const openAttemptsBeforeStop = await listOpenWorkerAttemptsOffMain(fixture.dataRoot);
    shutdown.abort();
    await execution.stop?.();

    expect(replayedActivated).toEqual(activated);
    expect(interruptedTurnIds).toEqual([priorTurn.id]);
    expect(activated.configuration?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(activated.configuration?.revision).not.toBe(expectedRevision);
    expect(activated.affected).toHaveLength(1);
    expect(activated.affected[0]).toMatchObject({
      storageRef,
      expectedRevision: activatedVol.revision,
    });
    // Without a real Host completing the new Sandbox allocation, disposition MUST NOT claim 'reattached'.
    expect(['fenced', 'unknown']).toContain(activated.affected[0]?.disposition);
    expect(observeSupply).toHaveBeenCalled();
    expect(observedSubscriptionSpy).toHaveBeenCalled();
    expect(syncSubscriptionSpy).not.toHaveBeenCalled();
    expect(syncCredentialSpy).not.toHaveBeenCalled();

    // Committed revision persisted in Core SQLite with real decision + Audit and zero disk files.
    const persistedAfter = await readSelectedAgentConfigurationOffMain(
      fixture.dataRoot,
      'agent_codex_host'
    );
    expect(persistedAfter?.readSet.expectedRevision).toBe(activated.configuration?.revision);
    expect(persistedAfter?.document.runtime.image).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    });
    expect(existsSync(join(fixture.dataRoot, 'config', 'agents', 'codex.agent.jsonc'))).toBe(false);

    // Prior Turn is interrupted and exactly one ordinary successor Turn was admitted and claimed by runner.turnExecution.begin.
    const turns = await listThreadTurns(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller),
      workThreadId
    );
    expect(turns).toHaveLength(2);
    expect(turns.find((t) => t.id === priorTurn.id)?.status).toBe('interrupted');
    const successorTurn = turns.find(
      (t) => t.id !== priorTurn.id && t.agentId === 'agent_codex_host'
    );
    expect(successorTurn).toBeDefined();
    expect(
      openAttemptsBeforeStop.some(
        (attempt) =>
          attempt.turnId === successorTurn!.id &&
          attempt.threadId === workThreadId &&
          attempt.workspaceId === fixture.workspaceId
      )
    ).toBe(true);
  });

  it('enforces confirmed publication recheck, per-Turn interrupt admission, finished-Turn no-op, sibling isolation, and proved fencing on immediate replacement', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId, workThreadId } = env;
    const actorRef = { kind: 'user' as const, id: env.adminUserId };
    const targetId = 'nh_replace_consensus';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const siblingThreadId = allocateEntityId('th');
    const nowIso = new Date().toISOString();
    await createThread(history, {
      id: siblingThreadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Sibling Work',
      preview: 'Sibling Work',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: nowIso,
      updatedAt: nowIso,
      status: 'active',
    } as never);

    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );

    const imageOld = `sha256:${'1'.repeat(64)}`;
    const imageV2 = `sha256:${'7'.repeat(64)}`;
    const imageV3 = `sha256:${'8'.repeat(64)}`;
    const imageV4 = `sha256:${'9'.repeat(64)}`;
    let activeResolvedDigest = imageV2;

    const initialAgentV2 = sampleAgentV2(imageOld);
    const seededAgent = seedCoreAgentInSqlite(fixture, initialAgentV2);
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    runtimeConfig.publishCommittedConfigRevision(
      { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_codex_host' },
      initialAgentV2,
      false,
      { revisionId: seededAgent.revisionId, documentDigest: seededAgent.documentDigest }
    );

    const originalPublish = runtimeConfig.publishCommittedConfigRevision.bind(runtimeConfig);
    const wrappedRuntimeConfig = {
      ...runtimeConfig,
      current: () => runtimeConfig.current(),
      hasActiveS2Config: () => true,
      publishCommittedConfigRevision: (
        key: Parameters<typeof runtimeConfig.publishCommittedConfigRevision>[0],
        doc: Parameters<typeof runtimeConfig.publishCommittedConfigRevision>[1],
        removed: boolean,
        meta?: Parameters<typeof runtimeConfig.publishCommittedConfigRevision>[3]
      ) => {
        originalPublish(key, doc, removed, meta);
      },
      status: () => runtimeConfig.status(),
    };

    const interruptedTurns: string[] = [];
    const storedImageObjects = new Map<string, Record<string, unknown>>();
    const shutdown = new AbortController();
    const admissionWithPersonal = {
      ...admission,
      readers: {
        ...admission.readers,
        personalWorkspace: async () => fixture.workspaceId,
      },
    } as OperationAdmissionOwner;

    const execution = createExecutionModule(
      {
        admission: admissionWithPersonal,
        dataRoot: fixture.dataRoot,
        mode: 'server',
        releaseIdentity: { releaseTag: null, sourceCommit: 'a'.repeat(40) },
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig: wrappedRuntimeConfig,
        shutdown: shutdown.signal,
        invoke: vi.fn(async (op: string, payload: Record<string, unknown>) => {
          if (op === 'turn.interrupt') {
            const turnId = String(payload.turnId);
            interruptedTurns.push(turnId);
            await endTurn(history, turnId, {
              outcome: 'interrupted',
              completedAt: new Date().toISOString(),
            });
          }
          return {};
        }),
      } as never,
      {
        objectExchange: {
          waitForSessionReady: async () => {},
          readImageObjectStatus: async (objectId: string) =>
            storedImageObjects.get(objectId) ?? null,
          admitImageObject: async (req: {
            readonly objectId: string;
            readonly spec: Record<string, unknown>;
            readonly settlementMeta?: Record<string, unknown>;
          }) => {
            storedImageObjects.set(req.objectId, {
              targetId,
              objectId: req.objectId,
              kind: 'image',
              spec: req.spec,
              settlementMeta: req.settlementMeta ?? null,
              lastStatus: {
                id: req.objectId,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: activeResolvedDigest },
              },
              settledAt: new Date().toISOString(),
            });
            return {
              targetId,
              objectId: req.objectId,
              revision: 1,
              status: { phase: 'succeeded', attempt: 1, result: { digest: activeResolvedDigest } },
            };
          },
          waitForImageObject: async () => ({ digest: activeResolvedDigest }),
          runImageObject: async () => ({
            digest: activeResolvedDigest,
            platform: SAMPLE_LAYOUT.platform,
            storageLayout: {
              family: SAMPLE_LAYOUT.family,
              version: SAMPLE_LAYOUT.version,
              uid: SAMPLE_LAYOUT.uid,
              gid: SAMPLE_LAYOUT.gid,
              workingDirectory: SAMPLE_LAYOUT.workingDirectory,
              targets: SAMPLE_LAYOUT.targets,
            },
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readCurrentReadiness: () => null,
      } as never,
      {
        dispatcher: {} as never,
        observeSupply: async () => ({
          providerCredentialConfigured: () => true,
          subscriptionAccounts: { gatewayUnavailableReason: () => null },
          modelsAvailable: true,
        }),
        workerMcpGateway: { listServersForWorkspace: async () => [] },
      } as never
    );

    const prepOp = execution.operations!['worker-environment.prepare']!;
    const actOp = execution.operations!['worker-environment.activate']!;
    const actCtx = { kind: 'public', actor, actorRef, caller } as never;

    const seedAttachedResident = async (input: {
      readonly threadIds: readonly string[];
      readonly imageDigest: string;
    }) => {
      const storageRef = allocateEntityId('wst');
      const sandboxBindingRef = `sbx_${randomUUID()}`;
      const sandboxRuntimeId = allocateEntityId('sbxi');
      const sandboxCompatibilityKey = `compat-v2:${randomUUID()}`;
      const launchId = allocateEntityId('launch');
      const createReqId = randomUUID();
      const contributors = input.threadIds.map((threadId) =>
        prepareWorkerStorageContributor(
          { storageRef, workspaceId: fixture.workspaceId, contributors: [] },
          {
            workspaceId: fixture.workspaceId,
            threadId,
            responsibleUserId: env.adminUserId,
            layout: SAMPLE_LAYOUT,
            purpose: 'work',
          },
          new Date().toISOString(),
          1
        )
      );
      const attached = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'create-and-reserve',
        storageRef,
        expectedRevision: 1,
        deploymentId,
        runtimeTargetId: targetId,
        workspaceId: fixture.workspaceId,
        layout: SAMPLE_LAYOUT,
        responsibleUserId: env.adminUserId,
        threadId: input.threadIds[0]!,
        purpose: 'work',
        launchId,
        sandboxBindingRef,
        authorizedContributorRefs: contributors.map((c) => c.contributorRef),
        sandboxAllocation: {
          sandboxRuntimeId,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: `sbxint_${randomUUID()}`,
          sandboxCompatibilityKey,
          originPhysicalEpoch: physicalEpoch,
          imageDigest: input.imageDigest,
          createRequestId: createReqId,
          allocDeadlineAt: new Date(Date.now() + 600_000).toISOString(),
          maxActiveTurns: Math.max(2, input.threadIds.length + 1),
        },
        hostStoreId: STORE_ID,
      });
      const activatedVol = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'activate',
        storageRef,
        expectedRevision: attached.revision,
        attachmentGeneration: attached.attachmentGeneration,
        sandboxBindingRef,
        targets: attached.targets.map((t) => ({ ...t, initialized: true })),
        createOriginPhysicalEpoch: physicalEpoch,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'sandbox-ready',
        sandboxRuntimeId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        createRequestId: createReqId,
      });
      // Authorize any sibling contributor threads on the Volume.
      let currentVol = activatedVol;
      for (const extraThreadId of input.threadIds.slice(1)) {
        const extraContributor = prepareWorkerStorageContributor(
          currentVol,
          {
            workspaceId: fixture.workspaceId,
            threadId: extraThreadId,
            responsibleUserId: env.adminUserId,
            layout: SAMPLE_LAYOUT,
            purpose: 'work',
          },
          new Date().toISOString(),
          currentVol.attachmentGeneration
        );
        currentVol = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
          kind: 'admit-contributor',
          storageRef,
          expectedRevision: currentVol.revision,
          workspaceId: fixture.workspaceId,
          threadId: extraThreadId,
          responsibleUserId: env.adminUserId,
          layout: SAMPLE_LAYOUT,
          purpose: 'work',
          authorizedContributorRefs: [
            ...currentVol.contributors.map((c) => c.contributorRef),
            extraContributor.contributorRef,
          ],
        });
      }
      const volRev = currentVol.revision;
      const turnIdsByThread = new Map<string, string>();
      for (const [threadIndex, threadId] of input.threadIds.entries()) {
        const turnId = allocateEntityId('tu');
        const memberLaunchId = threadIndex === 0 ? launchId : allocateEntityId('launch');
        const ts = new Date().toISOString();
        await createTurn(history, {
          turn: {
            id: turnId,
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            threadId,
            triggerActor: { kind: 'user', id: env.adminUserId },
            agentId: 'agent_codex_host',
            configVersion: 1,
            startedAt: ts,
            completedAt: null,
            durationMs: null,
            error: null,
          },
          preview: `Running resident work on ${threadId}`,
          start: true,
          requestId: randomUUID(),
        });
        const memberClaim = await claimWorkerTurnOffMain(fixture.dataRoot, {
          backendId: 'nanohost',
          requestId: randomUUID(),
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          inputId: `in_${turnId}`,
          inputDigest: createHash('sha256').update(`in_${turnId}`).digest('hex'),
          triggerActor: actorRef,
          requestedAgentId: 'agent_codex_host',
          workspaceRoots: [],
          credentialRef: { kind: 'session', id: env.sessionId },
          launchId: memberLaunchId,
          othersWaiting: 0,
        });
        expect(memberClaim.status).toBe('claimed');
        if (memberClaim.status !== 'claimed') throw new Error('Expected claimed Turn.');
        const memberWorkSlotRef =
          currentVol.contributors.find((c) => c.threadId === threadId)?.workSlotRef ??
          activatedVol.currentWorkSlotRef!;
        await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
          kind: 'join-participant',
          sandboxRuntimeId,
          sandboxBindingRef,
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          attemptId: memberClaim.attemptId,
          launchId: memberLaunchId,
          agentId: 'agent_codex_host',
          principalId: env.adminUserId,
          adapterId: 'codex',
          adapterVersion: '0.180.0',
          runtimeFamily: 'codex',
          imageDigest: input.imageDigest,
          storageRef,
          attachmentGeneration: activatedVol.attachmentGeneration,
          workSlotRef: memberWorkSlotRef,
          harnessInstanceId: `hinst_${randomUUID()}`,
          harnessHandleId: `hhandle_${randomUUID()}`,
          participantId: `sp_${randomUUID()}`,
          ...(input.threadIds.length > 1
            ? {
                sharing: {
                  expectedMembershipRevision: threadIndex + 1,
                  expectedCompatibilityKey: sandboxCompatibilityKey,
                  sharingGroup: `sharing-v1:session:${env.sessionId}`,
                  exposureDigest: `sha256:${'e'.repeat(64)}`,
                  exposureVersion: '2' as const,
                  launchSpecDigest: `sha256:${'d'.repeat(64)}`,
                },
              }
            : {}),
        });
        turnIdsByThread.set(threadId, turnId);
      }
      return { storageRef, revision: volRev, sandboxBindingRef, turnIdsByThread };
    };

    const prepareCandidate = async (input: {
      readonly expectedRevision: string;
      readonly targetGeneration: string;
      readonly refTag: string;
      readonly resolvedDigest: string;
      readonly threadId: string;
      readonly prompt: string;
    }) => {
      activeResolvedDigest = input.resolvedDigest;
      const replaceNow = {
        workspaceId: fixture.workspaceId,
        threadId: input.threadId,
        prompt: input.prompt,
      };
      const accepted = (await prepOp(
        {
          administrationThreadId: adminThreadId,
          configuration: await selectedAgentSet(
            fixture.dataRoot,
            input.expectedRevision,
            input.targetGeneration
          ),
          declaration: {
            kind: 'reference',
            pullPolicy: 'if-not-present',
            ref: input.refTag,
          },
          replaceNow,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        },
        actCtx
      )) as { workspaceId: string; turnId: string };
      let resolvedPrep: Awaited<ReturnType<typeof readWorkerEnvironmentPreparationOffMain>> = null;
      for (let i = 0; i < 50; i += 1) {
        resolvedPrep = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
          workspaceId: accepted.workspaceId,
          caller,
          threadId: adminThreadId,
          turnId: accepted.turnId,
        });
        if (resolvedPrep && resolvedPrep.state !== 'pending') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      if (!resolvedPrep || resolvedPrep.state !== 'resolved') {
        throw new Error('Expected resolved preparation candidate.');
      }
      const { resolvedBody, resolvedCandidate, authoredCandidate } = resolvedPrep.pair;
      const resolved = JSON.parse(resolvedBody);
      await recordSettledImageViaHostOwner({
        dataRoot: fixture.dataRoot,
        receiptStoreId: createHash('sha256').update(`store:${input.refTag}`).digest('hex'),
        objectId: createHash('sha256').update(input.refTag).digest('hex'),
        imageReference: input.refTag,
        imageDigest: input.resolvedDigest,
        authoredArtifactId: authoredCandidate.artifactId,
        authoredContentDigest: authoredCandidate.contentDigest,
        inputDigest: commandInputHash(
          materializeRuntimeImage({
            kind: 'reference',
            pullPolicy: 'if-not-present',
            ref: input.refTag,
          })
        ),
      });
      return {
        turnId: accepted.turnId,
        resolved,
        resolvedCandidate,
        activateInput: (requestId = randomUUID()) => ({
          affectedStorage: resolved.affectedStorage,
          configuration: resolved.configuration,
          confirmation: workerEnvironmentActivationConfirmation({
            affectedStorage: resolved.affectedStorage,
            configuration: resolved.configuration,
            image: resolved.image,
            replaceNow: resolved.replaceNow,
            resolvedCandidate,
            target: resolved.target,
          }),
          replaceNow: resolved.replaceNow,
          requestId,
          resolvedCandidate,
          target: resolved.target,
        }),
      };
    };

    try {
      // --- 1. Stale Agent revision with the SAME image refuses at publication; running Turn stays untouched ---
      const resident1 = await seedAttachedResident({
        threadIds: [workThreadId],
        imageDigest: imageOld,
      });
      const turnU1 = resident1.turnIdsByThread.get(workThreadId)!;
      const cand1 = await prepareCandidate({
        expectedRevision: seededAgent.revisionId,
        targetGeneration: seededAgent.targetGeneration,
        refTag: 'openkit/codex:v2',
        resolvedDigest: imageV2,
        threadId: workThreadId,
        prompt: 'Must refuse stale revision with same image',
      });
      // Another writer publishes a new revision keeping the exact same runtime image.
      const sameImageDoc: AgentConfigV2 = {
        ...initialAgentV2,
        displayName: 'Codex Host Renamed Same Image',
      };
      const revSameImage = await publishSelectedAgentConfigurationOffMain(
        { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
        {
          actor,
          actorRef,
          caller,
          requestId: randomUUID(),
          agentId: 'agent_codex_host',
          expectedReadSet: await selectedAgentSet(
            fixture.dataRoot,
            seededAgent.revisionId,
            seededAgent.targetGeneration
          ),
          text: agentKindDescriptor.formatExportText(sameImageDoc),
          reason: 'Competing edit preserving the exact same image',
        }
      );
      expect(revSameImage.revisionId).not.toBe(seededAgent.revisionId);

      await expect(actOp(cand1.activateInput(), actCtx)).rejects.toMatchObject({
        code: 'revision_conflict',
      });
      expect(interruptedTurns).toEqual([]);
      expect((await getTurn(history, turnU1))?.status).toBe('running');
      expect(await listThreadTurns(history, workThreadId)).toHaveLength(1);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(revSameImage.revisionId);

      // --- 2. Edit AFTER publication commits and BEFORE interrupt: published stays, replacement not done ("unchanged") ---
      const cand2 = await prepareCandidate({
        expectedRevision: revSameImage.revisionId,
        targetGeneration: seededAgent.targetGeneration,
        refTag: 'openkit/codex:v2-post-edit',
        resolvedDigest: imageV2,
        threadId: workThreadId,
        prompt: 'Must not interrupt after post-publish edit',
      });

      // Execute Sequence 5-6 deterministically: `publishAgentConfig` commits `cand2`'s exact ordered Core write
      // and then a competing ordered Core write advances the Agent before Phase 1 pre-interrupt recheck runs.
      let committedCand2Rev: string | null = null;
      let competingAfterCand2Rev: string | null = null;
      const postEditActivation = createWorkerEnvironmentActivation({
        dataRoot: fixture.dataRoot,
        release: null,
        admission: admissionWithPersonal,
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: imageV2,
            layout: SAMPLE_LAYOUT,
            layoutDigest: `sha256:${'c'.repeat(64)}`,
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readSelectedAgentConfig: (agentId, signal) =>
          readSelectedAgentConfigurationOffMain(fixture.dataRoot, agentId, signal),
        publishAgentConfig: async (input) => {
          const committed = await publishSelectedAgentConfigurationOffMain(
            { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
            input
          );
          committedCand2Rev = committed.revisionId;
          const postEditDoc: AgentConfigV2 = {
            ...sameImageDoc,
            displayName: 'Edited after publication before interrupt',
            runtime: {
              ...sameImageDoc.runtime,
              image: { kind: 'reference', pullPolicy: 'never', ref: imageV2 },
            },
          };
          const competing = await publishSelectedAgentConfigurationOffMain(
            { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
            {
              actor,
              actorRef,
              caller,
              requestId: randomUUID(),
              agentId: 'agent_codex_host',
              expectedReadSet: await selectedAgentSet(
                fixture.dataRoot,
                committed.revisionId,
                seededAgent.targetGeneration
              ),
              text: agentKindDescriptor.formatExportText(postEditDoc),
              reason: 'Competing edit after publication before interrupt',
            }
          );
          competingAfterCand2Rev = competing.revisionId;
          // Even if the publisher initially believed its revision was active, Phase 1 pre-interrupt
          // recheck must detect `competingAfterCand2Rev !== committedCand2Rev` and skip replacement as "unchanged".
          return { ...committed, publishedRevisionActive: true };
        },
        preparation: {
          readResolved: async (_ctx, ref) => {
            const p = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
              workspaceId: fixture.workspaceId,
              caller,
              threadId: adminThreadId,
              turnId: cand2.turnId,
            });
            if (
              !p ||
              p.state !== 'resolved' ||
              p.pair.resolvedCandidate.artifactId !== ref.artifactId
            ) {
              throw new Error('Expected cand2 resolved pair');
            }
            return {
              authored: JSON.parse(p.pair.authoredBody),
              authoredCandidate: p.pair.authoredCandidate,
              resolved: cand2.resolved,
              resolvedCandidate: p.pair.resolvedCandidate,
              threadId: adminThreadId,
              workspaceId: fixture.workspaceId,
            };
          },
        },
        requireCurrentAdministrator: async () => {},
        replaceResidentWork: vi.fn(async () => {
          throw new Error('replaceResidentWork must NOT run after post-publication edit');
        }),
      });
      const postEditRes = await postEditActivation.activate(
        { actor, actorRef, caller },
        cand2.activateInput()
      );
      expect(postEditRes.configuration).toEqual({ revision: committedCand2Rev });
      expect(postEditRes.affected).toEqual([
        {
          storageRef: resident1.storageRef,
          expectedRevision: resident1.revision,
          disposition: 'unchanged',
        },
      ]);
      expect(interruptedTurns).toEqual([]);
      expect((await getTurn(history, turnU1))?.status).toBe('running');
      expect(await listThreadTurns(history, workThreadId)).toHaveLength(1);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(competingAfterCand2Rev);

      // --- 3. Resident Turn completes on its own before interrupt: keep its own result, zero interrupt, zero successor ---
      const cand3 = await prepareCandidate({
        expectedRevision: competingAfterCand2Rev!,
        targetGeneration: seededAgent.targetGeneration,
        refTag: 'openkit/codex:v3-self-finish',
        resolvedDigest: imageV3,
        threadId: workThreadId,
        prompt: 'Must not start successor when resident Turn finished on its own',
      });
      await endTurn(history, turnU1, {
        outcome: 'completed',
        completedAt: new Date().toISOString(),
      });
      const selfFinishedRes = (await actOp(cand3.activateInput(), actCtx)) as {
        configuration: { readonly revision: string } | null;
        affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      };
      expect(selfFinishedRes.configuration?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(selfFinishedRes.configuration?.revision).not.toBe(competingAfterCand2Rev);
      expect(selfFinishedRes.affected).toEqual([
        {
          storageRef: resident1.storageRef,
          expectedRevision: resident1.revision,
          disposition: 'unchanged',
        },
      ]);
      expect(interruptedTurns).toEqual([]);
      expect((await getTurn(history, turnU1))?.status).toBe('completed');
      expect(await listThreadTurns(history, workThreadId)).toHaveLength(1);

      // --- 4. Sibling resident Turn untouched & unproved Host fence blocks successor ("unknown", never "reattached") ---
      const revBeforeFence = selfFinishedRes.configuration!.revision;
      const workThread2 = allocateEntityId('th');
      await createThread(history, {
        id: workThread2,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Named Replacement Thread',
        preview: 'Named Replacement Thread',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'active',
      } as never);
      const resident2 = await seedAttachedResident({
        threadIds: [workThread2, siblingThreadId],
        imageDigest: imageV3,
      });
      const namedTurn = resident2.turnIdsByThread.get(workThread2)!;
      const siblingTurn = resident2.turnIdsByThread.get(siblingThreadId)!;

      const cand4 = await prepareCandidate({
        expectedRevision: revBeforeFence,
        targetGeneration: seededAgent.targetGeneration,
        refTag: 'openkit/codex:v4-unproved-fence',
        resolvedDigest: imageV4,
        threadId: workThread2,
        prompt: 'Must NOT start when Host fence is unproved',
      });
      const fenceReqId = randomUUID();
      const fenceInput = cand4.activateInput(fenceReqId);
      const unprovedFenceRes = (await actOp(fenceInput, actCtx)) as {
        configuration: { readonly revision: string } | null;
        affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      };
      // Committed publication stays in place, ONLY namedTurn was interrupted, siblingTurn stays running,
      // storage stays "unknown" (unproved fence), and ZERO successor Turn started on workThread2!
      expect(unprovedFenceRes.configuration?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(unprovedFenceRes.configuration?.revision).not.toBe(revBeforeFence);
      expect(interruptedTurns).toEqual([namedTurn]);
      expect((await getTurn(history, namedTurn))?.status).toBe('interrupted');
      expect((await getTurn(history, siblingTurn))?.status).toBe('running');
      expect(unprovedFenceRes.affected).toEqual([
        {
          storageRef: resident2.storageRef,
          expectedRevision: resident2.revision,
          disposition: 'unknown',
        },
      ]);
      expect(await listThreadTurns(history, workThread2)).toHaveLength(1);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(unprovedFenceRes.configuration?.revision);

      // Exact replay returns the first result and repeats zero interrupts or successor admissions.
      const replayedUnproved = await actOp(fenceInput, actCtx);
      expect(replayedUnproved).toEqual(unprovedFenceRes);
      expect(interruptedTurns).toEqual([namedTurn]);
      expect(await listThreadTurns(history, workThread2)).toHaveLength(1);
    } finally {
      shutdown.abort();
      await execution.stop?.();
    }
  });

  it('ends a background preparation as failed with its real reason on a lasting admission refusal, while transient refusal stays pending (dockerfile-limit-1225)', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, adminThreadId } = env;
    const expectedRevision = `sha256:${'2'.repeat(64)}`;
    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null
    );

    let mode: 'lasting' | 'transient' = 'lasting';
    let transientAdmitAttempts = 0;
    const lastingReason =
      'Dockerfile input is 300000 UTF-8 bytes, exceeding the 262144-byte limit.';
    const imageObjects = {
      waitForReady: vi.fn(async () => {}),
      ...{ withdraw: async () => {} },
      describe: vi.fn((_op: 'image.acquire' | 'image.build') => ({
        spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
      })),
      read: vi.fn(async () => null),
      admit: vi.fn(async () => {
        if (mode === 'lasting') {
          throw new NanoHostObjectExchangeError(400, 'nanohost_build_input_invalid', lastingReason);
        }
        transientAdmitAttempts += 1;
        throw new NanoHostEffectNotEnqueuedError('image.acquire', 'obj-transient', 'Host offline');
      }),
      result: vi.fn(async () => ({ digest: IMAGE_DIGEST })),
    };

    const shutdown = new AbortController();
    const preparation = createWorkerEnvironmentPreparation({
      dataRoot: fixture.dataRoot,
      imageObjects,
      shutdown: shutdown.signal,
      requireCurrentAdministrator: async () => {},
      resumeActor: async (_ws, _uid, originalAuth) =>
        originalAuth.kind === 'session' && originalAuth.id === env.sessionId
          ? { actor, caller }
          : null,
      resolvePersonalWorkspaceId: async () => fixture.workspaceId,
      deriveAffectedStorage: async () => [],
      readSelectedAgentConfig,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });

    const lastingAccepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: makeSelectedAgentSnapshot(expectedRevision).readSet,
        declaration: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'openkit/codex:latest',
        },
        replaceNow: null,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      }
    );

    let lastingObserved: Awaited<ReturnType<typeof preparation.observe>>;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      lastingObserved = await preparation.observe(
        { actor, caller },
        {
          workspaceId: lastingAccepted.workspaceId,
          threadId: adminThreadId,
          turnId: lastingAccepted.turnId,
        }
      );
      if (lastingObserved && lastingObserved.preparation.state !== 'pending') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(lastingObserved?.preparation).toEqual({ state: 'failed' });
    expect(lastingObserved?.turn.status).toBe('failed');
    expect(lastingObserved?.turn.error).toEqual({
      code: 'effect_failed',
      message: lastingReason,
    });

    // Control: a transient NanoHostEffectNotEnqueuedError still stays pending for retry.
    mode = 'transient';
    const transientAccepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: makeSelectedAgentSnapshot(expectedRevision).readSet,
        declaration: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'openkit/codex:latest',
        },
        replaceNow: null,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      }
    );
    await vi.waitFor(() => expect(transientAdmitAttempts).toBeGreaterThan(0));
    const transientObserved = await preparation.observe(
      { actor, caller },
      {
        workspaceId: transientAccepted.workspaceId,
        threadId: adminThreadId,
        turnId: transientAccepted.turnId,
      }
    );
    expect(transientObserved?.preparation).toEqual({ state: 'pending' });
    expect(transientObserved?.turn.status).toBe('running');
    shutdown.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('reads a retained >262,144-byte authored candidate on resume and fails it with size and limit (DA-1, DA-2, dockerfile-limit-1225)', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, adminThreadId } = env;
    const expectedRevision = `sha256:${'3'.repeat(64)}`;
    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null
    );

    const prefix = 'FROM node:24\n# ';
    const oversized = prefix + 'a'.repeat(300_000 - Buffer.byteLength(prefix, 'utf8'));
    const oversizedDigest = `sha256:${createHash('sha256').update(oversized, 'utf8').digest('hex')}`;
    const retainedAuthored = WorkerEnvironmentAuthoredCandidateArtifactSchema.parse({
      affectedStorage: [],
      configuration: makeSelectedAgentSnapshot(expectedRevision).readSet,
      declaration: {
        arguments: {},
        contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        contextRef: 'build-context://empty/v1',
        egress: [{ host: 'registry.npmjs.org', port: 443 }],
        input: { content: oversized, digest: oversizedDigest, kind: 'dockerfile' },
        kind: 'build',
        layerLimit: 16,
        outputLimitBytes: 1_073_741_824,
        timeLimitSeconds: 600,
      },
      kind: 'worker-environment-authored-candidate',
      replaceNow: null,
      schemaVersion: 1,
      target: { agentId: 'agent_codex_host', kind: 'agent' },
    });

    // Persist an already-accepted candidate from before the 262,144-byte public input cap.
    const requestId = randomUUID();
    const retainedSemanticInput = {
      administrationThreadId: adminThreadId,
      configuration: retainedAuthored.configuration,
      declaration: retainedAuthored.declaration,
      mode: 'prepare',
      replaceNow: null,
      requestId,
      target: retainedAuthored.target,
    };
    const accepted = await acceptWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      requestId,
      authoredBody: retainedAuthored,
      credentialRef: { kind: 'session', id: env.sessionId },
      semanticInput: retainedSemanticInput,
    });

    const shutdown = new AbortController();
    const preparation = createWorkerEnvironmentPreparation({
      dataRoot: fixture.dataRoot,
      shutdown: shutdown.signal,
      imageObjects: {
        waitForReady: vi.fn(async () => {}),
        ...{ withdraw: async () => {} },
        describe: vi.fn((_op: 'image.acquire' | 'image.build', image) => {
          if (image.kind !== 'build') throw new Error('expected build');
          const body = Buffer.from(image.input.content, 'utf8');
          return {
            dockerfileBody: body,
            spec: {
              operation: 'build' as const,
              contextRef: image.contextRef,
              contextDigest: image.contextDigest,
              dockerfileDigest: image.input.digest,
              dockerfileByteLength: body.byteLength,
              arguments: image.arguments,
              argumentsDigest: image.argumentsDigest,
              egress: image.egress,
              layerLimit: image.layerLimit,
              outputLimitBytes: image.outputLimitBytes,
              timeLimitSeconds: image.timeLimitSeconds,
            },
          };
        }),
        read: vi.fn(async () => null),
        admit: vi.fn(async (binding) => {
          const byteLength = binding.dockerfileBody?.byteLength ?? 0;
          if (byteLength > 262_144) {
            throw new NanoHostObjectExchangeError(
              400,
              'nanohost_build_input_invalid',
              `Dockerfile input is ${byteLength} UTF-8 bytes, exceeding the 262144-byte limit.`
            );
          }
        }),
        result: vi.fn(async () => ({ digest: IMAGE_DIGEST })),
      },
      requireCurrentAdministrator: async () => {},
      resumeActor: async (_ws, _uid, originalAuth) =>
        originalAuth.kind === 'session' && originalAuth.id === env.sessionId
          ? { actor, caller }
          : null,
      resolvePersonalWorkspaceId: async () => fixture.workspaceId,
      deriveAffectedStorage: async () => [],
      readSelectedAgentConfig,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });

    await preparation.resumePendingInWorkspaces([fixture.workspaceId]);

    // Poll storage directly so preparation.observe() cannot mask a skipped boot resume.
    await vi.waitFor(async () => {
      const stored = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
        workspaceId: accepted.workspaceId,
        caller,
        threadId: adminThreadId,
        turnId: accepted.turnId,
      });
      expect(stored?.state).toBe('failed');
    });
    const observed = await preparation.observe(
      { actor, caller },
      {
        workspaceId: accepted.workspaceId,
        threadId: adminThreadId,
        turnId: accepted.turnId,
      }
    );
    expect(observed?.preparation).toEqual({ state: 'failed' });
    expect(observed?.turn.status).toBe('failed');
    expect(observed?.turn.error?.message).toContain('300000');
    expect(observed?.turn.error?.message).toContain('262144');
    shutdown.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  describe('when a step of it fails', () => {
    const steps = [
      'looks for an earlier request',
      'checks the person who asked while it asks for the image',
      'asks for the image',
      'reads what it asked for',
      'waits for the image',
      'reads the image that the Host has',
      'checks the person who asked before it inspects the image',
      'asks the Host for the image that it keeps',
      'reads until the end of the time whether the Host has the image',
    ] as const;
    type Step = (typeof steps)[number] | 'checks the person who asked at the start';

    /** The Host has the image at once. A step can fail or change the original sign-in. */
    async function preparing(
      before: (step: Step, dataRoot: string) => unknown,
      /** The Host was asked to check the image so long ago, and gives no answer. */
      silentForMs?: number
    ) {
      const env = await setupAdminFixture();
      const { fixture, actor, caller, adminThreadId } = env;
      const expectedRevision = `sha256:${'4'.repeat(64)}`;
      let asked: Awaited<
        ReturnType<CreateWorkerEnvironmentPreparationInput['imageObjects']['read']>
      > = null;
      const tell = (step: Step) => before(step, fixture.dataRoot);
      // The Host was asked to check the image as soon as it had it.
      const since = new Date(Date.now() - (silentForMs ?? 0)).toISOString();
      let waited = false;
      let checks: Step | null = 'checks the person who asked at the start';
      let signedOut = false;
      let nextSessionId: string | undefined;
      const signedIn = (current: Actor, step: Step | null) => {
        if (current.kind !== 'session') return false;
        if (current.sessionId === nextSessionId) {
          if (step) tell(step);
          return true;
        }
        if (current.sessionId !== env.sessionId || signedOut) return false;
        if (step && tell(step) === 'signed out') signedOut = true;
        return !signedOut;
      };
      const admissions = vi.fn();
      /** For each check of the image, whether its time was already over when it began. */
      const deadlines: boolean[] = [];
      const shutdown = new AbortController();
      const preparation = createWorkerEnvironmentPreparation({
        dataRoot: fixture.dataRoot,
        imageObjects: {
          waitForReady: async () => {},
          ...{ withdraw: async () => {} },
          describe: () => ({
            spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
          }),
          read: async (objectId) => {
            checks = null;
            tell(
              !asked
                ? 'looks for an earlier request'
                : waited
                  ? 'reads the image that the Host has'
                  : 'reads what it asked for'
            );
            if (!asked || objectId === asked.objectId) return asked;
            if (silentForMs === undefined) return null;
            return { ...asked, objectId, createdAt: since, settledAt: null, lastStatus: null };
          },
          admit: async (binding) => {
            checks = 'checks the person who asked while it asks for the image';
            const allowed = await binding.authorize();
            checks = null;
            if (!allowed) throw new Error('Worker image authorization changed.');
            tell('asks for the image');
            admissions();
            asked = {
              objectId: binding.objectId,
              targetId: 'nh_target_1',
              kind: 'image',
              spec: binding.spec,
              settlementMeta: binding.settlementMeta,
              settledAt: since,
              lastStatus: {
                id: binding.objectId,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: IMAGE_DIGEST },
              },
            };
          },
          result: async () => {
            tell('waits for the image');
            waited = true;
            return { digest: IMAGE_DIGEST };
          },
        },
        shutdown: shutdown.signal,
        requireCurrentAdministrator: async (current) => {
          // Acceptance precedes the first check of the original sign-in by the background work.
          const step = checks === 'checks the person who asked at the start' ? null : checks;
          if (!signedIn(current, step)) throw new DeploymentAdminRequiredError();
        },
        resumeActor: async (_workspace, _user, auth) => {
          if (auth.kind !== 'session' || auth.id !== env.sessionId) return null;
          return signedIn(actor, checks) ? { actor, caller } : null;
        },
        resolvePersonalWorkspaceId: async () => fixture.workspaceId,
        deriveAffectedStorage: async () => [],
        readSelectedAgentConfig: async (agentId) =>
          agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null,
        runtimeEffects: {
          prepareImage: vi.fn(),
          inspectImage: async ({ authorize, answerDeadline }) => {
            checks = 'checks the person who asked before it inspects the image';
            const allowed = await Promise.resolve(authorize()).finally(() => {
              checks = null;
            });
            if (!allowed) throw new Error('Worker environment operation is not authorized.');
            tell('asks the Host for the image that it keeps');
            tell('reads until the end of the time whether the Host has the image');
            if (silentForMs !== undefined) {
              const late = answerDeadline ?? new AbortController().signal;
              deadlines.push(late.aborted);
              await new Promise((resolve) => late.addEventListener('abort', resolve));
              throw new Error('The Host is late.', { cause: late.reason });
            }
            return {
              imageDigest: IMAGE_DIGEST,
              layout: SAMPLE_LAYOUT,
              layoutDigest: `sha256:${'c'.repeat(64)}`,
              environmentDefaults: {
                defaultsDigest: DEFAULTS_DIGEST,
                values: { NODE_ENV: 'test' },
              },
            };
          },
          recoverImageEffect: vi.fn(),
          inspectStorage: vi.fn(),
          purgeStorage: vi.fn(),
        },
      });
      const { workspaceId, turnId } = await preparation.accept(
        { actor, caller },
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: makeSelectedAgentSnapshot(expectedRevision).readSet,
          declaration: {
            kind: 'reference',
            pullPolicy: 'if-not-present',
            ref: 'openkit/codex:latest',
          },
          replaceNow: null,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      );
      const read = async () =>
        (await preparation.observe(
          { actor, caller },
          { workspaceId, threadId: adminThreadId, turnId }
        ))!;
      return {
        ...{ admissions, deadlines, read },
        /** Both recovery requests use one new sign-in. The original session stays signed out. */
        signInAgain: () => {
          const next = seedFixtureSession(fixture.dataRoot, actor.userId, 'administrator');
          nextSessionId = next.actor.sessionId;
          const context = { actor: next.actor, caller };
          return (requestId: string, recoverFrom: WorkerEnvironmentCandidateRef) =>
            preparation.recover(context, {
              mode: 'recover',
              administrationThreadId: adminThreadId,
              recoverFrom,
              requestId,
            });
        },
        ended: () =>
          vi.waitFor(
            async () => {
              const { preparation: result } = await read();
              expect(result.state).not.toBe('pending');
              return result;
            },
            { timeout: 5_000 }
          ),
        close: async () => {
          shutdown.abort();
          await new Promise((resolve) => setTimeout(resolve, 50));
        },
      };
    }

    /** What a step gets when storage gave no answer in its time. */
    function noTime(step: Step): Error {
      const busy = new ControlStoreWorkerError('busy', 'not-committed');
      if (step.startsWith('checks the person')) return busy;
      if (step === 'asks for the image')
        return new NanoHostObjectExchangeError(
          409,
          'nanohost_object_write_cancelled',
          'NanoHost desired-object write timed out before commit because storage remained busy.'
        );
      const unavailable = new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Core durable desired-object storage is unavailable.',
        {
          // Nobody knows whether this write is stored. The next one has the same identity.
          cause:
            step === 'asks the Host for the image that it keeps'
              ? new ControlStoreWorkerError('unavailable', 'unknown')
              : busy,
        }
      );
      return step === 'reads until the end of the time whether the Host has the image'
        ? new Error('The Host did not make the Worker image ready in time.', { cause: unavailable })
        : unavailable;
    }

    it.each(steps)(
      'stays open while storage has no time when it %s, and then resolves',
      async (slow) => {
        // A-FLT-39, A-FLT-57. Slow storage says nothing about the image or about the person who asked.
        let isSlow = true;
        let failures = 0;
        const { admissions, read, ended, close } = await preparing((step) => {
          if (!isSlow || step !== slow) return;
          failures += 1;
          throw noTime(step);
        });
        await vi.waitFor(() => expect(failures).toBeGreaterThan(0), { timeout: 5_000 });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const { preparation, turn } = await read();
        expect(preparation).toEqual({ state: 'pending' });
        expect(turn.status).toBe('running');

        isSlow = false;
        expect((await ended()).state).toBe('resolved');
        // The Host fetches the image once.
        expect(admissions).toHaveBeenCalledTimes(1);
        await close();
      }
    );

    it.each([
      ['at the start', 'asks for the image'],
      ['while it asks for the image', 'asks for the image'],
      ['before it inspects the image', 'asks the Host for the image that it keeps'],
    ] as const)(
      'requires recovery when the person who asked signs out %s',
      async (moment, never) => {
        // A-PRT-116. What Core reads of the image after sign-out cannot restore the session.
        for (const storageHasTime of [true, false]) {
          const seen: Step[] = [];
          let signedOut = false;
          const { ended, close } = await preparing((step) => {
            seen.push(step);
            if (step === `checks the person who asked ${moment}`) {
              signedOut = true;
              return 'signed out';
            }
            if (signedOut && !storageHasTime) throw noTime(step);
          });
          expect((await ended()).state).toBe('recovery-required');
          expect(seen).not.toContain(never);
          await close();
        }
      }
    );

    it.each([
      'checks the person who asked before it inspects the image',
      'asks the Host for the image that it keeps',
    ] as const)(
      'after a new sign-in gives the result on retry when storage had no time as it %s',
      async (slow) => {
        // A-PRT-115
        let is: 'preparing' | 'slow' | 'well' = 'preparing';
        const { admissions, ended, signInAgain, close } = await preparing((step) => {
          if (is === 'slow' && step === slow) throw noTime(step);
          if (is === 'preparing' && step.endsWith('before it inspects the image'))
            return 'signed out';
        });
        const lost = await ended();
        if (lost.state !== 'recovery-required') throw new Error(`Unexpected ${lost.state}.`);

        const recover = signInAgain();
        is = 'slow';
        const requestId = randomUUID();
        let error: unknown = await recover(requestId, lost.authoredCandidate).catch((e) => e);
        const causes: unknown[] = [];
        for (; error instanceof Error; error = error.cause) causes.push(error);
        expect(causes.some((cause) => cause instanceof ControlStoreWorkerError)).toBe(true);

        is = 'well';
        await expect(recover(requestId, lost.authoredCandidate)).resolves.toMatchObject({
          requestId,
        });
        expect(admissions).toHaveBeenCalledTimes(1);
        await close();
      }
    );

    it('ends as interrupted when the time that its first check of the image began is over', async () => {
      // A-FLT-57. A later attempt has only what is left of the 300 seconds.
      const { deadlines, ended, read, close } = await preparing(() => {}, 299_000);
      expect((await ended()).state).toBe('recovery-required');
      expect((await read()).turn.error).toMatchObject(imagePreparationInterrupted);
      expect(deadlines).toEqual([false]);
      await close();
    });

    it('keeps its stored result when only the answer of storage is lost', async () => {
      // A-PRT-115
      let lost = 0;
      const { admissions, ended, close } = await preparing((step, dataRoot) => {
        if (step !== 'asks the Host for the image that it keeps') return;
        const client = getCoreStorageClient(dataRoot);
        const write = client.write.bind(client);
        vi.spyOn(client, 'write').mockImplementationOnce(async (...input) => {
          await write(...input);
          lost += 1;
          throw new ControlStoreWorkerError('unavailable', 'unknown');
        });
      });
      expect((await ended()).state).toBe('resolved');
      expect(lost).toBe(1);
      expect(admissions).toHaveBeenCalledTimes(1);
      await close();
    });
  });

  it('refuses stale equal-content A->B->A revisions, wrong Agent and fileId candidates and persists committed activation across restart', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId } = env;
    const actorRef = { kind: 'user' as const, id: env.adminUserId };
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent' as const,
      instanceId: 'agent_codex_host',
    };
    const docA = sampleAgentV2('openkit/codex:v1');
    const docB = sampleAgentV2('openkit/codex:v2');
    const seeded = seedCoreAgentInSqlite(fixture, docA);
    const revA1 = seeded.revisionId;

    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    runtimeConfig.publishCommittedConfigRevision(agentKey, docA, false, {
      revisionId: revA1,
      documentDigest: seeded.documentDigest,
    });

    const readSelectedAgentConfig = (agentId: string, signal?: AbortSignal) =>
      readSelectedAgentConfigurationOffMain(fixture.dataRoot, agentId, signal);
    const publishAgentConfig = (
      input: Parameters<typeof publishSelectedAgentConfigurationOffMain>[1]
    ) =>
      publishSelectedAgentConfigurationOffMain(
        { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
        input
      );

    const storedDesires = new Map<string, Record<string, unknown>>();
    const shutdown = new AbortController();
    const preparation = createWorkerEnvironmentPreparation({
      dataRoot: fixture.dataRoot,
      shutdown: shutdown.signal,
      imageObjects: {
        waitForReady: async () => {},
        ...{ withdraw: async () => {} },
        describe: () => ({
          spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:v3' },
        }),
        read: async (objectId) => (storedDesires.get(objectId) as never) ?? null,
        admit: async (binding) => {
          storedDesires.set(binding.objectId, {
            targetId: 'nh_1',
            objectId: binding.objectId,
            kind: 'image',
            spec: binding.spec,
            settlementMeta: binding.settlementMeta,
            settledAt: new Date().toISOString(),
            lastStatus: {
              id: binding.objectId,
              kind: 'image',
              phase: 'succeeded',
              attempt: 1,
              result: { digest: IMAGE_DIGEST },
            },
          });
        },
        result: async () => ({ digest: IMAGE_DIGEST }),
      },
      requireCurrentAdministrator: async () => {},
      resumeActor: async (_ws, _uid, originalAuth) =>
        originalAuth.kind === 'session' && originalAuth.id === env.sessionId
          ? { actor, caller }
          : null,
      resolvePersonalWorkspaceId: async () => fixture.workspaceId,
      deriveAffectedStorage: async () => [],
      readSelectedAgentConfig,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(
          async (): Promise<PreparedWorkerEnvironmentImage> => ({
            imageDigest: IMAGE_DIGEST,
            layout: SAMPLE_LAYOUT,
            layoutDigest: `sha256:${'c'.repeat(64)}`,
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          })
        ),
        recoverImageEffect: vi.fn(),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });
    const activation = createWorkerEnvironmentActivation({
      dataRoot: fixture.dataRoot,
      release: null,
      admission,
      runtimeEffects: {
        inspectImage: vi.fn(
          async (): Promise<PreparedWorkerEnvironmentImage> => ({
            imageDigest: IMAGE_DIGEST,
            layout: SAMPLE_LAYOUT,
            layoutDigest: `sha256:${'c'.repeat(64)}`,
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          })
        ),
      },
      readSelectedAgentConfig,
      publishAgentConfig,
      preparation,
      requireCurrentAdministrator: async () => {},
    });

    const originalSet = await selectedAgentSet(fixture.dataRoot, revA1, seeded.targetGeneration);
    // Wrong Agent and retired fileId inputs refuse without effect.
    await expect(
      preparation.accept(
        { actor, caller },
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: originalSet,
          declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
          replaceNow: null,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_other_host' },
        }
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(
      preparation.accept(
        { actor, caller },
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: {
            ...originalSet,
            fileId: 'agents/codex.agent.jsonc',
          } as typeof originalSet,
          declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
          replaceNow: null,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toThrow();

    // Prepare candidate bound to (revA1, gen1), then edit A -> B -> equal-content A (revA2, gen1).
    const stalePrepAccepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: originalSet,
        declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
        replaceNow: null,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      }
    );
    let staleView: Awaited<ReturnType<typeof preparation.observe>>;
    for (let i = 0; i < 40; i += 1) {
      staleView = await preparation.observe(
        { actor, caller },
        { ...stalePrepAccepted, threadId: adminThreadId }
      );
      if (staleView?.preparation.state === 'resolved') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(staleView?.preparation.state).toBe('resolved');
    if (staleView?.preparation.state !== 'resolved') throw new Error('expected resolved');
    const staleResult = staleView.preparation.result;

    // Publish B and then equal-content A through ordered applyTextCore.
    const client = getCoreStorageClient(fixture.dataRoot);
    const gen1 = originalSet.targetGeneration;
    const applyB = await client.write(
      coreTarget(fixture.dataRoot),
      configStorageOperations.ops.applyTextCore,
      {
        actor: toStoragePolicyActor(actor),
        actorRef,
        caller,
        serverMode: true,
        requestId: randomUUID(),
        key: agentKey,
        expectedReadSet: originalSet,
        text: agentKindDescriptor.formatExportText(docB),
        remove: false,
        reason: 'Switch to B',
        rollbackSourceRevisionId: null,
        approvedCandidateId: null,
      }
    );
    const revB = applyB.value.revision.revisionId;
    const applyA2 = await client.write(
      coreTarget(fixture.dataRoot),
      configStorageOperations.ops.applyTextCore,
      {
        actor: toStoragePolicyActor(actor),
        actorRef,
        caller,
        serverMode: true,
        requestId: randomUUID(),
        key: agentKey,
        expectedReadSet: await selectedAgentSet(fixture.dataRoot, revB, gen1),
        text: agentKindDescriptor.formatExportText(docA),
        remove: false,
        reason: 'Return to equal-content A',
        rollbackSourceRevisionId: null,
        approvedCandidateId: null,
      }
    );
    const revA2 = applyA2.value.revision.revisionId;
    expect(applyA2.value.revision.documentDigest).toBe(seeded.documentDigest);
    expect(revA2).not.toBe(revA1);

    // Stale A1 candidate MUST fail activation even though revA2 has identical documentDigest to revA1.
    await expect(
      activation.activate(
        { actor, actorRef, caller },
        {
          affectedStorage: [],
          configuration: originalSet,
          confirmation: staleResult.activationConfirmation,
          replaceNow: null,
          requestId: randomUUID(),
          resolvedCandidate: staleResult.resolvedCandidate,
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    expect((await readSelectedAgentConfig('agent_codex_host'))?.readSet.expectedRevision).toBe(
      revA2
    );

    // Prepare candidate bound to (revA2, gen1), then advance installation generation to gen2 while keeping revA2 unchanged.
    const beforeDrift = await selectedAgentSet(fixture.dataRoot, revA2, gen1);
    const genDriftPrep = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: beforeDrift,
        declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
        replaceNow: null,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      }
    );
    let genDriftView: Awaited<ReturnType<typeof preparation.observe>>;
    for (let i = 0; i < 40; i += 1) {
      genDriftView = await preparation.observe(
        { actor, caller },
        { ...genDriftPrep, threadId: adminThreadId }
      );
      if (genDriftView?.preparation.state === 'resolved') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(genDriftView?.preparation.state).toBe('resolved');
    if (genDriftView?.preparation.state !== 'resolved')
      throw new Error('expected genDrift resolved');
    const genDriftResult = genDriftView.preparation.result;

    let gen2!: string;
    controlStoreFor(fixture.core).write((tx) => {
      const bumpAuditId = allocateEntityId('aud');
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          auditEventId: bumpAuditId,
          action: 'core.initialize',
          actor: null,
          summary: 'Advance installation generation across unchanged Agent revision.',
          now: new Date(),
          outcome: 'succeeded',
        })
      );
      writeInstallationAuditIdInTx(tx, {
        auditEventId: bumpAuditId,
        now: new Date().toISOString(),
        allowReplace: true,
      });
      gen2 = readRevisionGenerationContextInTx(tx, []).generationDigest;
    });
    expect(gen2).not.toBe(gen1);

    // Same selected Agent revision revA2 across a changed installation generation MUST refuse both prepare and activate.
    await expect(
      preparation.accept(
        { actor, caller },
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: beforeDrift,
          declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
          replaceNow: null,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(
      activation.activate(
        { actor, actorRef, caller },
        {
          affectedStorage: [],
          configuration: beforeDrift,
          confirmation: genDriftResult.activationConfirmation,
          replaceNow: null,
          requestId: randomUUID(),
          resolvedCandidate: genDriftResult.resolvedCandidate,
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    expect((await readSelectedAgentConfig('agent_codex_host'))?.readSet.expectedRevision).toBe(
      revA2
    );

    const fileCandidate = {
      affectedStorage: [],
      configuration: { expectedRevision: revA2, fileId: 'agents/codex.agent.jsonc' },
      declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
      kind: 'worker-environment-authored-candidate',
      replaceNow: null,
      schemaVersion: 1,
      target: staleResult.target,
    };
    await expect(
      acceptWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        caller,
        threadId: adminThreadId,
        requestId: randomUUID(),
        authoredBody: fileCandidate as unknown as WorkerEnvironmentAuthoredCandidateArtifact,
        credentialRef: { kind: 'session', id: env.sessionId },
        semanticInput: { configuration: fileCandidate.configuration },
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      completeWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        userId: env.adminUserId,
        threadId: adminThreadId,
        turnId: allocateEntityId('tu'),
        requestId: randomUUID(),
        authoredCandidate: {
          artifactId: allocateEntityId('ar'),
          artifactVersion: 1,
          contentDigest: `sha256:${'a'.repeat(64)}`,
        },
        resolvedBody: {
          affectedStorage: [],
          authoredCandidate: {
            artifactId: allocateEntityId('ar'),
            artifactVersion: 1,
            contentDigest: `sha256:${'a'.repeat(64)}`,
          },
          configuration: fileCandidate.configuration,
          image: staleResult.image,
          kind: 'worker-environment-resolved-candidate',
          replaceNow: null,
          schemaVersion: 1,
          target: fileCandidate.target,
        } as never,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    // Fresh candidate bound to current (revA2, gen2) activates cleanly through ordered applyTextCore and survives real restart.
    const afterDrift = await selectedAgentSet(fixture.dataRoot, revA2, gen2);
    const freshPrepAccepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: afterDrift,
        declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
        replaceNow: null,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      }
    );
    let freshView: Awaited<ReturnType<typeof preparation.observe>>;
    for (let i = 0; i < 40; i += 1) {
      freshView = await preparation.observe(
        { actor, caller },
        { ...freshPrepAccepted, threadId: adminThreadId }
      );
      if (freshView?.preparation.state === 'resolved') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(freshView?.preparation.state).toBe('resolved');
    if (freshView?.preparation.state !== 'resolved') throw new Error('expected fresh resolved');
    const freshResult = freshView.preparation.result;

    await recordSettledImageViaHostOwner({
      dataRoot: fixture.dataRoot,
      objectId: 'e'.repeat(64),
      imageReference: 'openkit/codex:v3',
      authoredArtifactId: freshResult.authoredCandidate.artifactId,
      authoredContentDigest: freshResult.authoredCandidate.contentDigest,
      inputDigest: commandInputHash(
        materializeRuntimeImage({
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'openkit/codex:v3',
        })
      ),
    });

    const activated = await activation.activate(
      { actor, actorRef, caller },
      {
        affectedStorage: [],
        configuration: afterDrift,
        confirmation: freshResult.activationConfirmation,
        replaceNow: null,
        requestId: randomUUID(),
        resolvedCandidate: freshResult.resolvedCandidate,
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      }
    );
    expect(activated.configuration).toEqual({
      revision: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    expect(activated.configuration?.revision).not.toBe(revA2);
    expect(
      runtimeConfig.current().agentManifests.find((a) => a.id === 'agent_codex_host')?.runtime.image
    ).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    });

    // Verify real linked permission_decisions + audit_events rows committed in Core SQLite.
    const committedRow = fixture.core
      .prepare(
        `SELECT revision_id, predecessor_id, decision_id, audit_event_id, document_digest
         FROM config_revisions
         WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'agent'
           AND instance_id = 'agent_codex_host' AND revision_id = ?`
      )
      .get(activated.configuration!.revision) as
      | {
          readonly revision_id: string;
          readonly predecessor_id: string | null;
          readonly decision_id: string | null;
          readonly audit_event_id: string | null;
          readonly document_digest: string;
        }
      | undefined;
    expect(committedRow?.predecessor_id).toBe(revA2);
    expect(committedRow?.decision_id).toBeTruthy();
    expect(committedRow?.audit_event_id).toBeTruthy();

    const decisionRow = fixture.core
      .prepare(
        `SELECT decision_id, audit_event_id, owner_scope, result, resource_summary_json, context_summary_json
         FROM permission_decisions WHERE decision_id = ?`
      )
      .get(committedRow!.decision_id!) as {
      readonly decision_id: string;
      readonly audit_event_id: string | null;
      readonly owner_scope: string;
      readonly result: string;
      readonly resource_summary_json: string;
      readonly context_summary_json: string;
    };
    expect(decisionRow.audit_event_id).toBe(committedRow!.audit_event_id);
    expect(decisionRow.owner_scope).toBe('server');
    expect(decisionRow.result).toBe('allow');
    expect(JSON.parse(decisionRow.resource_summary_json)).toMatchObject({
      expectedRevisionId: revA2,
      documentDigest: committedRow!.document_digest,
      key: agentKey,
    });
    expect(JSON.parse(decisionRow.context_summary_json)).toMatchObject({
      targetGeneration: gen2,
    });

    const auditRow = fixture.core
      .prepare(
        `SELECT audit_event_id, permission_decision_id, action, outcome, resource
         FROM audit_events WHERE audit_event_id = ?`
      )
      .get(committedRow!.audit_event_id!) as {
      readonly audit_event_id: string;
      readonly permission_decision_id: string | null;
      readonly action: string;
      readonly outcome: string;
      readonly resource: string;
    };
    expect(auditRow.permission_decision_id).toBe(committedRow!.decision_id);
    expect(auditRow.action).toBe('config.apply');
    expect(auditRow.outcome).toBe('succeeded');
    expect(auditRow.resource).toBe('server:server:agent:agent_codex_host');

    // Real restart: close direct test handles + shut down Core Storage Worker, open a fresh RuntimeConfigManager, hydrate from S2 SQLite, and re-read off-Main.
    // Missing fixture/owner seam (TA-7 FINDING): createStorageFixture in storage/test-support/storage-fixture.ts:81
    // seeds control_workspaces.record_json as '{"kind":"general"}', which fails StoredWorkspaceV1Schema so
    // workspaceUpdate cannot repair it before hydrateRuntimeConfigFromS2Storage.
    const wsNow = new Date().toISOString();
    fixture.workspace.prepare(`UPDATE control_workspaces SET record_json = ? WHERE id = ?`).run(
      JSON.stringify({
        schemaVersion: 1,
        id: fixture.workspaceId,
        name: 'Admin Workspace',
        kind: 'personal',
        createdAt: wsNow,
        updatedAt: wsNow,
      }),
      fixture.workspaceId
    );
    controlStoreFor(fixture.workspace).write((tx) => {
      const wsKey = {
        scopeKind: 'workspace' as const,
        ownerId: fixture.workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadInTx(tx, workspaceSettingsKindDescriptor, wsKey)) {
        const wsAuditId = allocateEntityId('aud');
        appendAuditEvent(
          tx,
          prepareAuditEvent({
            auditEventId: wsAuditId,
            workspaceId: fixture.workspaceId,
            action: 'workspace.create',
            actor: null,
            summary: 'Seed workspace settings head for restart hydration check.',
            now: new Date(wsNow),
            outcome: 'succeeded',
          })
        );
        initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
          key: wsKey,
          origin: 'shipped-defaults',
          document: workspaceSettingsKindDescriptor.parseDocument(
            { schemaVersion: 2, channels: 'off' },
            wsKey
          ).document,
          auditEventId: wsAuditId,
          publishedAt: wsNow,
          targetGeneration: gen2,
        });
      }
    });
    shutdown.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    fixture.workspace.close();
    fixture.core.close();
    await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });

    const restartedRuntime = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    const hydrated = await hydrateRuntimeConfigFromS2Storage(fixture.dataRoot, restartedRuntime);
    expect(hydrated.hydratedCount).toBeGreaterThanOrEqual(1);
    expect(
      restartedRuntime.current().agentManifests.find((a) => a.id === 'agent_codex_host')?.runtime
        .image
    ).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    });
    expect(existsSync(join(fixture.dataRoot, 'config', 'agents', 'codex.agent.jsonc'))).toBe(false);
    expect(existsSync(join(fixture.dataRoot, 'boot.jsonc'))).toBe(false);
    const afterRestart = await readSelectedAgentConfigurationOffMain(
      fixture.dataRoot,
      'agent_codex_host'
    );
    expect(afterRestart?.readSet.expectedRevision).toBe(activated.configuration!.revision);
    expect(afterRestart?.document.runtime.image).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    });
  });

  it('publishes automatic Agent image selection under a live standing grant and refuses revocation, expiry, author deactivation, generation drift, head drift, and unknown commit', async () => {
    const env = await setupAdminFixture({ userKind: 'human' });
    const { fixture, adminUserId, tokenId } = env;
    const oldImage = `sha256:${'1'.repeat(64)}`;
    const nextImage1 = `sha256:${'2'.repeat(64)}`;
    const nextImage2 = `sha256:${'8'.repeat(64)}`;
    const nextImage3 = `sha256:${'9'.repeat(64)}`;
    const agentDoc = sampleAgentV2(oldImage, 'agent_codex_host');
    const human = { kind: 'human' as const, id: adminUserId };
    const agentAnchor = {
      owner: { kind: 'server' as const },
      kind: 'agent' as const,
      id: agentDoc.id,
    };
    const makeGrantStatement = (overrides?: Record<string, unknown>) => ({
      id: 'codex-worker-upkeep',
      kind: 'permission' as const,
      grant: { kind: 'worker-environment-maintenance' as const },
      state: 'active' as const,
      effect: 'allow' as const,
      author: human,
      authority: { kind: 'human' as const, userId: adminUserId },
      authoredAt: '2026-12-24T00:00:00.000Z',
      lifetime: { anchor: agentAnchor },
      scope: {
        subjects: [human],
        actions: ['worker-environment.maintenance-apply'],
        resources: [{ kind: 'container' as const, container: agentAnchor }],
      },
      ...overrides,
    });

    const seeded = seedCoreAgentInSqlite(fixture, agentDoc);
    const initialRevisionId = seeded.revisionId;

    const revisions = createConfigurationRevisionService(
      createConfigurationRevisionRegistry([policyRevisionKind])
    );
    const publishServerPolicy = async (
      statements: readonly Record<string, unknown>[]
    ): Promise<PolicyDocumentV1> => {
      const scope = { kind: 'server' } as const;
      const head = await revisions.readHead<PolicyDocumentV1>(
        fixture.dataRoot,
        'policy',
        scope,
        CORE_CALLER
      );
      const proposed = { schemaVersion: 1 as const, statements };
      const edit = {
        expectedHeadRevisionId: head.headRevisionId,
        proposed,
        rationale: 'Configure standing worker image maintenance grant.',
        proposer: human,
        serverMode: true,
      };
      const preview = await revisions.preview(fixture.dataRoot, 'policy', scope, edit, CORE_CALLER);
      await revisions.publish(
        fixture.dataRoot,
        'policy',
        scope,
        {
          ...edit,
          requestId: randomUUID(),
          actor: { kind: 'token', userId: adminUserId, tokenId, tokenScope: 'server-admin' },
          reviewContextDigest: preview.reviewContextDigest,
        },
        CORE_CALLER
      );
      return (
        await revisions.readHead<PolicyDocumentV1>(fixture.dataRoot, 'policy', scope, CORE_CALLER)
      ).revision.document;
    };

    const activeGrant = makeGrantStatement();
    const committedActiveDoc = await publishServerPolicy([activeGrant]);
    const activeGrantDigest = effectivePolicyStatementDigest(
      committedActiveDoc.statements[0],
      committedActiveDoc
    );

    const readSelectedAgentConfig = (agentId: string, signal?: AbortSignal) =>
      readSelectedAgentConfigurationOffMain(fixture.dataRoot, agentId, signal);
    const permission = {
      statementId: activeGrant.id,
      statementDigest: activeGrantDigest,
      responsibleUserId: adminUserId,
    };

    const countEvidence = () => ({
      revisions: (
        fixture.core
          .prepare(
            `SELECT COUNT(*) AS count FROM config_revisions WHERE scope_kind = 'server' AND kind = 'agent' AND instance_id = ?`
          )
          .get(agentDoc.id) as { readonly count: number }
      ).count,
      decisions: (
        fixture.core
          .prepare(
            `SELECT COUNT(*) AS count FROM permission_decisions WHERE action = 'worker-environment.maintenance-apply'`
          )
          .get() as { readonly count: number }
      ).count,
      audits: (
        fixture.core
          .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE action = 'config.apply'`)
          .get() as { readonly count: number }
      ).count,
    });

    const currentAgent = async () =>
      ({
        ...(await readSelectedAgentConfig(agentDoc.id))!.document,
        schemaVersion: 1,
      }) as unknown as Parameters<typeof planWorkerImageSelection>[0]['agent'];

    // 1. Live standing grant publishes the exact pinned image with linked decision + system Audit and zero fabricated credential.
    const write1 = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: await currentAgent(),
      digest: nextImage1,
      permission,
    });
    await write1();

    const afterFirst = await readSelectedAgentConfig(agentDoc.id);
    expect(afterFirst?.readSet.expectedRevision).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(afterFirst?.readSet.expectedRevision).not.toBe(initialRevisionId);
    expect(afterFirst?.document.runtime.image).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: nextImage1,
    });

    const committedRow = fixture.core
      .prepare(
        `SELECT revision_id, predecessor_id, decision_id, audit_event_id
         FROM config_revisions
         WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'agent'
           AND instance_id = ? AND revision_id = ?`
      )
      .get(agentDoc.id, afterFirst!.readSet.expectedRevision) as {
      readonly revision_id: string;
      readonly predecessor_id: string | null;
      readonly decision_id: string | null;
      readonly audit_event_id: string | null;
    };
    expect(committedRow.predecessor_id).toBe(initialRevisionId);
    expect(committedRow.decision_id).toBeTruthy();
    expect(committedRow.audit_event_id).toBeTruthy();

    const decisionRow = fixture.core
      .prepare(
        `SELECT decision_id, audit_event_id, owner_scope, action, result, subject_summary_json, context_summary_json, evaluated_rules_json
         FROM permission_decisions WHERE decision_id = ?`
      )
      .get(committedRow.decision_id!) as {
      readonly decision_id: string;
      readonly audit_event_id: string | null;
      readonly owner_scope: string;
      readonly action: string;
      readonly result: string;
      readonly subject_summary_json: string;
      readonly context_summary_json: string;
      readonly evaluated_rules_json: string;
    };
    expect(decisionRow.audit_event_id).toBe(committedRow.audit_event_id);
    expect(decisionRow.owner_scope).toBe('server');
    expect(decisionRow.action).toBe('worker-environment.maintenance-apply');
    expect(decisionRow.result).toBe('allow');
    expect(JSON.parse(decisionRow.subject_summary_json)).toMatchObject({
      authentication: null,
      responsibleHumanId: adminUserId,
      standingGrant: {
        statementId: activeGrant.id,
        statementDigest: activeGrantDigest,
        authorUserId: adminUserId,
      },
    });
    expect(JSON.parse(decisionRow.context_summary_json)).toMatchObject({
      standingGrant: {
        statementId: activeGrant.id,
        statementDigest: activeGrantDigest,
        authorUserId: adminUserId,
      },
    });
    expect(decisionRow.evaluated_rules_json).toContain(activeGrant.id);
    expect(decisionRow.evaluated_rules_json).toContain(activeGrantDigest);

    const auditRow = fixture.core
      .prepare(
        `SELECT audit_event_id, permission_decision_id, action, outcome, resource, actor_json, delegated_by_json, authentication_json, summary
         FROM audit_events WHERE audit_event_id = ?`
      )
      .get(committedRow.audit_event_id!) as {
      readonly audit_event_id: string;
      readonly permission_decision_id: string | null;
      readonly action: string;
      readonly outcome: string;
      readonly resource: string;
      readonly actor_json: string;
      readonly delegated_by_json: string | null;
      readonly authentication_json: string | null;
      readonly summary: string;
    };
    expect(auditRow.permission_decision_id).toBe(committedRow.decision_id);
    expect(auditRow.action).toBe('config.apply');
    expect(auditRow.outcome).toBe('succeeded');
    expect(auditRow.resource).toBe(`server:server:agent:${agentDoc.id}`);
    expect(JSON.parse(auditRow.actor_json)).toEqual({
      kind: 'system',
      id: 'worker-image-maintenance',
      responsibleUserId: adminUserId,
    });
    expect(JSON.parse(auditRow.delegated_by_json!)).toEqual([{ kind: 'user', id: adminUserId }]);
    expect(auditRow.authentication_json).toBeNull();
    expect(auditRow.summary).toContain(activeGrant.id);
    expect(auditRow.summary).toContain(adminUserId);

    // 2. Generation drift between plan() and write() refuses with zero new rows.
    const writeWithStaleGen = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: await currentAgent(),
      digest: nextImage2,
      permission,
    });
    const countsBeforeRefusals = countEvidence();
    controlStoreFor(fixture.core).write((tx) => {
      const bumpAuditId = allocateEntityId('aud');
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          auditEventId: bumpAuditId,
          action: 'core.initialize',
          actor: null,
          summary: 'Advance installation generation.',
          now: new Date(),
          outcome: 'succeeded',
        })
      );
      writeInstallationAuditIdInTx(tx, {
        auditEventId: bumpAuditId,
        now: new Date().toISOString(),
        allowReplace: true,
      });
    });
    await expect(writeWithStaleGen()).rejects.toMatchObject({ code: 'conflict' });
    expect(countEvidence()).toEqual(countsBeforeRefusals);

    // 3. Revoked standing grant between plan() and write() refuses with zero new rows.
    const writeBeforeRevoke = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: await currentAgent(),
      digest: nextImage2,
      permission,
    });
    await publishServerPolicy([]);
    await expect(writeBeforeRevoke()).rejects.toMatchObject({ code: 'conflict' });
    expect(countEvidence()).toEqual(countsBeforeRefusals);

    // 4. Expired standing grant (notAfter in the past) refuses with zero new rows.
    const expiredGrant = makeGrantStatement({
      id: 'codex-worker-upkeep-expired',
      lifetime: { anchor: agentAnchor, notAfter: '2020-01-01T00:00:00.000Z' },
    });
    const committedExpiredDoc = await publishServerPolicy([expiredGrant]);
    const writeWithExpired = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: await currentAgent(),
      digest: nextImage2,
      permission: {
        statementId: expiredGrant.id,
        statementDigest: effectivePolicyStatementDigest(
          committedExpiredDoc.statements[0],
          committedExpiredDoc
        ),
        responsibleUserId: adminUserId,
      },
    });
    await expect(writeWithExpired()).rejects.toMatchObject({ code: 'conflict' });
    expect(countEvidence()).toEqual(countsBeforeRefusals);

    // 5. Competing Agent revision change between plan() and write() refuses stale expectedRevisionId.
    const republishedActiveDoc = await publishServerPolicy([activeGrant]);
    const republishedPermission = {
      statementId: activeGrant.id,
      statementDigest: effectivePolicyStatementDigest(
        republishedActiveDoc.statements[0],
        republishedActiveDoc
      ),
      responsibleUserId: adminUserId,
    };
    const agentBeforeRace = await currentAgent();
    const writeStaleHead = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: agentBeforeRace,
      digest: nextImage3,
      permission: republishedPermission,
    });
    const writeWinner = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: agentBeforeRace,
      digest: nextImage2,
      permission: republishedPermission,
    });
    await writeWinner();
    const countsAfterWinner = countEvidence();
    await expect(writeStaleHead()).rejects.toMatchObject({ code: 'conflict' });
    expect(countEvidence()).toEqual(countsAfterWinner);
    expect((await readSelectedAgentConfig(agentDoc.id))?.document.runtime.image).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: nextImage2,
    });

    // 6. Unknown storage commit outcome fails closed with recovery_required.
    const writeUnknown = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: await currentAgent(),
      digest: nextImage3,
      permission: republishedPermission,
    });
    const realClient = getCoreStorageClient(fixture.dataRoot);
    vi.spyOn(realClient, 'write').mockRejectedValueOnce(
      new ControlStoreWorkerError('commit-unknown', 'unknown')
    );
    await expect(writeUnknown()).rejects.toMatchObject({ code: 'recovery_required' });

    // 7. Deactivated grant author (disabled via real User lifecycle owner; deactivation is terminal) refuses with zero new rows.
    const countsBeforeDisableRefusal = countEvidence();
    const writeBeforeDisable = await planWorkerImageSelection({
      dataRoot: fixture.dataRoot,
      readSelectedAgentConfig,
      agent: await currentAgent(),
      digest: nextImage3,
      permission: republishedPermission,
    });
    await disableCanonicalUserOffMain(fixture.dataRoot, {
      actor: env.actor,
      targetUserId: adminUserId,
      requestId: randomUUID(),
    });
    await expect(writeBeforeDisable()).rejects.toMatchObject({ code: 'conflict' });
    expect(countEvidence()).toEqual(countsBeforeDisableRefusal);
  });

  it('refuses stale publication, real interrupt admission, and successor admission inside each admitting transaction while post-commit changes stand', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId } = env;
    const actorRef = { kind: 'user' as const, id: env.adminUserId };

    const targetId = 'nh_admit_tx_checks';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const userHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);
    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );

    const imageOld = `sha256:${'1'.repeat(64)}`;
    const imageV2 = `sha256:${'2'.repeat(64)}`;
    const imageV3 = `sha256:${'3'.repeat(64)}`;
    const imageV4 = `sha256:${'4'.repeat(64)}`;
    let activeResolvedDigest = imageV2;

    const rawBaseAgentV2 = sampleAgentV2(imageOld);
    const baseAgentV2: AgentConfigV2 = {
      ...rawBaseAgentV2,
      runtime: {
        ...rawBaseAgentV2.runtime,
        binaries: [...rawBaseAgentV2.runtime.binaries, { id: 'node', path: '/usr/local/bin/node' }],
      },
    };
    const seededAgent = seedCoreAgentInSqlite(fixture, baseAgentV2);
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    const syncRuntimeAgent = (doc: AgentConfigV2, revisionId: string, documentDigest: string) => {
      runtimeConfig.publishCommittedConfigRevision(
        { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_codex_host' },
        doc,
        false,
        { revisionId, documentDigest }
      );
    };
    syncRuntimeAgent(baseAgentV2, seededAgent.revisionId, seededAgent.documentDigest);

    const subscriptionProviders = new ProviderRegistry([
      {
        id: 'codex-sub',
        displayName: 'Codex Subscription',
        kind: 'oauth',
        vendor: 'openai-codex',
        defaultModel: 'openai/gpt-5.1',
        models: ['openai/gpt-5.1'],
        extensions: {
          openkit: { subscriptionAccount: { accountSlotId: 'primary-slot' } },
        },
      },
    ]);
    const launchableGatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'smart',
          displayName: 'Smart',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'codex-sub',
              providerModel: 'openai/gpt-5.1',
            },
          ],
        },
      ],
      defaultLogicalModelId: 'smart',
    };
    const originalPublish = runtimeConfig.publishCommittedConfigRevision.bind(runtimeConfig);
    const wrappedRuntimeConfig = {
      ...runtimeConfig,
      current: () => ({
        ...runtimeConfig.current(),
        gatewayConfig: launchableGatewayConfig,
        providerRegistry: subscriptionProviders,
      }),
      hasActiveS2Config: () => true,
      publishCommittedConfigRevision: (
        key: Parameters<typeof runtimeConfig.publishCommittedConfigRevision>[0],
        doc: Parameters<typeof runtimeConfig.publishCommittedConfigRevision>[1],
        removed: boolean,
        meta?: Parameters<typeof runtimeConfig.publishCommittedConfigRevision>[3]
      ) => {
        originalPublish(key, doc, removed, meta);
      },
      status: () => runtimeConfig.status(),
    };

    const admissionWithPersonal = {
      ...admission,
      readers: {
        ...admission.readers,
        personalWorkspace: async () => fixture.workspaceId,
      },
    } as OperationAdmissionOwner;

    const createWorkThread = async (name: string): Promise<string> => {
      const threadId = allocateEntityId('th');
      const now = new Date().toISOString();
      await createThread(history, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name,
        preview: name,
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: now,
        updatedAt: now,
        status: 'active',
      } as never);
      return threadId;
    };

    const seedAttachedResident = async (threadId: string, imageDigest: string) => {
      const storageRef = allocateEntityId('wst');
      const sandboxBindingRef = `sbx_${randomUUID()}`;
      const sandboxRuntimeId = allocateEntityId('sbxi');
      const sandboxCompatibilityKey = `compat-v2:${randomUUID()}`;
      const launchId = allocateEntityId('launch');
      const createReqId = randomUUID();
      const contributor = prepareWorkerStorageContributor(
        { storageRef, workspaceId: fixture.workspaceId, contributors: [] },
        {
          workspaceId: fixture.workspaceId,
          threadId,
          responsibleUserId: env.adminUserId,
          layout: SAMPLE_LAYOUT,
          purpose: 'work',
        },
        new Date().toISOString(),
        1
      );
      const attached = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'create-and-reserve',
        storageRef,
        expectedRevision: 1,
        deploymentId,
        runtimeTargetId: targetId,
        workspaceId: fixture.workspaceId,
        layout: SAMPLE_LAYOUT,
        responsibleUserId: env.adminUserId,
        threadId,
        purpose: 'work',
        launchId,
        sandboxBindingRef,
        authorizedContributorRefs: [contributor.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: `sbxint_${randomUUID()}`,
          sandboxCompatibilityKey,
          originPhysicalEpoch: physicalEpoch,
          imageDigest,
          createRequestId: createReqId,
          allocDeadlineAt: new Date(Date.now() + 600_000).toISOString(),
          maxActiveTurns: 2,
        },
        hostStoreId: STORE_ID,
      });
      const activatedVol = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'activate',
        storageRef,
        expectedRevision: attached.revision,
        attachmentGeneration: attached.attachmentGeneration,
        sandboxBindingRef,
        targets: attached.targets.map((t) => ({ ...t, initialized: true })),
        createOriginPhysicalEpoch: physicalEpoch,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'sandbox-ready',
        sandboxRuntimeId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        createRequestId: createReqId,
      });

      const turnId = allocateEntityId('tu');
      const ts = new Date().toISOString();
      await createTurn(history, {
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          threadId,
          triggerActor: { kind: 'user', id: env.adminUserId },
          agentId: 'agent_codex_host',
          configVersion: 1,
          startedAt: ts,
          completedAt: null,
          durationMs: null,
          error: null,
        },
        preview: `Running resident work on ${threadId}`,
        start: true,
        requestId: randomUUID(),
      });
      const claimed = await claimWorkerTurnOffMain(fixture.dataRoot, {
        backendId: 'nanohost',
        requestId: randomUUID(),
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        inputId: `in_${turnId}`,
        inputDigest: createHash('sha256').update(`in_${turnId}`).digest('hex'),
        triggerActor: actorRef,
        requestedAgentId: 'agent_codex_host',
        workspaceRoots: [],
        credentialRef: { kind: 'session', id: env.sessionId },
        launchId,
        othersWaiting: 0,
      });
      expect(claimed.status).toBe('claimed');
      if (claimed.status !== 'claimed') throw new Error('Expected claimed Turn.');
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId,
        sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        attemptId: claimed.attemptId,
        launchId,
        agentId: 'agent_codex_host',
        principalId: env.adminUserId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest,
        storageRef,
        attachmentGeneration: activatedVol.attachmentGeneration,
        workSlotRef: activatedVol.currentWorkSlotRef!,
        harnessInstanceId: `hinst_${randomUUID()}`,
        harnessHandleId: `hhandle_${randomUUID()}`,
        participantId: `sp_${randomUUID()}`,
      });
      return {
        storageRef,
        revision: activatedVol.revision,
        sandboxRuntimeId,
        sandboxBindingRef,
        turnId,
        attemptId: claimed.attemptId,
      };
    };

    const completeAuthorizedV2Release = async (
      resident: Awaited<ReturnType<typeof seedAttachedResident>>,
      outcome: 'completed' | 'interrupted',
      alreadyEnded = false
    ) => {
      const nowDone = new Date().toISOString();
      const stopRequestId = `stop_${randomUUID()}`;
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      if (!alreadyEnded) {
        await endTurn(history, resident.turnId, { outcome, completedAt: nowDone });
      }
      await updateWorkerAttemptOffMain(fixture.dataRoot, {
        kind: 'closing',
        attemptId: resident.attemptId,
        disposition: 'not_accepted',
      });
      await updateWorkerAttemptOffMain(fixture.dataRoot, {
        kind: 'close',
        attemptId: resident.attemptId,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'begin-stop',
        sandboxRuntimeId: resident.sandboxRuntimeId,
        stopRequestId,
        stopDeadlineAt: futureIso,
      });
      // Missing owner seam (TA-7 FINDING): mutateNanoHostDesiredObjectsOffMain has no standalone
      // sandbox exact_stop settlement entry without a live NanoHost runtime spec; matches
      // storage/test-support/worker-environment-fixture.ts:280.
      fixture.core
        .prepare(
          `INSERT INTO host_desired_objects (
             target_id, object_id, kind, want, spec_json, spec_digest,
             desired_revision, ever_contacted, origin_epoch_id,
             last_status_json, settlement_meta_json,
             created_at, updated_at, settled_at, forgotten_at, schema_version
           ) VALUES (?, ?, 'sandbox', 'forget', ?, ?, 2, 2, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          targetId,
          resident.sandboxRuntimeId,
          JSON.stringify({
            sandboxId: resident.sandboxRuntimeId,
            incarnationId: resident.sandboxRuntimeId,
            deleteRequestId: stopRequestId,
          }),
          `sha256:${'a'.repeat(64)}`,
          physicalEpoch,
          JSON.stringify({
            id: resident.sandboxRuntimeId,
            kind: 'sandbox',
            phase: 'absent',
            proof: {
              kind: 'exact_stop',
              incarnationId: resident.sandboxRuntimeId,
              sandboxId: resident.sandboxRuntimeId,
              originPhysicalEpoch: physicalEpoch,
              observingPhysicalEpoch: physicalEpoch,
              writerObservation: {},
            },
          }),
          JSON.stringify({ stopRequestId }),
          nowDone,
          nowDone,
          nowDone,
          nowDone
        );
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: resident.sandboxRuntimeId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        stopProof: {
          kind: 'exact-stop',
          stopRequestId,
        },
      });
      const released = await readWorkerStorageBindingOffMain(fixture.dataRoot, resident.storageRef);
      expect(released?.state).toBe('idle');
      expect(released?.revision).toBe(resident.revision + 1);
      return released!;
    };

    const publishSameImageEdit = async (
      expectedRevisionId: string,
      imageDigest: string,
      displayName: string
    ) => {
      const nextDoc: AgentConfigV2 = {
        ...baseAgentV2,
        displayName,
        runtime: {
          ...baseAgentV2.runtime,
          image: { kind: 'reference', pullPolicy: 'never', ref: imageDigest },
        },
      };
      return publishSelectedAgentConfigurationOffMain(
        { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
        {
          actor,
          actorRef,
          caller,
          requestId: randomUUID(),
          agentId: 'agent_codex_host',
          expectedReadSet: await selectedAgentSet(
            fixture.dataRoot,
            expectedRevisionId,
            seededAgent.targetGeneration
          ),
          text: agentKindDescriptor.formatExportText(nextDoc),
          reason: displayName,
        }
      );
    };

    const countCorePublicationRows = () => ({
      revisions: (
        fixture.core.prepare(`SELECT COUNT(*) AS n FROM config_revisions`).get() as { n: number }
      ).n,
      decisions: (
        fixture.core.prepare(`SELECT COUNT(*) AS n FROM permission_decisions`).get() as {
          n: number;
        }
      ).n,
      audits: (
        fixture.core.prepare(`SELECT COUNT(*) AS n FROM audit_events`).get() as { n: number }
      ).n,
      receipts: (
        fixture.core.prepare(`SELECT COUNT(*) AS n FROM idempotency_requests`).get() as {
          n: number;
        }
      ).n,
    });

    const countWorkspaceInterruptEvidence = (turnId: string) => ({
      audits: (
        fixture.workspace
          .prepare(
            `SELECT COUNT(*) AS n FROM audit_events WHERE action = 'turn.interrupt' AND turn_id = ?`
          )
          .get(turnId) as { n: number }
      ).n,
      receipts: (
        fixture.workspace
          .prepare(
            `SELECT COUNT(*) AS n FROM idempotency_requests WHERE command_name = 'turn.interrupt' AND response_id = ?`
          )
          .get(turnId) as { n: number }
      ).n,
    });

    const storedImageObjects = new Map<string, Record<string, unknown>>();
    let onObserveSupply: (() => Promise<void>) | null = null;
    let onControlledInterrupt: ((payload: Record<string, unknown>) => Promise<void>) | null = null;
    const controlledInvokeSpy = vi.fn(async (op: string, payload: Record<string, unknown>) => {
      if (op === 'turn.interrupt' && onControlledInterrupt) {
        await onControlledInterrupt(payload);
      }
      return {};
    });

    const shutdown = new AbortController();
    const sharedServices = {
      admission: admissionWithPersonal,
      dataRoot: fixture.dataRoot,
      mode: 'server' as const,
      releaseIdentity: { releaseTag: null, sourceCommit: 'a'.repeat(40) },
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      runtimeConfig: wrappedRuntimeConfig,
      shutdown: shutdown.signal,
      invoke: controlledInvokeSpy,
    };

    const execution = createExecutionModule(
      sharedServices as never,
      {
        objectExchange: {
          waitForSessionReady: async () => {},
          readImageObjectStatus: async (objectId: string) =>
            storedImageObjects.get(objectId) ?? null,
          admitImageObject: async (req: {
            readonly objectId: string;
            readonly spec: Record<string, unknown>;
            readonly settlementMeta?: Record<string, unknown>;
          }) => {
            storedImageObjects.set(req.objectId, {
              targetId,
              objectId: req.objectId,
              kind: 'image',
              spec: req.spec,
              settlementMeta: req.settlementMeta ?? null,
              lastStatus: {
                id: req.objectId,
                kind: 'image',
                phase: 'succeeded',
                attempt: 1,
                result: { digest: activeResolvedDigest },
              },
              settledAt: new Date().toISOString(),
            });
            return {
              targetId,
              objectId: req.objectId,
              kind: 'image',
              want: 'present',
              desiredRevision: 1,
              specDigest: `sha256:${'a'.repeat(64)}`,
            };
          },
          waitForImageObject: async () => ({ digest: activeResolvedDigest }),
          runImageObject: async () => ({
            digest: activeResolvedDigest,
            platform: SAMPLE_LAYOUT.platform,
            storageLayout: {
              family: SAMPLE_LAYOUT.family,
              version: SAMPLE_LAYOUT.version,
              uid: SAMPLE_LAYOUT.uid,
              gid: SAMPLE_LAYOUT.gid,
              workingDirectory: SAMPLE_LAYOUT.workingDirectory,
              targets: SAMPLE_LAYOUT.targets,
            },
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readCurrentReadiness: () => null,
        listReadyTargets: () => [targetId],
      } as never,
      {
        dispatcher: {} as never,
        observeSupply: async () => {
          if (onObserveSupply) await onObserveSupply();
          return {
            providerCredentialConfigured: () => true,
            subscriptionAccounts: {
              gatewayUnavailableReason: () => null,
              snapshot: () => ({ accounts: new Map(), pendingStates: new Map() }),
              hasUsableAccount: () => false,
            },
            modelsAvailable: true,
          };
        },
        workerMcpGateway: { listServersForWorkspace: async () => [] },
      } as never
    );

    const prepOp = execution.operations!['worker-environment.prepare']!;
    const actOp = execution.operations!['worker-environment.activate']!;
    const actCtx = {
      kind: 'public' as const,
      actor,
      actorRef,
      caller,
      authentication: { credentialKind: 'session' as const, credentialId: env.sessionId },
    } as never;

    const prepareCandidate = async (input: {
      readonly expectedRevision: string;
      readonly refTag: string;
      readonly resolvedDigest: string;
      readonly threadId: string;
      readonly prompt: string;
    }) => {
      activeResolvedDigest = input.resolvedDigest;
      const replaceNow = {
        workspaceId: fixture.workspaceId,
        threadId: input.threadId,
        prompt: input.prompt,
      };
      const accepted = (await prepOp(
        {
          administrationThreadId: adminThreadId,
          configuration: await selectedAgentSet(
            fixture.dataRoot,
            input.expectedRevision,
            seededAgent.targetGeneration
          ),
          declaration: {
            kind: 'reference',
            pullPolicy: 'if-not-present',
            ref: input.refTag,
          },
          replaceNow,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        },
        actCtx
      )) as { workspaceId: string; turnId: string };
      let resolvedPrep: Awaited<ReturnType<typeof readWorkerEnvironmentPreparationOffMain>> = null;
      for (let i = 0; i < 50; i += 1) {
        resolvedPrep = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
          workspaceId: accepted.workspaceId,
          caller,
          threadId: adminThreadId,
          turnId: accepted.turnId,
        });
        if (resolvedPrep && resolvedPrep.state !== 'pending') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      if (!resolvedPrep || resolvedPrep.state !== 'resolved') {
        throw new Error('Expected resolved preparation candidate.');
      }
      const { resolvedBody, resolvedCandidate, authoredCandidate } = resolvedPrep.pair;
      const resolved = JSON.parse(resolvedBody);
      await recordSettledImageViaHostOwner({
        dataRoot: fixture.dataRoot,
        receiptStoreId: createHash('sha256').update(`store:${input.refTag}`).digest('hex'),
        objectId: createHash('sha256').update(input.refTag).digest('hex'),
        imageReference: input.refTag,
        imageDigest: input.resolvedDigest,
        authoredArtifactId: authoredCandidate.artifactId,
        authoredContentDigest: authoredCandidate.contentDigest,
        inputDigest: commandInputHash(
          materializeRuntimeImage({
            kind: 'reference',
            pullPolicy: 'if-not-present',
            ref: input.refTag,
          })
        ),
      });
      return {
        turnId: accepted.turnId,
        resolved,
        resolvedCandidate,
        activateInput: (requestId = randomUUID()) => ({
          affectedStorage: resolved.affectedStorage,
          configuration: resolved.configuration,
          confirmation: workerEnvironmentActivationConfirmation({
            affectedStorage: resolved.affectedStorage,
            configuration: resolved.configuration,
            image: resolved.image,
            replaceNow: resolved.replaceNow,
            resolvedCandidate,
            target: resolved.target,
          }),
          replaceNow: resolved.replaceNow,
          requestId,
          resolvedCandidate,
          target: resolved.target,
        }),
      };
    };

    const storageClient = getCoreStorageClient(fixture.dataRoot);
    const originalClientWrite = storageClient.write.bind(storageClient);
    const observedStorageWriteRefusals: {
      readonly op: string;
      readonly code?: string | undefined;
      readonly storageCheck?: string | undefined;
    }[] = [];
    const writeSpy = vi.spyOn(storageClient, 'write').mockImplementation((async (
      target: unknown,
      spec: { readonly op?: string },
      payload: unknown,
      options?: unknown
    ) => {
      try {
        return await originalClientWrite(
          target as never,
          spec as never,
          payload as never,
          options as never
        );
      } catch (error) {
        if (error instanceof OperationError) {
          observedStorageWriteRefusals.push({
            op: String(spec?.op ?? ''),
            code: error.code,
            storageCheck: (error as { storageCheck?: string }).storageCheck,
          });
        }
        throw error;
      }
    }) as never);

    try {
      // --- 1. Order 1: V2 release advances confirmed storage N -> N+1 right before applyTextCore commits ---
      const thread1 = await createWorkThread('Order 1 Thread');
      const resident1 = await seedAttachedResident(thread1, imageOld);
      const cand1 = await prepareCandidate({
        expectedRevision: seededAgent.revisionId,
        refTag: 'openkit/codex:tx-order1',
        resolvedDigest: imageV2,
        threadId: thread1,
        prompt: 'Must refuse publication when storage changed before commit',
      });

      let countsRightBeforePublish: ReturnType<typeof countCorePublicationRows> | null = null;
      const replaceSpy1 = vi.fn(async () => []);
      const order1Activation = createWorkerEnvironmentActivation({
        dataRoot: fixture.dataRoot,
        release: null,
        admission: admissionWithPersonal,
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: imageV2,
            layout: SAMPLE_LAYOUT,
            layoutDigest: `sha256:${'c'.repeat(64)}`,
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readSelectedAgentConfig: (agentId, signal) =>
          readSelectedAgentConfigurationOffMain(fixture.dataRoot, agentId, signal),
        publishAgentConfig: async (input) => {
          // V2 release commits AFTER activation's pre-publish storage check and immediately BEFORE applyTextCore.
          await completeAuthorizedV2Release(resident1, 'interrupted');
          countsRightBeforePublish = countCorePublicationRows();
          return publishSelectedAgentConfigurationOffMain(
            { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
            input
          );
        },
        preparation: {
          readResolved: async (_ctx, ref) => {
            const p = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
              workspaceId: fixture.workspaceId,
              caller,
              threadId: adminThreadId,
              turnId: cand1.turnId,
            });
            if (
              !p ||
              p.state !== 'resolved' ||
              p.pair.resolvedCandidate.artifactId !== ref.artifactId
            ) {
              throw new Error('Expected cand1 resolved pair');
            }
            return {
              authored: JSON.parse(p.pair.authoredBody),
              authoredCandidate: p.pair.authoredCandidate,
              resolved: cand1.resolved,
              resolvedCandidate: p.pair.resolvedCandidate,
              threadId: adminThreadId,
              workspaceId: fixture.workspaceId,
            };
          },
        },
        requireCurrentAdministrator: async () => {},
        replaceResidentWork: replaceSpy1,
      });

      const order1Res = await order1Activation.activate(
        { actor, actorRef, caller },
        cand1.activateInput()
      );
      expect(order1Res.configuration).toBeNull();
      expect(observedStorageWriteRefusals).toContainEqual({
        op: 'config.spine.apply.core',
        code: 'conflict',
        storageCheck: 'config-expected-worker-storage-stale',
      });
      observedStorageWriteRefusals.length = 0;
      expect(order1Res.affected).toEqual([
        {
          storageRef: resident1.storageRef,
          expectedRevision: resident1.revision,
          disposition: 'unchanged',
        },
      ]);
      expect(countCorePublicationRows()).toEqual(countsRightBeforePublish);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(seededAgent.revisionId);
      expect(replaceSpy1).not.toHaveBeenCalled();

      // Order 1 control: self-finished Turn keeps storage at N=3 -> publication commits cleanly,
      // and a V2 release committed AFTER applyTextCore does not cancel or roll back the publication.
      const thread1Ctrl = await createWorkThread('Order 1 Control Thread');
      const resident1Ctrl = await seedAttachedResident(thread1Ctrl, imageOld);
      const cand1Ctrl = await prepareCandidate({
        expectedRevision: seededAgent.revisionId,
        refTag: 'openkit/codex:tx-order1-ctrl',
        resolvedDigest: imageV2,
        threadId: thread1Ctrl,
        prompt: 'Control self-finished Turn with unchanged storage revision',
      });
      await endTurn(history, resident1Ctrl.turnId, {
        outcome: 'completed',
        completedAt: new Date().toISOString(),
      });
      const order1CtrlActivation = createWorkerEnvironmentActivation({
        dataRoot: fixture.dataRoot,
        release: null,
        admission: admissionWithPersonal,
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: imageV2,
            layout: SAMPLE_LAYOUT,
            layoutDigest: `sha256:${'c'.repeat(64)}`,
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readSelectedAgentConfig: (agentId, signal) =>
          readSelectedAgentConfigurationOffMain(fixture.dataRoot, agentId, signal),
        publishAgentConfig: async (input) => {
          const committed = await publishSelectedAgentConfigurationOffMain(
            { dataRoot: fixture.dataRoot, mode: 'server', runtimeConfig },
            input
          );
          // Storage release AFTER the publication commit must not invalidate the committed revision.
          await completeAuthorizedV2Release(resident1Ctrl, 'completed', true);
          return committed;
        },
        preparation: {
          readResolved: async (_ctx, ref) => {
            const p = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
              workspaceId: fixture.workspaceId,
              caller,
              threadId: adminThreadId,
              turnId: cand1Ctrl.turnId,
            });
            if (
              !p ||
              p.state !== 'resolved' ||
              p.pair.resolvedCandidate.artifactId !== ref.artifactId
            ) {
              throw new Error('Expected cand1Ctrl resolved pair');
            }
            return {
              authored: JSON.parse(p.pair.authoredBody),
              authoredCandidate: p.pair.authoredCandidate,
              resolved: cand1Ctrl.resolved,
              resolvedCandidate: p.pair.resolvedCandidate,
              threadId: adminThreadId,
              workspaceId: fixture.workspaceId,
            };
          },
        },
        requireCurrentAdministrator: async () => {},
        replaceResidentWork: vi.fn(async () => [
          {
            storageRef: resident1Ctrl.storageRef,
            expectedRevision: resident1Ctrl.revision,
            disposition: 'fenced' as const,
          },
        ]),
      });
      const order1CtrlRes = await order1CtrlActivation.activate(
        { actor, actorRef, caller },
        cand1Ctrl.activateInput()
      );
      const revAfterOrder1Ctrl = order1CtrlRes.configuration?.revision ?? null;
      expect(revAfterOrder1Ctrl).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(revAfterOrder1Ctrl).not.toBe(seededAgent.revisionId);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(revAfterOrder1Ctrl);
      expect((await getTurn(history, resident1Ctrl.turnId))?.status).toBe('completed');
      expect(await listThreadTurns(history, thread1Ctrl)).toHaveLength(1);

      // --- 2A. Order 2 (REAL interrupt admission owner): same-image R -> R2 commits before history.turn-command.interrupt ---
      const thread2Real = await createWorkThread('Order 2 Real Interrupt Thread');
      const resident2Real = await seedAttachedResident(thread2Real, imageV2);
      const cand2Real = await prepareCandidate({
        expectedRevision: revAfterOrder1Ctrl!,
        refTag: 'openkit/codex:tx-order2-real',
        resolvedDigest: imageV3,
        threadId: thread2Real,
        prompt: 'Must refuse real interrupt admission when same-image R2 committed first',
      });

      const stopSpy = vi.spyOn(execution.turnExecution, 'stop');
      const realTurnAdmission = createTurnAdmission(sharedServices as never, {
        providerCredentialConfigured: () => true,
        subscriptionAccounts: {
          snapshot: () => ({ accounts: new Map(), pendingStates: new Map() }),
          hasUsableAccount: () => false,
        } as never,
        assistantTurns: {
          runs: () => false,
          interrupt: async () => false,
        } as never,
        execution: execution.turnExecution,
      });

      let order2RealRevR2: string | null = null;
      let order2RealR2Injected = false;
      execution.bindTurnInterruptAdmission(async (interruptInput, interruptCtx, opts) => {
        if (!order2RealR2Injected && opts?.expectedAgentConfig) {
          order2RealR2Injected = true;
          const r2 = await publishSameImageEdit(
            opts.expectedAgentConfig.expectedRevisionId,
            imageV3,
            'Same-image R2 committed right before real turn.interrupt tx'
          );
          order2RealRevR2 = r2.revisionId;
        }
        return realTurnAdmission.interrupt(interruptInput, interruptCtx, opts);
      });

      const order2RealRes = (await actOp(cand2Real.activateInput(), actCtx)) as {
        configuration: { readonly revision: string } | null;
        affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      };
      expect(order2RealR2Injected).toBe(true);
      expect(observedStorageWriteRefusals).toContainEqual({
        op: 'history.turn-command.interrupt',
        code: 'conflict',
        storageCheck: 'expected-agent-config-stale',
      });
      observedStorageWriteRefusals.length = 0;
      expect(order2RealRevR2).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(order2RealRes.configuration?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(order2RealRes.configuration?.revision).not.toBe(order2RealRevR2);
      expect(order2RealRes.affected).toEqual([
        {
          storageRef: resident2Real.storageRef,
          expectedRevision: resident2Real.revision,
          disposition: 'unchanged',
        },
      ]);
      expect(countWorkspaceInterruptEvidence(resident2Real.turnId)).toEqual({
        audits: 0,
        receipts: 0,
      });
      expect(stopSpy).not.toHaveBeenCalled();
      expect((await getTurn(history, resident2Real.turnId))?.status).toBe('running');
      expect(await listThreadTurns(history, thread2Real)).toHaveLength(1);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(order2RealRevR2);

      // Order 2 post-commit control: real turn.interrupt commits with matching expectedAgentConfig;
      // a same-image edit AFTER that commit does not cancel it, and exact replay stays effect-free.
      const interruptCtrlReqId = randomUUID();
      const interruptCtrlCommand = {
        requestId: interruptCtrlReqId,
        threadId: thread2Real,
        turnId: resident2Real.turnId,
        actor: actorRef,
        authentication: { credentialKind: 'session' as const, credentialId: env.sessionId },
        expectedAgentConfig: {
          agentId: 'agent_codex_host',
          expectedRevisionId: order2RealRevR2!,
          targetGeneration: seededAgent.targetGeneration,
        },
      };
      const firstInterruptCommit = await recordTurnInterruption(userHistory, interruptCtrlCommand);
      expect(firstInterruptCommit.replayed).toBe(false);
      expect(countWorkspaceInterruptEvidence(resident2Real.turnId)).toEqual({
        audits: 1,
        receipts: 1,
      });
      const revAfterInterruptCtrl = (
        await publishSameImageEdit(
          order2RealRevR2!,
          imageV3,
          'Same-image edit AFTER real turn.interrupt committed'
        )
      ).revisionId;
      expect(countWorkspaceInterruptEvidence(resident2Real.turnId)).toEqual({
        audits: 1,
        receipts: 1,
      });
      const replayedInterruptCommit = await recordTurnInterruption(
        userHistory,
        interruptCtrlCommand
      );
      expect(replayedInterruptCommit.replayed).toBe(true);
      expect(countWorkspaceInterruptEvidence(resident2Real.turnId)).toEqual({
        audits: 1,
        receipts: 1,
      });
      await completeAuthorizedV2Release(resident2Real, 'interrupted');

      // --- 2B. Order 2 (controlled services.invoke without bound TurnAdmission) ---
      execution.bindTurnInterruptAdmission(null);
      controlledInvokeSpy.mockClear();
      const thread2Ctrl = await createWorkThread('Order 2 Controlled Invoke Thread');
      const resident2Ctrl = await seedAttachedResident(thread2Ctrl, imageV3);
      const cand2Ctrl = await prepareCandidate({
        expectedRevision: revAfterInterruptCtrl,
        refTag: 'openkit/codex:tx-order2-ctrl',
        resolvedDigest: imageV4,
        threadId: thread2Ctrl,
        prompt: 'Must refuse controlled interrupt when same-image R2 commits during Turn read',
      });
      const originalClientRead = storageClient.read.bind(storageClient);
      let order2CtrlRevR2: string | null = null;
      let order2CtrlInjected = false;
      const readSpy = vi.spyOn(storageClient, 'read').mockImplementation((async (
        target: unknown,
        spec: { readonly op?: string },
        payload: unknown,
        options?: unknown
      ) => {
        const result = await originalClientRead(
          target as never,
          spec as never,
          payload as never,
          options as never
        );
        if (
          !order2CtrlInjected &&
          spec?.op === 'history.turn.get' &&
          (payload as { readonly turnId?: string })?.turnId === resident2Ctrl.turnId
        ) {
          order2CtrlInjected = true;
          const headNow = await readSelectedAgentConfigurationOffMain(
            fixture.dataRoot,
            'agent_codex_host'
          );
          const r2 = await publishSameImageEdit(
            headNow!.readSet.expectedRevision,
            imageV4,
            'Same-image R2 during getTurnMetadata before controlled invoke'
          );
          order2CtrlRevR2 = r2.revisionId;
        }
        return result;
      }) as never);

      const order2CtrlRes = (await actOp(cand2Ctrl.activateInput(), actCtx)) as {
        configuration: { readonly revision: string } | null;
        affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      };
      readSpy.mockRestore();
      expect(order2CtrlInjected).toBe(true);
      expect(order2CtrlRevR2).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(controlledInvokeSpy).not.toHaveBeenCalled();
      expect(order2CtrlRes.affected).toEqual([
        {
          storageRef: resident2Ctrl.storageRef,
          expectedRevision: resident2Ctrl.revision,
          disposition: 'unchanged',
        },
      ]);
      expect((await getTurn(history, resident2Ctrl.turnId))?.status).toBe('running');
      expect(await listThreadTurns(history, thread2Ctrl)).toHaveLength(1);
      await completeAuthorizedV2Release(resident2Ctrl, 'interrupted');

      // --- 3. Order 3: Same-image R -> R2 commits during gateway.observeSupply before history.turn-command.start ---
      const thread3 = await createWorkThread('Order 3 Successor Admission Thread');
      const resident3 = await seedAttachedResident(thread3, imageV4);
      const cand3 = await prepareCandidate({
        expectedRevision: order2CtrlRevR2!,
        refTag: 'openkit/codex:tx-order3',
        resolvedDigest: imageV2,
        threadId: thread3,
        prompt:
          'Must refuse successor Turn admission inside start tx when same-image R2 commits during observeSupply',
      });
      onControlledInterrupt = async () => {
        await completeAuthorizedV2Release(resident3, 'interrupted');
      };
      let order3RevR2: string | null = null;
      let order3Injected = false;
      onObserveSupply = async () => {
        if (!order3Injected) {
          order3Injected = true;
          const headNow = await readSelectedAgentConfigurationOffMain(
            fixture.dataRoot,
            'agent_codex_host'
          );
          const r2 = await publishSameImageEdit(
            headNow!.readSet.expectedRevision,
            imageV2,
            'Same-image R2 committed during gateway.observeSupply before successor start tx'
          );
          order3RevR2 = r2.revisionId;
        }
      };

      const order3ReqId = randomUUID();
      const order3Res = (await actOp(cand3.activateInput(order3ReqId), actCtx)) as {
        configuration: { readonly revision: string } | null;
        affected: readonly { storageRef: string; expectedRevision: number; disposition: string }[];
      };
      onObserveSupply = null;
      onControlledInterrupt = null;
      expect(order3Injected).toBe(true);
      expect(observedStorageWriteRefusals).toContainEqual({
        op: 'history.turn-command.turn.start',
        code: 'conflict',
        storageCheck: 'expected-agent-config-stale',
      });
      observedStorageWriteRefusals.length = 0;
      expect(order3RevR2).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(order3Res.configuration?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(order3Res.configuration?.revision).not.toBe(order3RevR2);
      expect(order3Res.affected).toEqual([
        {
          storageRef: resident3.storageRef,
          expectedRevision: resident3.revision,
          disposition: 'fenced',
        },
      ]);
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, resident3.storageRef))?.state
      ).toBe('idle');
      expect(await listThreadTurns(history, thread3)).toHaveLength(1);
      expect(
        (
          fixture.workspace
            .prepare(
              `SELECT COUNT(*) AS n FROM idempotency_requests WHERE command_name = 'turn.start' AND request_id = ?`
            )
            .get(order3ReqId) as { n: number }
        ).n
      ).toBe(0);
      expect(
        (await readSelectedAgentConfigurationOffMain(fixture.dataRoot, 'agent_codex_host'))?.readSet
          .expectedRevision
      ).toBe(order3RevR2);

      // Order 3 post-commit control: real admitStartedTurn commits with matching expectedAgentConfig;
      // a same-image edit AFTER commit does not cancel the queued Turn, and exact replay stays effect-free.
      const startCtrlReqId = randomUUID();
      const startCtrlCommand = {
        requestId: startCtrlReqId,
        threadId: thread3,
        actor: actorRef,
        authentication: { credentialKind: 'session' as const, credentialId: env.sessionId },
        expectedAgentConfig: {
          agentId: 'agent_codex_host',
          expectedRevisionId: order3RevR2!,
          targetGeneration: seededAgent.targetGeneration,
        },
        choices: { agentId: 'agent_codex_host' },
        facts: {
          agentId: 'agent_codex_host',
          text: 'Post-commit control successor Turn',
          agentProfileId: null,
          configVersion: 1,
          captureCoverage: { scope: 'server' as const, value: 'on' as const },
        },
      };
      const firstStartCommit = await admitStartedTurn(userHistory, 'turn.start', startCtrlCommand);
      expect(firstStartCommit.replayed).toBe(false);
      expect(firstStartCommit.turn.status).toBe('pending');
      expect(await listThreadTurns(history, thread3)).toHaveLength(2);
      await publishSameImageEdit(
        order3RevR2!,
        imageV2,
        'Same-image edit AFTER real turn.start committed'
      );
      expect((await getTurn(history, firstStartCommit.turn.id))?.status).toBe('pending');
      const replayedStartCommit = await admitStartedTurn(
        userHistory,
        'turn.start',
        startCtrlCommand
      );
      expect(replayedStartCommit.replayed).toBe(true);
      expect(replayedStartCommit.turn.id).toBe(firstStartCommit.turn.id);
      expect(await listThreadTurns(history, thread3)).toHaveLength(2);
    } finally {
      writeSpy.mockRestore();
      shutdown.abort();
      await execution.stop?.();
    }
  });
});
