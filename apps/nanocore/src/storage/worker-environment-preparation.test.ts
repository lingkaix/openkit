import { createHash, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type PrepareWorkerEnvironmentRequest,
  RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  WorkerEnvironmentAuthoredCandidateArtifactSchema,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { type AgentConfigV2, AgentConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { createExecutionModule } from '../composition/execution.js';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import { initializeConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { getTurn, listThreadTurns, workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { NanoHostEffectNotEnqueuedError } from '../hosts/nanohost-effect-identity.js';
import { NanoHostObjectExchangeError } from '../hosts/nanohost-object-exchange.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { ProviderRegistry } from '../providers/registry.js';
import { mutateExecutionSandboxLifecycleOffMain } from '../runtime/execution-turn-storage-ops.js';
import type { PreparedWorkerEnvironmentImage } from '../runtime/worker-environment-runtime-effects.js';
import { prepareWorkerStorageContributor } from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { configStorageOperations } from '../storage-operations/config.js';
import {
  createWorkerEnvironmentActivation,
  parseRetainedActivationResultBody,
  publishSelectedAgentConfigurationOffMain,
} from '../worker-environments/worker-environment-activation.js';
import {
  type CreateWorkerEnvironmentPreparationInput,
  createWorkerEnvironmentPreparation,
  materializeRuntimeImage,
  parseRetainedWorkerEnvironmentCandidatePair,
  readSelectedAgentConfigurationOffMain,
  readWorkerEnvironmentTargetManifest,
  type SelectedAgentConfigurationSnapshot,
} from '../worker-environments/worker-environment-preparation.js';
import {
  acceptWorkerEnvironmentPrepareOffMain,
  checkWorkerEnvironmentPrepareOffMain,
  completeWorkerEnvironmentPrepareOffMain,
  listPendingWorkerEnvironmentPreparationsOffMain,
  readWorkerEnvironmentPreparationOffMain,
  verifyPendingWorkerEnvironmentPrepareOffMain,
} from '../worker-environments/worker-environment-storage-ops.js';
import { controlStoreFor } from './control-store.js';
import { commandInputHash } from './control-store-input.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { serverStoragePath } from './fs-layout.js';
import {
  readRevisionGenerationContextInTx,
  writeInstallationAuditIdInTx,
} from './installation-audit.js';
import { CORE_CALLER } from './storage-caller.js';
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

function makeSelectedAgentSnapshot(
  expectedRevision: string,
  imageRef = 'openkit/codex:latest',
  agentId = 'agent_codex_host'
): SelectedAgentConfigurationSnapshot {
  const doc = sampleAgentV2(imageRef, agentId);
  return {
    agentId,
    revisionId: expectedRevision,
    documentDigest: agentKindDescriptor.computeDocumentDigest(doc),
    targetGeneration: `sha256:${'f'.repeat(64)}`,
    document: doc,
    text: agentKindDescriptor.formatExportText(doc),
  };
}

function seedCoreAgentInSqlite(
  fixture: { readonly dataRoot: string; readonly core: Database.Database },
  agentDoc: AgentConfigV2
): {
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly targetGeneration: string;
} {
  writeFileSync(
    join(fixture.dataRoot, 'boot.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'server' }, null, 2),
    'utf8'
  );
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
      configuration: {
        expectedRevision,
      },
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
    // Let the first continuation hit ImageAdmissionPending and exit cleanly.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(admitCalls).toBe(1);
    expect(savedBinding).not.toBeNull();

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
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(admitCalls).toBe(admitted);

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
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(admitCalls).toBe(admitted);
      const afterBoot = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        caller,
        threadId: adminThreadId,
        turnId: accepted2.turnId,
      });
      expect(afterBoot?.state).toBe('recovery-required');
    }
  });

  it('reads and changes the selected Agent revision only outside the main thread', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId } = env;
    const expectedRevision = `sha256:${'2'.repeat(64)}`;
    const updatedRevision = `sha256:${'3'.repeat(64)}`;

    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null
    );
    const publishAgentConfig = vi.fn(async () => ({
      revisionId: updatedRevision,
      reconciled: true,
    }));

    const selected = await readWorkerEnvironmentTargetManifest(readSelectedAgentConfig, {
      configuration: { expectedRevision },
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
      configuration: { expectedRevision },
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
    const nh = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      nh.prepare(
        `INSERT INTO worker_image_settlements (
           request_id, operation, authored_artifact_id, authored_artifact_version,
           authored_content_digest, input_digest, outcome, image_digest, failure_code,
           native_environment_json, created_at, schema_version
         ) VALUES (?, 'image.acquire', ?, 1, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
      ).run(
        'f'.repeat(64),
        authoredCandidate.artifactId,
        authoredCandidate.contentDigest,
        commandInputHash(materializeRuntimeImage(authored.declaration)),
        IMAGE_DIGEST,
        new Date().toISOString()
      );
      nh.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh.close();
    }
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

    // Uncertain storage commit stays explicit rather than claiming configuration: null.
    publishAgentConfig.mockRejectedValueOnce(
      new ControlStoreWorkerError('commit-unknown', 'unknown')
    );
    await expect(
      activation.activate({ actor, caller }, { ...activationRequest, requestId: randomUUID() })
    ).rejects.toMatchObject({ code: 'recovery_required' });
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
    await endTurn(history, priorTurn.id, {
      outcome: 'completed',
      completedAt: new Date().toISOString(),
    });
    const priorAttemptId = `att_${randomUUID()}`;
    const priorQueueId = `sched_${randomUUID()}`;
    const priorNow = new Date().toISOString();
    fixture.core
      .prepare(
        `INSERT INTO scheduler_admission_entries (
           backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
           server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json,
           workspace_id, thread_id, turn_id, input_id, input_digest, requested_agent_id,
           enqueued_at, status, schema_version
         ) VALUES ('nanohost', ?, ?, ?, ?, NULL, NULL, '/workspace', '[]', ?, ?, ?, ?, ?, 'agent_codex_host', ?, 'dispatched', 1)`
      )
      .run(
        'a'.repeat(64),
        priorQueueId,
        randomUUID(),
        JSON.stringify({ kind: 'user', id: env.adminUserId }),
        fixture.workspaceId,
        workThreadId,
        priorTurn.id,
        `in_${priorTurn.id}`,
        'b'.repeat(64),
        priorNow
      );
    fixture.core
      .prepare(
        `INSERT INTO scheduler_execution_attempts (
           attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
           launch_id, input_ref, phase, disposition, created_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'accepted', ?, 1)`
      )
      .run(
        priorAttemptId,
        priorQueueId,
        fixture.workspaceId,
        workThreadId,
        priorTurn.id,
        launchId,
        `aep_${priorTurn.id}`,
        priorNow
      );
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
      participantId: `sp_${randomUUID()}`,
    });

    const initialAgentV2 = sampleAgentV2();
    const seededAgent = seedCoreAgentInSqlite(fixture, initialAgentV2);
    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );
    // Fileless S2 root: zero disk config/agents/*.agent.jsonc file exists.
    expect(existsSync(join(fixture.dataRoot, 'config', 'agents', 'codex.agent.jsonc'))).toBe(false);

    const parsedManifest = JSON.parse(sampleAgentManifestJson());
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
      agentManifests: [parsedManifest],
      workspaceConfigs: [],
      userConfigs: [],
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
        invoke: vi.fn(async () => ({})),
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
        configuration: { expectedRevision },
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

    // Insert exact worker_image_settlements row matching the prepared authored candidate.
    const nh2 = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      nh2
        .prepare(
          `INSERT INTO worker_image_settlements (
             request_id, operation, authored_artifact_id, authored_artifact_version,
             authored_content_digest, input_digest, outcome, image_digest, failure_code,
             native_environment_json, created_at, schema_version
           ) VALUES (?, 'image.acquire', ?, 1, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
        )
        .run(
          '9'.repeat(64),
          authoredCandidate.artifactId,
          authoredCandidate.contentDigest,
          commandInputHash(
            materializeRuntimeImage({
              kind: 'reference',
              pullPolicy: 'if-not-present',
              ref: 'openkit/codex:latest',
            })
          ),
          IMAGE_DIGEST,
          new Date().toISOString()
        );
      nh2.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2.close();
    }

    // Activate with replaceNow: MUST resolve subscription supply exclusively via async gateway.observeSupply!
    const activated = (await actOp(
      {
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
      },
      { kind: 'public', actor, actorRef: { kind: 'user', id: env.adminUserId }, caller } as never
    )) as {
      affected: readonly { storageRef: string; disposition: string }[];
      configuration: { readonly revision: string } | null;
    };
    shutdown.abort();
    await execution.stop?.();

    expect(activated.configuration?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(activated.configuration?.revision).not.toBe(expectedRevision);
    expect(activated.affected).toHaveLength(1);
    expect(observeSupply).toHaveBeenCalled();
    expect(observedSubscriptionSpy).toHaveBeenCalled();
    expect(syncSubscriptionSpy).not.toHaveBeenCalled();
    expect(syncCredentialSpy).not.toHaveBeenCalled();

    // Committed revision persisted in Core SQLite with real decision + Audit and zero disk files.
    const persistedAfter = await readSelectedAgentConfigurationOffMain(
      fixture.dataRoot,
      'agent_codex_host'
    );
    expect(persistedAfter?.revisionId).toBe(activated.configuration?.revision);
    expect(persistedAfter?.document.runtime.image).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    });
    expect(existsSync(join(fixture.dataRoot, 'config', 'agents', 'codex.agent.jsonc'))).toBe(false);

    // Successor Turn was durably admitted on workThreadId with the replaceNow prompt!
    const turns = await listThreadTurns(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller),
      workThreadId
    );
    expect(turns.some((turn) => turn.agentId === 'agent_codex_host')).toBe(true);
  });

  it('ends a background preparation as failed with its real reason on a lasting admission refusal, while transient refusal stays pending (dockerfile-limit-1225)', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, adminThreadId } = env;
    const expectedRevision = `sha256:${'2'.repeat(64)}`;
    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null
    );

    let mode: 'lasting' | 'transient' = 'lasting';
    const lastingReason =
      'Dockerfile input is 300000 UTF-8 bytes, exceeding the 262144-byte limit.';
    const imageObjects = {
      waitForReady: vi.fn(async () => {}),
      describe: vi.fn((_op: 'image.acquire' | 'image.build') => ({
        spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
      })),
      read: vi.fn(async () => null),
      admit: vi.fn(async () => {
        if (mode === 'lasting') {
          throw new NanoHostObjectExchangeError(400, 'nanohost_build_input_invalid', lastingReason);
        }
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
        configuration: { expectedRevision },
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
        configuration: { expectedRevision },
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
    await new Promise((resolve) => setTimeout(resolve, 150));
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
    await new Promise((resolve) => setTimeout(resolve, 50));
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
      configuration: { expectedRevision },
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

    let observed: Awaited<ReturnType<typeof preparation.observe>>;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      observed = await preparation.observe(
        { actor, caller },
        {
          workspaceId: accepted.workspaceId,
          threadId: adminThreadId,
          turnId: accepted.turnId,
        }
      );
      if (observed && observed.preparation.state !== 'pending') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(observed?.preparation).toEqual({ state: 'failed' });
    expect(observed?.turn.status).toBe('failed');
    expect(observed?.turn.error?.message).toContain('300000');
    expect(observed?.turn.error?.message).toContain('262144');
    shutdown.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it('keeps a preparation pending when Host store stays busy until deadline (nanohost_object_write_cancelled) and resolves on next resume', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, adminThreadId } = env;
    const expectedRevision = `sha256:${'4'.repeat(64)}`;
    const readSelectedAgentConfig = vi.fn(async (agentId: string) =>
      agentId === 'agent_codex_host' ? makeSelectedAgentSnapshot(expectedRevision) : null
    );

    let storeBusy = true;
    let admittedRecord: Awaited<
      ReturnType<CreateWorkerEnvironmentPreparationInput['imageObjects']['read']>
    > = null;
    const imageObjects: CreateWorkerEnvironmentPreparationInput['imageObjects'] = {
      waitForReady: vi.fn(async () => {}),
      describe: vi.fn((_op: 'image.acquire' | 'image.build') => ({
        spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
      })),
      read: vi.fn(async () => admittedRecord),
      admit: vi.fn(async (binding) => {
        if (storeBusy) {
          throw new NanoHostObjectExchangeError(
            409,
            'nanohost_object_write_cancelled',
            'NanoHost desired-object write timed out before commit because storage remained busy.'
          );
        }
        admittedRecord = {
          objectId: binding.objectId,
          targetId: 'nh_target_1',
          kind: 'image',
          spec: binding.spec,
          settlementMeta: binding.settlementMeta,
          settledAt: '2026-12-25T18:25:00.000Z',
          lastStatus: {
            id: binding.objectId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: IMAGE_DIGEST },
          },
        };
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

    const accepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: { expectedRevision },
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

    await new Promise((resolve) => setTimeout(resolve, 150));
    const whileBusy = await preparation.observe(
      { actor, caller },
      {
        workspaceId: accepted.workspaceId,
        threadId: adminThreadId,
        turnId: accepted.turnId,
      }
    );
    expect(whileBusy?.preparation).toEqual({ state: 'pending' });
    expect(whileBusy?.turn.status).toBe('running');

    // Once storage is no longer busy, the next resume completes and resolves the preparation.
    storeBusy = false;
    await preparation.resumePendingInWorkspaces([fixture.workspaceId]);

    let resolved: Awaited<ReturnType<typeof preparation.observe>>;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      resolved = await preparation.observe(
        { actor, caller },
        {
          workspaceId: accepted.workspaceId,
          threadId: adminThreadId,
          turnId: accepted.turnId,
        }
      );
      if (resolved && resolved.preparation.state !== 'pending') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(resolved?.preparation.state).toBe('resolved');
    shutdown.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it('refuses stale equal-content A->B->A revisions, wrong-Agent and historic fileId candidates while keeping historic evidence readable and persisting committed activation across restart', async () => {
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

    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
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

    // Wrong Agent target and retired fileId input refuse without effect.
    await expect(
      preparation.accept(
        { actor, caller },
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: { expectedRevision: revA1 },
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
            expectedRevision: revA1,
            fileId: 'agents/codex.agent.jsonc',
          } as unknown as { expectedRevision: string },
          declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
          replaceNow: null,
          requestId: randomUUID(),
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toThrow();

    // Prepare candidate bound to revA1, then edit A -> B -> equal-content A (revA2).
    const stalePrepAccepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: { expectedRevision: revA1 },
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
    const beforeB = await readSelectedAgentConfig('agent_codex_host');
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
        expectedRevisionId: revA1,
        text: agentKindDescriptor.formatExportText(docB),
        remove: false,
        reason: 'Switch to B',
        targetGeneration: beforeB!.targetGeneration,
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
        expectedRevisionId: revB,
        text: agentKindDescriptor.formatExportText(docA),
        remove: false,
        reason: 'Return to equal-content A',
        targetGeneration: beforeB!.targetGeneration,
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
          configuration: { expectedRevision: revA1 },
          confirmation: staleResult.activationConfirmation,
          replaceNow: null,
          requestId: randomUUID(),
          resolvedCandidate: staleResult.resolvedCandidate,
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    expect((await readSelectedAgentConfig('agent_codex_host'))?.revisionId).toBe(revA2);

    // Historic pre-9007 candidate stays readable as immutable evidence, never authorizes current recovery/activation,
    // and never replays for a current-shape prepare with the same requestId.
    const historicRequestId = randomUUID();
    const historicAuthored = RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema.parse({
      affectedStorage: [],
      configuration: { expectedRevision: revA2, fileId: 'agents/codex.agent.jsonc' },
      declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
      kind: 'worker-environment-authored-candidate',
      replaceNow: null,
      schemaVersion: 1,
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    });
    const historicAccepted = await acceptWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      requestId: historicRequestId,
      authoredBody: historicAuthored as unknown as WorkerEnvironmentAuthoredCandidateArtifact,
      credentialRef: { kind: 'session', id: env.sessionId },
      semanticInput: {
        administrationThreadId: adminThreadId,
        configuration: historicAuthored.configuration,
        declaration: historicAuthored.declaration,
        mode: 'prepare',
        replaceNow: null,
        requestId: historicRequestId,
        target: historicAuthored.target,
      },
    });
    const historicAuthoredRef = {
      artifactId: historicAccepted.authoredArtifactId,
      artifactVersion: 1 as const,
      contentDigest: `sha256:${createHash('sha256').update(JSON.stringify(historicAuthored)).digest('hex')}`,
    };
    const historicResolvedBody = {
      affectedStorage: [],
      authoredCandidate: historicAuthoredRef,
      configuration: historicAuthored.configuration,
      image: staleResult.image,
      kind: 'worker-environment-resolved-candidate' as const,
      replaceNow: null,
      schemaVersion: 1 as const,
      target: historicAuthored.target,
    };
    await completeWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      userId: env.adminUserId,
      threadId: adminThreadId,
      turnId: historicAccepted.turnId,
      requestId: historicRequestId,
      authoredCandidate: historicAuthoredRef,
      resolvedBody: historicResolvedBody as never,
    });
    const rawHistoric = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      turnId: historicAccepted.turnId,
    });
    expect(rawHistoric?.state).toBe('resolved');
    if (rawHistoric?.state !== 'resolved') throw new Error('expected raw historic resolved pair');
    const decodedHistoric = parseRetainedWorkerEnvironmentCandidatePair(rawHistoric.pair);
    expect(decodedHistoric.isLegacy).toBe(true);
    expect(decodedHistoric.authored.configuration).toEqual({
      expectedRevision: revA2,
      fileId: 'agents/codex.agent.jsonc',
    });
    const historicResultJson = JSON.stringify({
      affected: [],
      configuration: { fileId: 'agents/codex.agent.jsonc', revision: revA2 },
      replaceNow: null,
      requestId: randomUUID(),
      resolvedCandidate: rawHistoric.pair.resolvedCandidate,
      target: { agentId: 'agent_codex_host', kind: 'agent' },
    });
    expect(parseRetainedActivationResultBody(historicResultJson).configuration).toEqual({
      fileId: 'agents/codex.agent.jsonc',
      revision: revA2,
    });
    expect(
      await preparation.observe(
        { actor, caller },
        {
          workspaceId: fixture.workspaceId,
          threadId: adminThreadId,
          turnId: historicAccepted.turnId,
        }
      )
    ).toBeUndefined();
    await expect(
      preparation.readResolved({ actor, caller }, rawHistoric.pair.resolvedCandidate)
    ).rejects.toMatchObject({ code: 'candidate_conflict' });
    await expect(
      preparation.recover(
        { actor, caller },
        {
          mode: 'recover',
          administrationThreadId: adminThreadId,
          recoverFrom: historicAuthoredRef,
          requestId: randomUUID(),
        }
      )
    ).rejects.toMatchObject({ code: 'candidate_conflict' });
    await expect(
      preparation.accept(
        { actor, caller },
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: { expectedRevision: revA2 },
          declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:v3' },
          replaceNow: null,
          requestId: historicRequestId,
          target: { kind: 'agent', agentId: 'agent_codex_host' },
        }
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // Fresh candidate bound to current revA2 activates cleanly through ordered applyTextCore and survives restart.
    const freshPrepAccepted = await preparation.accept(
      { actor, caller },
      {
        mode: 'prepare',
        administrationThreadId: adminThreadId,
        configuration: { expectedRevision: revA2 },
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

    const nh = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      nh.prepare(
        `INSERT INTO worker_image_settlements (
           request_id, operation, authored_artifact_id, authored_artifact_version,
           authored_content_digest, input_digest, outcome, image_digest, failure_code,
           native_environment_json, created_at, schema_version
         ) VALUES (?, 'image.acquire', ?, 1, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
      ).run(
        'e'.repeat(64),
        freshResult.authoredCandidate.artifactId,
        freshResult.authoredCandidate.contentDigest,
        commandInputHash(
          materializeRuntimeImage({
            kind: 'reference',
            pullPolicy: 'if-not-present',
            ref: 'openkit/codex:v3',
          })
        ),
        IMAGE_DIGEST,
        new Date().toISOString()
      );
      nh.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh.close();
    }

    const activated = await activation.activate(
      { actor, actorRef, caller },
      {
        affectedStorage: [],
        configuration: { expectedRevision: revA2 },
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

    // Verify real linked permission_decisions + audit_events committed in Core SQLite and survive fresh read.
    const committedRow = fixture.core
      .prepare(
        `SELECT revision_id, predecessor_id, decision_id, audit_event_id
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
        }
      | undefined;
    expect(committedRow?.predecessor_id).toBe(revA2);
    expect(committedRow?.decision_id).toBeTruthy();
    expect(committedRow?.audit_event_id).toBeTruthy();
    const afterRestart = await readSelectedAgentConfigurationOffMain(
      fixture.dataRoot,
      'agent_codex_host'
    );
    expect(afterRestart?.revisionId).toBe(activated.configuration!.revision);
    expect(afterRestart?.document.runtime.image).toEqual({
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    });
    shutdown.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});
