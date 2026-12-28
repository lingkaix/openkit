import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { vaultStorageOperations } from '../vault/vault-storage.js';
import { controlStoreFor, executeRunnerStatement, type StorageWriteTx } from './control-store.js';
import {
  createStorageOperationRegistry,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  executeRegisteredStorageWrite,
  executeRunnerIdempotencyReceiptDelete,
  storageIdempotencyKey,
} from './core-write-operation-table.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { pruneExpiredReceiptsInTx, RECEIPT_PRUNE_BATCH_LIMIT } from './receipt-pruning.js';
import { CORE_CALLER } from './storage-caller.js';

function insertReceiptViaRunner(
  tx: StorageWriteTx,
  input: {
    readonly requestKey: string;
    readonly commandName: string;
    readonly requestId: string;
    readonly inputHash: string;
    readonly responseKind: string;
    readonly responseId: string;
    readonly createdAt: string;
    readonly expiresAt: string | null;
  }
): void {
  executeRunnerStatement(
    tx,
    [{ table: 'idempotency_requests', action: 'INSERT' }],
    `INSERT INTO idempotency_requests (
       request_key, command_name, request_id, scope_json, input_hash,
       response_kind, response_id, created_at, expires_at
     ) VALUES (?, ?, ?, '{}', ?, ?, ?, ?, ?)`,
    [
      input.requestKey,
      input.commandName,
      input.requestId,
      input.inputHash,
      input.responseKind,
      input.responseId,
      input.createdAt,
      input.expiresAt,
    ]
  );
}

describe('Receipt pruning proof preservation contracts (A-PRT-102..107, A-PRT-109, A-PRT-117, S3 §4.5)', () => {
  it('pins expired Vault creation receipts across all three families when owner creation_request_json proof is missing, mismatched, duplicated, or malformed, while pruning proven expired receipts and unrelated eligible work', () => {
    const nowIso = '2026-12-28T12:00:00.000Z';
    const createdIso = '2026-12-19T00:00:00.000Z';
    const expiredIso = '2026-12-26T00:00:00.000Z';
    const otherCreatedIso = '2026-12-18T00:00:00.000Z';

    const wsDb = new Database(':memory:');
    const userDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(wsDb, 'workspace');
      applyNativeScopeMigrations(userDb, 'user');
      const wsStore = controlStoreFor(wsDb);
      const userStore = controlStoreFor(userDb);
      const wsId = allocateEntityId('ws');
      const userId = allocateEntityId('usr');
      const actorJson = JSON.stringify({ kind: 'user', id: userId });

      // 1. Workspace DB: vault.reference.create + vault.grant.create (proven, unproved, mismatched,
      //    duplicated, timestamp-mismatched) + unrelated eligible receipt.
      const refProvenId = allocateEntityId('vault');
      const refUnprovedId = allocateEntityId('vault');
      const refContradictoryId = allocateEntityId('vault');
      const refDoubleAId = allocateEntityId('vault');
      const refDoubleBId = allocateEntityId('vault');
      const refTimeMismatchId = allocateEntityId('vault');
      const grantProvenId = allocateEntityId('grant');
      const grantUnprovedId = allocateEntityId('grant');

      const keyRefProven = '1'.repeat(64);
      const hashRefProven = 'a'.repeat(64);
      const keyRefUnproved = '2'.repeat(64);
      const hashRefUnproved = 'b'.repeat(64);
      const keyRefContra = '3'.repeat(64);
      const hashRefContra = 'c'.repeat(64);
      const keyRefDouble = '4'.repeat(64);
      const hashRefDouble = 'd'.repeat(64);
      const keyRefTime = '5'.repeat(64);
      const hashRefTime = 'e'.repeat(64);
      const keyGrantProven = '6'.repeat(64);
      const hashGrantProven = 'f'.repeat(64);
      const keyGrantUnproved = '7'.repeat(64);
      const hashGrantUnproved = '0'.repeat(64);
      const keyUnrelated = '8'.repeat(64);

      wsStore.write((tx) => {
        tx.run(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`,
          wsId,
          JSON.stringify({ id: wsId })
        );
        const insertRef = (id: string, createdAt: string, proofJson: string | null) => {
          tx.run(
            `INSERT INTO vault_references (
               reference_id, display_name, secret_kind, fields_json, workers_may_hold,
               people_may_see, current_version, status, created_at, updated_at,
               created_by_json, creation_request_json
             ) VALUES (?, 'Secret', 'api-key', '[]', 1, 0, 1, 'active', ?, ?, ?, ?)`,
            id,
            createdAt,
            createdAt,
            actorJson,
            proofJson
          );
        };

        insertRef(
          refProvenId,
          createdIso,
          JSON.stringify({ requestKey: keyRefProven, inputHash: hashRefProven })
        );
        insertRef(refUnprovedId, createdIso, null);
        insertRef(
          refContradictoryId,
          createdIso,
          JSON.stringify({ requestKey: keyRefContra, inputHash: '9'.repeat(64) })
        );
        insertRef(
          refDoubleAId,
          createdIso,
          JSON.stringify({ requestKey: keyRefDouble, inputHash: hashRefDouble })
        );
        insertRef(
          refDoubleBId,
          createdIso,
          JSON.stringify({ requestKey: keyRefDouble, inputHash: hashRefDouble })
        );
        insertRef(
          refTimeMismatchId,
          otherCreatedIso,
          JSON.stringify({ requestKey: keyRefTime, inputHash: hashRefTime })
        );

        const insertGrant = (id: string, proofJson: string | null) => {
          tx.run(
            `INSERT INTO vault_grants (
               grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
               reference_generation, subject_summary, allowed_injection_paths, lifetime, status,
               created_at, creation_request_json, schema_version
             ) VALUES (?, 'target', ?, 'workspace', ?, 1, 'sub', '["gateway-only"]', 'workspace', 'active', ?, ?, 1)`,
            id,
            refProvenId,
            wsId,
            createdIso,
            proofJson
          );
        };
        insertGrant(
          grantProvenId,
          JSON.stringify({ requestKey: keyGrantProven, inputHash: hashGrantProven })
        );
        insertGrant(grantUnprovedId, null);

        insertReceiptViaRunner(tx, {
          requestKey: keyRefProven,
          commandName: 'vault.reference.create',
          requestId: 'req-ref-proven',
          inputHash: hashRefProven,
          responseKind: 'vault-reference',
          responseId: refProvenId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyRefUnproved,
          commandName: 'vault.reference.create',
          requestId: 'req-ref-unproved',
          inputHash: hashRefUnproved,
          responseKind: 'vault-reference',
          responseId: refUnprovedId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyRefContra,
          commandName: 'vault.reference.create',
          requestId: 'req-ref-contra',
          inputHash: hashRefContra,
          responseKind: 'vault-reference',
          responseId: refContradictoryId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyRefDouble,
          commandName: 'vault.reference.create',
          requestId: 'req-ref-double',
          inputHash: hashRefDouble,
          responseKind: 'vault-reference',
          responseId: refDoubleAId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyRefTime,
          commandName: 'vault.reference.create',
          requestId: 'req-ref-time',
          inputHash: hashRefTime,
          responseKind: 'vault-reference',
          responseId: refTimeMismatchId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyGrantProven,
          commandName: 'vault.grant.create',
          requestId: 'req-grant-proven',
          inputHash: hashGrantProven,
          responseKind: 'vault-grant',
          responseId: grantProvenId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyGrantUnproved,
          commandName: 'vault.grant.create',
          requestId: 'req-grant-unproved',
          inputHash: hashGrantUnproved,
          responseKind: 'vault-grant',
          responseId: grantUnprovedId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyUnrelated,
          commandName: 'thread.create',
          requestId: 'req-unrelated',
          inputHash: '1'.repeat(64),
          responseKind: 'thread',
          responseId: allocateEntityId('th'),
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
      });

      const wsPass = wsStore.write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'workspace',
          nowIso,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );

      // Only the 2 proven Vault creation receipts + 1 unrelated eligible receipt were pruned.
      expect([...wsPass.deletedKeys].sort()).toEqual(
        [keyRefProven, keyGrantProven, keyUnrelated].sort()
      );
      expect(wsPass.skippedPinnedCount).toBe(5);
      expect(wsPass.hasMoreEligible).toBe(false);

      const remainingWsKeys = (
        wsDb
          .prepare('SELECT request_key FROM idempotency_requests ORDER BY request_key ASC')
          .all() as Array<{ request_key: string }>
      ).map((r) => r.request_key);
      expect(remainingWsKeys).toEqual(
        [keyRefUnproved, keyRefContra, keyRefDouble, keyRefTime, keyGrantUnproved].sort()
      );

      // 2. User DB: vault.share-create (proven vs unproved) under normal expiry and legal hold.
      const userRefId = allocateEntityId('vault');
      const shareProvenId = 'vshare_proven_01';
      const shareUnprovedId = 'vshare_unproved_02';
      const keyShareProven = 'a'.repeat(64);
      const hashShareProven = '1'.repeat(64);
      const keyShareUnproved = 'b'.repeat(64);
      const hashShareUnproved = '2'.repeat(64);

      userStore.write((tx) => {
        tx.run(
          `INSERT INTO vault_references (
             reference_id, display_name, secret_kind, fields_json, workers_may_hold,
             people_may_see, current_version, status, created_at, updated_at,
             created_by_json, creation_request_json
           ) VALUES (?, 'User Secret', 'api-key', '[]', 0, 0, 1, 'active', ?, ?, ?, NULL)`,
          userRefId,
          createdIso,
          createdIso,
          actorJson
        );
        tx.run(
          `INSERT INTO vault_shares (
             share_id, vault_reference_id, workspace_id, audience, workers_may_hold,
             membership_id, created_at, creation_request_json
           ) VALUES (?, ?, ?, 'workspace', 0, 'mem-1', ?, ?)`,
          shareProvenId,
          userRefId,
          wsId,
          createdIso,
          JSON.stringify({ requestKey: keyShareProven, inputHash: hashShareProven })
        );
        tx.run(
          `INSERT INTO vault_shares (
             share_id, vault_reference_id, workspace_id, audience, workers_may_hold,
             membership_id, created_at, creation_request_json
           ) VALUES (?, ?, ?, 'workspace', 0, 'mem-1', ?, NULL)`,
          shareUnprovedId,
          userRefId,
          wsId,
          createdIso
        );
        insertReceiptViaRunner(tx, {
          requestKey: keyShareProven,
          commandName: 'vault.share-create',
          requestId: 'req-share-proven',
          inputHash: hashShareProven,
          responseKind: 'vault-share',
          responseId: shareProvenId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        insertReceiptViaRunner(tx, {
          requestKey: keyShareUnproved,
          commandName: 'vault.share-create',
          requestId: 'req-share-unproved',
          inputHash: hashShareUnproved,
          responseKind: 'vault-share',
          responseId: shareUnprovedId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
      });

      // Under legal hold, even the proven expired receipt stays intact.
      const heldPass = userStore.write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'user',
          nowIso,
          legalHold: true,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );
      expect(heldPass.deletedKeys).toEqual([]);

      // Without legal hold, proven share receipt prunes while unproved share receipt stays pinned.
      const userPass = userStore.write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'user',
          nowIso,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );
      expect(userPass.deletedKeys).toEqual([keyShareProven]);
      expect(userPass.skippedPinnedCount).toBe(1);
      const remainingUserKeys = (
        userDb.prepare('SELECT request_key FROM idempotency_requests').all() as Array<{
          request_key: string;
        }>
      ).map((r) => r.request_key);
      expect(remainingUserKeys).toEqual([keyShareUnproved]);
    } finally {
      wsDb.close();
      userDb.close();
    }
  });

  it('distinguishes malformed and contradictory receipt time intervals from ordinary expiry without starving bounded pruning of eligible rows', () => {
    const db = new Database(':memory:');
    try {
      applyNativeScopeMigrations(db, 'workspace');
      const store = controlStoreFor(db);
      const nowIso = '2026-12-28T12:00:00.000Z';

      store.write((tx) => {
        // Contradictory: expires_at strictly earlier than created_at (NC10 #390 shape).
        insertReceiptViaRunner(tx, {
          requestKey: 'key_inverted',
          commandName: 'turn.interrupt',
          requestId: 'req-inverted',
          inputHash: 'a'.repeat(64),
          responseKind: 'turn',
          responseId: allocateEntityId('tu'),
          createdAt: '2026-12-28T11:00:00.000Z',
          expiresAt: '2026-01-08T00:00:00.000Z',
        });
        // Contradictory: zero-length interval (expires_at === created_at).
        insertReceiptViaRunner(tx, {
          requestKey: 'key_zero_ttl',
          commandName: 'turn.interrupt',
          requestId: 'req-zero',
          inputHash: 'b'.repeat(64),
          responseKind: 'turn',
          responseId: allocateEntityId('tu'),
          createdAt: '2026-12-20T00:00:00.000Z',
          expiresAt: '2026-12-20T00:00:00.000Z',
        });
        // Malformed timestamp string that sorts <= nowIso lexically.
        insertReceiptViaRunner(tx, {
          requestKey: 'key_nan_date',
          commandName: 'turn.interrupt',
          requestId: 'req-nan',
          inputHash: 'c'.repeat(64),
          responseKind: 'turn',
          responseId: allocateEntityId('tu'),
          createdAt: 'not-a-timestamp',
          expiresAt: '2026-01-09T00:00:00.000Z',
        });
        // Contradictory positive non-7-day lifetime (1 day instead of DEFAULT_IDEMPOTENCY_TTL_MS):
        // replay refuses this interval at core-write-operation-table.ts:1361-1373, so pruning must
        // keep it pinned rather than deleting it as ordinary expiry (Finding 1, A-PRT-106/109).
        insertReceiptViaRunner(tx, {
          requestKey: 'key_one_day_ttl',
          commandName: 'turn.interrupt',
          requestId: 'req-one-day',
          inputHash: 'e'.repeat(64),
          responseKind: 'turn',
          responseId: allocateEntityId('tu'),
          createdAt: '2026-12-20T00:00:00.000Z',
          expiresAt: '2026-12-21T00:00:00.000Z',
        });
        // 260 ordinary expired receipts after the malformed rows to prove bounded selection works.
        for (let i = 0; i < 260; i += 1) {
          insertReceiptViaRunner(tx, {
            requestKey: `key_normal_${String(i).padStart(4, '0')}`,
            commandName: 'thread.create',
            requestId: `req-normal-${i}`,
            inputHash: 'd'.repeat(64),
            responseKind: 'thread',
            responseId: allocateEntityId('th'),
            createdAt: '2026-12-20T00:00:00.000Z',
            expiresAt: '2026-12-27T00:00:00.000Z',
          });
        }
      });

      const firstPass = store.write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'workspace',
          nowIso,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );
      expect(firstPass.skippedPinnedCount).toBe(4);
      expect(firstPass.deletedKeys).toHaveLength(RECEIPT_PRUNE_BATCH_LIMIT);
      expect(firstPass.hasMoreEligible).toBe(true);

      const secondPass = store.write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'workspace',
          nowIso,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );
      expect(secondPass.skippedPinnedCount).toBe(4);
      expect(secondPass.deletedKeys).toHaveLength(4);
      expect(secondPass.hasMoreEligible).toBe(false);

      // All 4 malformed/contradictory receipts remain untouched for replay refusal (A-PRT-106).
      const remaining = (
        db
          .prepare('SELECT request_key FROM idempotency_requests ORDER BY request_key ASC')
          .all() as Array<{ request_key: string }>
      ).map((r) => r.request_key);
      expect(remaining).toEqual([
        'key_inverted',
        'key_nan_date',
        'key_one_day_ttl',
        'key_zero_ttl',
      ]);
    } finally {
      db.close();
    }
  });

  it('prunes ordinarily expired Core connector grant receipts while preserving Core vault.reference.create pinning and post-cleanup replay refusal (Finding 2, vault-storage.ts:4069-4082,4140)', () => {
    const coreDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(coreDb, 'core');
      const coreStore = controlStoreFor(coreDb);
      const nowIso = '2026-12-28T12:00:00.000Z';
      const createdMs = Date.parse('2026-12-19T00:00:00.000Z');
      const createdIso = new Date(createdMs).toISOString();
      const expiredIso = new Date(createdMs + DEFAULT_IDEMPOTENCY_TTL_MS).toISOString();
      const adminId = allocateEntityId('usr');
      const actorJson = JSON.stringify({ kind: 'user', id: adminId });
      const coreRefId = allocateEntityId('vault');
      const coreUnprovedRefId = allocateEntityId('vault');
      const coreGrantId = allocateEntityId('grant');
      const grantReqId = '01944c50-0000-7000-8000-000000000101';
      const grantScope = {
        commandName: 'vault.server-mcp-grant-create',
        owner: 'core',
        actorId: adminId,
      };
      const keyCoreGrant = storageIdempotencyKey('vault.grant.create', grantReqId, grantScope);
      const keyCoreRefUnproved = 'c'.repeat(64);
      const oneDayReqId = '01944c50-0000-7000-8000-000000000102';
      const keyCoreGrantOneDay = storageIdempotencyKey(
        'vault.grant.create',
        oneDayReqId,
        grantScope
      );

      coreStore.write((tx) => {
        tx.run(
          `INSERT INTO vault_references (
             reference_id, display_name, secret_kind, fields_json, workers_may_hold,
             people_may_see, current_version, status, created_at, updated_at,
             created_by_json, creation_request_json
           ) VALUES (?, 'Core Secret', 'api-key', '[]', 0, 0, 1, 'active', ?, ?, ?, NULL)`,
          coreRefId,
          createdIso,
          createdIso,
          actorJson
        );
        tx.run(
          `INSERT INTO vault_references (
             reference_id, display_name, secret_kind, fields_json, workers_may_hold,
             people_may_see, current_version, status, created_at, updated_at,
             created_by_json, creation_request_json
           ) VALUES (?, 'Core Unproved Secret', 'api-key', '[]', 0, 0, 1, 'active', ?, ?, ?, NULL)`,
          coreUnprovedRefId,
          createdIso,
          createdIso,
          actorJson
        );
        // Core vault_grants has no creation_request_json column (vault.server-mcp-grant-create).
        tx.run(
          `INSERT INTO vault_grants (
             grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
             reference_generation, owner_scope, subject_summary, target_capability_id,
             allowed_injection_paths, lifetime, status, created_at, schema_version
           ) VALUES (
             ?, 'target', ?, 'server', 'server',
             1, 'server', 'Server MCP', 'mcp:server:demo',
             '["gateway-only"]', 'persistent', 'active', ?, 1
           )`,
          coreGrantId,
          coreRefId,
          createdIso
        );
        appendAuditEvent(
          tx,
          prepareAuditEvent({
            workspaceId: null,
            action: 'vault.server-mcp-grant-create',
            category: 'command',
            actor: { kind: 'user', id: adminId },
            requestId: grantReqId,
            vaultGrantId: coreGrantId,
            outcome: 'succeeded',
            resource: `vault_grant:${coreGrantId}`,
            severity: 'info',
            summary: 'Server MCP grant created.',
            now: new Date(createdMs),
            occurredAt: new Date(createdMs),
          })
        );
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'INSERT' }],
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'vault.grant.create', ?, ?, ?, 'vault-grant', ?, ?, ?)`,
          [
            keyCoreGrant,
            grantReqId,
            JSON.stringify(grantScope),
            'a'.repeat(64),
            coreGrantId,
            createdIso,
            expiredIso,
          ]
        );
        // Unproved Core vault.reference.create MUST stay pinned.
        insertReceiptViaRunner(tx, {
          requestKey: keyCoreRefUnproved,
          commandName: 'vault.reference.create',
          requestId: 'req-core-ref-unproved',
          inputHash: 'b'.repeat(64),
          responseKind: 'vault-reference',
          responseId: coreUnprovedRefId,
          createdAt: createdIso,
          expiresAt: expiredIso,
        });
        // Positive 1-day interval on Core grant receipt MUST stay pinned (Finding 1) so replay
        // continues to refuse the malformed interval at core-write-operation-table.ts:1361-1373.
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'INSERT' }],
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'vault.grant.create', ?, ?, ?, 'vault-grant', ?, ?, ?)`,
          [
            keyCoreGrantOneDay,
            oneDayReqId,
            JSON.stringify(grantScope),
            'f'.repeat(64),
            coreGrantId,
            '2026-12-20T00:00:00.000Z',
            '2026-12-21T00:00:00.000Z',
          ]
        );
      });

      const pass = coreStore.write((tx) =>
        pruneExpiredReceiptsInTx(tx, {
          scope: 'core',
          nowIso,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        })
      );

      // The valid 7-day expired Core connector grant receipt is pruned; the unproved Core
      // reference receipt and the 1-day malformed interval receipt remain pinned.
      expect(pass.deletedKeys).toEqual([keyCoreGrant]);
      expect(pass.skippedPinnedCount).toBe(2);
      expect(pass.hasMoreEligible).toBe(false);

      const grantRegistry = createStorageOperationRegistry([vaultStorageOperations]);

      // Repeating the 1-day malformed interval request after cleanup still hits the pinned receipt
      // and refuses with recovery_required at core-write-operation-table.ts:1361-1373.
      expect(() =>
        executeRegisteredStorageWrite(
          grantRegistry,
          coreDb,
          'core',
          'core',
          undefined,
          vaultStorageOperations.ops.grantCreateCommand.op,
          {
            ownerScope: 'server',
            caller: CORE_CALLER,
            actor: { kind: 'user', id: adminId },
            commandName: 'vault.server-mcp-grant-create',
            requestId: oneDayReqId,
            grantId: allocateEntityId('grant'),
            vaultReferenceId: coreRefId,
            subjectSummary: 'Server MCP',
            targetCapabilityId: 'mcp:server:demo',
            allowedInjectionPaths: ['gateway-only'],
            lifetime: 'server',
            destination: 'https://mcp.example.test',
          }
        )
      ).toThrow(expect.objectContaining({ code: 'recovery_required' }));

      // Repeating the Core connector grant creation after receipt cleanup still refuses with
      // recovery_required via vault-storage.ts:4069-4082 without creating a duplicate grant.
      expect(() =>
        executeRegisteredStorageWrite(
          grantRegistry,
          coreDb,
          'core',
          'core',
          undefined,
          vaultStorageOperations.ops.grantCreateCommand.op,
          {
            ownerScope: 'server',
            caller: CORE_CALLER,
            actor: { kind: 'user', id: adminId },
            commandName: 'vault.server-mcp-grant-create',
            requestId: grantReqId,
            grantId: allocateEntityId('grant'),
            vaultReferenceId: coreRefId,
            subjectSummary: 'Server MCP',
            targetCapabilityId: 'mcp:server:demo',
            allowedInjectionPaths: ['gateway-only'],
            lifetime: 'server',
            destination: 'https://mcp.example.test',
          }
        )
      ).toThrow(expect.objectContaining({ code: 'recovery_required' }));
      expect(
        coreDb.prepare('SELECT count(*) AS count FROM vault_grants').get() as { count: number }
      ).toEqual({ count: 1 });
    } finally {
      coreDb.close();
    }
  });
});
