import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { gatewayCopy } from '../capability/gateway-copy.js';
import {
  readCapabilityAdmissionProofInTx,
  startCapabilityCallInTx,
  writeGatewayRouteLineageInTx,
} from '../capability/gateway-storage.js';
import { pruneGoneWorkspaceReadReceiptsInTx } from '../history/thread-read-receipts.js';
import { isRoutineBaselineCallAllow } from '../policy/interception.js';
import { prepareControlPermissionDecision } from '../policy/permission-decisions.js';
import { decisions as policyDecisionsCopy } from '../policy/policy-copy.js';
import {
  isLaunchEpochClosedAndFencedInTx,
  pruneSettledWorkerControlStateInTx,
} from '../runtime/worker-control-storage-ops.js';
import type { StorageReadTx, StorageWriteTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import { WorkspaceCopy } from './workspace-copy.js';

function wrapTx(db: Database.Database): StorageWriteTx {
  return {
    get: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
      db.prepare(sqlText).get(...params) as TRow | undefined,
    all: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
      db.prepare(sqlText).all(...params) as TRow[],
    run: (sqlText: string, ...params: unknown[]) => {
      const info = db.prepare(sqlText).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
}

describe('S3 lifetime and restore preservation contracts (§4.5, §5.2)', () => {
  it('prunes U thread_read_receipts ONLY for Workspaces C proves physically gone, keeping cold Workspaces intact', () => {
    const coreDb = new Database(':memory:');
    const userDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(coreDb, 'core');
      applyNativeScopeMigrations(userDb, 'user');
      const coreTx: StorageReadTx = wrapTx(coreDb);
      const userTx = wrapTx(userDb);

      const goneWs = allocateEntityId('ws');
      const coldWs = allocateEntityId('ws');
      const threadId = allocateEntityId('th');
      const itemId = allocateEntityId('it');

      // Only goneWs has the exact C storage.workspace-gone proof; coldWs does NOT.
      coreDb
        .prepare(
          `INSERT INTO server_settings (key, value, updated_at, schema_version)
           VALUES (?, '{}', '2026-12-28T00:00:00.000Z', 1)`
        )
        .run(`storage.workspace-gone:${goneWs}`);

      userTx.run(
        `INSERT INTO thread_read_receipts (workspace_id, thread_id, item_id) VALUES (?, ?, ?)`,
        goneWs,
        threadId,
        itemId
      );
      userTx.run(
        `INSERT INTO thread_read_receipts (workspace_id, thread_id, item_id) VALUES (?, ?, ?)`,
        coldWs,
        threadId,
        itemId
      );

      const pruned = pruneGoneWorkspaceReadReceiptsInTx(userTx, coreTx);
      expect(pruned).toEqual([goneWs]);

      const remaining = userTx.all<{ workspace_id: string }>(
        'SELECT workspace_id FROM thread_read_receipts'
      );
      expect(remaining.map((r) => r.workspace_id)).toEqual([coldWs]);
    } finally {
      coreDb.close();
      userDb.close();
    }
  });

  it('prunes H control state ONLY after superseding fenced epoch, clean release, and zero live handles, and rejects late closed-epoch events', () => {
    const hostDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(hostDb, 'extensions/nanohost');
      const tx = wrapTx(hostDb);
      const now = '2026-12-28T00:00:00.000Z';
      const depId = allocateEntityId('dep');
      const targetId = allocateEntityId('host');
      const wsId = allocateEntityId('ws');
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const launchId = allocateEntityId('launch');
      const snapId = 'snap_1';
      const epochOld = 'ep_old';

      hostDb
        .prepare(
          `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
             ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state, reattach_pending
           ) VALUES (?, 'id_1', ?, 1, 1, 0, 0, ?, ?, 2, 'Unreachable', 0)`
        )
        .run(targetId, depId, epochOld, now);
      // Epoch initially has NO fencing watermark (epoch closure alone is insufficient!).
      hostDb
        .prepare(
          `INSERT INTO nanohost_physical_epochs (
             deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation,
             fenced_by_epoch, fence_proof_ref
           ) VALUES (?, ?, ?, 1, NULL, NULL)`
        )
        .run(depId, targetId, epochOld);
      hostDb
        .prepare(
          `INSERT INTO worker_backend_sessions (
             attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             backend_kind, deployment_id, backend_session_id, staging_directory_ref,
             workspace_handoff_state, state, physical_cleaned_at, created_at, updated_at,
             runtime_target_id, origin_physical_epoch, sandbox_binding_ref, schema_version
           ) VALUES ('att_1', ?, ?, ?, ?, ?, 'codex', ?, 'sess_1', 'stg_1', 'completed', 'closed', ?, ?, ?, ?, ?, 'sbx_bind_1', 1)`
        )
        .run(wsId, threadId, turnId, launchId, snapId, depId, now, now, now, targetId, epochOld);
      hostDb
        .prepare(
          `INSERT INTO worker_control_records (
             workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             request_id, operation, record_key, sequence, record_json, accepted_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, NULL, 'final_status', 'final', 1, '{"status":"completed"}', ?, 1)`
        )
        .run(wsId, threadId, turnId, launchId, snapId, now);
      hostDb
        .prepare(
          `INSERT INTO worker_control_sequence_fingerprints (
             workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             request_id, operation, sequence, fingerprint, accepted_at
           ) VALUES (?, ?, ?, ?, ?, NULL, 'final_status', 1, 'fp_1', ?)`
        )
        .run(wsId, threadId, turnId, launchId, snapId, now);

      // Without superseding fenced epoch: nothing pruned!
      expect(pruneSettledWorkerControlStateInTx(tx)).toEqual({
        prunedLaunches: [],
        prunedHarnessInstanceIds: [],
      });

      // Fence the old epoch with a superseding epoch + proof watermark -> now eligible!
      hostDb
        .prepare(
          `UPDATE nanohost_physical_epochs
           SET fenced_by_epoch = 'ep_new', fence_proof_ref = 'fence_proof_1'
           WHERE physical_epoch = ?`
        )
        .run(epochOld);

      const pruned = pruneSettledWorkerControlStateInTx(tx);
      expect(pruned.prunedLaunches).toEqual([{ launchId, packageSnapshotId: snapId }]);
      expect(
        tx.all('SELECT * FROM worker_control_records WHERE launch_id = ?', launchId)
      ).toHaveLength(0);
      expect(
        tx.all('SELECT * FROM worker_control_sequence_fingerprints WHERE launch_id = ?', launchId)
      ).toHaveLength(0);

      // A late event arriving from that closed & fenced epoch CANNOT become a new effect!
      expect(isLaunchEpochClosedAndFencedInTx(tx, launchId, snapId)).toBe(true);
    } finally {
      hostDb.close();
    }
  });

  it('preserves delivered/uncertain external Action calls across Workspace restore and refuses contradictory overlaps', () => {
    const backupDb = new Database(':memory:');
    const liveDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(backupDb, 'workspace');
      applyNativeScopeMigrations(liveDb, 'workspace');
      const wsId = allocateEntityId('ws');
      const callId = allocateEntityId('cap');
      const reqId = randomUUID();
      const now = '2026-12-28T01:00:00.000Z';

      // Live Workspace delivered an external Action call AFTER the backup was captured.
      liveDb
        .prepare(
          `INSERT INTO capability_calls (
             call_id, workspace_id, thread_id, turn_id, item_id, agent_id, launch_id,
             family, operation, capability_id, provider_ref, service_ref, status, error_code,
             redaction_class, request_id, started_at, completed_at, source_ids_json, extensions_json,
             schema_version
           ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 'mcp', 'tools/call', 'mcp.ext.send', NULL, 'ext', 'succeeded', NULL, 'metadata-only', ?, ?, ?, '[]', ?, 1)`
        )
        .run(
          callId,
          wsId,
          reqId,
          now,
          now,
          JSON.stringify({
            'openkit.action/receipt': {
              actor: { kind: 'user', id: allocateEntityId('usr') },
              argumentsDigest: `sha256:${'b'.repeat(64)}`,
              target: { serverId: 'ext', toolName: 'send' },
            },
          })
        );

      const copyTx = wrapTx(backupDb);
      const replacedTx = wrapTx(liveDb);
      const callsFamily = gatewayCopy[0]!;
      callsFamily.restore!({
        copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), copyTx, true),
        replaced: {
          tx: replacedTx,
          root: '/tmp/fake-live',
          isReadable: () => true,
        },
        liveRoot: '/tmp/fake-live',
        channelsBlocked: false,
        ownerUserId: allocateEntityId('usr'),
        now,
        targetGeneration: '1', // First standalone in-memory generation.
        restoredBy: { userId: allocateEntityId('usr'), requestId: randomUUID() },
        interruptedTurnIds: [],
      });

      const restored = copyTx.get<{ status: string; extensions_json: string }>(
        'SELECT status, extensions_json FROM capability_calls WHERE call_id = ?',
        callId
      );
      expect(restored?.status).toBe('succeeded');
      expect(restored?.extensions_json).toContain('openkit.action/receipt');

      // Contradictory overlapping call identity refuses restore!
      liveDb
        .prepare(`UPDATE capability_calls SET capability_id = 'mcp.other.tool' WHERE call_id = ?`)
        .run(callId);
      expect(() =>
        callsFamily.restore!({
          copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), copyTx, true),
          replaced: {
            tx: replacedTx,
            root: '/tmp/fake-live',
            isReadable: () => true,
          },
          liveRoot: '/tmp/fake-live',
          channelsBlocked: false,
          ownerUserId: allocateEntityId('usr'),
          now,
          targetGeneration: '1', // First standalone in-memory generation.
          restoredBy: { userId: allocateEntityId('usr'), requestId: randomUUID() },
          interruptedTurnIds: [],
        })
      ).toThrow(/contradicts/);
    } finally {
      backupDb.close();
      liveDb.close();
    }
  });

  it('classifies routine baseline call allow strictly by actual contributors, never non-call or truncated evaluations (S3 §4.4, §5.2)', () => {
    const cleanBaseline = {
      forAdmittedCall: true,
      requiresDecisionRow: false,
      current: true,
      result: 'allow' as const,
      kernelEvaluated: true,
      evaluatedRules: { schemaVersion: 1 as const, entries: [], truncated: false },
      participantCount: 0,
      consumedCount: 0,
      humanApproved: false,
      hasDelegation: false,
      hasApprovalLineage: false,
    };
    expect(isRoutineBaselineCallAllow(cleanBaseline)).toBe(true);
    // Non-call operation cannot use the call exemption.
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, forAdmittedCall: false })).toBe(false);
    // Authored rule, truncated explanation, finite use, delegation, approval, denial, or repair all require a decision row.
    expect(
      isRoutineBaselineCallAllow({
        ...cleanBaseline,
        evaluatedRules: { schemaVersion: 1, entries: [], truncated: true },
      })
    ).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, evaluatedRules: undefined })).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, consumedCount: 1 })).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, participantCount: 1 })).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, humanApproved: true })).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, hasDelegation: true })).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, requiresDecisionRow: true })).toBe(false);
    expect(isRoutineBaselineCallAllow({ ...cleanBaseline, result: 'deny' })).toBe(false);
  });

  it('enforces XOR baseline policy_snapshot_id vs governed admission_decision_id and reads missing links honestly (S3 §4.4, §5.1)', () => {
    const db = new Database(':memory:');
    try {
      applyNativeScopeMigrations(db, 'workspace');
      const tx = wrapTx(db);
      const wsId = allocateEntityId('ws');
      const userId = allocateEntityId('usr');
      const now = '2026-12-28T03:00:00.000Z';
      db.prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{}')`
      ).run(wsId);

      // 1. Baseline call proof: writes policy_snapshot_id + capability.admit Audit, ZERO permission_decisions row.
      const baseCall = startCapabilityCallInTx(tx, 'workspace', wsId, {
        context: {
          workspaceId: wsId,
          family: 'llm',
          operation: 'chat_completions',
          capabilityId: 'llm.chat_completions',
          redactionClass: 'metadata-only',
          authorityActor: { kind: 'user', id: userId },
          requestId: randomUUID(),
        },
        admissionProof: {
          kind: 'baseline',
          policySnapshotId: 'policy:sha256:snap1',
          enforcementPoint: 'llm.gateway.chat_completions',
        },
        now,
      });
      expect(tx.all('SELECT decision_id FROM permission_decisions')).toHaveLength(0);
      const baseProof = readCapabilityAdmissionProofInTx(tx, baseCall.id);
      expect(baseProof).toMatchObject({
        kind: 'baseline',
        callId: baseCall.id,
        family: 'llm',
        operation: 'chat_completions',
        capabilityId: 'llm.chat_completions',
        providerRef: null,
        policySnapshotId: 'policy:sha256:snap1',
        enforcementPoint: 'llm.gateway.chat_completions',
        actor: { kind: 'user', id: userId },
      });

      // Recording an attempted route updates provider_ref so selected Profile is persisted durably.
      writeGatewayRouteLineageInTx(tx, {
        callId: baseCall.id,
        logicalModelId: 'work',
        entry: {
          kind: 'attempt',
          routeMemberId: 'selected',
          providerProfileId: 'selected',
          providerModel: 'gpt-demo',
          selectionReason: 'order',
          attemptOrder: 1,
          retryIndex: 0,
          outputBegan: true,
          terminalResult: 'succeeded',
        },
      });
      expect(readCapabilityAdmissionProofInTx(tx, baseCall.id)).toMatchObject({
        kind: 'baseline',
        providerRef: 'selected',
        enforcementPoint: 'llm.gateway.chat_completions',
      });
      expect(gatewayCopy[0]?.tables).toContain('call_route_entries');

      // 2a. Starting a call with a decision proof whose permission_decisions row does not exist
      // MUST refuse before dispatch (S3 §4.4, admit-proof-decision-not-found) with zero writes.
      const missingDecId = allocateEntityId('pd');
      const governedContext = {
        workspaceId: wsId,
        family: 'mcp' as const,
        operation: 'tools/call',
        capabilityId: 'mcp.demo.tool',
        redactionClass: 'metadata-only' as const,
        authorityActor: { kind: 'user' as const, id: userId },
        requestId: randomUUID(),
      };
      let missingDecisionError: unknown;
      try {
        startCapabilityCallInTx(tx, 'workspace', wsId, {
          context: governedContext,
          admissionProof: {
            kind: 'decision',
            admissionDecisionId: missingDecId,
          },
          now,
        });
      } catch (error) {
        missingDecisionError = error;
      }
      expect(missingDecisionError).toBeInstanceOf(StorageOperationRefusalError);
      expect(missingDecisionError).toMatchObject({
        code: 'invalid_request',
        diagnostic: { check: 'admit-proof-decision-not-found', stage: 'validate' },
      });
      expect(tx.all('SELECT call_id FROM capability_calls')).toHaveLength(1);
      expect(tx.all('SELECT decision_id FROM permission_decisions')).toHaveLength(0);

      // 2b. Admit with real linked decision evidence through its owner, verify intact link first,
      // then remove the decision row post-admission to show honest missing-link reporting (never invents).
      const decisionId = allocateEntityId('pd');
      const linkedDecision = prepareControlPermissionDecision({
        ownerScope: 'workspace',
        workspaceId: wsId,
        decisionId,
        policyEngineVersion: 'policy-kernel-v1',
        policySnapshotId: 'policy:sha256:snap_dec',
        subjectSummary: { actorKind: 'user', userId },
        action: 'mcp.tools/call',
        resourceSummary: { capabilityId: 'mcp.demo.tool', workspaceId: wsId },
        contextSummary: { family: 'mcp', operation: 'tools/call' },
        result: 'allow',
        reasonCode: 'explicit_allow',
        enforcementPoint: 'mcp.gateway.tools_call',
        now: new Date(now),
      });
      const decCall = startCapabilityCallInTx(tx, 'workspace', wsId, {
        context: { ...governedContext, requestId: randomUUID() },
        decision: linkedDecision,
        admissionProof: {
          kind: 'decision',
          admissionDecisionId: decisionId,
        },
        now,
      });
      expect(tx.all('SELECT decision_id FROM permission_decisions')).toHaveLength(1);
      expect(readCapabilityAdmissionProofInTx(tx, decCall.id)).toMatchObject({
        kind: 'decision',
        callId: decCall.id,
        admissionDecisionId: decisionId,
        decisionPresent: true,
        decisionResult: 'allow',
      });

      const deletedDecision = db
        .prepare(`DELETE FROM permission_decisions WHERE decision_id = ?`)
        .run(decisionId);
      expect(deletedDecision.changes).toBe(1);
      const decProof = readCapabilityAdmissionProofInTx(tx, decCall.id);
      expect(decProof).toMatchObject({
        kind: 'decision',
        callId: decCall.id,
        admissionDecisionId: decisionId,
        decisionPresent: false,
        decisionResult: null,
      });

      // 3. Conflicting dual proof (both policy_snapshot_id and admission_decision_id) is refused!
      db.prepare(
        `UPDATE capability_calls SET policy_snapshot_id = 'snap_conflict' WHERE call_id = ?`
      ).run(decCall.id);
      expect(readCapabilityAdmissionProofInTx(tx, decCall.id)).toEqual({
        kind: 'missing',
        callId: decCall.id,
        reason: 'conflicting-proof',
      });
    } finally {
      db.close();
    }
  });

  it('applies all 5 native S3 SQL migration files cleanly on top of real migrated DBs and supports typed purge Audit columns (S3 §§4.1-4.5)', () => {
    const migrations = [
      { scope: 'core' as const, file: 'drizzle/core/0014_s3_storage_formats_and_lifetime.sql' },
      {
        scope: 'workspace' as const,
        file: 'drizzle/workspace/0013_s3_storage_formats_and_lifetime.sql',
      },
      { scope: 'user' as const, file: 'drizzle/user/0009_s3_storage_formats_and_lifetime.sql' },
      {
        scope: 'services/server-knowledge' as const,
        file: 'drizzle/services/server-knowledge/0003_s3_storage_formats_and_lifetime.sql',
      },
      {
        scope: 'extensions/nanohost' as const,
        file: 'drizzle/extensions/nanohost/0007_s3_storage_formats_and_lifetime.sql',
      },
    ];

    for (const { scope, file } of migrations) {
      const db = new Database(':memory:');
      try {
        db.pragma('foreign_keys = ON');
        applyNativeScopeMigrations(db, scope);
        const sql = readFileSync(resolve(process.cwd(), file));
        const hash = createHash('sha256').update(sql).digest('hex');
        expect(
          db.prepare('SELECT hash FROM __drizzle_migrations WHERE hash = ?').all(hash),
          file
        ).toEqual([{ hash }]);

        if (scope === 'workspace') {
          const tx = wrapTx(db);
          const wsId = allocateEntityId('ws');
          const userId = allocateEntityId('usr');
          const reqId = randomUUID();
          const now = '2026-12-28T04:15:00.000Z';
          const inputHash = 'a'.repeat(64);
          db.prepare(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{}')`
          ).run(wsId);
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              workspaceId: wsId,
              requestId: reqId,
              actor: { kind: 'user', id: userId },
              category: 'system',
              action: 'worker_environment.purge.recorded',
              resource: 'wsstore_demo',
              outcome: 'succeeded',
              summary: 'Recorded Worker environment purge (purged, purged, revision 2).',
              now: new Date(now),
            }),
            {
              purgeDecision: {
                inputHash,
                outcome: 'purged',
                state: 'purged',
                revision: 2,
                decidedAt: now,
              },
            }
          );
          const stored = db
            .prepare(
              `SELECT summary, purge_input_hash, purge_outcome, purge_state, purge_revision, purge_decided_at
               FROM audit_events WHERE request_id = ?`
            )
            .get(reqId) as Record<string, unknown>;
          expect(stored).toEqual({
            summary: 'Recorded Worker environment purge (purged, purged, revision 2).',
            purge_input_hash: inputHash,
            purge_outcome: 'purged',
            purge_state: 'purged',
            purge_revision: 2,
            purge_decided_at: now,
          });
          expect(policyDecisionsCopy.tables).toContain('work_policy_statements');
          expect(policyDecisionsCopy.tables).toContain('policy_statement_uses');
        }
      } finally {
        db.close();
      }
    }
  });
});
