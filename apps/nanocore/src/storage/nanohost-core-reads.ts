import { lstatSync, realpathSync } from 'node:fs';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { z } from 'zod';
import type { NanoHostTransportTokenRow } from '../auth/nanohost-transport-codecs.js';
import { readNanoHostTransportTokenRecord } from '../auth/nanohost-transport-codecs.js';
import {
  getNanoHostTransportTokenRecord,
  listNanoHostTransportTokenRecords,
} from '../auth/nanohost-transport-token-store.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import { isRc2SandboxIngressSealed } from '../runtime/nanohost-harness-records.js';
import {
  getNanoHostRuntimeTarget,
  requireStoredNanoHostPhysicalEpoch,
} from '../runtime/nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  readNanoHostCreatorForSession,
} from '../runtime/worker-backend-session-records.js';
import { getWorkerControlAcceptedFinalStatus } from '../runtime/worker-control-final-receipt.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements.js';
import {
  getWorkerStorageBinding,
  listWorkerStorageBindings,
} from '../runtime/worker-storage-binding-records.js';
import {
  type VerifiedWorkspaceCapture,
  verifyWorkspaceCaptureAtGateInDb,
} from '../runtime/workspace-reconciliation-read.js';
import type { NanoHostCoreReads } from './control-kernel-port.js';
import { controlStoreDriverFailure } from './control-store.js';
import { openControlStoreProductReadHandle } from './control-store-product-records.js';
import type { NanoHostCaptureGateInput } from './control-store-worker-protocol.js';
import { readbackCoreJournalByOriginalKey } from './core-journal-native.js';
import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  SandboxRuntimeSnapshotRow,
} from './core-write-reads.js';
import { readDecidingReceiptAsEvidence } from './core-write-receipts.js';
import type { CurrentHostReadyFacts } from './core-write-tenure.js';
import { clampRemainingMs, hasRemainingTime } from './core-write-time.js';
import { bindWorkspaceSqlite } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import {
  readbackHostDesiredObjectByOriginalKey,
  readbackHostDesiredSyncByOriginalKey,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  readNanoHostObjectBlob,
} from './nanohost-desired-objects-native.js';
import { readTarget } from './nanohost-epoch-invalidation.js';
import {
  readbackNanoHostNativeByOriginalKey,
  readNanoHostEpochInvalidation,
  readPendingNanoHostEpochRetirement,
} from './nanohost-epoch-invalidation-native.js';
import type { StorageResult } from './storage-owner.js';

const bindingRef = z.string().min(1);
const pageLimit = z.number().int().min(1).max(128);
const resident = z.object({
  binding: bindingRef,
  origin: z.string().transform(requireStoredNanoHostPhysicalEpoch),
  target: z.string().min(1),
  drain: z.enum(['accepting', 'draining']),
  refusalDrained: z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1),
});

/** Verified physical opening descriptor bound to a bounded off-Main snapshot reader (W6). */
export interface VerifiedReadOpening {
  readonly databaseKey: string;
  readonly path: string;
  readonly identity: string;
  readonly openingGeneration: OpeningGeneration;
  readonly dataRoot?: string | undefined;
  readonly closing?: boolean | undefined;
}

/**
 * Reads `CurrentHostReadyFacts` synchronously from an open Native SQLite handle (D1-W5).
 * Used inside host-0 Core transactions (via a fresh short query-only Native snapshot) and inside
 * NanoHost Native transactions so every Host-authority write checks current Ready facts, never stale prep views.
 */
export function readCurrentHostReadyFactsFromNative(
  nativeSqlite: Database.Database,
  targetId?: string
): CurrentHostReadyFacts | null {
  const row =
    targetId !== undefined
      ? getNanoHostRuntimeTarget({ sqlite: nativeSqlite }, targetId)
      : (() => {
          const single = nativeSqlite
            .prepare('SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 2')
            .all() as { targetId: string }[];
          if (single.length !== 1) return null;
          return getNanoHostRuntimeTarget({ sqlite: nativeSqlite }, single[0]!.targetId);
        })();
  if (!row) return null;
  return {
    deploymentId: row.deploymentId,
    identityId: row.identityId,
    targetId: row.targetId,
    physicalEpoch: row.physicalEpoch,
    ready: row.ready,
    predecessorFenced: row.predecessorFenced,
    connectionGeneration: row.connectionGeneration,
    receiptStoreId: row.receiptStoreId,
  };
}

function verifyPhysicalFileIdentity(path: string, expectedIdentity: string): boolean {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
    return false;
  }
  if (`${stat.dev}:${stat.ino}` !== expectedIdentity) {
    return false;
  }
  try {
    return realpathSync(path) === path;
  } catch {
    return false;
  }
}

function runInVerifiedShortSnapshot<Value>(
  opening: VerifiedReadOpening,
  expectedOpeningGeneration: OpeningGeneration,
  deadline: BoundedSnapshotReadRequest['deadline'],
  read: (sqlite: Database.Database) => AsyncReadResult<Value>
): AsyncReadResult<Value> {
  if (opening.closing) {
    return {
      state: 'unavailable',
      kind: 'closing',
      reason: `Opening ${opening.databaseKey} is closing.`,
    };
  }
  if (opening.openingGeneration !== expectedOpeningGeneration) {
    return {
      state: 'unavailable',
      kind: 'opening-mismatch',
      reason: `Expected opening generation ${expectedOpeningGeneration}, observed ${opening.openingGeneration}.`,
    };
  }
  if (!hasRemainingTime(deadline)) {
    return {
      state: 'unavailable',
      kind: 'busy-timeout',
      reason: 'Read deadline expired before acquiring WAL snapshot.',
    };
  }
  if (!verifyPhysicalFileIdentity(opening.path, opening.identity)) {
    return {
      state: 'unavailable',
      kind: 'recovery-required',
      reason: `Physical file identity changed for ${opening.databaseKey}.`,
    };
  }
  const timeoutMs = Math.floor(clampRemainingMs(deadline, 1_000));
  let sqlite: Database.Database;
  try {
    sqlite = new Database(opening.path, {
      readonly: true,
      fileMustExist: true,
      timeout: timeoutMs,
    });
  } catch (error) {
    const code = controlStoreDriverFailure(error);
    if (typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) {
      return {
        state: 'unavailable',
        kind: 'busy-timeout',
        reason: `SQLite busy opening read snapshot (${code}).`,
      };
    }
    return {
      state: 'unavailable',
      kind: 'not-open',
      reason: 'Read target database could not be opened.',
    };
  }
  try {
    sqlite.pragma('query_only = ON');
    sqlite.pragma(`busy_timeout = ${timeoutMs}`);
    if (!verifyPhysicalFileIdentity(opening.path, opening.identity)) {
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: `Physical file identity changed after opening ${opening.databaseKey}.`,
      };
    }
    sqlite.exec('BEGIN DEFERRED');
    try {
      const outcome = read(sqlite);
      sqlite.exec('COMMIT');
      return outcome;
    } finally {
      if (sqlite.inTransaction) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Read-only rollback best-effort.
        }
      }
    }
  } catch (error) {
    const code = controlStoreDriverFailure(error);
    if (typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) {
      return {
        state: 'unavailable',
        kind: 'busy-timeout',
        reason: `SQLite read snapshot timed out (${code}).`,
      };
    }
    if (
      typeof code === 'string' &&
      (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT'))
    ) {
      return {
        state: 'failed-verification',
        reason: `Read snapshot failed integrity check (${code}).`,
      };
    }
    return {
      state: 'unavailable',
      kind: 'recovery-required',
      reason: error instanceof Error ? error.message : 'Read snapshot failed.',
    };
  } finally {
    sqlite.close();
  }
}

function executeCaptureGateOnSqlite(
  sqlite: Database.Database,
  dataRoot: string | undefined,
  input: NanoHostCaptureGateInput,
  openingGeneration: OpeningGeneration,
  readerGeneration: ReaderGeneration
): AsyncReadResult<readonly VerifiedWorkspaceCapture[]> {
  if (!dataRoot) {
    return {
      state: 'unavailable',
      kind: 'recovery-required',
      reason: 'Capture-gate read requires an admitted dataRoot.',
    };
  }
  if ('attemptId' in input) {
    const anchor = getWorkerBackendSession({ sqlite }, input.attemptId);
    if (!anchor) {
      return {
        state: 'proved-absent',
        openingGeneration,
        readerGeneration,
      };
    }
    const reader = openControlStoreProductReadHandle(
      workspaceDbPath(dataRoot, anchor.workspaceId),
      {
        kind: 'workspace',
        workspaceId: anchor.workspaceId,
      }
    );
    try {
      const verified = verifyWorkspaceCaptureAtGateInDb(
        bindWorkspaceSqlite(reader.sqlite, dataRoot, anchor.workspaceId),
        anchor,
        input.requiredBoundary,
        input.successorAttemptId
      );
      return {
        state: 'value',
        value: verified,
        openingGeneration,
        readerGeneration,
      };
    } catch (error) {
      return {
        state: 'failed-verification',
        reason: error instanceof Error ? error.message : 'Workspace capture verification failed.',
      };
    } finally {
      reader.sqlite.close();
    }
  }
  // Preserves runtime/nanohost-capture-anchors.ts:76-84: no resident and no hint returns [].
  let anchors: ReturnType<typeof readNanoHostWorkspaceCaptureAnchors>;
  try {
    anchors = readNanoHostWorkspaceCaptureAnchors({ sqlite }, input.sandboxBindingRef);
  } catch (error) {
    return {
      state: 'failed-verification',
      reason:
        error instanceof Error ? error.message : 'Workspace capture anchor verification failed.',
    };
  }
  if (anchors.length === 0) {
    return {
      state: 'value',
      value: [],
      openingGeneration,
      readerGeneration,
    };
  }
  const results: VerifiedWorkspaceCapture[] = [];
  for (const anchor of anchors) {
    const reader = openControlStoreProductReadHandle(
      workspaceDbPath(dataRoot, anchor.workspaceId),
      {
        kind: 'workspace',
        workspaceId: anchor.workspaceId,
      }
    );
    try {
      results.push(
        ...verifyWorkspaceCaptureAtGateInDb(
          bindWorkspaceSqlite(reader.sqlite, dataRoot, anchor.workspaceId),
          anchor
        )
      );
    } catch (error) {
      return {
        state: 'failed-verification',
        reason: error instanceof Error ? error.message : 'Workspace capture verification failed.',
      };
    } finally {
      reader.sqlite.close();
    }
  }
  return {
    state: 'value',
    value: results,
    openingGeneration,
    readerGeneration,
  };
}

/**
 * Executes one typed `CaptureGateReadRequest` inside a verified short query-only WAL snapshot (W6, A4).
 * Never queues behind a blocked writer thread when invoked from the dedicated read worker.
 */
export function executeCaptureGateRead(
  opening: VerifiedReadOpening,
  request: CaptureGateReadRequest,
  readerGeneration: ReaderGeneration
): AsyncReadResult<readonly VerifiedWorkspaceCapture[]> {
  return runInVerifiedShortSnapshot(
    opening,
    request.expectedOpeningGeneration,
    request.deadline,
    (sqlite) =>
      executeCaptureGateOnSqlite(
        sqlite,
        opening.dataRoot,
        request.input,
        opening.openingGeneration,
        readerGeneration
      )
  );
}

/**
 * Executes one typed `BoundedSnapshotReadRequest` from `CoreWriteReadQueryMap` on a short query-only WAL snapshot (W6, A1).
 */
export function executeBoundedSnapshotRead<QueryName extends CoreWriteReadQueryName>(
  opening: VerifiedReadOpening,
  request: BoundedSnapshotReadRequest<QueryName>,
  readerGeneration: ReaderGeneration
): AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']> {
  return runInVerifiedShortSnapshot(
    opening,
    request.expectedOpeningGeneration,
    request.deadline,
    (sqlite) => {
      const og = opening.openingGeneration;
      const rg = readerGeneration;
      const valueResult = <V>(value: V): AsyncReadResult<V> => ({
        state: 'value',
        value,
        openingGeneration: og,
        readerGeneration: rg,
      });
      const absent = (): AsyncReadResult<never> => ({
        state: 'proved-absent',
        openingGeneration: og,
        readerGeneration: rg,
      });

      switch (request.queryName) {
        case 'nanohost.runtime-target': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.runtime-target']['params'];
          let targetId = params.targetId;
          if (!targetId) {
            const single = sqlite
              .prepare('SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 2')
              .all() as { targetId: string }[];
            if (single.length === 0)
              return valueResult(null) as AsyncReadResult<
                CoreWriteReadQueryMap[QueryName]['result']
              >;
            if (single.length > 1) {
              return {
                state: 'failed-verification',
                reason: 'Multiple NanoHost runtime targets exist when reading without targetId.',
              };
            }
            targetId = single[0]!.targetId;
          }
          const target = getNanoHostRuntimeTarget({ sqlite }, targetId);
          return (target === null ? absent() : valueResult(target)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.transport-token': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.transport-token']['params'];
          if (params.mode === 'by-id') {
            const record = getNanoHostTransportTokenRecord({ sqlite }, params.tokenId);
            return (record === null ? absent() : valueResult(record)) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          }
          if (params.mode === 'verify-prepare') {
            const row = sqlite
              .prepare('SELECT * FROM nanohost_transport_tokens WHERE token_hash = ?')
              .get(params.tokenHash) as NanoHostTransportTokenRow | undefined;
            if (!row)
              return absent() as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
            return valueResult(readNanoHostTransportTokenRecord(row)) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          }
          const row = sqlite
            .prepare(
              `SELECT t.* FROM nanohost_transport_tokens t
               JOIN nanohost_integration_identities i
                 ON i.identity_id = t.owner_nanohost_identity_id
                AND i.deployment_id = t.deployment_id
               WHERE t.owner_nanohost_identity_id = ?
                 AND i.status = 'active'
                 AND t.status = 'active'
               ORDER BY t.issued_at DESC LIMIT 1`
            )
            .get(params.identityId) as NanoHostTransportTokenRow | undefined;
          return (
            row ? valueResult(readNanoHostTransportTokenRecord(row)) : absent()
          ) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.transport-tokens': {
          return valueResult(listNanoHostTransportTokenRecords({ sqlite })) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.desired-object': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.desired-object']['params'];
          const row = readNanoHostDesiredObject(sqlite, params.targetId, params.objectKey);
          return (row === null ? absent() : valueResult(row)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.desired-set': {
          const params = request.params as CoreWriteReadQueryMap['nanohost.desired-set']['params'];
          const set = readNanoHostDesiredSet(sqlite, params.targetId);
          return valueResult(set) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.object-blob': {
          const params = request.params as CoreWriteReadQueryMap['nanohost.object-blob']['params'];
          const blob = readNanoHostObjectBlob(sqlite, params.digest);
          return (blob === null ? absent() : valueResult(blob)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.image-settlement': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.image-settlement']['params'];
          const settled = readWorkerImageSettlement({ sqlite }, params.requestId);
          return (settled === null ? absent() : valueResult(settled)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.storage-binding-by-ref': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.storage-binding-by-ref']['params'];
          const binding = getWorkerStorageBinding({ sqlite }, { storageRef: params.storageRef });
          return (binding === null ? absent() : valueResult(binding)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.pending-harness-delivery': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.pending-harness-delivery']['params'];
          const row = sqlite
            .prepare(
              `SELECT harness_binding_ref AS harnessBindingRef FROM harness_instance_records
               WHERE harness_instance_id = ? AND operation_id = ? AND operation_state = 'dispatched'`
            )
            .get(params.harnessInstanceId, params.operationId) as
            | { readonly harnessBindingRef: string }
            | undefined;
          return (row === undefined ? absent() : valueResult(row)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.durable-original-commit': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.durable-original-commit']['params'];
          const commit = readDurableOriginalCommitByRequestId(sqlite, params.requestId);
          return (commit === null ? absent() : valueResult(commit)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.capture-gate': {
          const params = request.params as CoreWriteReadQueryMap['nanohost.capture-gate']['params'];
          return executeCaptureGateOnSqlite(
            sqlite,
            opening.dataRoot,
            params,
            og,
            rg
          ) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.backend-session': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.backend-session']['params'];
          const session =
            'attemptId' in params
              ? getWorkerBackendSession({ sqlite }, params.attemptId)
              : getWorkerBackendSessionByPackage({ sqlite }, params.packageSnapshotId);
          return (session === null ? absent() : valueResult(session)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.backend-session-placement': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.backend-session-placement']['params'];
          const session = getWorkerBackendSession({ sqlite }, params.attemptId);
          if (!session) {
            return absent() as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          }
          const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
          const creator = readNanoHostCreatorForSession({ sqlite }, session);
          return valueResult({
            originalPlacement:
              session.originalPlacement && target
                ? {
                    workspaceId: session.workspaceId,
                    threadId: session.threadId,
                    launchId: session.launchId,
                    runtimeTargetId: session.runtimeTargetId,
                    identityId: target.identityId,
                    deploymentId: session.deploymentId,
                    physicalEpoch: session.originPhysicalEpoch,
                  }
                : null,
            creatorUserId: creator?.attemptId ?? null,
          }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.sandbox-runtime-records': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.sandbox-runtime-records']['params'];
          const rows = sqlite
            .prepare(
              `SELECT runtime_target_id AS targetId,
                 sandbox_binding_ref AS sandboxBindingRef,
                 sandbox_runtime_id AS incarnationId,
                 origin_physical_epoch AS physicalEpoch
               FROM sandbox_runtime_records
               WHERE runtime_target_id = ?
               ORDER BY sandbox_binding_ref`
            )
            .all(params.targetId) as {
            targetId: string;
            sandboxBindingRef: string;
            incarnationId: string;
            physicalEpoch: string;
          }[];
          const mapped: SandboxRuntimeSnapshotRow[] = rows.map((row) => ({
            ...row,
            ingressSealed: isRc2SandboxIngressSealed({ sqlite }, row.incarnationId),
          }));
          return valueResult(mapped) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.ingress-sealed': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.ingress-sealed']['params'];
          return valueResult(
            isRc2SandboxIngressSealed({ sqlite }, params.incarnationId)
          ) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.worker-storage-binding': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.worker-storage-binding']['params'];
          if (params.bindingRef) {
            const single = getWorkerStorageBinding({ sqlite }, { storageRef: params.bindingRef });
            const list = single && single.workspaceId === params.workspaceId ? [single] : [];
            return valueResult(list) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          }
          const list = listWorkerStorageBindings(
            { sqlite },
            { workspaceId: params.workspaceId, authorizeContributor: () => true }
          );
          return valueResult(list) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.harness-records': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.harness-records']['params'];
          if (params.mode === 'sealed-inspection-slot') {
            const row = sqlite
              .prepare(
                `SELECT h.harness_instance_id AS harnessInstanceId,
                   h.harness_binding_ref AS bindingRef,
                   h.operation_id AS operationId,
                   h.next_sequence AS sequence,
                   h.command_fingerprint AS commandFingerprint,
                   h.command_body_json AS commandBodyJson
                 FROM sandbox_runtime_records s
                 JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
                 WHERE s.sandbox_binding_ref = ?
                   AND h.operation_state = 'queued'
                   AND h.operation = 'session.inspect'
                   AND h.operation_id IS NOT NULL
                   AND h.operation_sequence = h.next_sequence
                   AND h.command_fingerprint IS NOT NULL
                   AND h.command_body_json IS NOT NULL
                 LIMIT 1`
              )
              .get(params.sandboxBindingRef) as
              | {
                  harnessInstanceId: string;
                  bindingRef: string;
                  operationId: string;
                  sequence: number;
                  commandFingerprint: string;
                  commandBodyJson: string;
                }
              | undefined;
            if (!row) {
              return absent() as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
            }
            if (sha256Hex(row.commandBodyJson) !== row.commandFingerprint) {
              return {
                state: 'failed-verification',
                reason: 'Sealed inspection slot command fingerprint mismatch.',
              };
            }
            return valueResult({
              harnessInstanceId: row.harnessInstanceId,
              bindingRef: row.bindingRef,
              operationId: row.operationId,
              sequence: row.sequence,
              commandFingerprint: row.commandFingerprint,
            }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          }
          // `participant-owner` carries non-cloneable callbacks; `continuity` requires Core+Native pair.
          return valueResult(null) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.worker-control': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.worker-control']['params'];
          const session = getWorkerBackendSession({ sqlite }, params.attemptId);
          if (!session) {
            return absent() as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          }
          const acceptedFinalStatus = getWorkerControlAcceptedFinalStatus(
            { sqlite },
            {
              workspaceId: session.workspaceId,
              threadId: session.threadId,
              turnId: session.turnId,
              launchId: session.launchId,
              packageSnapshotId: session.packageSnapshotId,
            }
          );
          const row = sqlite
            .prepare(
              `SELECT worker_route_binding_json AS route FROM worker_backend_sessions WHERE attempt_id = ?`
            )
            .get(params.attemptId) as { route: string | null } | undefined;
          return valueResult({
            acceptedFinalStatus,
            cleanupOnly: row?.route === null && session.state !== 'cleaned',
          }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.epoch-history': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.epoch-history']['params'];
          const pendingRetirement = readPendingNanoHostEpochRetirement(sqlite);
          const targetRow = readTarget(sqlite, params.targetId);
          let invalidation = null;
          if (pendingRetirement && pendingRetirement.runtimeTargetId === params.targetId) {
            const parsedFence = targetRow?.epochFence
              ? (JSON.parse(targetRow.epochFence) as { intent?: { requestId?: string } | null })
              : null;
            if (parsedFence?.intent?.requestId) {
              invalidation = readNanoHostEpochInvalidation(sqlite, parsedFence.intent.requestId);
            }
          }
          // PriorEpochQualification requires cross-checking Core's applied Vault epoch fence;
          // a single-file Native snapshot does not fabricate Core fence proof.
          const priorEpoch = null;
          return valueResult({
            pendingRetirement,
            invalidation,
            priorEpoch,
          }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'nanohost.pending-epoch-retirement': {
          const pending = readPendingNanoHostEpochRetirement(sqlite);
          return valueResult(pending) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'nanohost.workspace-reconciliation': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.workspace-reconciliation']['params'];
          const residentRow = sqlite
            .prepare(
              `SELECT 1 FROM worker_backend_sessions
               WHERE workspace_id = ? AND state <> 'cleaned' LIMIT 1`
            )
            .get(params.workspaceId);
          const hasActiveResident = residentRow !== undefined;
          let verifiedCaptures: readonly VerifiedWorkspaceCapture[] = [];
          if (params.attemptId && opening.dataRoot) {
            const anchor = getWorkerBackendSession({ sqlite }, params.attemptId);
            if (anchor) {
              const reader = openControlStoreProductReadHandle(
                workspaceDbPath(opening.dataRoot, anchor.workspaceId),
                { kind: 'workspace', workspaceId: anchor.workspaceId }
              );
              try {
                verifiedCaptures = verifyWorkspaceCaptureAtGateInDb(
                  bindWorkspaceSqlite(reader.sqlite, opening.dataRoot, anchor.workspaceId),
                  anchor
                );
              } catch (error) {
                return {
                  state: 'failed-verification',
                  reason:
                    error instanceof Error
                      ? error.message
                      : 'Workspace capture verification failed.',
                };
              } finally {
                reader.sqlite.close();
              }
            }
          }
          return valueResult({
            hasActiveResident,
            verifiedCaptures,
          }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }
      }
    }
  );
}

/**
 * Product original-key readback executor (W8, D1-W8, X6, `01:15Z SUP-ANSWER`).
 * Never uses test-only readback; compares original durable key + digest against complete durable history.
 * For `host-desired-object` / `execution-step`, C2b owns the product digest recomputation; if a C2b delegate
 * is provided, it runs inside this verified snapshot.
 */
export function executeProductReadback(
  opening: VerifiedReadOpening,
  input: {
    readonly originalKey: CoreWriteOriginalKey;
    readonly inputDigest: string;
    readonly frozenCommand?: unknown;
    readonly expectedProductDigest?: string | undefined;
    readonly writerRealEndObserved?: boolean | undefined;
    readonly c2bDelegate?: (
      sqlite: Database.Database,
      originalKey: CoreWriteOriginalKey,
      inputDigest: string
    ) => CoreWriteReadbackEvidence;
  }
): CoreWriteReadbackEvidence {
  const { originalKey, inputDigest } = input;
  const writerRealEndObserved = input.writerRealEndObserved ?? false;
  if (!verifyPhysicalFileIdentity(opening.path, opening.identity)) {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'reattach-failed',
    };
  }
  let sqlite: Database.Database;
  try {
    sqlite = new Database(opening.path, { readonly: true, fileMustExist: true, timeout: 1_000 });
  } catch {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'reattach-failed',
    };
  }
  try {
    sqlite.pragma('query_only = ON');
    sqlite.exec('BEGIN DEFERRED');
    try {
      if (input.c2bDelegate) {
        return input.c2bDelegate(sqlite, originalKey, inputDigest);
      }
      const hasTable = (table: string): boolean =>
        sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table) !== undefined;

      // A-P5 / B-P4: Check existing deciding receipt owner (`idempotency_requests` internal verb scope) first.
      if (hasTable('idempotency_requests')) {
        const receiptEvidence = readDecidingReceiptAsEvidence(
          sqlite,
          'core-idempotency-requests',
          originalKey,
          inputDigest
        );
        if (receiptEvidence !== null) {
          // Preserve D23: if a sync:* revision row's retained `last_sync_digest` was cleared, history is incomplete.
          if (
            receiptEvidence.kind === 'committed' &&
            originalKey.kind === 'revision' &&
            originalKey.key.startsWith('sync:') &&
            hasTable('host_desired_revisions')
          ) {
            const revRow = sqlite
              .prepare(
                'SELECT last_sync_digest AS lastSyncDigest FROM host_desired_revisions WHERE target_id = ?'
              )
              .get(originalKey.scope) as { readonly lastSyncDigest: string | null } | undefined;
            if (!revRow || revRow.lastSyncDigest === null) {
              return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
            }
          }
          // Preserve X6 incomplete-history witness: if an admitted host-desired-object row was deleted out from under its receipt, history is incomplete.
          if (
            receiptEvidence.kind === 'committed' &&
            originalKey.kind === 'host-desired-object' &&
            !originalKey.key.startsWith('advance-want:') &&
            !originalKey.key.startsWith('withdraw:') &&
            !originalKey.key.startsWith('complete-handoff:') &&
            !originalKey.key.startsWith('withdraw-allocation:') &&
            hasTable('host_desired_objects')
          ) {
            const desiredRow = readNanoHostDesiredObject(
              sqlite,
              originalKey.scope,
              originalKey.key
            );
            if (!desiredRow) {
              return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
            }
          }
          return receiptEvidence;
        }
      }

      switch (originalKey.kind) {
        case 'receipt': {
          if (hasTable('idempotency_requests')) {
            const row = sqlite
              .prepare(
                'SELECT request_key AS requestKey, input_hash AS inputHash FROM idempotency_requests WHERE request_key = ?'
              )
              .get(originalKey.key) as { requestKey: string; inputHash: string } | undefined;
            if (row) {
              if (row.inputHash !== inputDigest) {
                return {
                  kind: 'input-conflict',
                  originalKey,
                  expectedDigest: inputDigest,
                  observedDigest: row.inputHash,
                };
              }
              return {
                kind: 'committed',
                originalKey,
                inputDigest,
                historyComplete: true,
                receiptRef: row.requestKey,
                stages: [],
              };
            }
          }
          if (hasTable('control_executions')) {
            return readbackCoreJournalByOriginalKey({ sqlite }, originalKey, {
              inputDigest,
              expectedDigest: input.expectedProductDigest,
              frozenCommand: input.frozenCommand,
              writerRealEndObserved,
            });
          }
          if (hasTable('lifecycle_original_commits') || hasTable('nanohost_runtime_targets')) {
            return readbackNanoHostNativeByOriginalKey(sqlite, originalKey, {
              inputDigest,
              expectedDigest: input.expectedProductDigest,
              writerRealEndObserved,
            });
          }
          return writerRealEndObserved
            ? { kind: 'proved-not-committed', originalKey, inputDigest, historyComplete: true }
            : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
        }

        case 'revision': {
          if (originalKey.key.startsWith('sync:') && hasTable('host_desired_revisions')) {
            return readbackHostDesiredSyncByOriginalKey(sqlite, originalKey, {
              inputDigest,
              frozenCommand: input.frozenCommand,
              writerRealEndObserved,
            });
          }
          if (!hasTable('app_metadata')) {
            return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
          }
          const row = sqlite
            .prepare(
              'SELECT app_revision AS appRevision, schema_digest AS schemaDigest FROM app_metadata LIMIT 1'
            )
            .get() as { appRevision: number; schemaDigest: string } | undefined;
          if (!row) {
            return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
          }
          return {
            kind: 'committed',
            originalKey,
            inputDigest,
            historyComplete: true,
            revision: row.appRevision,
            stages: [
              {
                stage: 'app-final-file-replace',
                disposition: 'committed',
                originalKey,
                evidenceDigest: row.schemaDigest,
              },
            ],
          };
        }

        case 'host-desired-object': {
          // A-P5 / B-P4 / D12 / D15 / D22 / D25: Never certify a later mutation (`advance-want`,
          // `withdraw`, `complete-handoff`, `withdraw-allocation`) from a pre-existing `host_desired_objects` row.
          const key = originalKey.key;
          if (
            key.startsWith('advance-want:') ||
            key.startsWith('withdraw:') ||
            key.startsWith('complete-handoff:') ||
            key.startsWith('withdraw-allocation:')
          ) {
            return writerRealEndObserved
              ? { kind: 'proved-not-committed', originalKey, inputDigest, historyComplete: true }
              : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
          }
          if (!hasTable('host_desired_objects') || !hasTable('host_desired_revisions')) {
            return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
          }
          return readbackHostDesiredObjectByOriginalKey(sqlite, originalKey, {
            inputDigest,
            frozenCommand: input.frozenCommand,
            expectedSpecDigest:
              input.expectedProductDigest ??
              (input.frozenCommand === undefined ? inputDigest : undefined),
            writerRealEndObserved,
          });
        }

        case 'transport-occurrence': {
          if (!hasTable('nanohost_runtime_targets') && !hasTable('lifecycle_original_commits')) {
            return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
          }
          return readbackNanoHostNativeByOriginalKey(sqlite, originalKey, {
            inputDigest,
            expectedDigest: input.expectedProductDigest ?? inputDigest,
            writerRealEndObserved,
          });
        }

        case 'execution-step': {
          if (!hasTable('control_executions')) {
            return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
          }
          return readbackCoreJournalByOriginalKey({ sqlite }, originalKey, {
            inputDigest,
            expectedDigest: input.expectedProductDigest,
            frozenCommand: input.frozenCommand,
            writerRealEndObserved,
          });
        }

        case 'business-key': {
          if (hasTable('control_executions') && originalKey.key.startsWith('sandbox-allocation:')) {
            return readbackCoreJournalByOriginalKey({ sqlite }, originalKey, {
              inputDigest,
              expectedDigest: input.expectedProductDigest,
              frozenCommand: input.frozenCommand,
              writerRealEndObserved,
            });
          }
          if (hasTable('lifecycle_original_commits') || hasTable('nanohost_runtime_targets')) {
            return readbackNanoHostNativeByOriginalKey(sqlite, originalKey, {
              inputDigest,
              expectedDigest: input.expectedProductDigest ?? inputDigest,
              writerRealEndObserved,
            });
          }
          if (hasTable('control_executions')) {
            return readbackCoreJournalByOriginalKey({ sqlite }, originalKey, {
              inputDigest,
              expectedDigest: input.expectedProductDigest,
              frozenCommand: input.frozenCommand,
              writerRealEndObserved,
            });
          }
          return writerRealEndObserved
            ? { kind: 'proved-not-committed', originalKey, inputDigest, historyComplete: true }
            : { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
        }
        default:
          return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
      }
    } finally {
      if (sqlite.inTransaction) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Best-effort read rollback.
        }
      }
    }
  } catch {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'incomplete-history',
    };
  } finally {
    sqlite.close();
  }
}

/** The owning admission rechecks the captured query-only opening for each read. */
export function createNanoHostCoreReads(owner: {
  read<Value>(query: (sqlite: Database.Database) => Value): StorageResult<'nanohost', Value>;
}): NanoHostCoreReads {
  return {
    readTarget: (targetId) =>
      owner.read((sqlite) => getNanoHostRuntimeTarget({ sqlite }, targetId)),
    readBackendSession: (key) =>
      owner.read((sqlite) =>
        'attemptId' in key
          ? getWorkerBackendSession({ sqlite }, key.attemptId)
          : getWorkerBackendSessionByPackage({ sqlite }, key.packageSnapshotId)
      ),
    readCreator: (session) =>
      owner.read((sqlite) => readNanoHostCreatorForSession({ sqlite }, session)),
    readOriginalStop: (requestId) =>
      owner.read((sqlite) => readDurableOriginalCommitByKey(sqlite, `stop-complete:${requestId}`)),
    readResident: (binding) =>
      owner.read((sqlite) => {
        const row = sqlite
          .prepare(
            `SELECT sandbox_binding_ref AS binding, origin_physical_epoch AS origin,
               runtime_target_id AS target, drain_state AS drain,
               lifecycle_state='open' AND health_state='ready' AND cleanup_state='clean'
               AND drain_state='draining' AND NOT EXISTS (
                 SELECT 1 FROM harness_instance_records h
                 WHERE h.sandbox_runtime_id=s.sandbox_runtime_id AND
                   (h.drain_state <> 'draining' OR h.lifecycle_state <> 'failed')
               ) AS refusalDrained
             FROM sandbox_runtime_records s WHERE sandbox_binding_ref = ?`
          )
          .get(bindingRef.parse(binding));
        return row === undefined ? null : resident.parse(row);
      }),
    listDrainingResidents: (after, limit) =>
      owner.read((sqlite) => {
        const size = pageLimit.parse(limit);
        const select =
          "SELECT sandbox_binding_ref FROM sandbox_runtime_records WHERE drain_state = 'draining' AND lifecycle_state <> 'stopped'";
        const rows =
          after === null
            ? sqlite
                .prepare(`${select} ORDER BY sandbox_binding_ref LIMIT ?`)
                .pluck()
                .all(size + 1)
            : sqlite
                .prepare(
                  `${select} AND sandbox_binding_ref > ? ORDER BY sandbox_binding_ref LIMIT ?`
                )
                .pluck()
                .all(bindingRef.parse(after), size + 1);
        const bindings = rows.map((binding) => bindingRef.parse(binding));
        return {
          bindings: bindings.slice(0, size),
          next: bindings.length > size ? bindings[size - 1]! : null,
        };
      }),
  };
}
