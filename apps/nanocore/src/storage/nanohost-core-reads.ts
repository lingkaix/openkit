import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import { responsibleUserIdForActor, ThreadSchema } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import type { NanoHostTransportTokenRow } from '../auth/nanohost-transport-codecs.js';
import { readNanoHostTransportTokenRecord } from '../auth/nanohost-transport-codecs.js';
import {
  getNanoHostTransportTokenRecord,
  listNanoHostTransportTokenRecords,
} from '../auth/nanohost-transport-token-store.js';
import {
  currentScheduledTurnWorkspaceAuthority,
  currentSchedulerAdmissionWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadVisible } from '../auth/thread-visibility.js';
import {
  isSandboxReleaseRefusalFenced,
  listSandboxReleaseRefusalOrders,
  readSandboxReleaseRefusalOrder,
} from '../runtime/core-journal-records.js';
import {
  listSchedulerExecutionAttemptsForTurn,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from '../runtime/execution-journal.js';
import { nanoHostStartupDeadline } from '../runtime/nanohost-attempt-clocks.js';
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
  type WorkerStorageContributor,
} from '../runtime/worker-storage-binding-records.js';
import {
  type VerifiedWorkspaceCapture,
  verifyWorkspaceCaptureAtGateInDb,
} from '../runtime/workspace-reconciliation-read.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { controlStoreDriverFailure } from './control-store-config.js';
import {
  openControlStoreProductReadHandle,
  readProduct,
  readWorkspaceKind,
} from './control-store-product-records.js';
import {
  admitNanoHostWorkerFinalInDb,
  inspectCoreNanoHostRecoveryRelease,
  inspectCoreNanoHostTerminalRelease,
  readContainmentEvidenceHandoff,
} from './core-journal-native.js';
import type {
  CurrentHostReadyFacts,
  NanoHostCaptureGateInput,
  NanoHostCoreReads,
  OpeningGeneration,
  ReaderGeneration,
  StorageResult,
} from './core-write-ports.js';
import { clampRemainingMs, hasRemainingTime } from './core-write-ports.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CaptureAnchorIds,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  SandboxRuntimeSnapshotRow,
} from './core-write-reads.js';
import {
  bindCoreSqlite,
  bindWorkspaceSqlite,
  type CoreDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from './db.js';
import { workspaceDbPath, workspaceGenerationPath } from './fs-layout.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import {
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  readNanoHostObjectBlob,
} from './nanohost-desired-objects-native.js';
import { readTarget } from './nanohost-epoch-invalidation.js';
import {
  inspectNanoHostRuntimeTargetTransition,
  readNanoHostEpochInvalidation,
  readPendingNanoHostEpochRetirement,
} from './nanohost-epoch-invalidation-native.js';
import { prepareNanoHostRuntimeTargetTransition } from './nanohost-epoch-transition-prep.js';
import { readNanoHostTerminalPhysicalCleanup } from './nanohost-recovery-native.js';
import { RuntimeTargetRefusal } from './runtime-target-codecs.js';
import { WorkerFinalStatusRefusal } from './worker-control-final-status-codecs.js';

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
          const single = drizzle(nativeSqlite).all<{ targetId: string }>(
            sql`SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 2`
          );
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

/** Runs a read callback inside a physically verified short read-only WAL snapshot (W6 / D4). */
export function runInVerifiedShortSnapshot<Value>(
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

/** A first cut identifies the sole physical Workspace for the binding, including aliases. */
function captureAnchorIds(
  sqlite: Database.Database,
  input: CoreWriteReadQueryMap['nanohost.capture-anchor-ids']['params']
): CaptureAnchorIds {
  if ('sandboxBindingRef' in input)
    return readNanoHostWorkspaceCaptureAnchors({ sqlite }, input.sandboxBindingRef);
  const anchor = getWorkerBackendSession({ sqlite }, input.attemptId);
  if (!anchor) return [];
  const {
    attemptId,
    workspaceId,
    launchId,
    packageSnapshotId,
    backendSessionId,
    sandboxBindingRef,
    runtimeTargetId,
    originPhysicalEpoch,
  } = anchor;
  return [
    {
      attemptId,
      workspaceId,
      launchId,
      packageSnapshotId,
      backendSessionId,
      sandboxBindingRef,
      runtimeTargetId,
      originPhysicalEpoch,
    },
  ];
}

function executeCaptureGateOnSqlite(
  sqlite: Database.Database,
  input: NanoHostCaptureGateInput | { readonly attemptId: string },
  openingGeneration: OpeningGeneration,
  readerGeneration: ReaderGeneration,
  expected: CaptureAnchorIds | undefined,
  workspace: WorkspaceDb | undefined
): AsyncReadResult<readonly VerifiedWorkspaceCapture[]> {
  try {
    const anchors = captureAnchorIds(sqlite, input);
    if (
      !isDeepStrictEqual(anchors, expected ?? []) ||
      anchors.some((anchor) => anchor.workspaceId !== workspace?.workspaceId)
    )
      return {
        state: 'unavailable',
        kind: 'opening-mismatch',
        reason: 'Capture anchors changed during peer admission.',
      };
    if ('attemptId' in input && !anchors.length)
      return { state: 'proved-absent', openingGeneration, readerGeneration };
    const value = anchors.flatMap((anchor) =>
      verifyWorkspaceCaptureAtGateInDb(
        workspace!,
        anchor,
        'requiredBoundary' in input ? input.requiredBoundary : undefined,
        'successorAttemptId' in input ? input.successorAttemptId : undefined
      )
    );
    return { state: 'value', value, openingGeneration, readerGeneration };
  } catch (error) {
    return {
      state: 'failed-verification',
      reason: error instanceof Error ? error.message : 'Workspace capture verification failed.',
    };
  }
}

/**
 * Executes one typed `BoundedSnapshotReadRequest` from `CoreWriteReadQueryMap` on a short query-only WAL snapshot (W6, A1).
 */
export function executeBoundedSnapshotRead<QueryName extends CoreWriteReadQueryName>(
  opening: VerifiedReadOpening,
  request: BoundedSnapshotReadRequest<QueryName>,
  readerGeneration: ReaderGeneration,
  anchors?: CaptureAnchorIds,
  workspace?: WorkspaceDb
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
            const single = drizzle(sqlite).all<{ targetId: string }>(
              sql`SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 2`
            );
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

        case 'nanohost.prepare-runtime-target-transition': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.prepare-runtime-target-transition']['params'];
          try {
            const transition = prepareNanoHostRuntimeTargetTransition(
              sqlite,
              params.input,
              params.occurrenceKey ?? ''
            );
            return valueResult(transition) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          } catch (error) {
            if (error instanceof RuntimeTargetRefusal) {
              return { state: 'failed-verification', reason: error.message };
            }
            throw error;
          }
        }

        case 'nanohost.inspect-runtime-target-transition': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.inspect-runtime-target-transition']['params'];
          const inspected = inspectNanoHostRuntimeTargetTransition(sqlite, params.original);
          return valueResult(inspected) as AsyncReadResult<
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
            const row = drizzle(sqlite).get<NanoHostTransportTokenRow>(
              sql`SELECT * FROM nanohost_transport_tokens WHERE token_hash = ${params.tokenHash}`
            );
            if (!row)
              return absent() as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
            return valueResult(readNanoHostTransportTokenRecord(row)) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          }
          const row = drizzle(sqlite).get<NanoHostTransportTokenRow>(sql`
            SELECT t.* FROM nanohost_transport_tokens t
            JOIN nanohost_integration_identities i
              ON i.identity_id = t.owner_nanohost_identity_id
             AND i.deployment_id = t.deployment_id
            WHERE t.owner_nanohost_identity_id = ${params.identityId}
              AND i.status = 'active'
              AND t.status = 'active'
            ORDER BY t.issued_at DESC LIMIT 1
          `);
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
          const row = drizzle(sqlite).get<{ readonly harnessBindingRef: string }>(sql`
            SELECT harness_binding_ref AS harnessBindingRef FROM harness_instance_records
            WHERE harness_instance_id = ${params.harnessInstanceId}
              AND operation_id = ${params.operationId}
              AND operation_state = 'dispatched'
          `);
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

        case 'core.capture-anchor-ids':
        case 'nanohost.capture-anchor-ids': {
          const params =
            request.params as CoreWriteReadQueryMap['nanohost.capture-anchor-ids']['params'];
          return valueResult(captureAnchorIds(sqlite, params)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }
        case 'core.capture-gate':
        case 'nanohost.capture-gate': {
          const params = request.params as NanoHostCaptureGateInput;
          return executeCaptureGateOnSqlite(
            sqlite,
            params,
            og,
            rg,
            anchors,
            workspace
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
          const rows = drizzle(sqlite).all<{
            targetId: string;
            sandboxBindingRef: string;
            incarnationId: string;
            physicalEpoch: string;
          }>(sql`
            SELECT runtime_target_id AS targetId,
              sandbox_binding_ref AS sandboxBindingRef,
              sandbox_runtime_id AS incarnationId,
              origin_physical_epoch AS physicalEpoch
            FROM sandbox_runtime_records
            WHERE runtime_target_id = ${params.targetId}
            ORDER BY sandbox_binding_ref
          `);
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
            const row = drizzle(sqlite).get<{
              harnessInstanceId: string;
              bindingRef: string;
              operationId: string;
              sequence: number;
              commandFingerprint: string;
              commandBodyJson: string;
            }>(sql`
              SELECT h.harness_instance_id AS harnessInstanceId,
                 h.harness_binding_ref AS bindingRef,
                 h.operation_id AS operationId,
                 h.next_sequence AS sequence,
                 h.command_fingerprint AS commandFingerprint,
                 h.command_body_json AS commandBodyJson
               FROM sandbox_runtime_records s
               JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
               WHERE s.sandbox_binding_ref = ${params.sandboxBindingRef}
                 AND h.operation_state = 'queued'
                 AND h.operation = 'session.inspect'
                 AND h.operation_id IS NOT NULL
                 AND h.operation_sequence = h.next_sequence
                 AND h.command_fingerprint IS NOT NULL
                 AND h.command_body_json IS NOT NULL
               LIMIT 1
            `);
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
          const row = drizzle(sqlite).get<{ route: string | null }>(
            sql`SELECT worker_route_binding_json AS route FROM worker_backend_sessions WHERE attempt_id = ${params.attemptId}`
          );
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
          const residentRow = drizzle(sqlite).get(sql`
            SELECT 1 FROM worker_backend_sessions
            WHERE workspace_id = ${params.workspaceId} AND state <> 'cleaned' LIMIT 1
          `);
          const hasActiveResident = residentRow !== undefined;
          let verifiedCaptures: readonly VerifiedWorkspaceCapture[] = [];
          if (params.attemptId) {
            const gate = executeCaptureGateOnSqlite(
              sqlite,
              { attemptId: params.attemptId },
              og,
              rg,
              anchors,
              workspace
            );
            if (gate.state === 'value') verifiedCaptures = gate.value;
            else if (gate.state !== 'proved-absent') return gate;
          }
          return valueResult({
            hasActiveResident,
            verifiedCaptures,
          }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'core.journal-workspace-scope': {
          const params =
            request.params as CoreWriteReadQueryMap['core.journal-workspace-scope']['params'];
          const stepRow = drizzle(sqlite).get<{ readonly controlJson: string }>(sql`
            SELECT control_json AS controlJson
            FROM control_execution_steps
            WHERE execution_id = ${params.executionId} AND step_id = ${params.stepId}
            LIMIT 1
          `);
          if (!stepRow) {
            return valueResult({ workspaceId: null }) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          }
          const control = JSON.parse(stepRow.controlJson) as {
            readonly attemptId?: unknown;
            readonly inputRefs?: unknown;
          };
          if (params.mode === 'idle-settle') {
            if (typeof control.attemptId !== 'string' || control.attemptId.length === 0) {
              return {
                state: 'failed-verification',
                reason: 'Idle-settle execution step has no attemptId.',
              };
            }
            const attemptRow = drizzle(sqlite).get<{ readonly workspaceId: string }>(sql`
              SELECT workspace_id AS workspaceId
              FROM scheduler_execution_attempts
              WHERE attempt_id = ${control.attemptId}
              LIMIT 1
            `);
            if (!attemptRow) {
              return {
                state: 'failed-verification',
                reason: 'Scheduler execution attempt for idle-settle is missing.',
              };
            }
            return valueResult({ workspaceId: attemptRow.workspaceId }) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          }
          const inputRefs = Array.isArray(control.inputRefs)
            ? control.inputRefs.filter((r): r is string => typeof r === 'string')
            : [];
          const workspaces = inputRefs.filter((ref) => ref.startsWith('workspace:'));
          const lineages = inputRefs.filter((ref) => ref.startsWith('lineage:'));
          if (workspaces.length !== 1 || lineages.length !== 1) {
            return {
              state: 'failed-verification',
              reason: 'Containment original lineage is uncertain.',
            };
          }
          const parsedLineage = JSON.parse(lineages[0]!.slice(8)) as {
            readonly workspaceId?: unknown;
          };
          if (
            typeof parsedLineage.workspaceId !== 'string' ||
            workspaces[0] !== `workspace:${parsedLineage.workspaceId}`
          ) {
            return {
              state: 'failed-verification',
              reason: 'Containment original Workspace conflicts with its lineage.',
            };
          }
          return valueResult({ workspaceId: parsedLineage.workspaceId }) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.execution-step-raw': {
          const params =
            request.params as CoreWriteReadQueryMap['core.execution-step-raw']['params'];
          const row = drizzle(sqlite).get<{
            readonly schemaVersion: number;
            readonly parentStepId: string | null;
            readonly controlJson: string;
            readonly invocationJson: string;
            readonly spanJson: string;
          }>(sql`
            SELECT schema_version AS schemaVersion,
              parent_step_id AS parentStepId,
              control_json AS controlJson,
              invocation_json AS invocationJson,
              span_json AS spanJson
            FROM control_execution_steps
            WHERE execution_id = ${params.executionId} AND step_id = ${params.stepId}
          `);
          return valueResult(row ?? null) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'workspace.worker-turn-collection-steps': {
          const params =
            request.params as CoreWriteReadQueryMap['workspace.worker-turn-collection-steps']['params'];
          const rows = drizzle(sqlite).all<{ readonly stepId: string }>(sql`
            SELECT step_id AS stepId FROM control_execution_steps
            WHERE execution_id = ${params.executionId}
              AND json_extract(control_json, '$.kind') = 'collect'
              AND json_extract(invocation_json, '$.carriage.operation') IN
                ('worker.collect.transcript', 'worker.collect.capture', 'worker.collect.publication')
            ORDER BY ordinal
          `);
          return valueResult(rows) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'workspace.worker-turn-obligation-steps': {
          const params =
            request.params as CoreWriteReadQueryMap['workspace.worker-turn-obligation-steps']['params'];
          const rows = drizzle(sqlite).all<{
            readonly step_id: string;
            readonly span_json: string;
            readonly control_json: string;
            readonly invocation_json: string;
          }>(sql`
            SELECT step_id, span_json, control_json, invocation_json
            FROM control_execution_steps
            WHERE execution_id = ${params.executionId}
              AND json_extract(control_json, '$.kind') = ${params.kind}
              AND json_extract(invocation_json, '$.carriage.operation') = ${params.operation}
          `);
          return valueResult(rows) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'core.workspace-invitation-scope': {
          const params =
            request.params as CoreWriteReadQueryMap['core.workspace-invitation-scope']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for workspace invitation lookup.',
            };
          }
          const rows = sqlite
            .prepare(
              `SELECT workspace_id FROM workspace_registry
               WHERE status = 'active' AND lifecycle_state <> 'deleted'
               ORDER BY workspace_id`
            )
            .all() as Array<{ workspace_id: string }>;
          let workspaceId: string | null = null;
          for (const row of rows) {
            const fact = readWorkspaceLifecycle(sqlite, row.workspace_id);
            if (
              !fact ||
              fact.state === 'deleted' ||
              fact.state === 'restoring' ||
              fact.generation === null
            )
              continue;
            const generationPath = workspaceGenerationPath(
              join(opening.dataRoot, 'workspaces', row.workspace_id),
              row.workspace_id,
              fact.generation
            );
            let wsReader: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
            try {
              wsReader = openControlStoreProductReadHandle(generationPath, {
                kind: 'workspace',
                workspaceId: row.workspace_id,
              });
              const found = wsReader.sqlite
                .prepare(
                  'SELECT workspace_id FROM workspace_invitations WHERE invitation_id = ? LIMIT 1'
                )
                .get(params.invitationId) as { workspace_id: string } | undefined;
              if (found) {
                workspaceId = found.workspace_id;
                break;
              }
            } catch {
              // Skip unreadable/uninitialized sibling Workspace generations during invitation scan.
            } finally {
              wsReader?.sqlite.close();
            }
          }
          return valueResult({ workspaceId }) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.registered-workspace-ids': {
          const rows = sqlite
            .prepare('SELECT workspace_id FROM workspace_registry ORDER BY workspace_id')
            .all() as Array<{ workspace_id: string }>;
          return valueResult(rows.map((row) => row.workspace_id)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.workspace-writer-registry': {
          const params =
            request.params as CoreWriteReadQueryMap['core.workspace-writer-registry']['params'];
          const row = sqlite
            .prepare(
              `SELECT workspace_id, owner_user_id, status, revision
               FROM workspace_registry WHERE workspace_id = ?`
            )
            .get(params.workspaceId) as
            | {
                workspace_id: string;
                owner_user_id: string;
                status: 'active' | 'quarantined' | 'deleted';
                revision: number;
              }
            | undefined;
          const lifecycle = row && readWorkspaceLifecycle(sqlite, params.workspaceId);
          const result = row
            ? {
                workspaceId: row.workspace_id,
                ownerUserId: row.owner_user_id,
                registryRevision: row.revision,
                status: row.status,
                lifecycle: lifecycle?.state,
                generation: lifecycle?.generation ?? null,
              }
            : null;
          return valueResult(result) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'core.workspace-capture-abandon-state': {
          const params =
            request.params as CoreWriteReadQueryMap['core.workspace-capture-abandon-state']['params'];
          type AbandonState =
            CoreWriteReadQueryMap['core.workspace-capture-abandon-state']['result'];
          const reply = (value: AbandonState) =>
            valueResult(value) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for capture abandon inspection.',
            };
          }
          const coreDrizzle = drizzle(sqlite);
          const registry = coreDrizzle.get<{
            status: string;
            revision: number;
            ownerUserId: string;
            lifecycleState: string;
            generation: number | null;
          }>(sql`
            SELECT status, revision, owner_user_id AS ownerUserId,
                   lifecycle_state AS lifecycleState, active_db_generation AS generation
            FROM workspace_registry
            WHERE workspace_id = ${params.workspaceId}
          `);
          if (
            !registry ||
            registry.status !== 'active' ||
            registry.lifecycleState === 'deleted' ||
            registry.generation === null
          )
            return reply({ ok: false, reason: 'recovery-required' });

          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          // Collect any matching recovery-namespace stages off Main so Workspace's single
          // recovery-census decider evaluates every version and proof under one rule.
          const exactRecovery = coreDrizzle.get<{ found: number }>(sql`
            SELECT 1 AS found
            FROM control_execution_steps s
            JOIN control_executions e ON e.id = s.execution_id
            WHERE (e.definition_version GLOB 'core-workspace-recovery/*'
              OR json_extract(s.control_json, '$.definitionVersion') GLOB 'core-workspace-recovery/*')
              AND json_extract(s.invocation_json, '$.carriage.requestId') = ${params.captureId}
            LIMIT 1
          `);
          if (exactRecovery) return reply({ ok: false, reason: 'recovery-required' });

          const scopedRecoveryIds = coreDrizzle.all<{ id: unknown }>(sql`
            SELECT DISTINCT json_extract(s.invocation_json, '$.carriage.requestId') AS id
            FROM control_executions e
            LEFT JOIN control_execution_steps s ON s.execution_id = e.id
            WHERE (e.definition_version GLOB 'core-workspace-recovery/*'
              OR json_extract(s.control_json, '$.definitionVersion') GLOB 'core-workspace-recovery/*')
              AND e.work_id = ${params.workspaceId}
          `);
          const recoveryStages: Array<{
            readonly id: string;
            readonly executionId: string;
            readonly stepId: string;
            readonly spanJson: string;
            readonly root: ReturnType<typeof readExecutionJournalRoot>;
            readonly invocation: ReturnType<typeof readExecutionJournalInvocation>;
          }> = [];
          try {
            for (const row of scopedRecoveryIds) {
              if (typeof row.id !== 'string' || row.id.length === 0)
                return reply({ ok: false, reason: 'recovery-required' });
              const stageRow = coreDrizzle.get<{
                executionId: string;
                stepId: string;
                spanJson: string;
              }>(sql`
                SELECT s.execution_id AS executionId, s.step_id AS stepId, s.span_json AS spanJson
                FROM control_execution_steps s
                JOIN control_executions e ON e.id = s.execution_id
                WHERE (e.definition_version GLOB 'core-workspace-recovery/*'
                  OR json_extract(s.control_json, '$.definitionVersion') GLOB 'core-workspace-recovery/*')
                  AND json_extract(s.invocation_json, '$.carriage.requestId') = ${row.id}
                ORDER BY json_extract(s.invocation_json, '$.carriage.sequence') DESC
                LIMIT 1
              `);
              if (!stageRow) return reply({ ok: false, reason: 'recovery-required' });
              const ref = {
                execution: {
                  owner: { kind: 'server' as const },
                  executionId: stageRow.executionId,
                },
                stepId: stageRow.stepId,
              };
              recoveryStages.push({
                id: row.id,
                executionId: stageRow.executionId,
                stepId: stageRow.stepId,
                spanJson: stageRow.spanJson,
                root: readExecutionJournalRoot(core, ref.execution),
                invocation: readExecutionJournalInvocation(core, ref),
              });
            }
          } catch {
            return reply({ ok: false, reason: 'recovery-required' });
          }

          const generationPath = workspaceGenerationPath(
            join(opening.dataRoot, 'workspaces', params.workspaceId),
            params.workspaceId,
            registry.generation
          );
          let wsReader: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
          try {
            wsReader = openControlStoreProductReadHandle(generationPath, {
              kind: 'workspace',
              workspaceId: params.workspaceId,
            });
            const workspaceRow = readProduct(
              wsReader.sqlite,
              { kind: 'workspace', workspaceId: params.workspaceId },
              'workspace',
              params.workspaceId
            );
            if (!workspaceRow) return reply({ ok: false, reason: 'workspace-unavailable' });
            if (workspaceRow.record.movedOut !== undefined)
              return reply({ ok: false, reason: 'workspace-moved-out' });
            const workspaceIdField = workspaceRow.record.id;
            const workspaceCreatedAt = workspaceRow.record.createdAt;
            if (
              workspaceIdField !== params.workspaceId ||
              typeof workspaceCreatedAt !== 'string' ||
              workspaceCreatedAt.length === 0
            )
              return reply({ ok: false, reason: 'recovery-required' });

            const wsDrizzle = drizzle(wsReader.sqlite);
            const columns = wsDrizzle.all<{ name: string }>(
              sql`SELECT name FROM pragma_table_info('workspace_capture_records')`
            );
            if (!columns.length) return reply({ ok: false, reason: 'recovery-required' });
            const hasOrigin = columns.some((column) => column.name === 'origin');
            const captureRows = wsDrizzle.all<{
              captureId: unknown;
              workspaceId: unknown;
              state: unknown;
              origin: unknown;
              createdAt: unknown;
              endedAt: unknown;
            }>(
              hasOrigin
                ? sql`
                    SELECT capture_id AS captureId, workspace_id AS workspaceId, state, origin,
                           created_at AS createdAt, ended_at AS endedAt
                    FROM workspace_capture_records
                    WHERE capture_id = ${params.captureId} OR state <> 'finished'
                  `
                : sql`
                    SELECT capture_id AS captureId, workspace_id AS workspaceId, state,
                           'manual' AS origin, created_at AS createdAt, ended_at AS endedAt
                    FROM workspace_capture_records
                    WHERE capture_id = ${params.captureId} OR state <> 'finished'
                  `
            );
            const isIsoTimestamp = (value: unknown): value is string =>
              typeof value === 'string' &&
              Number.isFinite(Date.parse(value)) &&
              new Date(value).toISOString() === value;
            let target:
              | {
                  readonly captureId: string;
                  readonly state: 'active' | 'abandoned';
                  readonly origin: 'manual' | 'automatic';
                }
              | undefined;
            const otherAbandonedCaptureIds: string[] = [];
            for (const row of captureRows) {
              if (
                typeof row.captureId !== 'string' ||
                row.captureId.trim().length === 0 ||
                row.workspaceId !== params.workspaceId ||
                (row.state !== 'active' && row.state !== 'finished' && row.state !== 'abandoned') ||
                (row.origin !== 'manual' && row.origin !== 'automatic') ||
                !isIsoTimestamp(row.createdAt) ||
                (row.state === 'active' ? row.endedAt !== null : !isIsoTimestamp(row.endedAt))
              )
                return reply({ ok: false, reason: 'recovery-required' });
              if (row.captureId === params.captureId) {
                if (row.state === 'finished')
                  return reply({ ok: false, reason: 'request-conflict' });
                target = { captureId: row.captureId, state: row.state, origin: row.origin };
              } else if (row.state === 'active') {
                return reply({ ok: false, reason: 'recovery-required' });
              } else if (row.state === 'abandoned') {
                otherAbandonedCaptureIds.push(row.captureId);
              }
            }
            if (!target) return reply({ ok: false, reason: 'recovery-required' });
            return reply({
              ok: true,
              registry: {
                status: registry.status,
                revision: registry.revision,
                ownerUserId: registry.ownerUserId,
                lifecycle: registry.lifecycleState,
                generation: registry.generation,
              },
              workspaceRevision: workspaceRow.revision,
              workspace: {
                id: workspaceIdField,
                createdAt: workspaceCreatedAt,
              },
              capture: target,
              otherAbandonedCaptureIds,
              recoveryStages,
            });
          } catch {
            return reply({ ok: false, reason: 'recovery-required' });
          } finally {
            wsReader?.close();
          }
        }

        case 'core.attempt-workspace-id': {
          const params =
            request.params as CoreWriteReadQueryMap['core.attempt-workspace-id']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for attempt lookup.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          const attempt = requireSchedulerExecutionAttempt(core, params.attemptId);
          return valueResult({ workspaceId: attempt.workspaceId }) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.attempt-abandonment-exclusions': {
          const params =
            request.params as CoreWriteReadQueryMap['core.attempt-abandonment-exclusions']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for abandonment exclusion lookup.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          const attempt = requireSchedulerExecutionAttempt(core, params.attemptId);
          const journal = readExecutionJournalRoot(core, {
            owner: { kind: 'server' },
            executionId: attempt.attemptId,
          });
          return valueResult({
            attemptId: attempt.attemptId,
            exclusionRefs: journal.exclusionRefs,
          }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'core.release-refusal-order-attempt': {
          const params =
            request.params as CoreWriteReadQueryMap['core.release-refusal-order-attempt']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for release refusal order lookup.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          const attemptId =
            readSandboxReleaseRefusalOrder(core, params.executionId)?.attemptId ?? null;
          return valueResult({ attemptId }) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.release-refusal-orders': {
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for release refusal order list.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          return valueResult(listSandboxReleaseRefusalOrders(core)) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.release-refusal-fenced': {
          const params =
            request.params as CoreWriteReadQueryMap['core.release-refusal-fenced']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for release refusal fence check.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          return valueResult(
            isSandboxReleaseRefusalFenced(core, params.executionId)
          ) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }

        case 'core.is-deployment-administrator': {
          const params =
            request.params as CoreWriteReadQueryMap['core.is-deployment-administrator']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for deployment administrator check.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          const authorized = isCurrentDeploymentAdministrator(
            core,
            params.actor,
            params.nowIso ? new Date(params.nowIso) : undefined
          );
          return valueResult(authorized) as AsyncReadResult<
            CoreWriteReadQueryMap[QueryName]['result']
          >;
        }

        case 'core.nanohost-terminal-release-context': {
          const params =
            request.params as CoreWriteReadQueryMap['core.nanohost-terminal-release-context']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for terminal release context lookup.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          const attempt = requireSchedulerExecutionAttempt(core, params.attemptId);
          const recoveryRoot =
            params.mode === 'recovery'
              ? readExecutionJournalRoot(core, {
                  owner: { kind: 'server' },
                  executionId: params.attemptId,
                })
              : undefined;
          const nativeSqlite = new Database(params.nativePath, {
            readonly: true,
            fileMustExist: true,
          });
          try {
            nativeSqlite.pragma('query_only = ON');
            nativeSqlite.pragma('busy_timeout = 1000');
            const target = nativeSqlite
              .transaction(() => {
                const session = getWorkerBackendSession({ sqlite: nativeSqlite }, params.attemptId);
                const current = session
                  ? getNanoHostRuntimeTarget({ sqlite: nativeSqlite }, session.runtimeTargetId)
                  : null;
                if (!current || !params.mode) return current;
                const cleanup = readNanoHostTerminalPhysicalCleanup(core, nativeSqlite, attempt);
                return cleanup
                  ? {
                      ...current,
                      physicalEpoch: cleanup.physicalEpoch,
                      connectionGeneration: cleanup.connectionGeneration,
                    }
                  : null;
              })
              .deferred();
            const selection =
              params.mode === 'unused-preparation' || params.mode === 'ready-binding'
                ? undefined
                : requireSchedulerExecutionAttemptAdmissionContext(core, params.attemptId)
                    .workerStorageChoice;
            return valueResult({
              attempt,
              ...(recoveryRoot !== undefined ? { recoveryRoot } : {}),
              target,
              ...(selection !== undefined ? { selection } : {}),
            }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          } finally {
            nativeSqlite.close();
          }
        }

        case 'core.nanohost-terminal-release-inspect': {
          const params =
            request.params as CoreWriteReadQueryMap['core.nanohost-terminal-release-inspect']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for terminal release inspection.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          if (params.mode === 'attempt') {
            const released = requireSchedulerExecutionAttempt(core, params.attemptId);
            return valueResult({
              phase: released.phase,
              fenceRef: released.fenceRef,
            }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          }
          if (params.mode === 'terminal') {
            return valueResult({
              settled: inspectCoreNanoHostTerminalRelease(core, params.input).state === 'settled',
            }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
          }
          const nativeSqlite = new Database(params.nativePath, {
            readonly: true,
            fileMustExist: true,
          });
          const wsPath = workspaceDbPath(opening.dataRoot, params.workspaceId);
          const wsStat = lstatSync(wsPath);
          const wsHandle = openControlStoreProductReadHandle(wsPath, {
            kind: 'workspace',
            workspaceId: params.workspaceId,
          });
          try {
            nativeSqlite.pragma('query_only = ON');
            nativeSqlite.pragma('busy_timeout = 1000');
            if (`${wsStat.dev}:${wsStat.ino}` !== params.workspaceIdentity) {
              return valueResult({ settled: false }) as AsyncReadResult<
                CoreWriteReadQueryMap[QueryName]['result']
              >;
            }
            const workspace = bindWorkspaceSqlite(
              wsHandle.sqlite,
              opening.dataRoot,
              params.workspaceId
            );
            const settled = nativeSqlite
              .transaction(() =>
                wsHandle.sqlite
                  .transaction(
                    () =>
                      inspectCoreNanoHostRecoveryRelease(core, params.input, {
                        native: nativeSqlite,
                        workspace,
                      }).state === 'settled'
                  )
                  .deferred()
              )
              .deferred();
            return valueResult({ settled }) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          } finally {
            wsHandle.sqlite.close();
            nativeSqlite.close();
          }
        }

        case 'core.worker-control-final-inspect': {
          const params =
            request.params as CoreWriteReadQueryMap['core.worker-control-final-inspect']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for worker control final status inspection.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          const nativeSqlite = new Database(params.nativePath, {
            readonly: true,
            fileMustExist: true,
          });
          try {
            nativeSqlite.pragma('query_only = ON');
            nativeSqlite.pragma('busy_timeout = 1000');
            const value = nativeSqlite
              .transaction(() =>
                admitNanoHostWorkerFinalInDb(core, params.input, nativeSqlite, 'inspect')
              )
              .deferred();
            return valueResult({ kind: 'inspected' as const, value }) as AsyncReadResult<
              CoreWriteReadQueryMap[QueryName]['result']
            >;
          } catch (error) {
            if (error instanceof WorkerFinalStatusRefusal) {
              return valueResult({
                kind: 'refusal' as const,
                code: error.code,
                message: error.message,
                status: error.status,
              }) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
            }
            throw error;
          } finally {
            nativeSqlite.close();
          }
        }

        case 'core.containment-evidence-handoff': {
          const params =
            request.params as CoreWriteReadQueryMap['core.containment-evidence-handoff']['params'];
          if (!opening.dataRoot) {
            return {
              state: 'unavailable',
              kind: 'recovery-required',
              reason: 'Missing dataRoot for containment evidence handoff lookup.',
            };
          }
          const core = bindCoreSqlite(sqlite, opening.dataRoot);
          return valueResult(
            readContainmentEvidenceHandoff(core, params.evidenceId)
          ) as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
        }
        default:
          return {
            state: 'unavailable',
            kind: 'recovery-required',
            reason: 'Unknown bounded snapshot query.',
          };
      }
    }
  );
}

/** Verifies that Native's committed worker-image settlement matches Core's handoff receipt (WB3 / DB07). */
export function matchesNativeImageSettlementReceipt(
  nativeSqlite: Database.Database,
  input: {
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly meta: Record<string, unknown>;
  }
): boolean {
  const row = readWorkerImageSettlement({ sqlite: nativeSqlite }, input.originalKey);
  if (!row) return false;
  // RB18 / R8: Verify FULL prepared-image identity (operation, artifact identity, inputDigest)
  // as well as output digest so a mismatched Native build cannot complete a pending handoff.
  if (
    typeof input.meta.operation !== 'string' ||
    row.operation !== input.meta.operation ||
    typeof input.meta.authoredArtifactId !== 'string' ||
    row.authoredArtifactId !== input.meta.authoredArtifactId ||
    typeof input.meta.authoredArtifactVersion !== 'number' ||
    row.authoredArtifactVersion !== input.meta.authoredArtifactVersion ||
    typeof input.meta.authoredContentDigest !== 'string' ||
    row.authoredContentDigest !== input.meta.authoredContentDigest ||
    typeof input.meta.inputDigest !== 'string' ||
    row.inputDigest !== input.meta.inputDigest
  ) {
    return false;
  }
  if (input.resultDigest === 'failure:effect_failed') {
    return row.outcome.kind === 'failure';
  }
  return row.outcome.kind === 'success' && row.outcome.imageDigest === input.resultDigest;
}

/** Evaluate exactly the Thread and policy facts shared by storage selection and its commit. */
export function readWorkerStorageAudience(
  { core, workspaceDb }: { core: CoreDb; workspaceDb: WorkspaceDb },
  workspaceId: string,
  lineage: Parameters<typeof currentScheduledTurnWorkspaceAuthority>[1] & {
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly agentId: string;
  },
  policy: unknown,
  contributors: readonly Pick<
    WorkerStorageContributor,
    'contributorRef' | 'threadId' | 'workspaceId'
  >[]
) {
  const requester = responsibleUserIdForActor(lineage.triggerActor);
  const authorizedContributorRefs: string[] = [];
  const refused = { authorizedContributorRefs, proof: null };
  if (
    !requester ||
    workspaceId !== lineage.workspaceId ||
    !contributors.length ||
    !currentScheduledTurnWorkspaceAuthority(core, lineage, 'runtime.launch', true)
  )
    return refused;
  const attempts = listSchedulerExecutionAttemptsForTurn(core, lineage).filter(
    (a) => a.phase !== 'closed'
  );
  const attempt = attempts.length === 1 ? attempts[0] : null;
  if (
    !attempt ||
    attempt.phase !== 'open' ||
    attempt.disposition === 'unknown' ||
    (attempt.launchId !== null && attempt.launchId !== lineage.launchId) ||
    (attempt.inputRef !== null && attempt.inputRef !== lineage.packageSnapshotId) ||
    attempt.deadline !== null ||
    (attempt.launchId !== null && nanoHostStartupDeadline(attempt) <= new Date().toISOString())
  )
    return refused;
  const owner = { kind: 'workspace' as const, workspaceId };
  const workspace = { kind: readWorkspaceKind(workspaceDb.sqlite, workspaceId) };
  // Include ancestors consulted by visibility and disclosure, without mutable Turn content.
  const threads = new Map<string, readonly (string | null)[]>();
  const readThread = (threadId: string) => {
    const result = ThreadSchema.safeParse(
      readProduct(workspaceDb.sqlite, owner, 'thread', threadId)?.record
    );
    if (
      !result.success ||
      result.data.id !== threadId ||
      result.data.owner.kind !== 'workspace' ||
      result.data.owner.workspaceId !== workspaceId
    )
      return null;
    const thread = result.data;
    threads.set(threadId, [
      thread.visibility,
      thread.privateOwnerUserId ?? null,
      thread.parentThreadId ?? null,
    ]);
    return thread;
  };
  let currentPolicy: ReturnType<typeof readCurrentWorkspacePolicy> | undefined;
  const audienceOwner = {
    getDataRoot: () => core.dataRoot,
    personalWorkspaceCore: core,
    getWorkspace: () => workspace,
    getThread: (id: string, threadId: string) => {
      const thread = id === workspaceId && readThread(threadId);
      if (!thread) throw new Error('Worker storage Thread is unavailable.');
      return thread;
    },
    getWorkspaceResourceAccess: (id: string) => {
      if (id !== workspaceId || !policy)
        throw new Error('Current Workspace Policy is unavailable.');
      currentPolicy ??= readCurrentWorkspacePolicy({
        coreDb: core,
        workspaceId,
        policy,
      });
      return currentPolicy;
    },
  };
  const destination = readThread(lineage.threadId);
  // Selection and attachment both stop at the first denial in the stored contributor order.
  for (const contributor of contributors) {
    if (contributor.workspaceId !== workspaceId) break;
    const thread =
      contributor.threadId === lineage.threadId ? destination : readThread(contributor.threadId);
    if (
      !thread ||
      !isThreadVisible(audienceOwner, thread, requester, false, 'thread.read', {
        kind: 'agent',
        userId: requester,
        agentId: lineage.agentId,
        processId: lineage.launchId,
      }) ||
      !canDiscloseThreadToAudience(audienceOwner, thread, destination)
    )
      break;
    authorizedContributorRefs.push(contributor.contributorRef);
  }
  if (!authorizedContributorRefs.length) return refused;
  return {
    authorizedContributorRefs,
    proof: {
      lineage,
      policy,
      attemptId: attempt.attemptId,
      digest: policyDigest({
        lineage,
        workspaceKind: workspace.kind,
        threads: [...threads],
        policy,
        contributors,
      }),
    },
  };
}

/** Verifies Native SQLite holds committed stop evidence for THIS exact `sandbox-runtime` Delete occurrence (RB19 / R8 / C9 / BR10). */
export function matchesNativeSandboxStopReceipt(
  nativeSqlite: Database.Database,
  input: {
    readonly objectId: string;
    readonly originalKey: string;
    readonly meta: Record<string, unknown>;
  }
): boolean {
  const orm = drizzle(nativeSqlite);
  const hasSandboxTable =
    orm.get(
      sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sandbox_runtime_records'`
    ) !== undefined;
  if (!hasSandboxTable) return false;
  const row = orm.get<{
    readonly lifecycleState: string;
    readonly sandboxBindingRef: string | null;
    readonly stopRequestId: string | null;
  }>(sql`
    SELECT lifecycle_state AS lifecycleState,
           sandbox_binding_ref AS sandboxBindingRef,
           stop_request_id AS stopRequestId
    FROM sandbox_runtime_records
    WHERE sandbox_runtime_id = ${input.objectId}
    LIMIT 1
  `);
  if (row?.lifecycleState !== 'stopped') return false;
  if (
    typeof input.meta.sandboxBindingRef !== 'string' ||
    input.meta.sandboxBindingRef.length === 0
  ) {
    return false;
  }
  const expectedDeleteRequestId =
    typeof input.meta.deleteRequestId === 'string' && input.meta.deleteRequestId.length > 0
      ? input.meta.deleteRequestId
      : null;
  if (expectedDeleteRequestId === null || row.stopRequestId !== expectedDeleteRequestId) {
    return false;
  }
  return row.sandboxBindingRef === input.meta.sandboxBindingRef;
}

export function isAdmittedWorkerStorageContributorAuthorized(
  coreDb: Parameters<typeof requireSchedulerExecutionAttemptAdmissionContext>[0],
  attemptId: string,
  responsibleUserId: string
): boolean {
  try {
    const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, attemptId);
    const triggerUserId =
      admission.triggerActor.kind === 'user'
        ? admission.triggerActor.id
        : 'responsibleUserId' in admission.triggerActor
          ? (admission.triggerActor.responsibleUserId ?? null)
          : null;
    if (triggerUserId !== responsibleUserId) return false;
    return (
      currentSchedulerAdmissionWorkspaceAuthority(coreDb, admission, 'runtime.launch', true) !==
      null
    );
  } catch {
    return false;
  }
}

const bindingRef = z.string().min(1);
const pageLimit = z.number().int().min(1).max(128);
const resident = z.object({
  binding: bindingRef,
  origin: z.string().transform(requireStoredNanoHostPhysicalEpoch),
  target: z.string().min(1),
  drain: z.enum(['accepting', 'draining']),
  refusalDrained: z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1),
});

/** Worker-local projection over the current verified Native transaction. */
export function createNanoHostCoreReads(sqlite: Database.Database): NanoHostCoreReads {
  if (isMainThread) throw new Error('Native journal reads require a storage worker.');
  function read<Value>(select: () => Value): StorageResult<'nanohost', Value> {
    try {
      return { state: 'ready', value: select() };
    } catch {
      return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
    }
  }
  return {
    readTarget: (targetId) => read(() => getNanoHostRuntimeTarget({ sqlite }, targetId)),
    readBackendSession: (key) =>
      read(() =>
        'attemptId' in key
          ? getWorkerBackendSession({ sqlite }, key.attemptId)
          : getWorkerBackendSessionByPackage({ sqlite }, key.packageSnapshotId)
      ),
    readCreator: (session) => read(() => readNanoHostCreatorForSession({ sqlite }, session)),
    readOriginalStop: (requestId) =>
      read(() => readDurableOriginalCommitByKey(sqlite, `stop-complete:${requestId}`)),
    readResident: (binding) =>
      read(() => {
        const parsedBinding = bindingRef.parse(binding);
        const row = drizzle(sqlite).get(sql`
          SELECT sandbox_binding_ref AS binding, origin_physical_epoch AS origin,
             runtime_target_id AS target, drain_state AS drain,
             lifecycle_state='open' AND health_state='ready' AND cleanup_state='clean'
             AND drain_state='draining' AND NOT EXISTS (
               SELECT 1 FROM harness_instance_records h
               WHERE h.sandbox_runtime_id=s.sandbox_runtime_id AND
                 (h.drain_state <> 'draining' OR h.lifecycle_state <> 'failed')
             ) AS refusalDrained
           FROM sandbox_runtime_records s WHERE sandbox_binding_ref = ${parsedBinding}
        `);
        return row === undefined ? null : resident.parse(row);
      }),
    listDrainingResidents: (after, limit) =>
      read(() => {
        const size = pageLimit.parse(limit);
        const rows =
          after === null
            ? drizzle(sqlite).all<{ readonly sandbox_binding_ref: string }>(sql`
                SELECT sandbox_binding_ref
                FROM sandbox_runtime_records
                WHERE drain_state = 'draining' AND lifecycle_state <> 'stopped'
                ORDER BY sandbox_binding_ref
                LIMIT ${size + 1}
              `)
            : drizzle(sqlite).all<{ readonly sandbox_binding_ref: string }>(sql`
                SELECT sandbox_binding_ref
                FROM sandbox_runtime_records
                WHERE drain_state = 'draining'
                  AND lifecycle_state <> 'stopped'
                  AND sandbox_binding_ref > ${bindingRef.parse(after)}
                ORDER BY sandbox_binding_ref
                LIMIT ${size + 1}
              `);
        const bindings = rows.map((row) => bindingRef.parse(row.sandbox_binding_ref));
        return {
          bindings: bindings.slice(0, size),
          next: bindings.length > size ? bindings[size - 1]! : null,
        };
      }),
  };
}
