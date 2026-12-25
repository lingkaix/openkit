// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordUnavailableWorkerFiles } from '../runtime/workspace-snapshot-chain.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  openWorkers,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { PATIENCE } from '../test-support/worker-files.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { executionCaptureKey } from './execution-turn-storage-ops.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  openCoreDbBesideCore,
  openWorkspaceDbBesideCore,
} from './test-support/databases-beside-core.js';
import { recordWorkspaceApplyPlanInDb } from './workspace-apply-plan-records.js';
import { recordWorkspaceApplyResult } from './workspace-apply-result-records.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
} from './workspace-materialization-records.js';
import { recordWorkspaceReconciliationRecord } from './workspace-reconciliation-records.js';
import { recordWorkspaceSyncReview } from './workspace-stage-review-records.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * #1114 storage-owner contract: unknown-Thread sync records fail closed across every sync list,
 * review decision, and attention source, and private-Thread recovery, quarantine, and
 * backend-handle records stay hidden from unauthorized Workspace members.
 */

describe('#1114 Workspace sync fail-closed and recovery visibility contract (B3 + S-2 + N1-A1)', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;

  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  });

  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  it('fails closed on workspace sync records whose producing Thread cannot be determined (B3 + S-2)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner, member, administrator } = seed.team;
    const now = new Date().toISOString();
    const inputSnapshotId = 'wis_orphan_unknown_01';
    const materializationId = 'wmr_orphan_unknown_01';
    const changeSetId = 'wcs_orphan_unknown_01';
    const reviewId = 'wsr_orphan_unknown_01';
    const applyPlanId = 'wsp_orphan_unknown_01';
    const applyResultId = 'war_orphan_unknown_01';
    const artifactId = allocateEntityId('ar');

    // Seed orphan sync records with no collection, no artifact origin, and no Thread evidence.
    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      recordWorkspaceInputSnapshot(tx, {
        id: inputSnapshotId,
        workspaceId,
        resourceId: 'work-slot:orphan',
        resourceKind: 'filesystem',
        strategy: 'filesystem',
        pathScope: [],
        writableRoots: [],
        ignoredPaths: [],
        generatedFiles: [],
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        backend: { kind: 'openshell', label: 'NanoHost Sandbox', capabilitySummary: [] },
        createdAt: now,
      });
      recordWorkspaceMaterializationRecord(tx, {
        id: materializationId,
        inputSnapshotId,
        workspaceId,
        backendKind: 'openshell',
        packageSnapshotId: 'pkg_orphan',
        workerSessionId: 'sbx_orphan',
        strategy: 'filesystem',
        materializedRootRef: 'work-slot://orphan',
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        policyDigest: `sha256:${'0'.repeat(64)}`,
        readinessEvidence: [],
        createdAt: now,
      });
      recordWorkspaceSyncReview(wsDb, {
        item: {
          artifactId,
          changeSet: {
            id: changeSetId,
            materializationRecordId: materializationId,
            inputSnapshotId,
            workspaceId,
            resourceId: 'work-slot:orphan',
            strategy: 'filesystem',
            base: { commit: null, contentDigest: 'a'.repeat(40) },
            head: { commit: null, contentDigest: 'b'.repeat(40) },
            changedPaths: [{ path: 'unknown/secret.txt', status: 'added', binary: false }],
            patch: null,
            bundle: null,
            artifactIds: [artifactId],
            evidenceRefs: [],
            redaction: { status: 'no-sensitive-content-found', notes: [] },
            createdAt: now,
          },
          patchPayload: null,
          review: {
            id: reviewId,
            changeSetId,
            workspaceId,
            status: 'pending',
            staging: { strategy: 'filesystem_staging', ref: 'orphan-ref' },
            diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
            riskSummary: 'Orphan change with unknown thread.',
            validation: [],
            actionCenterRowId: `workspace-review:${reviewId}`,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      recordWorkspaceApplyPlanInDb(wsDb, {
        id: applyPlanId,
        workspaceId,
        reviewId,
        changeSetId,
        strategy: 'filesystem',
        approvalState: 'approved',
        plannedWrites: ['unknown/secret.txt'],
        baselineChecks: [],
        pathConflicts: [],
        binaryRisks: [],
        permissionChanges: [],
        policyChecks: [],
        createdAt: now,
      });
      recordWorkspaceApplyResult(wsDb, {
        requestId: randomUUID(),
        result: {
          id: applyResultId,
          workspaceId,
          reviewId,
          changeSetId,
          status: 'applied',
          appliedPaths: ['unknown/secret.txt'],
          skippedPaths: [],
          conflictRecords: [],
          verification: [],
          commitIds: [],
          appliedAt: now,
        },
      });
    } finally {
      wsDb.sqlite.close();
    }

    // No user caller (member, owner, or administrator) may read or decide records with unknown Thread.
    for (const person of [member, owner, administrator]) {
      expect(
        ok(await core.call('sync.review-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.staged-review-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.change-set-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.output-manifest-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.input-snapshot-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.materialization-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.apply-plan-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      expect(
        ok(await core.call('sync.apply-result-list', { workspaceId }, person.session)).items
      ).toEqual([]);
      const attention = ok(await core.call('attention.list', { workspaceId }, person.session));
      expect(
        attention.items.some(
          (row: { source?: { reviewId?: string } }) => row.source?.reviewId === reviewId
        )
      ).toBe(false);
      expect([403, 404]).toContain(
        (await core.call('sync.review-read', { workspaceId, reviewId }, person.session)).status
      );
      expect([403, 404]).toContain(
        (await core.call('sync.apply-result-read', { workspaceId, applyResultId }, person.session))
          .status
      );
      const decideReqId = randomUUID();
      expect([403, 404]).toContain(
        (
          await core.call(
            'sync.review-decide',
            { workspaceId, reviewId, decision: 'rejected', requestId: decideReqId },
            person.session,
            decideReqId
          )
        ).status
      );
    }
  }, 120_000);

  it('hides private Thread and unknown-Thread recovery, quarantine, and backend-handle records and refuses recovery decisions with not_found (N1-A1)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner, member, administrator } = seed.team;
    const now = new Date().toISOString();

    const privateThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Private recovery thread', visibility: 'private' },
        owner.session
      )
    ).id as string;
    const msgReqId = randomUUID();
    const appended = ok(
      await core.call(
        'thread.message-append',
        {
          workspaceId,
          threadId: privateThreadId,
          text: 'Private work for recovery test',
          requestId: msgReqId,
        },
        owner.session,
        msgReqId
      )
    );
    const privateTurnId = appended.turnId as string;

    const privateCollectionId = 'col_private_recovery_01';
    const privateRecId = `wrr_capture_${privateCollectionId}`;
    const orphanRecId = 'wrr_orphan_unknown_01';
    const privateMatId = 'wmr_private_rec_01';
    const privateSnapId = 'wis_private_rec_01';
    const privateChangeSetId = 'wcs_private_rec_01';
    const backendHandleId = 'bwh_private_rec_01';
    const quarantineId = 'wqr_orphan_unknown_01';

    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };

      // 1. Private Thread capture recovery record (holds collection identity with threadId + turnId).
      recordWorkspaceReconciliationRecord(tx, {
        id: privateRecId,
        workspaceId,
        triggerReason: 'restart',
        affectedRecordIds: ['att_private_01', 'launch_private_01', 'pkg_private_01'],
        backendHandleSummary: {
          attemptId: 'att_private_01',
          backendSessionId: 'sbx_private_01',
          sandboxBindingRef: 'sbr_private_01',
          identity: {
            workspaceId,
            storageRef: allocateEntityId('wst'),
            scopeDigest: `sha256:${'5'.repeat(64)}`,
            workSlot: 'private-slot',
            attachmentGeneration: 1,
            sandboxId: allocateEntityId('sbxi'),
            collectionId: privateCollectionId,
            launchId: allocateEntityId('launch'),
            threadId: privateThreadId,
            turnId: privateTurnId,
            packageSnapshotId: 'pkg_private_01',
          },
          candidateDigest: null,
        },
        backendReachability: { status: 'unavailable', checkedAt: now, detail: 'Host restarted.' },
        collectedOutputManifestIds: [],
        evidenceBundleIds: [],
        quarantineRefs: [],
        stateBefore: 'requires-human',
        stateAfter: 'requires-human',
        requiredHumanDecision: 'Abandon private capture recovery.',
        retentionDecision: 'retain-backend',
        startedAt: now,
        finishedAt: null,
      });

      // 2. Orphan recovery record with no determinable Thread (must fail closed for everyone).
      recordWorkspaceReconciliationRecord(tx, {
        id: orphanRecId,
        workspaceId,
        triggerReason: 'manual',
        affectedRecordIds: [],
        backendHandleSummary: {},
        backendReachability: { status: 'unknown', checkedAt: now, detail: null },
        collectedOutputManifestIds: [],
        evidenceBundleIds: [],
        quarantineRefs: [],
        stateBefore: 'requires-human',
        stateAfter: 'requires-human',
        requiredHumanDecision: 'Orphan recovery.',
        retentionDecision: 'retain-backend',
        startedAt: now,
        finishedAt: null,
      });

      // 3. Backend handle linked to a materialization of the private Thread.
      recordWorkspaceInputSnapshot(tx, {
        id: privateSnapId,
        workspaceId,
        resourceId: 'work-slot:private-slot',
        resourceKind: 'filesystem',
        strategy: 'filesystem',
        pathScope: [],
        writableRoots: [],
        ignoredPaths: [],
        generatedFiles: [],
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        backend: { kind: 'openshell', label: 'NanoHost Sandbox', capabilitySummary: [] },
        createdAt: now,
      });
      recordWorkspaceMaterializationRecord(tx, {
        id: privateMatId,
        inputSnapshotId: privateSnapId,
        workspaceId,
        backendKind: 'openshell',
        packageSnapshotId: 'pkg_private_01',
        workerSessionId: 'sbx_private_01',
        strategy: 'filesystem',
        materializedRootRef: 'work-slot://private-slot',
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        policyDigest: `sha256:${'5'.repeat(64)}`,
        readinessEvidence: [{ kind: 'thread', ref: privateThreadId }],
        createdAt: now,
      });
      wsDb.sqlite
        .prepare(
          `INSERT INTO workspace_change_sets (
             change_set_id, workspace_id, input_snapshot_id, materialization_record_id,
             resource_id, strategy, payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, ?, 'work-slot:private-slot', 'filesystem', ?, ?, ?, 1)`
        )
        .run(
          privateChangeSetId,
          workspaceId,
          privateSnapId,
          privateMatId,
          JSON.stringify({
            id: privateChangeSetId,
            materializationRecordId: privateMatId,
            inputSnapshotId: privateSnapId,
            workspaceId,
            resourceId: 'work-slot:private-slot',
            strategy: 'filesystem',
            base: { commit: null, contentDigest: 'a'.repeat(40) },
            head: { commit: null, contentDigest: 'b'.repeat(40) },
            changedPaths: [{ path: 'private/notes.md', status: 'added', binary: false }],
            patch: null,
            bundle: null,
            artifactIds: [],
            evidenceRefs: [{ kind: 'thread', ref: privateThreadId }],
            redaction: { status: 'no-sensitive-content-found', notes: [] },
            createdAt: now,
          }),
          now,
          now
        );
      wsDb.sqlite
        .prepare(
          `INSERT INTO backend_workspace_handles (
             backend_workspace_handle_id, workspace_id, materialization_record_id,
             backend_kind, package_snapshot_id, worker_session_id, payload_json,
             created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, 'openshell', 'pkg_private_01', 'sbx_private_01', ?, ?, ?, 1)`
        )
        .run(
          backendHandleId,
          workspaceId,
          privateMatId,
          JSON.stringify({
            id: backendHandleId,
            workspaceId,
            materializationRecordId: privateMatId,
            backendKind: 'openshell',
            packageSnapshotId: 'pkg_private_01',
            workerSessionId: 'sbx_private_01',
            transportRefs: [],
            cleanupStatus: 'retained',
            retention: 'retain-for-debug',
            createdAt: now,
            updatedAt: now,
          }),
          now,
          now
        );

      // 4. Orphan quarantine record with no determinable Thread (must fail closed for everyone).
      wsDb.sqlite
        .prepare(
          `INSERT INTO workspace_quarantine_records (
             quarantine_record_id, workspace_id, failure_kind, resolution, payload_json,
             created_at, updated_at, resolved_at, schema_version
           ) VALUES (?, ?, 'lineage_mismatch', 'pending', ?, ?, ?, NULL, 1)`
        )
        .run(
          quarantineId,
          workspaceId,
          JSON.stringify({
            id: quarantineId,
            workspaceId,
            lifecycleRecordIds: ['unknown_rec_01'],
            failureKind: 'lineage_mismatch',
            storageRef: 'quarantine/item.bin',
            retentionClass: 'restricted-evidence',
            requiredHumanDecision: 'Inspect unknown quarantine.',
            resolution: 'pending',
            createdAt: now,
            updatedAt: now,
            resolvedAt: null,
          }),
          now,
          now
        );
    } finally {
      wsDb.sqlite.close();
    }

    // Member who cannot read owner's private Thread sees zero reconciliations, zero attention rows,
    // zero backend handles, zero quarantines, and gets 404 not_found on sync.recovery-decide.
    expect(
      ok(await core.call('sync.reconciliation-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    const memberAttention = ok(await core.call('attention.list', { workspaceId }, member.session));
    expect(
      memberAttention.items.some(
        (row: { source?: { type?: string } }) => row.source?.type === 'workspace_recovery'
      )
    ).toBe(false);
    expect(
      ok(await core.call('sync.backend-handle-list', { workspaceId }, member.session)).items
    ).toEqual([]);
    expect(
      ok(await core.call('sync.quarantine-list', { workspaceId }, member.session)).items
    ).toEqual([]);

    const memberAbandonReq = randomUUID();
    const memberAbandon = await core.call(
      'sync.recovery-decide',
      {
        workspaceId,
        reconciliationRecordId: privateRecId,
        decision: 'abandon',
        requestId: memberAbandonReq,
      },
      member.session,
      memberAbandonReq
    );
    expect(memberAbandon.status).toBe(404);
    expect(memberAbandon.body.code).toBe('not_found');

    // Owner sees ONLY their private Thread's reconciliation (never the unknown-Thread orphan),
    // sees zero orphan quarantines, gets 404 on deciding the orphan, and CAN abandon their own.
    const ownerReconciliations = ok(
      await core.call('sync.reconciliation-list', { workspaceId }, owner.session)
    ).items;
    expect(ownerReconciliations.map((r: { id: string }) => r.id)).toEqual([privateRecId]);

    const ownerAttention = ok(await core.call('attention.list', { workspaceId }, owner.session));
    expect(
      ownerAttention.items
        .filter((row: { source?: { type?: string } }) => row.source?.type === 'workspace_recovery')
        .map(
          (row: { source: { reconciliationRecordId: string } }) => row.source.reconciliationRecordId
        )
    ).toEqual([privateRecId]);

    expect(
      ok(await core.call('sync.quarantine-list', { workspaceId }, owner.session)).items
    ).toEqual([]);

    const ownerOrphanReq = randomUUID();
    const ownerOrphanDecide = await core.call(
      'sync.recovery-decide',
      {
        workspaceId,
        reconciliationRecordId: orphanRecId,
        decision: 'abandon',
        requestId: ownerOrphanReq,
      },
      owner.session,
      ownerOrphanReq
    );
    expect(ownerOrphanDecide.status).toBe(404);

    // Administrator sees the private Thread's backend handle and reconciliation (and NOT the orphan).
    expect(
      ok(
        await core.call('sync.backend-handle-list', { workspaceId }, administrator.session)
      ).items.map((h: { id: string }) => h.id)
    ).toEqual([backendHandleId]);
    expect(
      ok(
        await core.call('sync.reconciliation-list', { workspaceId }, administrator.session)
      ).items.map((r: { id: string }) => r.id)
    ).toEqual([privateRecId]);

    // Owner abandons their own private recovery record -> succeeds cleanly.
    const ownerAbandonReq = randomUUID();
    const ownerAbandon = ok(
      await core.call(
        'sync.recovery-decide',
        {
          workspaceId,
          reconciliationRecordId: privateRecId,
          decision: 'abandon',
          requestId: ownerAbandonReq,
        },
        owner.session,
        ownerAbandonReq
      )
    );
    expect(ownerAbandon.reconciliationRecord.stateAfter).toBe('unrecoverable');
  }, 120_000);

  it('refuses accepting a review while an open collect transfer or uncollected attempt belongs to the slot, including unavailable-history and not_accepted-choice follow-up Turns (A1)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const now = new Date().toISOString();

    const createThread = async (name: string) =>
      ok(
        await core.call(
          'thread.create',
          { workspaceId, name, visibility: 'workspace' },
          owner.session
        )
      ).id as string;

    const appendTurn = async (threadId: string, text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };

    const thread1 = await createThread('Slot owner Thread T1');
    const thread2Unavailable = await createThread('Follow-up Thread T2 with unavailable files');
    const thread3NotAccepted = await createThread('Follow-up Thread T3 stopped before message');
    const t1Turn1 = await appendTurn(thread1, 'T1 Turn 1 edits file');
    const t1Turn2 = await appendTurn(thread1, 'T1 Turn 2 uncollected');
    const t2Turn1 = await appendTurn(thread2Unavailable, 'T2 Turn 1 unavailable');
    const t2Turn2 = await appendTurn(thread2Unavailable, 'T2 Turn 2 no choice');
    const t3Turn1 = await appendTurn(thread3NotAccepted, 'T3 Turn 1 not_accepted');
    const t3Turn2 = await appendTurn(thread3NotAccepted, 'T3 Turn 2 no choice');

    const storageRef = allocateEntityId('wst');
    const scopeDigest = `sha256:${'9'.repeat(64)}`;
    const workSlot = 'slot-a1-guard';
    const sandboxId = allocateEntityId('sbxi');
    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const head1 = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };

    const client = getCoreStorageClient(core.dataRoot);
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const t1Launch1 = allocateEntityId('launch');
    const id1 = {
      workspaceId,
      storageRef,
      scopeDigest,
      workSlot,
      attachmentGeneration: 1,
      sandboxId,
      collectionId: 'col_a1_t1_1',
      launchId: t1Launch1,
      threadId: thread1,
      turnId: t1Turn1,
      packageSnapshotId: 'pkg_a1_1',
    };
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: id1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: id1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });
    const diff1 = Buffer.from(
      'diff --git a/a1.txt b/a1.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n--- /dev/null\n+++ b/a1.txt\n@@ -0,0 +1 @@\n+guard\n'
    );
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id1,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: base,
          head: head1,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff1).digest('hex')}`,
          byteLength: diff1.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff1,
    });

    const reviewId = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: thread1, turnId: t1Turn1 },
        owner.session
      )
    ).review.reviewId as string;

    const withCoreDb = (fn: (coreDb: ReturnType<typeof openCoreDbBesideCore>) => void) => {
      const coreDb = openCoreDbBesideCore(core.dataRoot);
      try {
        fn(coreDb);
      } finally {
        coreDb.sqlite.close();
      }
    };

    const insertAdmissionAndAttempt = (
      coreDb: ReturnType<typeof openCoreDbBesideCore>,
      opts: {
        queueEntryId: string;
        attemptId: string;
        threadId: string;
        turnId: string;
        launchId: string | null;
        disposition: 'not_accepted' | 'accepted' | 'unknown';
        phase: 'open' | 'closing' | 'closed';
        choice: unknown;
      }
    ) => {
      coreDb.sqlite
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             schema_version, backend_id, input_hash, queue_entry_id, request_id,
             trigger_actor_json, server_admin_token_id, credential_ref_json,
             workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
             input_id, input_digest, worker_storage_choice_json, requested_agent_id,
             profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
           ) VALUES (1, 'nanohost', ?, ?, NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, ?, 'worker', NULL, NULL, NULL, ?, 'admitted', NULL)`
        )
        .run(
          `hash_${opts.queueEntryId}`,
          opts.queueEntryId,
          JSON.stringify({ kind: 'user', id: owner.userId }),
          workspaceId,
          opts.threadId,
          opts.turnId,
          '0'.repeat(64),
          opts.choice ? JSON.stringify(opts.choice) : null,
          now
        );
      coreDb.sqlite
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at, input_obligations_json, loopback_digests_json
           ) VALUES (1, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, ?, NULL, NULL)`
        )
        .run(
          opts.attemptId,
          opts.queueEntryId,
          workspaceId,
          opts.threadId,
          opts.turnId,
          opts.launchId,
          opts.phase,
          opts.disposition,
          now
        );
    };

    const tryAccept = async () => {
      const reqId = randomUUID();
      return core.call(
        'sync.review-decide',
        { workspaceId, reviewId, decision: 'accepted', requestId: reqId },
        owner.session,
        reqId
      );
    };

    const { default: Database } = await import('better-sqlite3');
    const { serverStoragePath } = await import('./fs-layout.js');
    const sandboxBindingRef = `bind_${sandboxId}`;
    const hostTargetId = 'tgt_a1_guard';
    const seedOpenSandboxMember = (opts: {
      attemptId: string;
      threadId: string;
      turnId: string;
      launchId: string;
      packageSnapshotId: string;
    }) => {
      const nhDb = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nhDb
          .prepare(
            `INSERT OR IGNORE INTO nanohost_runtime_targets (
               target_id, identity_id, deployment_id, connection_generation,
               predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
               observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
               lifecycle_state, reattach_pending
             ) VALUES (?, 'id_a1_guard', 'dep_a1', 1, 0, 1, 0, 'epoch_a1', ?, ?, 1, NULL, NULL, 'Online', 0)`
          )
          .run(hostTargetId, 'b'.repeat(64), now);
        nhDb
          .prepare(
            `INSERT OR IGNORE INTO worker_storage_bindings (
               storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
               layout_digest, layout_family, layout_version, platform_os, platform_architecture,
               owner_uid, owner_gid, working_directory, targets_json, revision,
               attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
               created_at, updated_at, purged_at, schema_version, writer_hold
             ) VALUES (?, ?, 'dep_a1', ?, ?, ?, NULL, NULL, 'linux', 'x64', 1000, 1000, '/work', '[]', 1, 1, 'attached', ?, ?, ?, ?, NULL, 1, 0)`
          )
          .run(
            storageRef,
            hostTargetId,
            workspaceId,
            scopeDigest,
            scopeDigest,
            workSlot,
            sandboxBindingRef,
            now,
            now
          );
        nhDb
          .prepare(
            `INSERT OR IGNORE INTO sandbox_runtime_records (
               sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
               sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
               image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
               lifecycle_state, health_state, drain_state, cleanup_state,
               created_at, updated_at, membership_revision, whole_retirement_pinned
             ) VALUES (?, ?, 'epoch_a1', ?, ?, 'compat_a1', 'sha256:img', 'default', 2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?, 1, 0)`
          )
          .run(sandboxId, hostTargetId, sandboxBindingRef, `int_${sandboxId}`, now, now);
        nhDb
          .prepare(
            `INSERT OR REPLACE INTO sandbox_participants (
               workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
               agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
               principal_id, role, sharing_group, exposure_digest, exposure_version,
               physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
               attempt_id, harness_handle_id, harness_instance_id, harness_sequence,
               volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
               state, schema_version
             ) VALUES (?, 1, ?, ?, ?, 'worker', ?, ?, ?, 1, ?, 'worker', 'grp_a1', ?, '1', 'grp_a1', ?, ?, ?, ?, ?, 'hinst_a1', 1, ?, 1, ?, 1, ?, 'claimed', 1)`
          )
          .run(
            workspaceId,
            `sbx_${sandboxId}`,
            sandboxId,
            `part_${opts.attemptId}`,
            opts.threadId,
            opts.turnId,
            opts.attemptId,
            owner.userId,
            'f'.repeat(64),
            opts.launchId,
            'e'.repeat(64),
            `worker_backend_sessions:${opts.attemptId}`,
            opts.attemptId,
            `hnd_${opts.attemptId}`,
            `vol_${storageRef}`,
            storageRef,
            workSlot
          );
        nhDb
          .prepare(
            `INSERT OR REPLACE INTO worker_backend_sessions (
               schema_version, attempt_id, workspace_id, thread_id, turn_id, launch_id,
               package_snapshot_id, backend_kind, deployment_id, runtime_target_id,
               origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
               backend_session_id, staging_directory_ref, workspace_handoff_state,
               state, created_at, updated_at
             ) VALUES (1, ?, ?, ?, ?, ?, ?, 'nanohost', 'dep_a1', ?, 'epoch_a1', '{}', ?, ?, '/tmp/stage', 'pending', 'running', ?, ?)`
          )
          .run(
            opts.attemptId,
            workspaceId,
            opts.threadId,
            opts.turnId,
            opts.launchId,
            opts.packageSnapshotId,
            hostTargetId,
            sandboxBindingRef,
            sandboxId,
            now,
            now
          );
      } finally {
        nhDb.close();
      }
    };

    // Case (c2): Uncollected member on T1 in the open Sandbox blocks accept and names turnId.
    const t1Launch2 = allocateEntityId('launch');
    withCoreDb((coreDb) => {
      insertAdmissionAndAttempt(coreDb, {
        queueEntryId: 'qe_t1_2',
        attemptId: 'att_t1_2',
        threadId: thread1,
        turnId: t1Turn2,
        launchId: t1Launch2,
        disposition: 'accepted',
        phase: 'closed',
        choice: null,
      });
    });
    seedOpenSandboxMember({
      attemptId: 'att_t1_2',
      threadId: thread1,
      turnId: t1Turn2,
      launchId: t1Launch2,
      packageSnapshotId: 'pkg_a1_2',
    });
    const blockedByT1Attempt = await tryAccept();
    expect(blockedByT1Attempt.status).toBe(409);
    expect(blockedByT1Attempt.body.code).toBe('slot_collection_active');
    expect(JSON.stringify(blockedByT1Attempt.body)).toContain(t1Turn2);

    // Record files outcome (no_new_head) for t1Launch2 -> T1 member is now settled.
    const { collectionId: colT1_2 } = executionCaptureKey({
      workspaceId,
      sandboxRuntimeId: sandboxId,
      attemptId: 'att_t1_2',
      launchId: t1Launch2,
      packageSnapshotId: 'pkg_a1_2',
      storageRef,
      attachmentGeneration: 1,
      workSlot,
    });
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: {
          ...id1,
          collectionId: colT1_2,
          launchId: t1Launch2,
          turnId: t1Turn2,
          packageSnapshotId: 'pkg_a1_2',
        },
        source: null,
        result: { outcome: 'no_new_head', unstable: false },
        idleAnchor: null,
      },
      candidateBytes: null,
    });

    // Case (e): Thread T2 joins the open Sandbox on T1's slot; its uncollected second Turn blocks accept.
    const t2Launch1 = allocateEntityId('launch');
    const t2Launch2 = allocateEntityId('launch');
    const { collectionId: colT2_1 } = executionCaptureKey({
      workspaceId,
      sandboxRuntimeId: sandboxId,
      attemptId: 'att_t2_1',
      launchId: t2Launch1,
      packageSnapshotId: 'pkg_a1_t2_1',
      storageRef,
      attachmentGeneration: 1,
      workSlot,
    });
    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      recordUnavailableWorkerFiles(
        tx,
        {
          ...id1,
          collectionId: colT2_1,
          launchId: t2Launch1,
          threadId: thread2Unavailable,
          turnId: t2Turn1,
          packageSnapshotId: 'pkg_a1_t2_1',
        },
        'host_could_not_read',
        now
      );
    } finally {
      wsDb.sqlite.close();
    }
    withCoreDb((coreDb) => {
      insertAdmissionAndAttempt(coreDb, {
        queueEntryId: 'qe_t2_1',
        attemptId: 'att_t2_1',
        threadId: thread2Unavailable,
        turnId: t2Turn1,
        launchId: t2Launch1,
        disposition: 'accepted',
        phase: 'closed',
        choice: {
          kind: 'selected',
          storageRef,
          expectedRevision: 1,
          purpose: 'work',
          goalId: null,
          taskId: null,
        },
      });
      insertAdmissionAndAttempt(coreDb, {
        queueEntryId: 'qe_t2_2',
        attemptId: 'att_t2_2',
        threadId: thread2Unavailable,
        turnId: t2Turn2,
        launchId: t2Launch2,
        disposition: 'accepted',
        phase: 'open',
        choice: null,
      });
    });
    seedOpenSandboxMember({
      attemptId: 'att_t2_1',
      threadId: thread2Unavailable,
      turnId: t2Turn1,
      launchId: t2Launch1,
      packageSnapshotId: 'pkg_a1_t2_1',
    });
    seedOpenSandboxMember({
      attemptId: 'att_t2_2',
      threadId: thread2Unavailable,
      turnId: t2Turn2,
      launchId: t2Launch2,
      packageSnapshotId: 'pkg_a1_t2_2',
    });
    const blockedByT2 = await tryAccept();
    expect(blockedByT2.status).toBe(409);
    expect(blockedByT2.body.code).toBe('slot_collection_active');
    expect(JSON.stringify(blockedByT2.body)).toContain(t2Turn2);

    // Settle T2 Turn 2 by recording its files outcome.
    const { collectionId: colT2_2 } = executionCaptureKey({
      workspaceId,
      sandboxRuntimeId: sandboxId,
      attemptId: 'att_t2_2',
      launchId: t2Launch2,
      packageSnapshotId: 'pkg_a1_t2_2',
      storageRef,
      attachmentGeneration: 1,
      workSlot,
    });
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: {
          ...id1,
          collectionId: colT2_2,
          launchId: t2Launch2,
          threadId: thread2Unavailable,
          turnId: t2Turn2,
          packageSnapshotId: 'pkg_a1_t2_2',
        },
        source: null,
        result: { outcome: 'no_new_head', unstable: false },
        idleAnchor: null,
      },
      candidateBytes: null,
    });

    // Case (f): Thread T3's not_accepted Turn 1 does not block, while its unknown-disposition Turn 2
    // in the open Sandbox blocks until settled.
    const t3Launch2 = allocateEntityId('launch');
    withCoreDb((coreDb) => {
      insertAdmissionAndAttempt(coreDb, {
        queueEntryId: 'qe_t3_1',
        attemptId: 'att_t3_1',
        threadId: thread3NotAccepted,
        turnId: t3Turn1,
        launchId: null,
        disposition: 'not_accepted',
        phase: 'closed',
        choice: {
          kind: 'selected',
          storageRef,
          expectedRevision: 1,
          purpose: 'work',
          goalId: null,
          taskId: null,
        },
      });
      insertAdmissionAndAttempt(coreDb, {
        queueEntryId: 'qe_t3_2',
        attemptId: 'att_t3_2',
        threadId: thread3NotAccepted,
        turnId: t3Turn2,
        launchId: t3Launch2,
        disposition: 'unknown',
        phase: 'closing',
        choice: { kind: 'fresh', goalId: null, taskId: null },
      });
    });
    seedOpenSandboxMember({
      attemptId: 'att_t3_2',
      threadId: thread3NotAccepted,
      turnId: t3Turn2,
      launchId: t3Launch2,
      packageSnapshotId: 'pkg_a1_t3_2',
    });
    const blockedByT3 = await tryAccept();
    expect(blockedByT3.status).toBe(409);
    expect(blockedByT3.body.code).toBe('slot_collection_active');
    expect(JSON.stringify(blockedByT3.body)).toContain(t3Turn2);

    // Once T3 Turn 2 records an outcome, accept succeeds cleanly!
    const { collectionId: colT3_2 } = executionCaptureKey({
      workspaceId,
      sandboxRuntimeId: sandboxId,
      attemptId: 'att_t3_2',
      launchId: t3Launch2,
      packageSnapshotId: 'pkg_a1_t3_2',
      storageRef,
      attachmentGeneration: 1,
      workSlot,
    });
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: {
          ...id1,
          collectionId: colT3_2,
          launchId: t3Launch2,
          threadId: thread3NotAccepted,
          turnId: t3Turn2,
          packageSnapshotId: 'pkg_a1_t3_2',
        },
        source: null,
        result: { outcome: 'no_new_head', unstable: false },
        idleAnchor: null,
      },
      candidateBytes: null,
    });

    const acceptedNow = ok(await tryAccept());
    expect(acceptedNow.review.status).toBe('accepted');
  }, 120_000);

  it('marks turnAttribution unavailable_prior_turn after an unavailable collection on the same slot (B2)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const now = new Date().toISOString();
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Unavailable prior turn attribution', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const appendTurn = async (text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };
    const t1 = await appendTurn('Turn 1 unavailable');
    const t2 = await appendTurn('Turn 2 captured after unavailable');

    const storageRef = allocateEntityId('wst');
    const scopeDigest = `sha256:${'6'.repeat(64)}`;
    const workSlot = 'slot-unavail-b2';
    const sandboxId = allocateEntityId('sbxi');
    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const head2 = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };

    const client = getCoreStorageClient(core.dataRoot);
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const id1 = {
      workspaceId,
      storageRef,
      scopeDigest,
      workSlot,
      attachmentGeneration: 1,
      sandboxId,
      collectionId: 'col_unavail_1',
      launchId: allocateEntityId('launch'),
      threadId,
      turnId: t1,
      packageSnapshotId: 'pkg_u1',
    };
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: id1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: id1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });
    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      recordUnavailableWorkerFiles(tx, id1, 'host_could_not_read', now);
    } finally {
      wsDb.sqlite.close();
    }

    const diff2 = Buffer.from(
      'diff --git a/ambiguous.txt b/ambiguous.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n--- /dev/null\n+++ b/ambiguous.txt\n@@ -0,0 +1 @@\n+from who?\n'
    );
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: {
          ...id1,
          collectionId: 'col_unavail_2',
          launchId: allocateEntityId('launch'),
          turnId: t2,
          packageSnapshotId: 'pkg_u2',
        },
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: base,
          head: head2,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff2).digest('hex')}`,
          byteLength: diff2.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff2,
    });

    const tc2 = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: t2 }, owner.session)
    );
    expect(tc2.comparisonScope).toBe('since_last_accepted');
    expect(tc2.turnAttribution).toBe('unavailable_prior_turn');
    expect(tc2.turnChangedPaths).toEqual([]);
    expect(tc2.changedPaths.map((p: { path: string }) => p.path)).toEqual(['ambiguous.txt']);
  }, 120_000);

  it('resolves private-Thread repository inputs, earlier-release ids, exact context prefixes, and multi-Thread packages without a change set', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;
    const now = new Date().toISOString();

    const openThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Open thread for package lineage', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const privateThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Private thread with repo input', visibility: 'private' },
        owner.session
      )
    ).id as string;

    const appendTurn = async (threadId: string, text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };
    const openTurnId = await appendTurn(openThreadId, 'Open worker turn');
    const privateTurnId = await appendTurn(privateThreadId, 'Private worker turn');

    const privPkg = 'pkg_priv_repo_01';
    const privCtxSnap = `wis_${privPkg}_context_${privateTurnId}`;
    const privCtxMat = `wmr_${privPkg}_context_${privateTurnId}`;
    const privRepoSnap = `wis_${privPkg}_repo_app`;
    const privRepoMat = `wmr_${privPkg}_repo_app`;

    // Earlier-release shape: materialization id names context_<turnId> while resource_id does not.
    const legacyPkg = 'pkg_legacy_id_01';
    const legacySnap = `wis_${legacyPkg}_legacy_blob`;
    const legacyMat = `wmr_${legacyPkg}_context_${openTurnId}`;

    // Multi-Thread package: references BOTH openThreadId and privateThreadId -> member must see NONE.
    const sharedPkg = 'pkg_shared_multi_01';
    const sharedOpenSnap = `wis_${sharedPkg}_context_${openTurnId}`;
    const sharedOpenMat = `wmr_${sharedPkg}_context_${openTurnId}`;
    const sharedPrivSnap = `wis_${sharedPkg}_context_${privateTurnId}`;
    const sharedPrivMat = `wmr_${sharedPkg}_context_${privateTurnId}`;
    const sharedRepoSnap = `wis_${sharedPkg}_repo_shared`;
    const sharedRepoMat = `wmr_${sharedPkg}_repo_shared`;

    // LIKE wildcard trap: `contextX<turnId>` must NOT match `context_<turnId>` and must fail closed.
    const wildcardPkg = 'pkg_wildcard_trap_01';
    const wildcardSnap = 'wis_wildcard_trap_01';
    const wildcardMat = 'wmr_wildcard_trap_01';

    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      const seedInputAndMat = (opts: {
        snapId: string;
        matId: string;
        pkgId: string;
        resourceId: string;
        isGit?: boolean;
      }) => {
        const strategy = opts.isGit ? 'git' : 'filesystem';
        recordWorkspaceInputSnapshot(tx, {
          id: opts.snapId,
          workspaceId,
          resourceId: opts.resourceId,
          resourceKind: opts.isGit ? 'git_repository' : 'filesystem',
          strategy,
          pathScope: [opts.resourceId],
          writableRoots: [],
          ignoredPaths: [],
          generatedFiles: [],
          base: { commit: null, contentDigest: null },
          backend: { kind: 'openshell', label: 'openshell worker backend', capabilitySummary: [] },
          createdAt: now,
        });
        recordWorkspaceMaterializationRecord(tx, {
          id: opts.matId,
          inputSnapshotId: opts.snapId,
          workspaceId,
          backendKind: 'openshell',
          packageSnapshotId: opts.pkgId,
          workerSessionId: `sbx_${opts.pkgId}`,
          strategy,
          materializedRootRef: `/work/${opts.resourceId}`,
          base: { commit: null, contentDigest: null },
          policyDigest: `sha256:${'3'.repeat(64)}`,
          readinessEvidence: [{ kind: 'sandbox.created', ref: `sbx_${opts.pkgId}` }],
          createdAt: now,
        });
      };

      // 1. Private Thread with context + repository input and NO change set.
      seedInputAndMat({
        snapId: privCtxSnap,
        matId: privCtxMat,
        pkgId: privPkg,
        resourceId: `context_${privateTurnId}`,
      });
      seedInputAndMat({
        snapId: privRepoSnap,
        matId: privRepoMat,
        pkgId: privPkg,
        resourceId: 'repo_app',
        isGit: true,
      });

      // 2. Earlier-release wmr_<pkg>_context_<turnId> with non-context resource_id.
      seedInputAndMat({
        snapId: legacySnap,
        matId: legacyMat,
        pkgId: legacyPkg,
        resourceId: 'legacy_blob',
      });

      // 3. Multi-Thread package linked to both openThreadId and privateThreadId.
      seedInputAndMat({
        snapId: sharedOpenSnap,
        matId: sharedOpenMat,
        pkgId: sharedPkg,
        resourceId: `context_${openTurnId}`,
      });
      seedInputAndMat({
        snapId: sharedPrivSnap,
        matId: sharedPrivMat,
        pkgId: sharedPkg,
        resourceId: `context_${privateTurnId}`,
      });
      seedInputAndMat({
        snapId: sharedRepoSnap,
        matId: sharedRepoMat,
        pkgId: sharedPkg,
        resourceId: 'repo_shared',
        isGit: true,
      });

      // 4. LIKE wildcard trap (`contextX<turnId>` must never resolve).
      seedInputAndMat({
        snapId: wildcardSnap,
        matId: wildcardMat,
        pkgId: wildcardPkg,
        resourceId: `contextX${openTurnId}`,
      });
    } finally {
      wsDb.sqlite.close();
    }

    const ownerMats = ok(
      await core.call('sync.materialization-list', { workspaceId }, owner.session)
    ).items.map((m: { id: string }) => m.id);
    const ownerSnaps = ok(
      await core.call('sync.input-snapshot-list', { workspaceId }, owner.session)
    ).items.map((s: { id: string }) => s.id);
    const memberMats = ok(
      await core.call('sync.materialization-list', { workspaceId }, member.session)
    ).items.map((m: { id: string }) => m.id);
    const memberSnaps = ok(
      await core.call('sync.input-snapshot-list', { workspaceId }, member.session)
    ).items.map((s: { id: string }) => s.id);

    // Owner sees both private inputs (context + repo), legacy open mat, and shared multi-thread records,
    // and NEVER sees the LIKE-wildcard trap.
    expect(ownerMats).toContain(privCtxMat);
    expect(ownerMats).toContain(privRepoMat);
    expect(ownerMats).toContain(legacyMat);
    expect(ownerMats).toContain(sharedRepoMat);
    expect(ownerMats).not.toContain(wildcardMat);

    expect(ownerSnaps).toContain(privCtxSnap);
    expect(ownerSnaps).toContain(privRepoSnap);
    expect(ownerSnaps).toContain(legacySnap);
    expect(ownerSnaps).toContain(sharedRepoSnap);
    expect(ownerSnaps).not.toContain(wildcardSnap);

    // Member sees ONLY the legacy open Thread record; private repo + multi-thread package + wildcard stay hidden.
    expect(memberMats).toEqual([legacyMat]);
    expect(memberSnaps).toEqual([legacySnap]);
  }, 120_000);

  it('ignores purged storage and permanently Fenced Hosts while keeping Unreachable Hosts and damaged stored choices blocking (N4-A1 + N4-B3)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    const now = new Date().toISOString();

    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'N4-A1 and N4-B3 storage states', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const appendTurn = async (text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };
    const turn1 = await appendTurn('Turn 1 creates review');
    const turn2 = await appendTurn('Turn 2 uncollected on volume/host');

    const storageRef = allocateEntityId('wst');
    const scopeDigest = `sha256:${'4'.repeat(64)}`;
    const workSlot = 'slot-n4a1-host';
    const sandboxId = allocateEntityId('sbxi');
    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const head1 = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };

    const client = getCoreStorageClient(core.dataRoot);
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const id1 = {
      workspaceId,
      storageRef,
      scopeDigest,
      workSlot,
      attachmentGeneration: 1,
      sandboxId,
      collectionId: 'col_n4a1_1',
      launchId: allocateEntityId('launch'),
      threadId,
      turnId: turn1,
      packageSnapshotId: 'pkg_n4a1_1',
    };
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: id1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: id1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });
    const diff1 = Buffer.from(
      'diff --git a/state.txt b/state.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111\n--- /dev/null\n+++ b/state.txt\n@@ -0,0 +1 @@\n+ok\n'
    );
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id1,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: base,
          head: head1,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff1).digest('hex')}`,
          byteLength: diff1.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff1,
    });

    const reviewId = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: turn1 }, owner.session)
    ).review.reviewId as string;

    const tryAccept = async () => {
      const reqId = randomUUID();
      return core.call(
        'sync.review-decide',
        { workspaceId, reviewId, decision: 'accepted', requestId: reqId },
        owner.session,
        reqId
      );
    };

    // Under the clean-room rule, scheduler_admission_entries is NOT read by the accept guard;
    // a damaged row there never blocks an unrelated place P. Seed an uncollected member inside a
    // Lost Sandbox on an Unreachable Host -> blocks; once Host is Fenced (no held answer) -> accepts.
    const turn2Launch = allocateEntityId('launch');
    const coreDb2 = openCoreDbBesideCore(core.dataRoot);
    try {
      coreDb2.sqlite
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             schema_version, backend_id, input_hash, queue_entry_id, request_id,
             trigger_actor_json, server_admin_token_id, credential_ref_json,
             workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
             input_id, input_digest, worker_storage_choice_json, requested_agent_id,
             profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
           ) VALUES (1, 'nanohost', 'hash_corrupt_b3', 'qe_corrupt_b3', NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, '{corrupt-json', 'worker', NULL, NULL, NULL, ?, 'admitted', NULL)`
        )
        .run(
          JSON.stringify({ kind: 'user', id: owner.userId }),
          workspaceId,
          threadId,
          turn2,
          '0'.repeat(64),
          now
        );
      coreDb2.sqlite
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at, input_obligations_json, loopback_digests_json
           ) VALUES (1, 'att_n4a1_2', 'qe_corrupt_b3', ?, ?, ?, ?, 'pkg_n4a1_2', NULL, 'closed', 'accepted', NULL, NULL, NULL, ?, NULL, NULL)`
        )
        .run(workspaceId, threadId, turn2, turn2Launch, now);
    } finally {
      coreDb2.sqlite.close();
    }

    // Seed a Host, Volume, Lost Sandbox, and uncollected member in nanohost.sqlite:
    // While Host is 'Unreachable' (temporary), accept MUST block!
    const { default: Database } = await import('better-sqlite3');
    const { serverStoragePath } = await import('./fs-layout.js');
    const hostTargetId = 'tgt_n4a1_host';
    const deploymentId = 'dep_n4a1';
    const lostSandboxId = allocateEntityId('sbxi');
    const lostBindingRef = `bind_${lostSandboxId}`;
    const nhDb1 = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    try {
      nhDb1
        .prepare(
          `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
             observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
             lifecycle_state, reattach_pending
           ) VALUES (?, 'id_n4a1', ?, 1, 1, 0, 0, NULL, NULL, ?, 1, NULL, NULL, 'Unreachable', 0)`
        )
        .run(hostTargetId, deploymentId, now);
      nhDb1
        .prepare(
          `INSERT INTO worker_storage_bindings (
             storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
             layout_digest, layout_family, layout_version, platform_os, platform_architecture,
             owner_uid, owner_gid, working_directory, targets_json, revision,
             attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
             created_at, updated_at, purged_at, schema_version, writer_hold
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'linux', 'x64', 1000, 1000, '/work', '[]', 1, 1, 'attached', ?, ?, ?, ?, NULL, 1, 0)`
        )
        .run(
          storageRef,
          hostTargetId,
          deploymentId,
          workspaceId,
          scopeDigest,
          scopeDigest,
          workSlot,
          lostBindingRef,
          now,
          now
        );
      nhDb1
        .prepare(
          `INSERT INTO sandbox_runtime_records (
             sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
             sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
             image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
             lifecycle_state, health_state, drain_state, cleanup_state,
             created_at, updated_at, membership_revision, whole_retirement_pinned
           ) VALUES (?, ?, 'epoch_n4a1', ?, ?, 'compat_n4a1', 'sha256:img', 'default', 2, 2, 1, 'lost', 'unknown', 'draining', 'unknown', ?, ?, 1, 0)`
        )
        .run(lostSandboxId, hostTargetId, lostBindingRef, `int_${lostSandboxId}`, now, now);
      nhDb1
        .prepare(
          `INSERT INTO sandbox_participants (
             workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
             agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
             principal_id, role, sharing_group, exposure_digest, exposure_version,
             physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
             attempt_id, harness_handle_id, harness_instance_id, harness_sequence,
             volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
             state, schema_version
           ) VALUES (?, 1, ?, ?, 'part_n4a1_2', 'worker', ?, ?, 'att_n4a1_2', 1, ?, 'worker', 'grp_n4a1', ?, '1', 'grp_n4a1', ?, ?, 'worker_backend_sessions:att_n4a1_2', 'att_n4a1_2', 'hnd_n4a1_2', 'hinst_n4a1', 1, ?, 1, ?, 1, ?, 'claimed', 1)`
        )
        .run(
          workspaceId,
          `sbx_${lostSandboxId}`,
          lostSandboxId,
          threadId,
          turn2,
          owner.userId,
          'f'.repeat(64),
          turn2Launch,
          'e'.repeat(64),
          `vol_${storageRef}`,
          storageRef,
          workSlot
        );
      nhDb1
        .prepare(
          `INSERT INTO worker_backend_sessions (
             schema_version, attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, runtime_target_id,
             origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
             backend_session_id, staging_directory_ref, workspace_handoff_state,
             state, created_at, updated_at
           ) VALUES (1, 'att_n4a1_2', ?, ?, ?, ?, 'pkg_n4a1_2', 'nanohost', ?, ?, 'epoch_n4a1', '{}', ?, ?, '/tmp/stage', 'pending', 'running', ?, ?)`
        )
        .run(
          workspaceId,
          threadId,
          turn2,
          turn2Launch,
          deploymentId,
          hostTargetId,
          lostBindingRef,
          lostSandboxId,
          now,
          now
        );
    } finally {
      nhDb1.close();
    }
    const blockedWhileUnreachable = await tryAccept();
    expect(blockedWhileUnreachable.status).toBe(409);
    expect(blockedWhileUnreachable.body.code).toBe('slot_collection_active');

    // When the Host is terminally 'Fenced' (permanently lost), no files can ever arrive -> accept succeeds!
    const nhDb2 = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    try {
      nhDb2
        .prepare(
          `UPDATE nanohost_runtime_targets
           SET lifecycle_state = 'Fenced'
           WHERE target_id = ?`
        )
        .run(hostTargetId);
    } finally {
      nhDb2.close();
    }
    const acceptedWhenFenced = ok(await tryAccept());
    expect(acceptedWhenFenced.review.status).toBe('accepted');

    // Second slot: when Volume is terminally 'purged' (even on an Online Host), accept succeeds!
    const purgedThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'N4-A1 purged storage', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const pReq1 = randomUUID();
    const pTurn1 = ok(
      await core.call(
        'thread.message-append',
        { workspaceId, threadId: purgedThreadId, text: 'Purged turn 1', requestId: pReq1 },
        owner.session,
        pReq1
      )
    ).turnId as string;
    const pReq2 = randomUUID();
    const pTurn2 = ok(
      await core.call(
        'thread.message-append',
        { workspaceId, threadId: purgedThreadId, text: 'Purged turn 2', requestId: pReq2 },
        owner.session,
        pReq2
      )
    ).turnId as string;
    const purgedStorageRef = allocateEntityId('wst');
    const purgedWorkSlot = 'slot-n4a1-purged';
    const pId1 = {
      ...id1,
      storageRef: purgedStorageRef,
      workSlot: purgedWorkSlot,
      collectionId: 'col_n4a1_purged_1',
      launchId: allocateEntityId('launch'),
      threadId: purgedThreadId,
      turnId: pTurn1,
      packageSnapshotId: 'pkg_n4a1_purged_1',
    };
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: pId1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: pId1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: pId1,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: base,
          head: head1,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff1).digest('hex')}`,
          byteLength: diff1.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff1,
    });
    const purgedReviewId = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: purgedThreadId, turnId: pTurn1 },
        owner.session
      )
    ).review.reviewId as string;
    const coreDb3 = openCoreDbBesideCore(core.dataRoot);
    try {
      coreDb3.sqlite
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             schema_version, backend_id, input_hash, queue_entry_id, request_id,
             trigger_actor_json, server_admin_token_id, credential_ref_json,
             workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
             input_id, input_digest, worker_storage_choice_json, requested_agent_id,
             profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
           ) VALUES (1, 'nanohost', 'hash_purged_2', 'qe_purged_2', NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, NULL, 'worker', NULL, NULL, NULL, ?, 'admitted', NULL)`
        )
        .run(
          JSON.stringify({ kind: 'user', id: owner.userId }),
          workspaceId,
          purgedThreadId,
          pTurn2,
          '0'.repeat(64),
          now
        );
      coreDb3.sqlite
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at, input_obligations_json, loopback_digests_json
           ) VALUES (1, 'att_n4a1_purged_2', 'qe_purged_2', ?, ?, ?, ?, NULL, NULL, 'closed', 'accepted', NULL, NULL, NULL, ?, NULL, NULL)`
        )
        .run(workspaceId, purgedThreadId, pTurn2, allocateEntityId('launch'), now);
    } finally {
      coreDb3.sqlite.close();
    }
    const nhDb3 = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    try {
      nhDb3
        .prepare(
          `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
             observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
             lifecycle_state, reattach_pending
           ) VALUES ('tgt_online', 'id_online', ?, 1, 1, 1, 0, NULL, NULL, ?, 1, NULL, NULL, 'Online', 0)`
        )
        .run(deploymentId, now);
      nhDb3
        .prepare(
          `INSERT INTO worker_storage_bindings (
             storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
             layout_digest, layout_family, layout_version, platform_os, platform_architecture,
             owner_uid, owner_gid, working_directory, targets_json, revision,
             attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
             created_at, updated_at, purged_at, schema_version, writer_hold
           ) VALUES (?, 'tgt_online', ?, ?, ?, ?, NULL, NULL, 'linux', 'x64', 1000, 1000, '/work', '[]', 1, 1, 'purged', NULL, NULL, ?, ?, ?, 1, 0)`
        )
        .run(purgedStorageRef, deploymentId, workspaceId, scopeDigest, scopeDigest, now, now, now);
    } finally {
      nhDb3.close();
    }
    const acceptPurgedReq = randomUUID();
    const acceptedWhenPurged = ok(
      await core.call(
        'sync.review-decide',
        { workspaceId, reviewId: purgedReviewId, decision: 'accepted', requestId: acceptPurgedReq },
        owner.session,
        acceptPurgedReq
      )
    );
    expect(acceptedWhenPurged.review.status).toBe('accepted');
  }, 120_000);

  it('omits private Thread turn ids, review ids, and reverted paths from another member sharing a slot (N4-B1)', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;
    const now = new Date().toISOString();

    const privateThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Private shared-slot thread', visibility: 'private' },
        owner.session
      )
    ).id as string;
    const openThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Open shared-slot thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const appendTurn = async (threadId: string, text: string) => {
      const reqId = randomUUID();
      return ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text, requestId: reqId },
          owner.session,
          reqId
        )
      ).turnId as string;
    };
    const privTurn1 = await appendTurn(privateThreadId, 'Private turn 1');
    const openTurn2 = await appendTurn(openThreadId, 'Open turn 2');
    const privTurn3 = await appendTurn(privateThreadId, 'Private turn 3 uncollected');

    const storageRef = allocateEntityId('wst');
    const scopeDigest = `sha256:${'2'.repeat(64)}`;
    const workSlot = 'slot-shared-n4b1';
    const sandboxId = allocateEntityId('sbxi');
    const base = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
    const h1 = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
    const h2 = { tree: '5'.repeat(40), manifest: '6'.repeat(40) };

    const client = getCoreStorageClient(core.dataRoot);
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    const id1 = {
      workspaceId,
      storageRef,
      scopeDigest,
      workSlot,
      attachmentGeneration: 1,
      sandboxId,
      collectionId: 'col_n4b1_priv1',
      launchId: allocateEntityId('launch'),
      threadId: privateThreadId,
      turnId: privTurn1,
      packageSnapshotId: 'pkg_n4b1_1',
    };
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: { action: 'initialize', identity: id1 },
    });
    await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
      workspaceId,
      caller: CORE_CALLER,
      baseline: {
        action: 'accept',
        identity: id1,
        head: base,
        expectedTree: base.tree,
        acceptedCommit: null,
      },
    });
    const diffSecret =
      'diff --git a/private/secret.txt b/private/secret.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n--- /dev/null\n+++ b/private/secret.txt\n@@ -0,0 +1 @@\n+secret\n';
    const diffShared =
      'diff --git a/shared.txt b/shared.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n--- /dev/null\n+++ b/shared.txt\n@@ -0,0 +1 @@\n+shared\n';
    const diffOpen =
      'diff --git a/open.txt b/open.txt\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..cccccccccccccccccccccccccccccccccccccccc\n--- /dev/null\n+++ b/open.txt\n@@ -0,0 +1 @@\n+open\n';

    const buf1 = Buffer.from(`${diffSecret}${diffShared}`);
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: id1,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: base,
          head: h1,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(buf1).digest('hex')}`,
          byteLength: buf1.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: buf1,
    });
    const privReviewId = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: privateThreadId, turnId: privTurn1 },
        owner.session
      )
    ).review.reviewId as string;

    // Owner rejects private Turn 1's review.
    const rejReq = randomUUID();
    ok(
      await core.call(
        'sync.review-decide',
        { workspaceId, reviewId: privReviewId, decision: 'rejected', requestId: rejReq },
        owner.session,
        rejReq
      )
    );

    // Open Turn 2 on the same slot adds open.txt, keeps shared.txt, and drops private/secret.txt.
    const buf2 = Buffer.from(`${diffShared}${diffOpen}`);
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity: {
          ...id1,
          collectionId: 'col_n4b1_open2',
          launchId: allocateEntityId('launch'),
          threadId: openThreadId,
          turnId: openTurn2,
          packageSnapshotId: 'pkg_n4b1_2',
        },
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: h1,
          head: h2,
          acceptedBase: base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(buf2).digest('hex')}`,
          byteLength: buf2.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: buf2,
    });

    // Member reads Open Turn 2: MUST NOT see privReviewId or private/secret.txt!
    const memberChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: openThreadId, turnId: openTurn2 },
        member.session
      )
    );
    expect(memberChanges.turnChangedPaths.map((p: { path: string }) => p.path)).toEqual([
      'open.txt',
    ]);
    expect(memberChanges.review.previouslyRefused).toEqual({
      paths: ['shared.txt'],
      reviewIds: [],
    });

    const openReviewId = memberChanges.review.reviewId as string;
    const memberReviewRead = ok(
      await core.call('sync.review-read', { workspaceId, reviewId: openReviewId }, member.session)
    );
    expect(memberReviewRead.previouslyRefused).toEqual({
      paths: ['shared.txt'],
      reviewIds: [],
    });

    // Owner (who CAN read privateThreadId) sees both the reverted private path and privReviewId.
    const ownerChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId, threadId: openThreadId, turnId: openTurn2 },
        owner.session
      )
    );
    expect(ownerChanges.turnChangedPaths.map((p: { path: string }) => p.path)).toEqual([
      'open.txt',
      'private/secret.txt',
    ]);
    expect(ownerChanges.review.previouslyRefused).toEqual({
      paths: ['shared.txt'],
      reviewIds: [privReviewId],
    });

    // Uncollected private Turn 3 in an open Sandbox on the shared slot blocks accept:
    // member gets general 409 without privTurn3; owner gets 409 naming privTurn3.
    const privTurn3Launch = allocateEntityId('launch');
    const coreDb = openCoreDbBesideCore(core.dataRoot);
    try {
      coreDb.sqlite
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             schema_version, backend_id, input_hash, queue_entry_id, request_id,
             trigger_actor_json, server_admin_token_id, credential_ref_json,
             workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
             input_id, input_digest, worker_storage_choice_json, requested_agent_id,
             profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
           ) VALUES (1, 'nanohost', 'hash_n4b1_3', 'qe_n4b1_3', NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, NULL, 'worker', NULL, NULL, NULL, ?, 'admitted', NULL)`
        )
        .run(
          JSON.stringify({ kind: 'user', id: owner.userId }),
          workspaceId,
          privateThreadId,
          privTurn3,
          '0'.repeat(64),
          now
        );
      coreDb.sqlite
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at, input_obligations_json, loopback_digests_json
           ) VALUES (1, 'att_n4b1_3', 'qe_n4b1_3', ?, ?, ?, ?, 'pkg_n4b1_3', NULL, 'open', 'accepted', NULL, NULL, NULL, ?, NULL, NULL)`
        )
        .run(workspaceId, privateThreadId, privTurn3, privTurn3Launch, now);
    } finally {
      coreDb.sqlite.close();
    }
    const { default: DatabaseB1 } = await import('better-sqlite3');
    const { serverStoragePath: storagePathB1 } = await import('./fs-layout.js');
    const b1SandboxId = allocateEntityId('sbxi');
    const b1BindingRef = `bind_${b1SandboxId}`;
    const nhDbB1 = new DatabaseB1(storagePathB1(core.dataRoot, 'nanohost'));
    try {
      nhDbB1
        .prepare(
          `INSERT OR IGNORE INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
             observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
             lifecycle_state, reattach_pending
           ) VALUES ('tgt_n4b1', 'id_n4b1', 'dep_n4b1', 1, 0, 1, 0, 'epoch_n4b1', ?, ?, 1, NULL, NULL, 'Online', 0)`
        )
        .run('b'.repeat(64), now);
      nhDbB1
        .prepare(
          `INSERT INTO worker_storage_bindings (
             storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
             layout_digest, layout_family, layout_version, platform_os, platform_architecture,
             owner_uid, owner_gid, working_directory, targets_json, revision,
             attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
             created_at, updated_at, purged_at, schema_version, writer_hold
           ) VALUES (?, 'tgt_n4b1', 'dep_n4b1', ?, ?, ?, NULL, NULL, 'linux', 'x64', 1000, 1000, '/work', '[]', 1, 1, 'attached', ?, ?, ?, ?, NULL, 1, 0)`
        )
        .run(storageRef, workspaceId, scopeDigest, scopeDigest, workSlot, b1BindingRef, now, now);
      nhDbB1
        .prepare(
          `INSERT INTO sandbox_runtime_records (
             sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
             sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
             image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
             lifecycle_state, health_state, drain_state, cleanup_state,
             created_at, updated_at, membership_revision, whole_retirement_pinned
           ) VALUES (?, 'tgt_n4b1', 'epoch_n4b1', ?, ?, 'compat_n4b1', 'sha256:img', 'default', 2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?, 1, 0)`
        )
        .run(b1SandboxId, b1BindingRef, `int_${b1SandboxId}`, now, now);
      nhDbB1
        .prepare(
          `INSERT INTO sandbox_participants (
             workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
             agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
             principal_id, role, sharing_group, exposure_digest, exposure_version,
             physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
             attempt_id, harness_handle_id, harness_instance_id, harness_sequence,
             volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
             state, schema_version
           ) VALUES (?, 1, ?, ?, 'part_n4b1_3', 'worker', ?, ?, 'att_n4b1_3', 1, ?, 'worker', 'grp_n4b1', ?, '1', 'grp_n4b1', ?, ?, 'worker_backend_sessions:att_n4b1_3', 'att_n4b1_3', 'hnd_n4b1_3', 'hinst_n4b1', 1, ?, 1, ?, 1, ?, 'claimed', 1)`
        )
        .run(
          workspaceId,
          `sbx_${b1SandboxId}`,
          b1SandboxId,
          privateThreadId,
          privTurn3,
          owner.userId,
          'f'.repeat(64),
          privTurn3Launch,
          'e'.repeat(64),
          `vol_${storageRef}`,
          storageRef,
          workSlot
        );
      nhDbB1
        .prepare(
          `INSERT INTO worker_backend_sessions (
             schema_version, attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, runtime_target_id,
             origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
             backend_session_id, staging_directory_ref, workspace_handoff_state,
             state, created_at, updated_at
           ) VALUES (1, 'att_n4b1_3', ?, ?, ?, ?, 'pkg_n4b1_3', 'nanohost', 'dep_n4b1', 'tgt_n4b1', 'epoch_n4b1', '{}', ?, ?, '/tmp/stage', 'pending', 'running', ?, ?)`
        )
        .run(
          workspaceId,
          privateThreadId,
          privTurn3,
          privTurn3Launch,
          b1BindingRef,
          b1SandboxId,
          now,
          now
        );
    } finally {
      nhDbB1.close();
    }

    const memberAcceptReq = randomUUID();
    const memberBlocked = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId: openReviewId, decision: 'accepted', requestId: memberAcceptReq },
      member.session,
      memberAcceptReq
    );
    expect(memberBlocked.status).toBe(409);
    expect(memberBlocked.body.code).toBe('slot_collection_active');
    expect(JSON.stringify(memberBlocked.body)).not.toContain(privTurn3);

    const ownerAcceptReq = randomUUID();
    const ownerBlocked = await core.call(
      'sync.review-decide',
      { workspaceId, reviewId: openReviewId, decision: 'accepted', requestId: ownerAcceptReq },
      owner.session,
      ownerAcceptReq
    );
    expect(ownerBlocked.status).toBe(409);
    expect(ownerBlocked.body.code).toBe('slot_collection_active');
    expect(JSON.stringify(ownerBlocked.body)).toContain(privTurn3);
  }, 120_000);

  it('refuses Route C after restore when an earlier Worker repository source record is damaged instead of treating it as non-Git', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Route C unknown source', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    await expect
      .poll(
        async () =>
          (
            await core.call(
              'workspace.backup-capture',
              { workspaceId, backupId, purpose: 'backup' },
              administrator.session
            )
          ).body.disposition,
        PATIENCE
      )
      .toBe('sealed');

    host.worker = async (turn) => {
      await turn.start();
      host.leave(
        turn,
        Buffer.from(
          `diff --git a/note.md b/note.md\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${'1'.repeat(40)}\n--- /dev/null\n+++ b/note.md\n@@ -0,0 +1 @@\n+hello\n`,
          'utf8'
        )
      );
      turn.say('Done.');
      expect((await turn.finish()).status).toBe(200);
    };
    const firstTurnId = ok(
      await core.call('task.start', { workspaceId, threadId, input: 'First.' }, owner.session)
    ).turn.id as string;
    const firstEnd = await endOfTask(
      core,
      host,
      { workspaceId, threadId, turnId: firstTurnId },
      owner
    );
    expect(firstEnd.status).toBe('completed');

    const { storages } = ok(
      await core.call('worker-storage.workspace-list', { workspaceId }, owner.session)
    );
    const storage = storages[0];
    const choice = {
      workerStorage: {
        kind: 'selected' as const,
        storageRef: storage.storageRef as string,
        expectedRevision: storage.revision as number,
        purpose: 'work' as const,
        reuseWorkSlotRef: storage.contributors[0].workSlotRef as string,
      },
    };

    const restoreId = `wsrst_${randomUUID().replace(/^(.{14})./, '$17')}`;
    const prepare = ok(
      await core.call(
        'workspace.restore-prepare',
        { workspaceId, backupId, restoreId, mode: 'replace_existing' },
        administrator.session
      )
    );
    ok(
      await core.call(
        'workspace.restore-commit',
        { workspaceId, restoreId, confirmationToken: prepare.confirmationToken },
        administrator.session
      )
    );

    const dataRoot = core.dataRoot;
    await host.disconnect();
    await core.stop();

    const coreDb = openCoreDbBesideCore(dataRoot);
    try {
      const updated = coreDb.sqlite
        .prepare(
          `UPDATE scheduler_admission_entries SET workspace_roots_json = 'not-json' WHERE workspace_id = ?`
        )
        .run(workspaceId);
      expect(updated.changes).toBeGreaterThan(0);
    } finally {
      coreDb.close();
    }

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    host.worker = completeTurn;
    const turnsBefore = host.turns.length;
    const secondTurnId = ok(
      await restarted.call(
        'task.start',
        { workspaceId, threadId, input: 'Continue.', ...choice },
        owner.session
      )
    ).turn.id as string;
    const refused = await endOfTask(
      restarted,
      host,
      { workspaceId, threadId, turnId: secondTurnId },
      owner
    );
    expect(refused).toMatchObject({
      status: 'failed',
      error: {
        code: 'workspace_data_source_blocked',
        message: expect.stringContaining('repository source Core cannot verify'),
      },
    });
    expect(host.turns).toHaveLength(turnsBefore);
  }, 120_000);
});
