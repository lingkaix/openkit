// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { openWorkers, seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { openWorkspaceDb } from './db.js';
import { recordWorkspaceApplyPlanInDb } from './workspace-apply-plan-records.js';
import { recordWorkspaceApplyResult } from './workspace-apply-result-records.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
} from './workspace-materialization-records.js';
import { recordWorkspaceReconciliationRecord } from './workspace-reconciliation-records.js';
import { recordWorkspaceSyncReview } from './workspace-stage-review-records.js';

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
    const wsDb = openWorkspaceDb(core.dataRoot, workspaceId);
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

    const wsDb = openWorkspaceDb(core.dataRoot, workspaceId);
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
});
